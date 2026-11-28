'use strict';

const COLUMNS = [
  { header: 'first_name', key: 'first_name', width: 16 },
  { header: 'last_name', key: 'last_name', width: 16 },
  { header: 'email', key: 'email', width: 26 },
  { header: 'phone', key: 'phone', width: 16 },
  { header: 'is_blocked', key: 'is_blocked', width: 12 },
  { header: 'created_at', key: 'created_at', width: 22 },
];

async function fetchBatch(client, { organizationId, timezone, afterId, batchSize }) {
  const sql = `
    SELECT
      c.id          AS id,
      c.first_name  AS first_name,
      c.last_name   AS last_name,
      c.email       AS email,
      c.phone       AS phone,
      c.is_blocked  AS is_blocked,

      to_char(
        c.created_at AT TIME ZONE $2,
        'YYYY-MM-DD HH24:MI:SS'
      ) AS created_at

    FROM customer c

    WHERE c.organization_id = $1
      AND c.id > $3

    ORDER BY c.id ASC
    LIMIT $4
  `;

  const { rows } = await client.query(sql, [
    organizationId,
    timezone,
    afterId,
    batchSize,
  ]);

  return rows;
}

function toExcelRow(r) {
  return {
    first_name: r.first_name || '',
    last_name: r.last_name || '',
    email: r.email || '',
    phone: r.phone || '',
    is_blocked: r.is_blocked ? 'Yes' : 'No',
    created_at: r.created_at || '',
  };
}

module.exports = {
  type: 'CUSTOMER',
  label: 'customer',
  sheetName: 'Customers',
  s3Folder: 'customers',
  columns: COLUMNS,
  fetchBatch,
  toExcelRow,
};
