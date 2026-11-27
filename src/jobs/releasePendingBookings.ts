import type { FastifyInstance } from "fastify";
import fastifyCron from "fastify-cron";

import { releasePendingBookingHolds } from "../clients/beautaApi";
import { BEAUTA_API_INTERNAL_KEY } from "../config";

/**
 * A booking paid online, or with a deposit, is created PENDING: it holds the
 * slot while the customer is on Stripe Checkout, and beauta-api turns it
 * SCHEDULED when Stripe reports the payment. A customer who closed the tab
 * leaves the hold behind. Every two minutes this asks beauta-api to release
 * holds older than ten minutes; the API expires the Stripe session first, so
 * a customer still on the payment page cannot pay for a slot they have lost.
 *
 * The write goes through beauta-api, not straight to the database: it owns
 * the Stripe keys, the gift-card refund and the booking event that go with a
 * cancel. This process only keeps time.
 */
export const PENDING_HOLD_MINUTES = 10;

export const pendingBookingReleaseJob = async (app: FastifyInstance) => {
  if (!BEAUTA_API_INTERNAL_KEY) {
    app.log.warn(
      { event: "pending_booking_release_disabled" },
      "BEAUTA_API_INTERNAL_KEY is not set; unpaid booking holds will not be released from here",
    );
    return;
  }

  await app.register(fastifyCron, {
    jobs: [
      {
        name: "release-pending-bookings",
        cronTime: "*/2 * * * *",
        start: true,
        onTick: async (server) => {
          try {
            const result = await releasePendingBookingHolds(PENDING_HOLD_MINUTES);
            if (result.found > 0) {
              server.log.info({ event: "pending_booking_holds_released", ...result }, "released unpaid booking holds");
            }
          } catch (error) {
            server.log.error(
              {
                event: "pending_booking_release_failed",
                errorMessage: error instanceof Error ? error.message : String(error),
              },
              "pending booking release failed",
            );
          }
        },
      },
    ],
  });
};
