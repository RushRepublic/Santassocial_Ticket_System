import { BULK_FREE_HEADERS } from "../../config/bulk-free-tickets.js";
import { EVENT_DATES } from "../../config/event-dates.js";
import { freeTicketSchema } from "./free-ticket-schema.js";
import { assertBookableDate, fail } from "./services.js";

function limit(name, fallback, min, max) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

export const bulkFreeLimits = {
  maxBytes: limit("BULK_FREE_MAX_BYTES", 64 * 1024, 1024, 256 * 1024),
  maxRows: limit("BULK_FREE_MAX_ROWS", 100, 1, 250),
  maxFieldLength: limit("BULK_FREE_MAX_FIELD_LENGTH", 160, 16, 512),
};

export const bulkFreeBookingSchema = freeTicketSchema.omit({ eventDate: true });

export function parseBulkFreeCsv(bytes, fileName, limits = bulkFreeLimits) {
  if (!/^[^/\\\p{Cc}]{1,116}\.csv$/iu.test(fileName))
    fail(
      400,
      "Choose a .csv file with a file name of 120 characters or fewer.",
    );
  if (!Buffer.isBuffer(bytes)) fail(415, "Upload a UTF-8 CSV file.");
  if (bytes.length > limits.maxBytes)
    fail(413, "This CSV exceeds the upload size limit.");
  let source;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail(400, "Save the file as UTF-8 CSV and upload it again.");
  }
  let order;
  const rows = [];
  let fields = [],
    value = "",
    quoted = false,
    closed = false,
    line = 1,
    rowNumber = 1;
  function finishRecord() {
    const record = [...fields, value];
    if (record.some((field) => field.trim())) {
      if (!order) {
        const headers = record.map((field) => field.trim().toLowerCase());
        const required = BULK_FREE_HEADERS.map((header) =>
          header.toLowerCase(),
        );
        if (new Set(headers).size !== headers.length)
          fail(400, "The CSV has duplicate column headers.");
        const missing = BULK_FREE_HEADERS.filter(
          (_, index) => !headers.includes(required[index]),
        );
        if (missing.length)
          fail(400, `Missing CSV columns: ${missing.join(", ")}.`);
        if (headers.length !== required.length)
          fail(400, "Use exactly the four columns: Name, Mobile Number, Adults, Kids.");
        order = required.map((header) => headers.indexOf(header));
      } else {
        if (rows.length >= limits.maxRows)
          fail(
            400,
            `Upload at most ${limits.maxRows} customer rows at a time.`,
          );
        rows.push({
          rowNumber,
          fields: order.map((index) => (record[index] ?? "").trim()),
          columnCount: record.length,
          longField: record.some(
            (field) => field.length > limits.maxFieldLength,
          ),
        });
      }
    }
    fields = [];
    value = "";
    closed = false;
  }
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const newline = char === "\r" || char === "\n";
    if (newline && char === "\r" && source[index + 1] === "\n") index++;
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        value += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else {
        value += newline ? "\n" : char;
        if (newline) line++;
      }
    } else if (char === ",") {
      fields.push(value);
      value = "";
      closed = false;
    } else if (newline) {
      finishRecord();
      rowNumber = ++line;
    } else if (char === '"' && !value && !closed) {
      quoted = true;
    } else {
      if (closed || char === '"')
        fail(400, `Malformed CSV quoting at row ${rowNumber}.`);
      value += char;
    }
  }
  if (quoted) fail(400, `Unclosed quoted field at row ${rowNumber}.`);
  finishRecord();
  if (!order) fail(400, "The CSV must include the four required headers.");
  if (!rows.length) fail(400, "The CSV has no customer rows.");
  return rows;
}

const quantity = (value) => (/^\d{1,8}$/.test(value) ? Number(value) : value);

export function normalizeBulkFreeRow(row, settings) {
  const [name, rawMobile, adults, kids] = row.fields;
  const normalizedMobile = /^\+?[\d ()-]+$/.test(rawMobile)
    ? rawMobile
        .replace(/[ ()-]/g, "")
        .replace(/^\+91(?=\d{10}$)|^91(?=\d{10}$)/, "")
    : rawMobile;
  const data = {
    name,
    mobile: normalizedMobile,
    adults: quantity(adults),
    kids: quantity(kids),
  };
  const validation = bulkFreeBookingSchema.safeParse(data);
  let error;
  if (row.columnCount !== BULK_FREE_HEADERS.length)
    error = "This row must contain exactly four columns.";
  else if (row.longField)
    error = "This row contains a field longer than the allowed limit.";
  else if (/[\p{Cc}]/u.test(name))
    error = "The name contains invalid characters.";
  else if (!validation.success) {
    const messages = {
      name: "Name must contain between 2 and 120 characters.",
      mobile: "Enter a valid Indian mobile number.",
      adults: "Adults must be a whole number between 0 and 100.",
      kids: "Kids must be a whole number between 0 and 100.",
    };
    error = validation.error.issues
      .map(({ path }) => messages[path[0]])
      .join(" ");
  } else {
    try {
      validateBulkFreeBooking(data, settings);
    } catch (failure) {
      error = failure.message;
    }
  }
  // Keep the preview and history bounded even for invalid input.
  const display = Object.fromEntries(
    Object.entries(data).map(([key, item]) => [
      key,
      typeof item === "string"
        ? item.slice(0, bulkFreeLimits.maxFieldLength)
        : item,
    ]),
  );
  return { rowNumber: row.rowNumber, data: display, error };
}

export function validateBulkFreeBooking(data, settings) {
  assertBookableDate(EVENT_DATES.at(-1));
  const guests = data.adults + data.kids;
  if (guests < 1 || guests > settings.maxGroup)
    fail(400, `Choose between 1 and ${settings.maxGroup} guests.`);
  if (!data.adults && !settings.allowKidsOnly)
    fail(400, "A supervising adult is required for children under five.");
}

export const bulkDuplicateKey = ({ name, mobile, adults, kids }) => [
  name.toLowerCase(),
  mobile,
  adults,
  kids,
];
