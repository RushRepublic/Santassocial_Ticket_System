import { EVENT_DATES } from "./event-dates.js";

const bulkEventMonth = new Intl.DateTimeFormat("en-US", {
  month: "long", timeZone: "Asia/Kolkata",
}).format(new Date(EVENT_DATES[0]));
const bulkEventDays = EVENT_DATES.map((date) => Number(date.slice(-2)));
const bulkEventYear = EVENT_DATES[0].slice(0, 4);
export const bulkInvitationDates = `${bulkEventMonth} ${bulkEventDays.join(" & ")}, ${bulkEventYear}`;
export const bulkInvitationValidity = `${bulkEventMonth} ${bulkEventDays.join(" or ")}, ${bulkEventYear} — One Day Only`;
export const bulkInvitationEntryNote = "Valid for entry on either event day — one day only.";

export const BULK_FREE_HEADERS = [
  "Name",
  "Mobile Number",
  "Adults",
  "Kids",
];
export const bulkFreeNotificationType = "BULK_FREE_TICKET";

export function bulkCsvCell(value) {
  return `"${String(value ?? "")
    .replace(/^(?:[\t\r\n]|[\s\p{Cf}]*[=+@\-＝＋＠－])/u, "'$&")
    .replace(/"/g, '""')}"`;
}
