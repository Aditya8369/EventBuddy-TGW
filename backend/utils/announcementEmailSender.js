const emailService = require("./emailService");
const { escapeHtml, escapeHtmlWithBreaks } = require("./emailSanitizer");

const DEFAULT_ANNOUNCEMENT_EMAIL_CONCURRENCY = 5;
const MIN_ANNOUNCEMENT_EMAIL_CONCURRENCY = 1;
const MAX_ANNOUNCEMENT_EMAIL_CONCURRENCY = 50;
const MAX_LAST_ERROR_LENGTH = 500;
const MAX_ERROR_SUMMARY_LENGTH = 2000;

/**
 * Resolve a safe, bounded concurrency limit for announcement email delivery.
 * Missing/invalid values fall back to the default (5). Numeric values are
 * clamped to the supported 1..50 range.
 */
function resolveAnnouncementEmailConcurrency(rawValue) {
  const candidate =
    rawValue === undefined ? process.env.ANNOUNCEMENT_EMAIL_CONCURRENCY : rawValue;

  if (candidate === undefined || candidate === null || candidate === "") {
    return DEFAULT_ANNOUNCEMENT_EMAIL_CONCURRENCY;
  }

  const parsed =
    typeof candidate === "number"
      ? Number.parseInt(String(candidate), 10)
      : Number.parseInt(String(candidate).trim(), 10);

  if (!Number.isFinite(parsed)) {
    return DEFAULT_ANNOUNCEMENT_EMAIL_CONCURRENCY;
  }

  return Math.min(
    MAX_ANNOUNCEMENT_EMAIL_CONCURRENCY,
    Math.max(MIN_ANNOUNCEMENT_EMAIL_CONCURRENCY, parsed)
  );
}

/**
 * Run `worker` for each item with at most `limit` concurrent invocations.
 * A rejected worker call is captured in the returned settled results and never
 * prevents remaining items from being processed.
 */
async function runWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];

  const safeLimit = resolveAnnouncementEmailConcurrency(limit);
  const results = new Array(list.length);
  let nextIndex = 0;

  const runWorkerLoop = async () => {
    while (nextIndex < list.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;

      try {
        const value = await worker(list[currentIndex], currentIndex);
        results[currentIndex] = { status: "fulfilled", value };
      } catch (reason) {
        results[currentIndex] = { status: "rejected", reason };
      }
    }
  };

  const workerCount = Math.min(safeLimit, list.length);
  await Promise.all(
    Array.from({ length: workerCount }, () => runWorkerLoop())
  );

  return results;
}

function normalizeAnnouncementRecipients(recipients) {
  const seen = new Set();
  const normalized = [];

  for (const entry of Array.isArray(recipients) ? recipients : []) {
    if (!entry) continue;

    const rawEmail = typeof entry === "string" ? entry : entry.email;
    if (!rawEmail || typeof rawEmail !== "string") continue;

    const email = rawEmail.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);

    const rawName =
      typeof entry === "object" && entry.name !== null && entry.name !== undefined
        ? String(entry.name).trim()
        : "";

    normalized.push({
      email,
      name: rawName || "Participant",
      status: "queued",
      lastError: "",
      sentAt: null,
    });
  }

  return normalized;
}

/**
 * Produce a bounded, single-line, secret-free error message suitable for
 * persistence and API exposure.
 */
function sanitizeDeliveryError(error) {
  let rawMessage = "";

  if (error instanceof Error) {
    rawMessage = error.message || error.name || "";
  } else if (typeof error === "string") {
    rawMessage = error;
  } else if (error && typeof error === "object") {
    if (typeof error.message === "string") rawMessage = error.message;
    else if (error.error && typeof error.error.message === "string") {
      rawMessage = error.error.message;
    }
  }

  if (!rawMessage || typeof rawMessage !== "string") {
    return "Email delivery failed";
  }

  let sanitized = rawMessage
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s+/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  if (!sanitized) return "Email delivery failed";

  sanitized = sanitized
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|authorization)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1=[REDACTED]"
    )
    .replace(
      /([?&](?:api[_-]?key|key|token|access[_-]?token|secret|password)=)[^&\s]+/gi,
      "$1[REDACTED]"
    )
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");

  if (sanitized.length > MAX_LAST_ERROR_LENGTH) {
    sanitized = sanitized.slice(0, MAX_LAST_ERROR_LENGTH);
  }

  return sanitized || "Email delivery failed";
}

function snapshotDelivery(delivery) {
  return {
    status: delivery.status,
    concurrencyLimit: delivery.concurrencyLimit,
    totalRecipients: delivery.totalRecipients,
    queuedCount: delivery.queuedCount,
    sentCount: delivery.sentCount,
    failedCount: delivery.failedCount,
    startedAt: delivery.startedAt ? new Date(delivery.startedAt) : null,
    completedAt: delivery.completedAt ? new Date(delivery.completedAt) : null,
    errorSummary: delivery.errorSummary || "",
    recipients: delivery.recipients.map((recipient) => ({
      email: recipient.email,
      name: recipient.name,
      status: recipient.status,
      lastError: recipient.lastError || "",
      sentAt: recipient.sentAt ? new Date(recipient.sentAt) : null,
    })),
  };
}

function buildErrorSummary(delivery) {
  if (delivery.failedCount === 0) return "";

  const firstFailed = delivery.recipients.find(
    (recipient) => recipient.status === "failed"
  );
  const firstError = firstFailed?.lastError || "Unknown email delivery error";
  const prefix =
    delivery.sentCount === 0
      ? `All ${delivery.totalRecipients} email deliveries failed.`
      : `${delivery.failedCount} of ${delivery.totalRecipients} email deliveries failed.`;

  return `${prefix} First error: ${firstError}`.slice(
    0,
    MAX_ERROR_SUMMARY_LENGTH
  );
}

/**
 * Queue an immediate announcement email broadcast with bounded concurrency and
 * persisted per-recipient delivery state.
 *
 * Returns the initial delivery snapshot. Provider calls run in the background
 * after the initial queued state has been persisted.
 */
async function queueAnnouncementEmailDelivery({
  announcement,
  event,
  recipients,
  title,
  body,
  concurrency,
  sendMail,
  persist,
  escapeHtml: escapeHtmlFn = escapeHtml,
  escapeHtmlWithBreaks: escapeHtmlWithBreaksFn = escapeHtmlWithBreaks,
} = {}) {
  if (!announcement || typeof announcement !== "object") {
    throw new Error("An announcement document is required.");
  }

  const concurrencyLimit = resolveAnnouncementEmailConcurrency(concurrency);
  const normalizedRecipients = normalizeAnnouncementRecipients(recipients);
  const now = new Date();

  const delivery = {
    status: "queued",
    concurrencyLimit,
    totalRecipients: normalizedRecipients.length,
    queuedCount: normalizedRecipients.length,
    sentCount: 0,
    failedCount: 0,
    startedAt: null,
    completedAt: null,
    errorSummary: "",
    recipients: normalizedRecipients.map((recipient) => ({ ...recipient })),
  };

  const persistDelivery =
    typeof persist === "function"
      ? persist
      : async (state) => {
          announcement.emailDelivery = state;
          if (typeof announcement.save === "function") {
            await announcement.save();
          }
        };

  const sendMailFn =
    typeof sendMail === "function"
      ? sendMail
      : (mailOptions) => emailService.sendMailHelper(mailOptions);

  const writeDelivery = async (state) => {
    const snapshot = snapshotDelivery(state);
    announcement.emailDelivery = snapshot;
    await persistDelivery(snapshot);
    return snapshot;
  };

  const eventTitle =
    event && event.title !== undefined && event.title !== null
      ? String(event.title)
      : "";
  const safeTitle = title === undefined || title === null ? "" : String(title);
  const safeBody = body === undefined || body === null ? "" : String(body);

  // Zero recipients completes immediately with no background work.
  if (delivery.totalRecipients === 0) {
    delivery.status = "completed";
    delivery.completedAt = now;
    return writeDelivery(delivery);
  }

  const queuedSnapshot = snapshotDelivery(delivery);
  await writeDelivery(delivery);

  let persistChain = Promise.resolve();
  const queuePersist = (state) => {
    const snapshot = snapshotDelivery(state);
    announcement.emailDelivery = snapshot;
    persistChain = persistChain.then(async () => {
      try {
        await persistDelivery(snapshot);
      } catch (persistError) {
        console.error(
          "[Announcements] Failed to persist announcement email delivery:",
          sanitizeDeliveryError(persistError)
        );
      }
    });
    return persistChain;
  };

  const runDelivery = async () => {
    try {
      delivery.status = "sending";
      delivery.startedAt = new Date();
      queuePersist(delivery);

      const safeEventTitle = escapeHtmlFn(eventTitle);
      const safeBodyHtml = escapeHtmlWithBreaksFn(safeBody);
      const subject = `[${eventTitle}] ${safeTitle}`;

      await runWithConcurrency(
        delivery.recipients,
        delivery.concurrencyLimit,
        async (recipient, index) => {
          try {
            await sendMailFn({
              to: recipient.email,
              subject,
              text: `Hello ${recipient.name},\n\n${safeBody}\n\n— ${eventTitle} Organizer Team`,
              html: `<p>Hello <strong>${escapeHtmlFn(
                recipient.name
              )}</strong>,</p><p>${safeBodyHtml}</p><p>— <em>${safeEventTitle} Organizer Team</em></p>`,
            });
            recipient.status = "sent";
            recipient.lastError = "";
            recipient.sentAt = new Date();
            delivery.sentCount += 1;
          } catch (deliveryError) {
            recipient.status = "failed";
            recipient.sentAt = null;
            recipient.lastError = sanitizeDeliveryError(deliveryError);
            delivery.failedCount += 1;
            console.error(
              `[Announcements] Email delivery failed for announcement ${
                announcement._id ? String(announcement._id) : "(new)"
              } (recipient #${index + 1}).`
            );
          } finally {
            delivery.queuedCount = Math.max(
              0,
              delivery.totalRecipients -
                delivery.sentCount -
                delivery.failedCount
            );
            queuePersist(delivery);
          }
        }
      );

      await persistChain;

      delivery.queuedCount = Math.max(
        0,
        delivery.totalRecipients - delivery.sentCount - delivery.failedCount
      );
      if (delivery.failedCount === 0) {
        delivery.status = "completed";
      } else if (delivery.sentCount > 0) {
        delivery.status = "partial_failure";
      } else {
        delivery.status = "failed";
      }
      delivery.completedAt = new Date();
      delivery.errorSummary = buildErrorSummary(delivery);

      await queuePersist(delivery);
      await persistChain;
    } catch (backgroundError) {
      console.error(
        "[Announcements] Announcement email delivery worker error:",
        sanitizeDeliveryError(backgroundError)
      );
      try {
        delivery.queuedCount = Math.max(
          0,
          delivery.totalRecipients - delivery.sentCount - delivery.failedCount
        );
        if (delivery.status !== "completed" && delivery.status !== "partial_failure") {
          delivery.status = "failed";
        }
        if (!delivery.completedAt) delivery.completedAt = new Date();
        if (!delivery.errorSummary) {
          delivery.errorSummary = sanitizeDeliveryError(backgroundError);
        }
        await queuePersist(delivery);
        await persistChain;
      } catch (persistError) {
        console.error(
          "[Announcements] Failed to persist failed announcement delivery:",
          sanitizeDeliveryError(persistError)
        );
      }
    }
  };

  const scheduleBackground = (fn) => {
    if (typeof setImmediate === "function") {
      setImmediate(fn);
    } else {
      setTimeout(fn, 0);
    }
  };

  scheduleBackground(() => {
    runDelivery().catch((backgroundError) => {
      console.error(
        "[Announcements] Unhandled announcement email delivery error:",
        sanitizeDeliveryError(backgroundError)
      );
    });
  });

  return queuedSnapshot;
}

module.exports = {
  DEFAULT_ANNOUNCEMENT_EMAIL_CONCURRENCY,
  MIN_ANNOUNCEMENT_EMAIL_CONCURRENCY,
  MAX_ANNOUNCEMENT_EMAIL_CONCURRENCY,
  MAX_LAST_ERROR_LENGTH,
  resolveAnnouncementEmailConcurrency,
  runWithConcurrency,
  normalizeAnnouncementRecipients,
  sanitizeDeliveryError,
  queueAnnouncementEmailDelivery,
};
