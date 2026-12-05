export function staffDestination(role, requested = "", gateScannerOnly = false) {
  if (role === "staff" && gateScannerOnly)
    return requested === "" || requested === "/admin" ? "/admin" : "/scanner";
  const home =
    role === "SCANNER"
      ? "/scanner"
      : role === "staff"
        ? "/admin/bookings"
        : "/admin/dashboard";
  if (!["ADMIN", "CASHIER", "SCANNER", "staff"].includes(role)) return "/login";
  if (!/^\/(admin|scanner)(\/|$)/.test(requested) || requested.includes("\\"))
    return home;
  const path = requested.split(/[?#]/)[0];
  if (path === "/admin/login" || path === "/scanner/login") return home;
  if (/^\/admin\/(payments|settings)(\/|$)/.test(path)) return home;
  if (
    role === "staff" &&
    !/^\/(admin\/(bookings|checkins)|scanner)(\/|$)/.test(path)
  )
    return home;
  if (role === "SCANNER" && !/^\/scanner(\/|$)/.test(path)) return home;
  if (
    role === "CASHIER" &&
    (/^\/scanner(\/|$)/.test(path) || /^\/admin\/event-settings(\/|$)/.test(path))
  )
    return home;
  if (new URL(requested, "https://staff.invalid").pathname !== path)
    return home;
  return requested;
}

export const staffLoginUrl = (path) =>
  `/login?next=${encodeURIComponent(path)}`;
