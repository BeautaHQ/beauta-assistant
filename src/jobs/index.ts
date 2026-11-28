import type { FastifyInstance } from "fastify";
import fastifyCron from "fastify-cron";

import { BEAUTA_API_INTERNAL_KEY } from "../config";
import { completeFinishedBookings } from "./bookingCompletion";
import { sendEmailReminders } from "./emailReminder";
import { releasePendingBookings } from "./releasePendingBookings";
import { guardedJob } from "./runner";
import { sendSmsReminders } from "./smsReminder";
import { syncTwilioUsage } from "./twilioUsageSync";

/**
 * Every scheduled job Beauta runs, in this one process. Most were Lambdas in
 * private subnets that needed the NAT gateway to reach Twilio and Mailjet;
 * this task has a public IP, so they reach out directly and the NAT can go.
 *
 * A job whose credentials are missing is left out with a warning rather than
 * failing every tick. Times are Sydney time, staggered within the hour so the
 * heavier runs do not land on top of each other.
 */
type JobSpec = {
  name: string;
  cronTime: string;
  needs: string[];
  run: Parameters<typeof guardedJob>[1];
};

const JOBS: JobSpec[] = [
  { name: "release-pending-bookings", cronTime: "*/2 * * * *", needs: [], run: releasePendingBookings },
  { name: "booking-completion", cronTime: "0 * * * *", needs: [], run: (log) => completeFinishedBookings(log) },
  { name: "sms-reminder", cronTime: "5 * * * *", needs: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER"], run: sendSmsReminders },
  { name: "email-reminder", cronTime: "10 * * * *", needs: ["MAILJET_API_KEY", "MAILJET_SECRET_KEY"], run: sendEmailReminders },
  { name: "twilio-usage-sync", cronTime: "*/15 * * * *", needs: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"], run: syncTwilioUsage },
];

const JOB_TIMEZONE = "Australia/Sydney";

export const scheduledJobs = async (app: FastifyInstance) => {
  const enabled = JOBS.filter((job) => {
    const missing = job.needs.filter((name) => !process.env[name]);
    if (job.name === "release-pending-bookings" && !BEAUTA_API_INTERNAL_KEY) missing.push("BEAUTA_API_INTERNAL_KEY");
    if (missing.length > 0) {
      app.log.warn({ event: "job_disabled", job: job.name, missing }, `${job.name} disabled: ${missing.join(", ")} not set`);
      return false;
    }
    return true;
  });

  await app.register(fastifyCron, {
    jobs: enabled.map((job) => {
      const tick = guardedJob(job.name, job.run);
      return {
        name: job.name,
        cronTime: job.cronTime,
        timeZone: JOB_TIMEZONE,
        startWhenReady: true,
        onTick: (server: FastifyInstance) => {
          void tick(server.log);
        },
      };
    }),
  });

  app.log.info({ event: "jobs_scheduled", jobs: enabled.map((job) => job.name) }, "scheduled jobs registered");
};
