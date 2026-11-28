import { releasePendingBookingHolds } from "../clients/beautaApi";

/**
 * A booking paid online, or with a deposit, is created PENDING: it holds the
 * slot while the customer is on Stripe Checkout, and beauta-api turns it
 * SCHEDULED when Stripe reports the payment. A customer who closed the tab
 * leaves the hold behind. This asks beauta-api to release holds older than ten
 * minutes; the API expires the Stripe session first, so a customer still on
 * the payment page cannot pay for a slot they have lost.
 *
 * The write goes through beauta-api, not straight to the database: it owns
 * the Stripe keys, the gift-card refund and the booking event that go with a
 * cancel. This process only keeps time.
 */
export const PENDING_HOLD_MINUTES = 10;

export const releasePendingBookings = async () => {
  const result = await releasePendingBookingHolds(PENDING_HOLD_MINUTES);
  return { ...result };
};
