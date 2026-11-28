import type { FastifyBaseLogger } from "fastify";

/**
 * Wraps a job so a slow run is never overlapped by the next tick (Lambda gave
 * every invocation its own sandbox; one long-lived process does not), and so
 * a failure is logged instead of escaping into the cron library.
 */
export const guardedJob = (
  name: string,
  run: (log: FastifyBaseLogger) => Promise<Record<string, unknown> | void>,
) => {
  let running = false;
  return async (log: FastifyBaseLogger) => {
    if (running) {
      log.warn({ event: "job_skipped_still_running", job: name }, `${name} is still running; skipped this tick`);
      return;
    }
    running = true;
    const started = Date.now();
    try {
      const result = await run(log);
      log.info({ event: "job_finished", job: name, ms: Date.now() - started, ...(result ?? {}) }, `${name} finished`);
    } catch (error) {
      log.error(
        {
          event: "job_failed",
          job: name,
          ms: Date.now() - started,
          errorMessage: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        `${name} failed`,
      );
    } finally {
      running = false;
    }
  };
};

/** "Monday, 05 Jan 2026" and "2:30 PM" in the salon's timezone, as the Lambdas' dayjs formats printed them. */
export const formatSalonDateTime = (value: Date, timeZone: string) => {
  const format = (zone: string) =>
    Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        weekday: "long",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      })
        .formatToParts(value)
        .map((part) => [part.type, part.value]),
    ) as Record<string, string>;

  let parts: Record<string, string>;
  try {
    parts = format(timeZone || "UTC");
  } catch {
    parts = format("UTC");
  }
  return {
    date: `${parts.weekday}, ${parts.day} ${parts.month} ${parts.year}`,
    time: `${parts.hour}:${parts.minute} ${(parts.dayPeriod ?? "").toUpperCase()}`,
  };
};
