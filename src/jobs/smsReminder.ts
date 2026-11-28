import type { FastifyBaseLogger } from "fastify";
import twilio from "twilio";

import { pg } from "../clients/pg";
import { formatSalonDateTime } from "./runner";

/**
 * Appointment reminder by SMS, for bookings starting within 48 hours that
 * have not been reminded yet. Ported from the `reminder` Lambda unchanged:
 * same query, same message, same sms_usage / notification_log rows, and
 * `is_reminded` flipped only after the send, so a crash mid-run can at worst
 * leave a booking for the next run rather than text it twice.
 */
const smsClient = () => {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) throw new Error("TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are not set");
  return twilio(sid, token);
};

type ReminderRow = {
  id: number;
  customer_id: number | null;
  organization_id: number;
  first_name: string;
  phone: string | null;
  start_time: Date;
  timezone: string | null;
  organization_name: string | null;
};

export const sendSmsReminders = async (log: FastifyBaseLogger) => {
  const fromPhone = process.env.TWILIO_PHONE_NUMBER;
  if (!fromPhone) throw new Error("TWILIO_PHONE_NUMBER is not set");
  const client = smsClient();

  const maxTime = new Date(Date.now() + 48 * 60 * 60 * 1000);
  const { rows: bookings } = await pg.query<ReminderRow>(
    `
    SELECT b.*, o.timezone, o.name as organization_name
    FROM booking b
    JOIN organization o ON b.organization_id = o.id
    WHERE b.start_time BETWEEN NOW() AND $1
      AND b.status = 'SCHEDULED'
      AND b.is_reminded = false
      AND b.reminder_enabled = true
    ORDER BY b.start_time ASC
    LIMIT 100
    `,
    [maxTime],
  );

  let sent = 0;
  let failed = 0;
  for (const booking of bookings) {
    if (!booking.phone) continue;
    try {
      const { date, time } = formatSalonDateTime(new Date(booking.start_time), booking.timezone || "UTC");
      const message = `Hi ${booking.first_name}, this is a reminder for your appointment at ${booking.organization_name} on ${date} at ${time}. See you soon!`;

      const msg = await client.messages.create({ body: message, from: fromPhone, to: booking.phone });

      await pg.query(
        `
        INSERT INTO sms_usage (sid, organization_id, booking_id, phone_number, status, segments, cost)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
        [msg.sid, booking.organization_id, booking.id, booking.phone, "SENT", 1, 0],
      );
      await pg.query(
        `
        INSERT INTO notification_log (booking_id, customer_id, type, event_type, sent_at, status, error_message, booking_event_id)
        VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7)
        `,
        [booking.id, booking.customer_id, "SMS", "REMINDER", "SENT", null, null],
      );
      await pg.query(`UPDATE booking SET is_reminded = true WHERE id = $1`, [booking.id]);
      sent++;
    } catch (err) {
      failed++;
      log.error(
        {
          event: "sms_reminder_failed",
          bookingId: booking.id,
          organizationId: booking.organization_id,
          twilioCode: (err as { code?: unknown }).code,
          errorMessage: err instanceof Error ? err.message : String(err),
        },
        "sms reminder failed",
      );
      try {
        await pg.query(
          `
          INSERT INTO notification_log (booking_id, customer_id, type, event_type, status, error_message, booking_event_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          `,
          [booking.id, booking.customer_id, "SMS", "REMINDER", "FAILED", err instanceof Error ? err.message : "Unknown error", null],
        );
      } catch {
        // The FAILED row is a courtesy; the job's own log has the error.
      }
    }
  }

  return { found: bookings.length, sent, failed };
};
