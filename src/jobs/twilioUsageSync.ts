import twilio from "twilio";

import { pg } from "../clients/pg";

/**
 * Pulls the real price and segment count of sent SMS back from Twilio. Ported
 * from the `twilio-usage-sync` Lambda unchanged, including adding the SMS cost
 * to the booking's final_price — that is what the Lambda did, and changing
 * pricing is not part of moving it. The Lambda's `pool.end()` is gone: here
 * the pool is shared and lives as long as the process.
 */
const BATCH_SIZE = 50;
const CONCURRENCY = 5;

/** A tiny p-limit: run `tasks` with at most `limit` in flight. */
const runLimited = async <T>(items: T[], limit: number, task: (item: T) => Promise<void>) => {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await task(item);
    }
  });
  await Promise.all(workers);
};

export const syncTwilioUsage = async () => {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) throw new Error("TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are not set");
  const client = twilio(sid, token);

  const { rows } = await pg.query<{ id: number; sid: string; booking_id: number | null }>(
    `
    SELECT id, sid, booking_id
    FROM sms_usage
    WHERE is_synced = FALSE
      AND sid IS NOT NULL
    ORDER BY created_at ASC
    LIMIT $1
    `,
    [BATCH_SIZE],
  );
  if (rows.length === 0) return { found: 0, updated: 0, failed: 0 };

  let updated = 0;
  let failed = 0;
  await runLimited(rows, CONCURRENCY, async (sms) => {
    try {
      const message = await client.messages(sms.sid).fetch();
      const cost = message.price ? Math.abs(parseFloat(message.price)) : 0;
      const segments = message.numSegments ? parseInt(message.numSegments, 10) : 1;
      const status = message.status || "UNKNOWN";

      const res = await pg.query(
        `
        UPDATE sms_usage
        SET cost = $1, segments = $2, status = $3, is_synced = TRUE
        WHERE sid = $4 AND is_synced = FALSE
        `,
        [cost, segments, status, sms.sid],
      );
      if ((res.rowCount ?? 0) > 0) {
        updated++;
        if (sms.booking_id) {
          await pg.query(
            `
            UPDATE booking
            SET final_price = COALESCE(final_price, 0) + $1, updated_at = NOW()
            WHERE id = $2
            `,
            [cost, sms.booking_id],
          );
        }
      }
    } catch {
      failed++;
    }
  });

  return { found: rows.length, updated, failed };
};
