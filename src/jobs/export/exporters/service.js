'use strict';

const COLUMNS = [
  { header: 'Service Name', key: 'name', width: 30 },
  { header: 'Price', key: 'price', width: 14 },
  { header: 'Duration', key: 'duration', width: 16 },
];

async function fetchBatch(client, { organizationId, afterId, batchSize }) {
  const sql = `
    SELECT
      s.id               AS id,
      s.name             AS name,
      s.price            AS price,
      s.duration_minutes AS duration_minutes

    FROM service s

    WHERE s.organization_id = $1
      AND s.status NOT IN ('LEGACY', 'DELETED')
      AND s.id > $2

    ORDER BY s.id ASC
    LIMIT $3
  `;

  const { rows } = await client.query(sql, [organizationId, afterId, batchSize]);

  return rows;
}

function toExcelRow(r) {
  const minutes = r.duration_minutes == null ? null : Number(r.duration_minutes);

  return {
    name: r.name || '',
    price: r.price == null ? '' : Number(r.price),
    duration: minutes == null ? '' : `${minutes} min`,
  };
}

module.exports = {
  type: 'SERVICE',
  label: 'service',
  sheetName: 'Services',
  s3Folder: 'services',
  columns: COLUMNS,
  fetchBatch,
  toExcelRow,
};
