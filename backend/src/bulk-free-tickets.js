import { randomUUID } from "node:crypto";
import { EVENT_DATES } from "../../config/event-dates.js";
import { BULK_FREE_HEADERS, bulkFreeNotificationType } from "../../config/bulk-free-tickets.js";
import { bulkDuplicateKey, bulkFreeBookingSchema, normalizeBulkFreeRow } from "./bulk-free-csv.js";
import {
  freeTicketIssuerEmail,
  freeTicketSchema,
} from "./free-ticket-schema.js";
import { hash } from "./security.js";
import {
  AppError,
  audit,
  createComplimentaryBooking,
  fail,
  lockEvent,
  now,
  settings,
} from "./services.js";

export const missingBulkTables = (error) =>
  ["ER_NO_SUCH_TABLE", "ERR_SQLITE_ERROR"].includes(error?.code) &&
  /(?:no such table|doesn't exist).*bulk_free_|bulk_free_.*doesn't exist/i.test(
    error.message,
  );

const duplicateWarning =
  "A matching booking already exists. Review before issuing another ticket.";

async function hasMatchingBooking(db, data) {
  return Boolean(
    (
      await db.all(
        `SELECT id FROM bookings
     WHERE LOWER(name) = ? AND mobile = ? AND adults = ? AND kids = ?
       AND eventDate IN (${data.eventDate ? "?" : EVENT_DATES.map(() => "?").join(",")})
       AND status IN ('FREE','PAID','PENDING_PAYMENT','PENDING_CASH')
     LIMIT 1`,
        [...bulkDuplicateKey(data), ...(data.eventDate ? [data.eventDate] : EVENT_DATES)],
      )
    ).length,
  );
}

async function reviewRows(db, input, event) {
  const rows = input.map((row) => normalizeBulkFreeRow(row, event));
  const fingerprint = hash(
    JSON.stringify(
      rows.map(({ data }, index) =>
        input[index].longField || input[index].columnCount !== BULK_FREE_HEADERS.length
          ? input[index].fields
          : data,
      ),
    ),
  );
  const [existing] = await db.all(
    "SELECT id FROM bulk_free_imports WHERE fingerprint = ?",
    [fingerprint],
  );
  const seen = new Set();
  for (const row of rows) {
    if (row.error) continue;
    const key = JSON.stringify(bulkDuplicateKey(row.data));
    if (seen.has(key)) {
      row.error =
        "Duplicate row in this CSV. Only the first matching row can generate a ticket.";
      continue;
    }
    seen.add(key);
    if (await hasMatchingBooking(db, row.data)) row.warning = duplicateWarning;
  }
  const invalid = rows.filter((row) => row.error).length;
  const warnings = rows.filter((row) => row.warning).length;
  return {
    rows,
    fingerprint,
    existingImportId: existing?.id,
    review: hash(JSON.stringify([fingerprint, rows])),
    summary: {
      total: rows.length,
      valid: rows.length - invalid,
      invalid,
      warnings,
    },
  };
}

export async function previewBulkFreeTickets(db, input) {
  const { fingerprint: _fingerprint, ...preview } = await reviewRows(
    db,
    input,
    await settings(db),
  );
  return preview;
}

export function enqueueBulkFreeTickets(
  db,
  input,
  { fileName, review, allowDuplicates, issuerId },
) {
  return db.transaction(async (tx) => {
    // The same event lock orders concurrent imports and booking creation in either database.
    const event = await lockEvent(tx);
    const preview = await reviewRows(tx, input, event);
    if (preview.existingImportId)
      return { id: preview.existingImportId, reused: true };
    if (preview.review !== review)
      fail(
        409,
        "This preview changed. Review the CSV again before generating tickets.",
      );
    if (
      preview.summary.valid <= (allowDuplicates ? 0 : preview.summary.warnings)
    )
      fail(400, "There are no rows approved for ticket generation.");
    const id = randomUUID();
    await tx.run(
      "INSERT INTO bulk_free_imports (id,fingerprint,issuerId,fileName,totalRecords,createdAt) VALUES (?,?,?,?,?,?)",
      [id, preview.fingerprint, issuerId, fileName, preview.rows.length, now()],
    );
    for (const { rowNumber, data, error, warning } of preview.rows) {
      const status = error
        ? "INVALID"
        : warning && !allowDuplicates
          ? "SKIPPED"
          : "QUEUED";
      await tx.run(
        "INSERT INTO bulk_free_rows (importId,rowNumber,payload,status,errorDescription,allowDuplicate) VALUES (?,?,?,?,?,?)",
        [
          id,
          rowNumber,
          JSON.stringify(data),
          status,
          error ?? warning ?? null,
          Number(Boolean(warning && allowDuplicates)),
        ],
      );
    }
    await audit(tx, issuerId, "BULK_FREE_TICKETS_QUEUED", id);
    return { id, reused: false };
  });
}

export async function processBulkFreeTickets(db) {
  const candidates = await db.all(
    `SELECT r.importId,r.rowNumber,i.issuerId
     FROM bulk_free_rows r JOIN bulk_free_imports i ON i.id = r.importId
     WHERE r.status = 'QUEUED' ORDER BY i.createdAt,r.importId,r.rowNumber LIMIT 10`,
  );
  for (const { importId, rowNumber, issuerId } of candidates) {
    try {
      await db.transaction(async (tx) => {
        await lockEvent(tx);
        const [row] = await tx.all(
          "SELECT * FROM bulk_free_rows WHERE importId = ? AND rowNumber = ? FOR UPDATE",
          [importId, rowNumber],
        );
        if (row?.status !== "QUEUED") return;
        const [issuer] = await tx.all(
          "SELECT id FROM users WHERE id = ? AND active = 1 AND role = 'ADMIN' AND email = ?",
          [issuerId, freeTicketIssuerEmail],
        );
        if (!issuer)
          fail(
            403,
            "The import issuer no longer has permission to issue special invitations.",
          );
        const payload = JSON.parse(row.payload);
        // Previously queued rows carry the selected date and retain their original rules.
        const eitherDay = !Object.hasOwn(payload, "eventDate");
        const data = eitherDay
          ? bulkFreeBookingSchema.parse(payload)
          : freeTicketSchema.parse(payload);
        if (!row.allowDuplicate && (await hasMatchingBooking(tx, data)))
          fail(409, duplicateWarning);
        const booking = await createComplimentaryBooking(
          { transaction: (work) => work(tx) },
          eitherDay ? { ...data, eventDate: EVENT_DATES[0] } : data,
          `bulk-free:${importId}:${rowNumber}`,
          issuerId,
          { bulk: true, eitherDay },
        );
        await tx.run(
          "UPDATE bulk_free_rows SET bookingId = ?, status = 'GENERATED', errorDescription = NULL WHERE importId = ? AND rowNumber = ?",
          [booking.id, importId, rowNumber],
        );
      });
    } catch (error) {
      // A failed transaction rolls back the booking, QR and outbox together.
      if (error instanceof AppError) {
        await db.run(
          "UPDATE bulk_free_rows SET status = 'FAILED', errorDescription = ? WHERE importId = ? AND rowNumber = ? AND status = 'QUEUED'",
          [error.message, importId, rowNumber],
        );
      } else {
        await db.run(
          `UPDATE bulk_free_rows SET status = CASE WHEN generationAttempts >= 2 THEN 'FAILED' ELSE 'QUEUED' END,
             errorDescription = ?, generationAttempts = generationAttempts + 1
           WHERE importId = ? AND rowNumber = ? AND status = 'QUEUED'`,
          [
            "Could not generate this ticket. Review the row before starting another import.",
            importId,
            rowNumber,
          ],
        );
      }
    }
  }
}

export const bulkWhatsAppLabels = {
  QUEUED: "Queued",
  RETRY: "Queued for retry",
  SENDING: "Sending",
  SENT: "Accepted by AskEVA",
  DEMO_SENT: "Simulated",
  FAILED: "Failed",
  UNCERTAIN: "Delivery unconfirmed",
};

export async function bulkFreeImportHistory(db, page) {
  const pageSize = 25;
  const offset = (page - 1) * pageSize;
  const [imports, [total]] = await Promise.all([
    db.all(
      `SELECT i.id,i.fileName,i.totalRecords,i.createdAt,
       (SELECT COUNT(*) FROM bulk_free_rows r WHERE r.importId = i.id AND r.status = 'GENERATED') AS \`generated\`,
       (SELECT COUNT(*) FROM bulk_free_rows r WHERE r.importId = i.id AND r.status = 'FAILED') AS failed
       FROM bulk_free_imports i ORDER BY i.createdAt DESC,i.id DESC LIMIT ${pageSize} OFFSET ${offset}`,
    ),
    db.all("SELECT COUNT(*) AS n FROM bulk_free_imports"),
  ]);
  return {
    imports,
    page,
    pages: Math.max(1, Math.ceil(Number(total.n) / pageSize)),
  };
}

export async function bulkFreeImportResult(db, id) {
  const [record] = await db.all(
    "SELECT id,fileName,totalRecords,createdAt FROM bulk_free_imports WHERE id = ?",
    [id],
  );
  if (!record) fail(404, "Bulk import not found.");
  const rows = (
    await db.all(
      `SELECT r.rowNumber,r.payload,r.status,r.errorDescription,r.bookingId,b.reference,n.status AS whatsappStatus,n.lastError AS whatsappError
     FROM bulk_free_rows r LEFT JOIN bookings b ON b.id = r.bookingId
     LEFT JOIN notification_logs n ON n.bookingId = r.bookingId AND n.type = ?
     WHERE r.importId = ? ORDER BY r.rowNumber`,
      [bulkFreeNotificationType, id],
    )
  ).map(({ payload, ...row }) => ({
    ...row,
    ...JSON.parse(payload),
    whatsappLabel: bulkWhatsAppLabels[row.whatsappStatus] ?? "",
  }));
  const summary = {
    total: Number(record.totalRecords),
    pending: 0,
    generated: 0,
    failed: 0,
    skipped: 0,
    invalid: 0,
    queued: 0,
    sending: 0,
    accepted: 0,
    delivered: 0,
    whatsappFailed: 0,
    uncertain: 0,
    simulated: 0,
  };
  const ticketCounts = {
    QUEUED: "pending",
    GENERATED: "generated",
    FAILED: "failed",
    SKIPPED: "skipped",
    INVALID: "invalid",
  };
  const messageCounts = {
    QUEUED: "queued",
    RETRY: "queued",
    SENDING: "sending",
    SENT: "accepted",
    FAILED: "whatsappFailed",
    UNCERTAIN: "uncertain",
    DEMO_SENT: "simulated",
  };
  for (const row of rows) {
    summary[ticketCounts[row.status]]++;
    if (messageCounts[row.whatsappStatus])
      summary[messageCounts[row.whatsappStatus]]++;
  }
  return { ...record, rows, summary };
}

export function retryBulkFreeNotification(db, importId, rowNumber, issuerId) {
  return db.transaction(async (tx) => {
    const [row] = await tx.all(
      "SELECT bookingId FROM bulk_free_rows WHERE importId = ? AND rowNumber = ?",
      [importId, rowNumber],
    );
    if (!row?.bookingId) fail(404, "No generated ticket for this row.");
    const { changes } = await tx.run(
      "UPDATE notification_logs SET status = 'QUEUED', attempts = 0, nextAttemptAt = ?, lastError = NULL WHERE bookingId = ? AND type = ? AND status = 'FAILED' AND sentAt IS NULL",
      [now(), row.bookingId, bulkFreeNotificationType],
    );
    if (!changes) fail(409, "Only confirmed failed sends can be retried.");
    await audit(tx, issuerId, "BULK_FREE_NOTIFICATION_RETRY", row.bookingId);
    return { queued: true };
  });
}
