'use strict';

// Exports one row per (staff, day) from the immutable daily snapshot
// `staff_day_schedule_snapshot` — the actual on-the-clock hours the working-hours
// close job locked in for each day (working window minus blocks). This is the
// per-day history, unlike staff.js which exports the weekly template.
//
// Rows are ordered staff-name ASC, then date ASC so each staff's days sit
// together in the sheet (A's history, then B's, …) instead of insertion order.
// After each staff's days, a TOTAL row sums worked minutes + break (block) time.

const COLUMNS = [
  { header: 'Staff Name', key: 'name', width: 28 },
  { header: 'Date', key: 'date', width: 14 },
  { header: 'Day', key: 'weekday', width: 10 },
  { header: 'Status', key: 'status', width: 12 },
  { header: 'Start', key: 'start', width: 12 },
  { header: 'End', key: 'end', width: 12 },
  { header: 'Worked Hours', key: 'worked', width: 14 },
  { header: 'Worked (min)', key: 'workedMinutes', width: 14 },
  { header: 'Blocks', key: 'blocks', width: 10 },
  { header: 'Block Times', key: 'blockTimes', width: 48 },
];

// "09:00" -> "9:00 AM", "17:30" -> "5:30 PM", "24:00" -> "12:00 AM".
// Returns null on anything unparseable.
function formatTime(value) {
  if (!value) return null;

  const match = String(value).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = match[2];
  if (!Number.isInteger(hour) || hour < 0 || hour > 24) return null;

  // Day-boundary end times from the snapshot use "24:00".
  if (hour === 24) return `12:${minute} AM`;

  const period = hour < 12 ? 'AM' : 'PM';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;

  return `${hour12}:${minute} ${period}`;
}

// 480 -> "8h 0m", 510 -> "8h 30m".
function formatWorked(minutes) {
  const total = Number(minutes);
  if (!Number.isFinite(total) || total <= 0) return '0h 0m';
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${h}h ${m}m`;
}

// "HH:mm" / "24:00" -> minutes since midnight.
function toMinutes(hhmm) {
  if (!hhmm) return null;
  const match = String(hhmm).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 0 || hour > 24 || minute < 0 || minute > 59) return null;
  if (hour === 24 && minute !== 0) return null;
  return hour * 60 + minute;
}

// Normalize pg json/jsonb (object already, or string) into an array of slots.
function parseBlockedSlots(raw) {
  if (raw == null) return [];

  let slots = raw;
  if (typeof slots === 'string') {
    try {
      slots = JSON.parse(slots);
    } catch {
      return [];
    }
  }

  return Array.isArray(slots) ? slots : [];
}

// Sum of block window lengths for one day (not clipped to work window).
function blockMinutesFromSlots(raw) {
  const slots = parseBlockedSlots(raw);
  let total = 0;
  for (const slot of slots) {
    const start = toMinutes(slot.startTime ?? slot.start_time);
    const end = toMinutes(slot.endTime ?? slot.end_time);
    if (start == null || end == null || end <= start) continue;
    total += end - start;
  }
  return total;
}

// "9:00 AM – 10:00 AM (Lunch); 2:00 PM – 2:30 PM" or "—" when empty.
function formatBlockTimes(raw) {
  const slots = parseBlockedSlots(raw);
  if (slots.length === 0) return '—';

  return slots
    .map((slot) => {
      const start =
        formatTime(slot.startTime ?? slot.start_time) ||
        slot.startTime ||
        slot.start_time ||
        '?';
      const end =
        formatTime(slot.endTime ?? slot.end_time) ||
        slot.endTime ||
        slot.end_time ||
        '?';
      const reason = slot.reason ? ` (${slot.reason})` : '';
      return `${start} – ${end}${reason}`;
    })
    .join('; ');
}

// --- Per-staff TOTAL accumulation (handler calls begin/toExcelRows/finalize) ---

/** @type {null | {
 *   staffId: number | null,
 *   staffName: string,
 *   workedMinutes: number,
 *   blockMinutes: number,
 *   blockCount: number,
 * }} */
let summaryState = null;

function beginExport() {
  summaryState = {
    staffId: null,
    staffName: '',
    workedMinutes: 0,
    blockMinutes: 0,
    blockCount: 0,
  };
}

function buildSummaryRow() {
  if (!summaryState || summaryState.staffId == null) return null;

  return {
    name: `${summaryState.staffName} (TOTAL)`,
    date: '',
    weekday: '',
    status: 'TOTAL',
    start: '—',
    end: '—',
    worked: formatWorked(summaryState.workedMinutes),
    workedMinutes: summaryState.workedMinutes,
    blocks: summaryState.blockCount,
    // Break total lives here so day rows keep their time-range list.
    blockTimes: `Total break ${formatWorked(summaryState.blockMinutes)}`,
  };
}

function startStaff(staffId, staffName) {
  summaryState.staffId = staffId;
  summaryState.staffName = staffName || '';
  summaryState.workedMinutes = 0;
  summaryState.blockMinutes = 0;
  summaryState.blockCount = 0;
}

function accumulateDay(r) {
  summaryState.workedMinutes +=
    r.worked_minutes == null ? 0 : Number(r.worked_minutes) || 0;

  const slots = parseBlockedSlots(r.blocked_slots);
  summaryState.blockCount +=
    r.blocks == null ? slots.length : Number(r.blocks) || 0;
  summaryState.blockMinutes += blockMinutesFromSlots(r.blocked_slots);
}

// Map a DB batch to Excel rows, inserting a TOTAL row when staff changes.
function toExcelRows(dbRows) {
  if (!summaryState) beginExport();

  const out = [];
  for (const r of dbRows) {
    const staffId = Number(r.staff_id);
    const staffName = r.name || '';

    if (summaryState.staffId == null) {
      startStaff(staffId, staffName);
    } else if (staffId !== summaryState.staffId) {
      const summary = buildSummaryRow();
      if (summary) out.push(summary);
      startStaff(staffId, staffName);
    }

    accumulateDay(r);
    out.push(toExcelRow(r));
  }
  return out;
}

// Flush the last staff's TOTAL after the final batch.
function finalizeExcelRows() {
  const summary = buildSummaryRow();
  summaryState = null;
  return summary ? [summary] : [];
}

// Cursor-paginated for handler.js's afterId loop.
// Sort is (staff name, staff id, date, id) so each staff's days are contiguous.
// afterId is still the last snapshot id from the previous batch; the next
// page continues from that row's position in the sort order (keyset).
// Only days up to "today" in the org timezone — future pre-snapshots (e.g.
// August rows while still in July) are excluded.
// Dates/weekday are formatted in SQL to avoid JS timezone shifting a DATE.
async function fetchBatch(client, { organizationId, afterId, batchSize, timezone }) {
  const tz = timezone || 'UTC';

  const sql = `
    SELECT
      sdss.id                          AS id,
      st.id                            AS staff_id,
      st.name                          AS name,
      to_char(sdss.date, 'YYYY-MM-DD') AS date,
      to_char(sdss.date, 'Dy')         AS weekday,
      sdss.start_time                  AS start_time,
      sdss.end_time                    AS end_time,
      sdss.is_off                      AS is_off,
      sdss.worked_minutes              AS worked_minutes,
      sdss.blocked_slots               AS blocked_slots,
      jsonb_array_length(
        coalesce(sdss.blocked_slots::jsonb, '[]'::jsonb)
      )                                AS blocks

    FROM staff_day_schedule_snapshot sdss
    JOIN staff st ON st.id = sdss.staff_id

    WHERE sdss.organization_id = $1
      -- Org-local calendar today; drop any future day snapshots.
      AND sdss.date <= (timezone($4::text, now()))::date
      AND (
        $2::int = 0
        OR (st.name, st.id, sdss.date, sdss.id) > (
          SELECT st2.name, st2.id, sdss2.date, sdss2.id
          FROM staff_day_schedule_snapshot sdss2
          JOIN staff st2 ON st2.id = sdss2.staff_id
          WHERE sdss2.id = $2
        )
      )

    ORDER BY st.name ASC, st.id ASC, sdss.date ASC, sdss.id ASC
    LIMIT $3
  `;

  const { rows } = await client.query(sql, [
    organizationId,
    afterId,
    batchSize,
    tz,
  ]);

  return rows;
}

function toExcelRow(r) {
  // Summary rows are already shaped for Excel.
  if (r && r.status === 'TOTAL' && r.worked != null && r.blockTimes != null) {
    return r;
  }

  const off = r.is_off === true;
  const start = off ? '—' : formatTime(r.start_time) || '—';
  const end = off ? '—' : formatTime(r.end_time) || '—';
  const slots = parseBlockedSlots(r.blocked_slots);

  return {
    name: r.name || '',
    date: r.date || '',
    weekday: r.weekday ? String(r.weekday).trim() : '',
    status: off ? 'Off' : 'Working',
    start,
    end,
    worked: formatWorked(r.worked_minutes),
    workedMinutes: r.worked_minutes == null ? 0 : Number(r.worked_minutes),
    blocks: r.blocks == null ? slots.length : Number(r.blocks),
    blockTimes: formatBlockTimes(r.blocked_slots),
  };
}

module.exports = {
  type: 'STAFF_DAY_HOURS',
  // export_job.type is an enum without STAFF_DAY_HOURS; log the row as STAFF so
  // no DB migration is needed. `type` above stays unique for dispatch/CLI.
  jobType: 'STAFF',
  label: 'staff-daily-hours',
  sheetName: 'Staff Daily Hours',
  s3Folder: 'staff-daily-hours',
  columns: COLUMNS,
  fetchBatch,
  toExcelRow,
  toExcelRows,
  beginExport,
  finalizeExcelRows,
  formatTime,
  formatWorked,
  formatBlockTimes,
  parseBlockedSlots,
  blockMinutesFromSlots,
};
