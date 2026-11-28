'use strict';

// staff_working_hour.day_of_week: 1 = Monday ... 7 = Sunday (see
// StaffWorkingHoursModal dayKeys). start_time/end_time are "HH:mm" 24h strings.
const DAY_COLUMNS = [
  { key: 'monday', day: 1, header: 'Monday Hours' },
  { key: 'tuesday', day: 2, header: 'Tuesday Hours' },
  { key: 'wednesday', day: 3, header: 'Wednesday Hours' },
  { key: 'thursday', day: 4, header: 'Thursday Hours' },
  { key: 'friday', day: 5, header: 'Friday Hours' },
  { key: 'saturday', day: 6, header: 'Saturday Hours' },
  { key: 'sunday', day: 7, header: 'Sunday Hours' },
];

const COLUMNS = [
  { header: 'Staff Name', key: 'name', width: 24 },
  ...DAY_COLUMNS.map((d) => ({ header: d.header, key: d.key, width: 22 })),
];

// "09:00" -> "9:00 AM", "17:30" -> "5:30 PM". Returns null on anything unparseable.
function formatTime(value) {
  if (!value) return null;

  const match = String(value).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = match[2];
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;

  const period = hour < 12 ? 'AM' : 'PM';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;

  return `${hour12}:${minute} ${period}`;
}

function formatDayHours(workingHours, day) {
  const entry = workingHours && workingHours[day];
  if (!entry || entry.off) return 'Closed';

  const start = formatTime(entry.start);
  const end = formatTime(entry.end);
  if (!start || !end) return 'Closed';

  return `${start} - ${end}`;
}

async function fetchBatch(client, { organizationId, afterId, batchSize }) {
  const sql = `
    SELECT
      st.id   AS id,
      st.name AS name,

      (
        SELECT json_object_agg(
          swh.day_of_week,
          json_build_object(
            'start', swh.start_time,
            'end',   swh.end_time,
            'off',   swh.is_off
          )
        )
        FROM staff_working_hour swh
        WHERE swh.staff_id = st.id
      ) AS working_hours

    FROM staff st

    WHERE st.organization_id = $1
      AND st.is_legacy = false
      AND st.deleted_at IS NULL
      AND st.id > $2

    ORDER BY st.id ASC
    LIMIT $3
  `;

  const { rows } = await client.query(sql, [organizationId, afterId, batchSize]);

  return rows;
}

function toExcelRow(r) {
  const workingHours = r.working_hours || {};

  const row = {
    name: r.name || '',
  };

  for (const col of DAY_COLUMNS) {
    row[col.key] = formatDayHours(workingHours, col.day);
  }

  return row;
}

module.exports = {
  type: 'STAFF',
  label: 'staff',
  sheetName: 'Staff',
  s3Folder: 'staff',
  columns: COLUMNS,
  fetchBatch,
  toExcelRow,
  formatTime,
  formatDayHours,
};
