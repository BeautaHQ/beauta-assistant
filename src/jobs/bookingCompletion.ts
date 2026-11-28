import type { PoolClient } from "pg";
import type { FastifyBaseLogger } from "fastify";

import { pg } from "../clients/pg";

/**
 * Marks bookings COMPLETED an hour after they end, then awards loyalty points
 * and records staff commission for them. Ported from the
 * `beauta-booking-completion-job` Lambda unchanged. Its post-visit email step
 * was commented out there and is left out here.
 *
 * Only SCHEDULED bookings complete: a PENDING hold (deposit never paid) is
 * not an appointment and is never marked done.
 */
const BATCH_SIZE = Number(process.env.BOOKING_COMPLETION_BATCH_SIZE) || 100;

export const completeFinishedBookings = async (log: FastifyBaseLogger) => {
  const client = await pg.connect();
  try {
    // UPDATE has no LIMIT, so the ids come from a subquery, oldest first.
    // FOR UPDATE SKIP LOCKED keeps overlapping runs off the same rows.
    const result = await client.query<{ id: number }>(
      `
      UPDATE public.booking
      SET status = 'COMPLETED'
      WHERE id IN (
        SELECT id
        FROM public.booking
        WHERE status = 'SCHEDULED'
          AND end_time <= NOW() - INTERVAL '1 hour'
        ORDER BY end_time ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id;
      `,
      [BATCH_SIZE],
    );
    const completedIds = result.rows.map((row) => row.id);

    // Both steps are best-effort: the bookings are already COMPLETED, and a
    // failure here is logged, never undoing a completion.
    const loyalty = await awardLoyaltyForCompletedBookings(client, completedIds, log);
    let commissionRecorded = 0;
    try {
      commissionRecorded = (await recordCommissionsForCompletedBookings(client, completedIds)).recorded;
    } catch (err) {
      log.error(
        { event: "booking_completion_commission_failed", errorMessage: err instanceof Error ? err.message : String(err) },
        "commission step failed",
      );
    }

    return { completed: result.rowCount ?? 0, ...loyalty, commissionRecorded };
  } finally {
    client.release();
  }
};

/* ------------------------------------------------------------------------- *
 * Loyalty — points = floor(finalPrice / spendPerPoint) when the salon has
 * loyalty enabled. Each booking passes SCHEDULED -> COMPLETED once, so a
 * re-run never re-awards.
 * ------------------------------------------------------------------------- */

const computePoints = (finalPrice: unknown, spendPerPoint: unknown) => {
  const price = Number(finalPrice);
  const rate = Number(spendPerPoint);
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.floor(price / rate);
};

const grantPoints = async (client: PoolClient, customerId: number, points: number, bookingId: number) => {
  await client.query("BEGIN");
  try {
    const balanceResult = await client.query<{ balance: number }>(
      `
      INSERT INTO public.customer_point (customer_id, balance, created_at, updated_at)
      VALUES ($1, $2, NOW(), NOW())
      ON CONFLICT (customer_id)
      DO UPDATE SET balance = public.customer_point.balance + EXCLUDED.balance, updated_at = NOW()
      RETURNING balance;
      `,
      [customerId, points],
    );
    await client.query(
      `
      INSERT INTO public.customer_point_transaction
        (customer_id, type, points, balance_after, note, created_at, updated_at)
      VALUES ($1, 'ADD', $2, $3, $4, NOW(), NOW());
      `,
      [customerId, points, balanceResult.rows[0].balance, `Booking #${bookingId} completed`],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
};

const awardLoyaltyForCompletedBookings = async (
  client: PoolClient,
  bookingIds: number[],
  log: FastifyBaseLogger,
) => {
  if (bookingIds.length === 0) return { loyaltyAwarded: 0, loyaltySkipped: 0, loyaltyFailed: 0 };

  const { rows } = await client.query<{
    booking_id: number;
    customer_id: number | null;
    final_price: unknown;
    loyalty_enabled: boolean;
    spend_per_point: unknown;
  }>(
    `
    SELECT
      b.id                AS booking_id,
      b.customer_id       AS customer_id,
      b.final_price       AS final_price,
      ols.enabled         AS loyalty_enabled,
      ols.spend_per_point AS spend_per_point
    FROM public.booking b
    JOIN public.organization_loyalty_setting ols ON ols.organization_id = b.organization_id
    WHERE b.id = ANY($1::int[])
    `,
    [bookingIds],
  );

  let awarded = 0;
  let skipped = bookingIds.length - rows.length;
  let failed = 0;
  for (const row of rows) {
    const points = computePoints(row.final_price, row.spend_per_point);
    if (!row.loyalty_enabled || !row.customer_id || points <= 0) {
      skipped++;
      continue;
    }
    try {
      await grantPoints(client, row.customer_id, points, row.booking_id);
      awarded++;
    } catch (err) {
      failed++;
      log.error(
        { event: "booking_completion_loyalty_failed", bookingId: row.booking_id, errorMessage: err instanceof Error ? err.message : String(err) },
        "loyalty award failed",
      );
    }
  }
  return { loyaltyAwarded: awarded, loyaltySkipped: skipped, loyaltyFailed: failed };
};

/* ------------------------------------------------------------------------- *
 * Commission — one staff_commission row per live booking task, at the most
 * specific rule active at the booking's start (staff+item > item > staff >
 * org default). Same rules as beauta-api's CommissionService. Idempotent on
 * the unique booking_task_id.
 * ------------------------------------------------------------------------- */

const recordCommissionsForCompletedBookings = async (client: PoolClient, bookingIds: number[]) => {
  if (bookingIds.length === 0) return { recorded: 0 };

  const result = await client.query(
    `
    INSERT INTO public.staff_commission
      (organization_id, staff_id, booking_task_id, service_id, commission_rule_id,
       base_amount, percentage, amount, status, completed_at, created_at, updated_at)
    SELECT t.organization_id,
           t.staff_id,
           t.booking_task_id,
           t.service_id,
           r.id,
           t.base_amount,
           r.percentage,
           ROUND(t.base_amount * r.percentage / 100, 2),
           'PENDING',
           t.at_time,
           NOW(),
           NOW()
      FROM (
        SELECT bt.id             AS booking_task_id,
               bt.staff_id       AS staff_id,
               bt.service_id     AS service_id,
               b.organization_id AS organization_id,
               b.start_time      AS at_time,
               COALESCE(s.price, a.price, 0)::numeric AS base_amount,
               CASE WHEN bt.service_id IS NOT NULL THEN 'SERVICE'
                    WHEN bt.addon_id   IS NOT NULL THEN 'ADDON' END AS item_type,
               COALESCE(bt.service_id, bt.addon_id) AS item_id
          FROM public.booking_task bt
          JOIN public.booking b      ON b.id = bt.booking_id
          LEFT JOIN public.service s ON s.id = bt.service_id
          LEFT JOIN public.add_ons a ON a.id = bt.addon_id
         WHERE bt.booking_id = ANY($1::int[])
           AND b.status = 'COMPLETED'
           AND bt.deleted_at IS NULL
      ) t
      JOIN LATERAL (
        SELECT cr.id, cr.percentage
          FROM public.commission_rule cr
         WHERE cr.organization_id = t.organization_id
           AND cr.effective_from <= t.at_time
           AND (cr.effective_to IS NULL OR cr.effective_to > t.at_time)
           AND (
             (cr.staff_id = t.staff_id AND cr.item_type::text = t.item_type AND cr.item_id = t.item_id) OR
             (cr.staff_id IS NULL      AND cr.item_type::text = t.item_type AND cr.item_id = t.item_id) OR
             (cr.staff_id = t.staff_id AND cr.item_type IS NULL AND cr.item_id IS NULL) OR
             (cr.staff_id IS NULL      AND cr.item_type IS NULL AND cr.item_id IS NULL)
           )
         ORDER BY CASE
                    WHEN cr.staff_id IS NOT NULL AND cr.item_type IS NOT NULL THEN 0
                    WHEN cr.staff_id IS NULL     AND cr.item_type IS NOT NULL THEN 1
                    WHEN cr.staff_id IS NOT NULL AND cr.item_type IS NULL     THEN 2
                    ELSE 3
                  END,
                  cr.effective_from DESC
         LIMIT 1
      ) r ON TRUE
     WHERE t.item_type IS NOT NULL
       AND t.base_amount > 0
       AND r.percentage > 0
    ON CONFLICT (booking_task_id) DO NOTHING
    `,
    [bookingIds],
  );
  return { recorded: result.rowCount ?? 0 };
};
