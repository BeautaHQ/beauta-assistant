import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import ExcelJS from "exceljs";
import type { FastifyBaseLogger } from "fastify";
import type { PoolClient } from "pg";

import { isMailjetConfigured, sendMailjet } from "../../clients/mailjet";
import { pg } from "../../clients/pg";
import type { Exporter } from "./exporters/index";
// Plain JS, copied verbatim from the Lambda; see exporters/index.d.ts.
const bookingExport: Exporter = require("./exporters/booking.js");
const customerExport: Exporter = require("./exporters/customer.js");
const serviceExport: Exporter = require("./exporters/service.js");
const addonExport: Exporter = require("./exporters/addon.js");
const staffExport: Exporter = require("./exporters/staff.js");
const staffDayHoursExport: Exporter = require("./exporters/staff-day-hours.js");
const { renderExportEmail } = require("./exporters/email.js") as {
  renderExportEmail: (input: Record<string, unknown>) => { subject: string; textPart: string; htmlPart: string };
};

/**
 * The spreadsheet export a salon asks for in the org app, moved here from the
 * `booking-export` Lambda (which sat behind the NAT gateway to reach Mailjet).
 * Same steps: stream the rows into an .xlsx in batches, upload it to the
 * private bucket, record an export_job, and email the salon a link to the
 * org app's download page (never the file itself).
 */
const EXPORTERS: Record<string, Exporter> = Object.fromEntries(
  [bookingExport, customerExport, serviceExport, addonExport, staffExport, staffDayHoursExport].map((e) => [e.type, e]),
);

const BATCH_SIZE = Number(process.env.EXPORT_BATCH_SIZE || 1000);
const EXPORT_BUCKET = process.env.S3_BUCKET_PRIVATE;
const ORG_APP_URL = (process.env.ORG_APP_URL || "").replace(/\/+$/, "");
const EXPORT_PAGE_URL = (process.env.EXPORT_PAGE_URL || (ORG_APP_URL ? `${ORG_APP_URL}/exports` : "")).replace(/\/+$/, "");
const MAIL_FROM_EMAIL = process.env.MAIL_FROM_EMAIL || "booking@beauta.co";
const MAIL_FROM_NAME = process.env.MAIL_FROM_NAME || "Beauta Booking";

const s3 = new S3Client({ region: process.env.AWS_REGION || "ap-southeast-2" });

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type ExportRange = { startDate?: string; endDate?: string };
export type ExportRequest = { organizationId: number; exporter: Exporter; range: ExportRange };

/** Validates an export request; throws with a message fit for a 400. */
export const parseExportRequest = (body: Record<string, unknown>): ExportRequest => {
  const organizationId = Number(body.organizationId);
  if (!Number.isInteger(organizationId) || organizationId <= 0) throw new Error("Invalid organizationId");

  const key = String(body.type || bookingExport.type).toUpperCase();
  const exporter = EXPORTERS[key];
  if (!exporter) throw new Error(`Unsupported export type: ${body.type}. Valid: ${Object.keys(EXPORTERS).join(", ")}`);

  const range: ExportRange = {};
  for (const field of ["startDate", "endDate"] as const) {
    const value = body[field];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !ISO_DATE.test(value)) {
      throw new Error(`Invalid ${field}: expected YYYY-MM-DD, got ${String(value)}`);
    }
    range[field] = value;
  }
  if (range.startDate && range.endDate && range.startDate > range.endDate) {
    throw new Error(`Invalid range: startDate ${range.startDate} is after endDate ${range.endDate}`);
  }
  return { organizationId, exporter, range };
};

const getOrganization = async (client: PoolClient, organizationId: number) => {
  const { rows } = await client.query<{ id: number; name: string | null; email: string | null; timezone: string | null }>(
    `SELECT id, name, email, timezone FROM organization WHERE id = $1`,
    [organizationId],
  );
  if (rows.length === 0) throw new Error(`Organization ${organizationId} not found`);
  return { ...rows[0], timezone: rows[0].timezone || "UTC" };
};

const createExportJob = async (
  client: PoolClient,
  organizationId: number,
  type: string,
  status: "COMPLETED" | "FAILED",
  s3Key: string | null,
) => {
  const { rows } = await client.query<{ id: number }>(
    `
    INSERT INTO export_job (organization_id, type, status, s3_key, created_at, updated_at)
    VALUES ($1, $2, $3, $4, now(), now())
    RETURNING id
    `,
    [organizationId, type, status, s3Key],
  );
  return rows[0];
};

const exportToFile = async (client: PoolClient, exporter: Exporter, organizationId: number, range: ExportRange) => {
  const org = await getOrganization(client, organizationId);
  const fileName = `${exporter.label}_export_${organizationId}_${Date.now()}_${randomBytes(10).toString("hex")}.xlsx`;
  const filePath = path.resolve(os.tmpdir(), fileName);

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: filePath, useStyles: false, useSharedStrings: true });
  const sheet = workbook.addWorksheet(exporter.sheetName);
  sheet.columns = exporter.columns;
  exporter.beginExport?.();

  let afterId = 0;
  let total = 0;
  for (;;) {
    const rows = await exporter.fetchBatch(client, {
      organizationId,
      timezone: org.timezone,
      afterId,
      batchSize: BATCH_SIZE,
      startDate: range.startDate ?? null,
      endDate: range.endDate ?? null,
    });
    if (rows.length === 0) break;

    const excelRows = exporter.toExcelRows
      ? exporter.toExcelRows(rows)
      : rows.map((row) => exporter.toExcelRow!(row));
    for (const excelRow of excelRows) sheet.addRow(excelRow).commit();

    afterId = rows[rows.length - 1].id;
    total += rows.length;
    if (rows.length < BATCH_SIZE) break;
    // Give the event loop back between batches, so a large export never holds
    // up a live call on this same process.
    await new Promise((resolve) => setImmediate(resolve));
  }
  for (const excelRow of exporter.finalizeExcelRows?.() ?? []) sheet.addRow(excelRow).commit();

  sheet.commit();
  await workbook.commit();
  return { filePath, fileName, count: total, org };
};

export const runExport = async ({ organizationId, exporter, range }: ExportRequest, log: FastifyBaseLogger) => {
  if (!EXPORT_BUCKET) throw new Error("S3_BUCKET_PRIVATE is not set");
  const client = await pg.connect();
  let filePath: string | undefined;
  try {
    const result = await exportToFile(client, exporter, organizationId, range);
    filePath = result.filePath;

    const key = `organization/${organizationId}/export/${exporter.s3Folder}/${result.fileName}`;
    await s3.send(
      new PutObjectCommand({
        Bucket: EXPORT_BUCKET,
        Key: key,
        Body: await fs.readFile(filePath),
        ContentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    );

    const job = await createExportJob(client, organizationId, exporter.jobType || exporter.type, "COMPLETED", key);

    // The file is saved and recorded; a failed email does not fail the export.
    if (isMailjetConfigured() && result.org.email) {
      try {
        const { subject, textPart, htmlPart } = renderExportEmail({
          sheetName: exporter.sheetName,
          organizationName: result.org.name,
          count: result.count,
          fileName: result.fileName,
          timezone: result.org.timezone,
          range,
          downloadUrl: ORG_APP_URL ? `${ORG_APP_URL}/exports/${job.id}` : "",
          exportsUrl: EXPORT_PAGE_URL,
        });
        await sendMailjet([
          {
            From: { Email: MAIL_FROM_EMAIL, Name: MAIL_FROM_NAME },
            To: [{ Email: result.org.email }],
            Subject: subject,
            TextPart: textPart,
            HTMLPart: htmlPart,
          },
        ]);
      } catch (mailErr) {
        log.error(
          { event: "export_email_failed", exportJobId: job.id, errorMessage: mailErr instanceof Error ? mailErr.message : String(mailErr) },
          "export email failed",
        );
      }
    }

    return { exportJobId: job.id, type: exporter.type, organizationId, count: result.count, key };
  } catch (err) {
    try {
      await createExportJob(client, organizationId, exporter.jobType || exporter.type, "FAILED", null);
    } catch {
      // Recording the failure is best-effort; the error below is what matters.
    }
    throw err;
  } finally {
    client.release();
    if (filePath) await fs.unlink(filePath).catch(() => {});
  }
};

/**
 * Exports run one after another, never side by side: building a workbook is
 * the one CPU-heavy thing this process does, and it shares its quarter vCPU
 * with live phone calls.
 */
let queue: Promise<unknown> = Promise.resolve();
export const enqueueExport = (request: ExportRequest, log: FastifyBaseLogger) => {
  queue = queue
    .then(async () => {
      const started = Date.now();
      const result = await runExport(request, log);
      log.info({ event: "export_finished", ms: Date.now() - started, ...result }, "export finished");
    })
    .catch((err) =>
      log.error(
        {
          event: "export_failed",
          organizationId: request.organizationId,
          type: request.exporter.type,
          errorMessage: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        },
        "export failed",
      ),
    );
};
