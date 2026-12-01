export const BULK_FREE_HEADERS = [
  "Name",
  "Mobile Number",
  "Adults",
  "Kids",
  "Event Date",
];
export const bulkFreeNotificationType = "BULK_FREE_TICKET";

export function bulkCsvCell(value) {
  return `"${String(value ?? "")
    .replace(/^(?:[\t\r\n]|[\s\p{Cf}]*[=+@\-＝＋＠－])/u, "'$&")
    .replace(/"/g, '""')}"`;
}
