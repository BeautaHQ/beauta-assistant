'use strict';

const COLUMNS = [
  { header: 'Addon Name', key: 'name', width: 30 },
  { header: 'Price', key: 'price', width: 14 },
  { header: 'Duration', key: 'duration', width: 16 },
  { header: 'Available Services', key: 'available_services', width: 40 },
];

async function fetchBatch(client, { organizationId, afterId, batchSize }) {
  const sql = `
    SELECT
      a.id       AS id,
      a.name     AS name,
      a.price    AS price,
      a.duration AS duration,

      (
        SELECT string_agg(DISTINCT s.name, ', ' ORDER BY s.name)
        FROM service_addons sa
        JOIN service s ON s.id = sa.service_id
        WHERE sa.addon_id = a.id
          AND s.status NOT IN ('LEGACY', 'DELETED')
      ) AS available_services

    FROM add_ons a

    WHERE a.organization_id = $1
      AND a.status <> 'DELETED'
      AND a.id > $2

    ORDER BY a.id ASC
    LIMIT $3
  `;

  const { rows } = await client.query(sql, [organizationId, afterId, batchSize]);

  return rows;
}

function toExcelRow(r) {
  const minutes = r.duration == null ? null : Number(r.duration);

  return {
    name: r.name || '',
    price: r.price == null ? '' : Number(r.price),
    duration: minutes == null ? '' : `${minutes} min`,
    available_services: r.available_services || '',
  };
}

module.exports = {
  type: 'ADDON',
  label: 'addon',
  sheetName: 'Addons',
  s3Folder: 'addons',
  columns: COLUMNS,
  fetchBatch,
  toExcelRow,
};
