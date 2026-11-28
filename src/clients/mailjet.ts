/**
 * Mailjet's v3.1 send endpoint, called with fetch. The Lambdas used the
 * node-mailjet SDK, which is a thin wrapper over this same request; doing it
 * directly saves a dependency. Throws on any failure, as the SDK did, so the
 * callers' error paths (notification_log FAILED rows) behave the same.
 */
const MAILJET_SEND_URL = "https://api.mailjet.com/v3.1/send";

export const isMailjetConfigured = () =>
  Boolean(process.env.MAILJET_API_KEY && process.env.MAILJET_SECRET_KEY);

export const sendMailjet = async (messages: Record<string, unknown>[]) => {
  const key = process.env.MAILJET_API_KEY;
  const secret = process.env.MAILJET_SECRET_KEY;
  if (!key || !secret) {
    throw new Error("Mailjet is not configured (MAILJET_API_KEY / MAILJET_SECRET_KEY)");
  }

  const response = await fetch(MAILJET_SEND_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ Messages: messages }),
    signal: AbortSignal.timeout(15_000),
  });

  const body = (await response.json().catch(() => null)) as {
    Messages?: { Status?: string; Errors?: unknown }[];
  } | null;

  if (!response.ok) {
    throw new Error(
      `Mailjet ${response.status}: ${JSON.stringify(body?.Messages?.[0]?.Errors ?? body)}`,
    );
  }
  const failed = body?.Messages?.find((message) => message.Status !== "success");
  if (failed) {
    throw new Error(`Mailjet refused the message: ${JSON.stringify(failed.Errors)}`);
  }
};
