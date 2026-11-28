'use strict';

const STATUS_LABELS = {
  SCHEDULED: 'Scheduled',
  COMPLETED: 'Completed',
  CANCELED: 'Canceled',
  CANCELLED: 'Canceled',
  NO_SHOW: 'No Show',
  PENDING: 'Pending',
};

function readableStatus(raw) {
  if (!raw) return '';

  const key = String(raw).toUpperCase();

  return (
    STATUS_LABELS[key] ||
    key.charAt(0) + key.slice(1).toLowerCase().replace(/_/g, ' ')
  );
}

const COLUMNS = [
  { header: 'first_name', key: 'first_name', width: 16 },
  { header: 'last_name', key: 'last_name', width: 16 },
  { header: 'phone', key: 'phone', width: 16 },
  { header: 'email', key: 'email', width: 26 },
  { header: 'start_time', key: 'start_time', width: 22 },
  { header: 'end_time', key: 'end_time', width: 22 },
  { header: 'service', key: 'service', width: 26 },
  { header: 'addon', key: 'addon', width: 26 },
  { header: 'quantity', key: 'quantity', width: 10 },
  { header: 'public_id', key: 'public_id', width: 20 },
  { header: 'status', key: 'status', width: 14 },
  { header: 'total_price', key: 'total_price', width: 12 },
  { header: 'gift_card_code', key: 'gift_card_code', width: 20 },
  { header: 'final_price', key: 'final_price', width: 12 },
  { header: 'booking_mode', key: 'booking_mode', width: 14 },
  { header: 'created_by', key: 'created_by', width: 14 },
  { header: 'created_at', key: 'created_at', width: 22 },
];

async function fetchBatch(client, {
  organizationId,
  timezone,
  afterId,
  batchSize,
  startDate = null,
  endDate = null,
}) {
  const sql = `
    SELECT
      b.id                                                            AS id,
      c.first_name                                                    AS first_name,
      c.last_name                                                     AS last_name,
      c.phone                                                         AS phone,
      c.email                                                         AS email,

      to_char(
        b.start_time AT TIME ZONE $2,
        'YYYY-MM-DD HH24:MI:SS'
      ) AS start_time,

      to_char(
        b.end_time AT TIME ZONE $2,
        'YYYY-MM-DD HH24:MI:SS'
      ) AS end_time,

      (
        SELECT string_agg(DISTINCT s.name, ', ' ORDER BY s.name)
        FROM booking_task bt
        JOIN service s ON s.id = bt.service_id
        WHERE bt.booking_id = b.id
          AND bt.task_type = 'SERVICE'
          AND bt.deleted_at IS NULL
      ) AS service,

      (
        SELECT string_agg(DISTINCT a.name, ', ' ORDER BY a.name)
        FROM booking_task bt
        JOIN add_ons a ON a.id = bt.addon_id
        WHERE bt.booking_id = b.id
          AND bt.task_type = 'ADDON'
          AND bt.deleted_at IS NULL
      ) AS addon,

      b.quantity                                                      AS quantity,
      b.public_id                                                     AS public_id,
      b.status                                                        AS status,
      b.total_price                                                   AS total_price,
      pgc.code                                                        AS gift_card_code,
      b.final_price                                                   AS final_price,
      b.booking_mode                                                  AS booking_mode,
      b.created_by                                                    AS created_by,

      to_char(
        b.created_at AT TIME ZONE $2,
        'YYYY-MM-DD HH24:MI:SS'
      ) AS created_at

    FROM booking b
    JOIN customer c ON c.id = b.customer_id

    LEFT JOIN gift_card_redemption gcr
      ON gcr.booking_id = b.id

    LEFT JOIN purchased_gift_card pgc
      ON pgc.id = gcr.purchased_gift_card_id

    WHERE b.organization_id = $1
      AND b.id > $3

      -- Lọc theo NGÀY THEO GIỜ SALON, không phải UTC. Một booking 9h sáng ngày
      -- 1/8 ở Auckland là 21h ngày 31/7 UTC — so thẳng bằng UTC sẽ đẩy nó sang
      -- tháng trước và salon mất doanh thu ngày đầu tháng trong báo cáo.
      --
      -- So sánh với hằng số timestamptz (không bọc hàm quanh b.start_time) để
      -- index trên start_time vẫn dùng được.
      AND ($5::date IS NULL OR b.start_time >= ($5::date)::timestamp AT TIME ZONE $2)
      -- endDate tính trọn ngày: < 00:00 của ngày kế tiếp.
      AND ($6::date IS NULL OR b.start_time < ($6::date + 1)::timestamp AT TIME ZONE $2)

    ORDER BY b.id ASC
    LIMIT $4
  `;

  const { rows } = await client.query(sql, [
    organizationId,
    timezone,
    afterId,
    batchSize,
    startDate,
    endDate,
  ]);

  return rows;
}

function toExcelRow(r) {
  return {
    first_name: r.first_name || '',
    last_name: r.last_name || '',
    phone: r.phone || '',
    email: r.email || '',
    start_time: r.start_time || '',
    end_time: r.end_time || '',
    service: r.service || '',
    addon: r.addon || '',
    quantity: r.quantity == null ? '' : Number(r.quantity),
    public_id: r.public_id || '',
    status: readableStatus(r.status),
    total_price: r.total_price == null ? '' : Number(r.total_price),
    gift_card_code: r.gift_card_code || '',
    final_price: r.final_price == null ? '' : Number(r.final_price),
    booking_mode: r.booking_mode || '',
    created_by: r.created_by || '',
    created_at: r.created_at || '',
  };
}

module.exports = {
  type: 'BOOKING',
  label: 'booking',
  sheetName: 'Bookings',
  s3Folder: 'bookings',
  columns: COLUMNS,
  fetchBatch,
  toExcelRow,
  readableStatus,
};
