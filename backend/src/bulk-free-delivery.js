import { bulkFreeNotificationType as type } from "../../config/bulk-free-tickets.js";
import { config, whatsappDemo } from "./config.js";
import { qrToken } from "./security.js";
import { getBooking, lockEvent, now } from "./services.js";

export const bulkDeliveryAvailable = () =>
  whatsappDemo || !process.env.ASKEVA_ADAPTER_MODULE;
const uncertainMessage =
  "AskEVA acceptance could not be confirmed. Check AskEVA Reports before contacting the recipient.";
const after = (milliseconds) =>
  new Date(Date.now() + milliseconds).toISOString();
const maxAttempts = 5;

async function claimBulkSend(db) {
  return db.transaction(async (tx) => {
    // Serialize the claim and enforce pacing across all app processes.
    await lockEvent(tx);
    const timestamp = now();
    await tx.run(
      "UPDATE notification_logs SET status = 'UNCERTAIN', lastError = ? WHERE type = ? AND status = 'SENDING' AND nextAttemptAt <= ?",
      [uncertainMessage, type, timestamp],
    );
    const [inFlight] = await tx.all(
      "SELECT id FROM notification_logs WHERE type = ? AND status = 'SENDING' LIMIT 1",
      [type],
    );
    if (inFlight) return;
    const [recent] = await tx.all(
      "SELECT bookingId FROM bulk_free_rows WHERE lastSendStartedAt > ? LIMIT 1",
      [after(-1000)],
    );
    if (recent) return;
    const [job] = await tx.all(
      `SELECT n.id,n.bookingId,n.attempts FROM notification_logs n
       JOIN bulk_free_rows r ON r.bookingId = n.bookingId
       WHERE n.type = ? AND n.status IN ('QUEUED','RETRY') AND n.sentAt IS NULL
         AND n.nextAttemptAt <= ? AND n.attempts < ${maxAttempts}
       ORDER BY n.nextAttemptAt,n.id LIMIT 1 FOR UPDATE`,
      [type, timestamp],
    );
    if (!job) return;
    const attempt = Number(job.attempts) + 1;
    await tx.run(
      "UPDATE notification_logs SET status = 'SENDING', attempts = ?, nextAttemptAt = ?, lastError = NULL WHERE id = ?",
      [attempt, after(120000), job.id],
    );
    await tx.run(
      "UPDATE bulk_free_rows SET lastSendStartedAt = ? WHERE bookingId = ?",
      [timestamp, job.bookingId],
    );
    return { ...job, attempt };
  });
}

function failureDecision(error, attempt) {
  if (error?.bulkSendOutcome === "THROTTLED" && attempt < maxAttempts)
    return [
      "RETRY",
      after(60000 * 2 ** (attempt - 1)),
      "AskEVA rate limit reached. A retry is scheduled.",
    ];
  if (["REJECTED", "THROTTLED", "NOT_SENT"].includes(error?.bulkSendOutcome))
    return [
      "FAILED",
      now(),
      "The message was not accepted. Check WhatsApp configuration before retrying.",
    ];
  return ["UNCERTAIN", now(), uncertainMessage];
}

export async function dispatchBulkFreeNotification(db, getProvider) {
  const [due] = await db.all(
    "SELECT id FROM notification_logs WHERE type = ? AND status IN ('QUEUED','RETRY','SENDING') AND nextAttemptAt <= ? LIMIT 1",
    [type, now()],
  );
  if (!due) return;
  const job = await claimBulkSend(db);
  if (!job) return;
  let receipt;
  let status = whatsappDemo && !getProvider ? "DEMO_SENT" : "SENT";
  let nextAttemptAt = now();
  let lastError = null;
  let sending = false;
  try {
    const booking = await getBooking(db, job.bookingId);
    if (
      booking.method !== "FREE" ||
      booking.status !== "FREE" ||
      booking.entryMode !== "GROUP"
    )
      throw Error("Booking is not eligible.");
    if (status === "SENT") {
      if (!bulkDeliveryAvailable())
        throw Error("The built-in provider is required.");
      const provider = await getProvider();
      const ticketLink = `${config.origin}/ticket/${booking.id}#${qrToken(booking)}`;
      if (
        typeof provider.sendBulkFreeTicket !== "function" ||
        new URL(ticketLink).protocol !== "https:"
      )
        throw Error("The built-in provider and HTTPS origin are required.");
      sending = true;
      receipt = await provider.sendBulkFreeTicket({ ...booking, ticketLink });
      if (!receipt?.messageId) throw Error("Provider acceptance is missing.");
    }
  } catch (error) {
    [status, nextAttemptAt, lastError] = failureDecision(
      sending ? error : { bulkSendOutcome: "NOT_SENT" },
      job.attempt,
    );
  }
  const accepted = status === "SENT" || status === "DEMO_SENT";
  const providerId = /^[a-zA-Z0-9._+/=-]{1,160}$/.test(receipt?.messageId ?? "")
    ? receipt.messageId
    : null;
  await db.transaction(async (tx) => {
    const { changes } = await tx.run(
      "UPDATE notification_logs SET status = ?, nextAttemptAt = ?, lastError = ?, sentAt = ? WHERE id = ? AND status = 'SENDING' AND attempts = ?",
      [
        status,
        nextAttemptAt,
        lastError,
        accepted ? now() : null,
        job.id,
        job.attempt,
      ],
    );
    if (changes && accepted && providerId)
      await tx.run(
        "UPDATE bulk_free_rows SET providerMessageId = ? WHERE bookingId = ?",
        [providerId, job.bookingId],
      );
  });
}
