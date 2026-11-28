'use strict';

/**
 * The "your export is ready" email.
 *
 * The link points at a page in the org app, not at the file. A presigned S3 URL
 * is a bearer token: anyone holding the email could pull a spreadsheet of
 * customer names, phone numbers and booking history without signing in, and
 * emails get forwarded, synced to old phones and kept for years. So the mail
 * carries only the job id — the app mints a short-lived URL after checking the
 * session. It also means the link never goes stale.
 */

/**
 * Every value below is interpolated into HTML. Organisation names come from the
 * database and a salon called "Nails & Co <Central>" would otherwise break the
 * markup, so nothing reaches the template unescaped.
 */
const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Only http(s) links are rendered, so a bad env var cannot inject a scheme. */
const safeUrl = (value) =>
  typeof value === 'string' && /^https?:\/\//i.test(value) ? value : '';

const formatCount = (count) => {
  const n = Number(count);
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '0';
};

/** "19 August 2026 at 2:00 pm" in the salon's own timezone. */
function formatGeneratedAt(date, timezone) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: timezone || 'UTC',
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(date);
  }
}

/** "2026-08-01" -> "1 August 2026". Plain dates, so no timezone applies. */
function formatIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const [year, month, day] = value.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

/**
 * Spells out which dates the file covers. Worth saying plainly: a spreadsheet
 * of the wrong month looks exactly like one of the right month.
 */
function describeRange(range) {
  const from = formatIsoDate(range?.startDate);
  const to = formatIsoDate(range?.endDate);

  if (from && to) return `Covering ${from} to ${to}.`;
  if (from) return `Covering ${from} onwards.`;
  if (to) return `Covering everything up to ${to}.`;
  return '';
}

const COLORS = {
  page: '#f4f5f7',
  card: '#ffffff',
  border: '#e5e7eb',
  heading: '#111827',
  body: '#374151',
  muted: '#6b7280',
  brand: '#4f46e5',
};

const FONT =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/**
 * Built with tables and inline styles on purpose — Outlook renders neither
 * flexbox nor a <style> block reliably.
 */
function renderHtml({
  sheetName,
  greetingName,
  countText,
  fileName,
  generatedText,
  rangeText,
  downloadUrl,
  exportsUrl,
}) {
  const button = downloadUrl
    ? `
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px;">
                <tr>
                  <td align="center" bgcolor="${COLORS.brand}" style="border-radius:8px;">
                    <a href="${downloadUrl}" style="display:inline-block;padding:14px 34px;font-family:${FONT};font-size:15px;font-weight:600;line-height:1;color:#ffffff;text-decoration:none;border-radius:8px;">Download your file</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 24px;font-family:${FONT};font-size:13px;line-height:20px;color:${COLORS.muted};">
                You'll be asked to sign in first, so this link is safe to keep.
              </p>`
    : '';

  const fallback = exportsUrl
    ? `
              <p style="margin:0;font-family:${FONT};font-size:13px;line-height:20px;color:${COLORS.muted};">
                You can also find this file any time on your
                <a href="${exportsUrl}" style="color:${COLORS.brand};">Exports page</a>.
              </p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your ${sheetName} export is ready</title>
</head>
<body style="margin:0;padding:0;background-color:${COLORS.page};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${countText} records, ready to download.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${COLORS.page};">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:${COLORS.card};border:1px solid ${COLORS.border};border-radius:12px;">
          <tr>
            <td style="padding:32px 32px 8px;">
              <p style="margin:0 0 24px;font-family:${FONT};font-size:14px;font-weight:600;letter-spacing:0.4px;color:${COLORS.brand};text-transform:uppercase;">Beauta</p>
              <h1 style="margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:600;color:${COLORS.heading};">
                Your ${sheetName} export is ready
              </h1>
              <p style="margin:0 0 24px;font-family:${FONT};font-size:15px;line-height:24px;color:${COLORS.body};">
                Hi ${greetingName}, we've finished preparing your ${sheetName} export.
                It contains <strong>${countText}</strong> records and was generated on ${generatedText}.
              </p>
${rangeText ? `              <p style="margin:-8px 0 24px;font-family:${FONT};font-size:15px;line-height:24px;color:${COLORS.body};">${rangeText}</p>` : ''}
${button}
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${COLORS.border};">
                <tr>
                  <td style="padding:20px 0 0;">
                    <p style="margin:0 0 4px;font-family:${FONT};font-size:12px;font-weight:600;letter-spacing:0.4px;color:${COLORS.muted};text-transform:uppercase;">File</p>
                    <p style="margin:0 0 20px;font-family:${FONT};font-size:13px;line-height:20px;color:${COLORS.body};word-break:break-all;">${fileName}</p>
${fallback}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 32px 32px;">
              <p style="margin:0;font-family:${FONT};font-size:12px;line-height:18px;color:${COLORS.muted};">
                This export holds your customers' personal details. Please store and share it carefully.
              </p>
            </td>
          </tr>
        </table>
        <p style="margin:20px 0 0;font-family:${FONT};font-size:12px;line-height:18px;color:${COLORS.muted};">
          You're receiving this because an export was requested for your salon.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function renderText({
  sheetName,
  greetingName,
  countText,
  fileName,
  generatedText,
  rangeText,
  downloadUrl,
  exportsUrl,
}) {
  const lines = [
    `Hi ${greetingName},`,
    '',
    `Your ${sheetName} export is ready. It contains ${countText} records and was generated on ${generatedText}.`,
    ...(rangeText ? [rangeText] : []),
    '',
  ];

  if (downloadUrl) {
    lines.push(
      'Download your file:',
      downloadUrl,
      "You'll be asked to sign in first, so this link is safe to keep.",
      '',
    );
  }

  lines.push(`File: ${fileName}`, '');

  if (exportsUrl) {
    lines.push(`You can also find this file any time on your Exports page:`, exportsUrl, '');
  }

  lines.push(
    "This export holds your customers' personal details. Please store and share it carefully.",
    '',
    'Beauta',
  );

  return lines.join('\n');
}

/**
 * Returns `{ subject, textPart, htmlPart }` for a finished export.
 *
 * `sheetName` is the human name of the sheet ("Bookings", "Staff Daily Hours") —
 * not `label`, which is a filename slug and reads like a bug in a sentence.
 */
function renderExportEmail({
  sheetName,
  organizationName,
  count,
  fileName,
  downloadUrl,
  exportsUrl,
  generatedAt = new Date(),
  timezone,
  range,
}) {
  const fields = {
    sheetName: escapeHtml(sheetName || 'data'),
    greetingName: escapeHtml(organizationName || 'there'),
    countText: escapeHtml(formatCount(count)),
    fileName: escapeHtml(fileName || '—'),
    generatedText: escapeHtml(formatGeneratedAt(generatedAt, timezone)),
    rangeText: escapeHtml(describeRange(range)),
    downloadUrl: escapeHtml(safeUrl(downloadUrl)),
    exportsUrl: escapeHtml(safeUrl(exportsUrl)),
  };

  // The text part must not carry HTML entities, so it gets the raw values.
  const plainFields = {
    sheetName: sheetName || 'data',
    greetingName: organizationName || 'there',
    countText: formatCount(count),
    fileName: fileName || '-',
    generatedText: formatGeneratedAt(generatedAt, timezone),
    rangeText: describeRange(range),
    downloadUrl: safeUrl(downloadUrl),
    exportsUrl: safeUrl(exportsUrl),
  };

  return {
    subject: `Your ${plainFields.sheetName} export is ready (${plainFields.countText} records)`,
    htmlPart: renderHtml(fields),
    textPart: renderText(plainFields),
  };
}

module.exports = {
  renderExportEmail,
  describeRange,
  formatIsoDate,
  escapeHtml,
  safeUrl,
  formatCount,
  formatGeneratedAt,
};
