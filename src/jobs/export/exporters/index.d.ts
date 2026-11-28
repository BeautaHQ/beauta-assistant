/**
 * Types for the exporter modules copied verbatim from the `booking-export`
 * Lambda. They stay plain JavaScript so their SQL and column mapping are
 * byte-for-byte what ran in production; this file only describes their shape.
 */
import type { PoolClient } from "pg";

export type ExportRow = { id: number } & Record<string, unknown>;

export type Exporter = {
  type: string;
  jobType?: string;
  label: string;
  sheetName: string;
  s3Folder: string;
  columns: { header: string; key: string; width?: number }[];
  fetchBatch: (
    client: PoolClient,
    args: {
      organizationId: number;
      timezone: string;
      afterId: number;
      batchSize: number;
      startDate: string | null;
      endDate: string | null;
    },
  ) => Promise<ExportRow[]>;
  toExcelRow?: (row: ExportRow) => Record<string, unknown>;
  toExcelRows?: (rows: ExportRow[]) => Record<string, unknown>[];
  beginExport?: () => void;
  finalizeExcelRows?: () => Record<string, unknown>[];
};
