import { pg } from "../clients/pg";
import { sendMailjet } from "../clients/mailjet";
import { formatSalonDateTime } from "./runner";

/**
 * Appointment reminder by email, for bookings starting within 48 hours that
 * have not had one. Ported from the `email-reminder` Lambda unchanged: same
 * query, Mailjet template and variables, notification_log rows, and
 * `is_email_reminded` flipped only after the send.
 */
const TEMPLATE_ID = 8006760;

type EmailReminderRow = {
  id: number;
  customer_id: number | null;
  organization_id: number;
  first_name: string | null;
  email: string;
  start_time: Date;
  public_id: string;
  organization_name: string | null;
  organization_email: string | null;
  timezone: string | null;
  slug: string | null;
  address_note: string | null;
  organization_address: string | null;
  service_names: string | null;
  addon_names: string | null;
};

export const sendEmailReminders = async () => {
  const fromEmail = process.env.MAILJET_FROM_EMAIL || "booking@beauta.co";
  // The booking site's /booking root, where /:slug/manage/:publicId lives.
  const frontendUrl = (process.env.FRONTEND_URL || "https://booking.beauta.co/booking").replace(/\/$/, "");

  const maxTime = new Date(Date.now() + 48 * 60 * 60 * 1000);
  const { rows: bookings } = await pg.query<EmailReminderRow>(
    `
    SELECT
      b.id, b.customer_id, b.organization_id, b.first_name, b.email, b.start_time, b.public_id,
      o.name AS organization_name, o.email AS organization_email, o.timezone, o.slug, o.address_note,
      CONCAT_WS(', ', o.street, o.suburb, o.city, o.state, o.postal_code, o.country) AS organization_address,
      STRING_AGG(DISTINCT s.name, ', ') FILTER (WHERE s.name IS NOT NULL) AS service_names,
      STRING_AGG(DISTINCT a.name, ', ') FILTER (WHERE a.name IS NOT NULL) AS addon_names
    FROM booking b
    JOIN organization o ON o.id = b.organization_id
    LEFT JOIN booking_task bt ON bt.booking_id = b.id AND bt.deleted_at IS NULL
    LEFT JOIN service s ON s.id = bt.service_id
    LEFT JOIN add_ons a ON a.id = bt.addon_id
    WHERE b.start_time BETWEEN NOW() AND $1
      AND b.status = 'SCHEDULED'
      AND b.is_email_reminded = false
      AND b.email IS NOT NULL
      AND TRIM(b.email) <> ''
    GROUP BY
      b.id, b.public_id, b.customer_id, b.organization_id, b.first_name, b.email, b.start_time,
      o.name, o.email, o.slug, o.timezone, o.address_note,
      o.street, o.suburb, o.city, o.state, o.postal_code, o.country
    ORDER BY b.start_time ASC
    LIMIT 100
    `,
    [maxTime],
  );

  let sent = 0;
  let failed = 0;
  for (const booking of bookings) {
    try {
      const orgTz = booking.timezone || "UTC";
      const { date, time } = formatSalonDateTime(new Date(booking.start_time), orgTz);
      const orgName = booking.organization_name;
      const manage = `${frontendUrl}/${booking.slug}/manage/${booking.public_id}`;

      await sendMailjet([
        {
          From: { Email: fromEmail, Name: orgName || "Beauta" },
          ReplyTo: { Email: booking.organization_email || fromEmail, Name: orgName || "Beauta" },
          To: [{ Email: booking.email, Name: booking.first_name || "" }],
          TemplateID: TEMPLATE_ID,
          TemplateLanguage: true,
          Subject: `Appointment Reminder at ${orgName}`,
          Variables: {
            customerName: booking.first_name || "",
            organizationName: orgName,
            serviceName: booking.service_names || "",
            addonNames: booking.addon_names || "",
            date,
            time,
            timezone: orgTz,
            organizationAddress: booking.organization_address || "",
            organizationAddressNote: booking.address_note || "",
            manageBookingUrl: manage,
            rescheduleBookingUrl: `${manage}/reschedule`,
            cancelBookingUrl: `${manage}?action=cancel`,
          },
        },
      ]);

      await pg.query(
        `
        INSERT INTO notification_log (booking_id, customer_id, type, event_type, sent_at, status)
        VALUES ($1, $2, $3, $4, NOW(), $5)
        `,
        [booking.id, booking.customer_id, "EMAIL", "REMINDER", "SENT"],
      );
      await pg.query(`UPDATE booking SET is_email_reminded = true WHERE id = $1`, [booking.id]);
      sent++;
    } catch (err) {
      failed++;
      try {
        await pg.query(
          `
          INSERT INTO notification_log (booking_id, customer_id, type, event_type, status, error_message)
          VALUES ($1, $2, $3, $4, $5, $6)
          `,
          [booking.id, booking.customer_id, "EMAIL", "REMINDER", "FAILED", err instanceof Error ? err.message : "Unknown error"],
        );
      } catch {
        // The FAILED row is a courtesy; the job's own log has the error.
      }
    }
  }

  return { found: bookings.length, sent, failed };
};
