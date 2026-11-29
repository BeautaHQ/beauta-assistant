import { timingSafeEqual } from "node:crypto";

import type { FastifyInstance } from "fastify";

import { CLIP_MODEL, embedQuery } from "./clip";

/*
 * Kept self-contained (its own key check, its own env names) so the folder can
 * be lifted into a service of its own later: beauta-api only knows it as
 * PORTFOLIO_SEARCH_URL, so moving it is a deploy plus a changed URL.
 */
const INTERNAL_KEY = process.env.BEAUTA_API_INTERNAL_KEY ?? "";

const isBeautaApi = (header: string | string[] | undefined) => {
  const given = Array.isArray(header) ? header[0] : header;
  if (!INTERNAL_KEY || !given || given.length !== INTERNAL_KEY.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(INTERNAL_KEY));
};

/**
 * POST /embed-text  { text, caption? }  →  { vector: number[512], model, text, ms }
 *
 * beauta-api calls this for every portfolio search and does the pgvector
 * ranking itself. Only beauta-api may call it.
 */
export const portfolioSearchRouter = (app: FastifyInstance) => {
  app.post<{ Body: { text: string; caption?: boolean } }>(
    "/embed-text",
    {
      schema: {
        hide: true,
        body: {
          type: "object",
          required: ["text"],
          properties: {
            text: { type: "string", minLength: 1, maxLength: 200 },
            caption: { type: "boolean", default: true },
          },
        },
      },
    },
    async (request, reply) => {
      if (!isBeautaApi(request.headers["x-internal-key"])) {
        return reply.status(401).send({ success: false, message: "Unauthorized" });
      }
      const started = Date.now();
      try {
        const { text, vector } = await embedQuery(request.body.text.trim(), { caption: request.body.caption });
        return { vector, model: CLIP_MODEL, text, ms: Date.now() - started };
      } catch (error) {
        request.log.error(
          { event: "portfolio_embed_text_failed", errorMessage: error instanceof Error ? error.message : String(error) },
          "portfolio embed-text failed",
        );
        return reply.status(503).send({ success: false, message: "Embedding model unavailable" });
      }
    },
  );
};
