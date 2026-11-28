import { timingSafeEqual } from "node:crypto";

import type { FastifyInstance } from "fastify";

import { BEAUTA_API_INTERNAL_KEY } from "../config";
import { enqueueExport, parseExportRequest } from "../jobs/export/runExport";

/** Whether the request carries the shared service secret beauta-api sends. */
const isBeautaApi = (header: string | string[] | undefined) => {
  const given = Array.isArray(header) ? header[0] : header;
  if (!BEAUTA_API_INTERNAL_KEY || !given || given.length !== BEAUTA_API_INTERNAL_KEY.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(BEAUTA_API_INTERNAL_KEY));
};

/**
 * beauta-api asks for a spreadsheet export here instead of invoking the old
 * `booking-export` Lambda. Like the Lambda's async invoke it answers at once
 * (202) and does the work in the background; the salon gets an email when the
 * file is ready.
 */
export const internalExportRouter = (app: FastifyInstance) => {
  app.post<{ Body: Record<string, unknown> }>(
    "/exports",
    { schema: { hide: true } },
    async (request, reply) => {
      if (!isBeautaApi(request.headers["x-internal-key"])) {
        return reply.status(401).send({ success: false, message: "Unauthorized" });
      }
      let parsed;
      try {
        parsed = parseExportRequest(request.body ?? {});
      } catch (err) {
        return reply.status(400).send({ success: false, message: err instanceof Error ? err.message : "Invalid export request" });
      }
      enqueueExport(parsed, request.log);
      return reply.status(202).send({ success: true, message: "Export queued" });
    },
  );
};
