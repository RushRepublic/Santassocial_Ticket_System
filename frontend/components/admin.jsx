"use client";
import { bulkInvitationDates, bulkInvitationValidity } from "../../config/bulk-free-tickets.js";
import { EVENT_DATES, EVENT_DATE_LABEL } from "../../config/event-dates.js";
import { Fragment, useState, useEffect, useCallback } from "react";
import Link from "next/link";
import QRCode from "qrcode";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard,
  Ticket,
  ScanLine,
  LogOut,
  ArrowUpRight,
  Search,
  Download,
  Users,
  UserCheck,
  IndianRupee,
  CheckCircle,
  Clock,
  ArrowLeft,
  Menu,
  Settings,
  BarChart3,
  ChevronDown,
} from "lucide-react";
import { api, post, money, dateTime, eventDate } from "@/lib/api";
import { discoverySources } from "@/lib/discovery-source";
import { DiscoveryChart } from "./discovery-chart";
import { staffDestination } from "@/lib/staff";
import { useStaffSession, notifyStaffLogout } from "@/lib/use-staff-session";
import { FreeTickets } from "./free-tickets";
import { EventSettings } from "./event-settings";
import { Wordmark, Notice, Loading, Status, statusLabel, DemoBanner } from "./common";
export function StaffLogin() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    api("/auth/me?scope=staff")
      .then((user) => {
        router.replace(
          staffDestination(
            user.role,
            new URLSearchParams(window.location.search).get("next") || "",
            user.gateScannerOnly,
          ),
        );
      })
      .catch(() => {
        if (new URLSearchParams(window.location.search).get("expired") === "1")
          setError("Your session has ended. Please sign in again.");
        setChecking(false);
      });
  }, [router]);
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const user = await post("/auth/login", { email, password });
      router.replace(
        staffDestination(
          user.role,
          new URLSearchParams(window.location.search).get("next") || "",
          user.gateScannerOnly,
        ),
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (checking) return <Loading />;
  return (
    <main className="staff-login">
      <Link href="/">
        <Wordmark variant="white" />
      </Link>
      <div className="narrow-card">
        <div className="round-icon">
          <LayoutDashboard />
        </div>
        <p className="eyebrow">SANTA SOCIAL · EVENT OPERATIONS</p>
        <h1>Admin Login</h1>
        <p className="muted">Sign in to access your event management tools.</p>
        <form onSubmit={submit}>
          <label>
            Email address
            <input
              required
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label>
            Password
            <input
              required
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {error && <Notice>{error}</Notice>}
          <button className="button full" disabled={busy}>
            {busy ? "Signing in…" : "Sign in securely"}
            <ArrowUpRight size={17} />
          </button>
        </form>
        <Link className="back-link" href="/">
          Back to the celebration
        </Link>
      </div>
    </main>
  );
}
const navigation = [
  ["dashboard", "Overview", LayoutDashboard],
  ["bookings", "Bookings", Ticket],
  ["checkins", "Check-ins", UserCheck],
];
export function Admin() {
  const path = usePathname();
  const router = useRouter();
  const section = path.split("/")[2] || "dashboard";
  const id = path.split("/")[3];
  const identity = useStaffSession(path, ["ADMIN", "CASHIER", "staff"]);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  async function logout() {
    await post("/auth/logout", { scope: "staff" });
    notifyStaffLogout();
    router.replace("/login");
  }
  const restrictedOverview =
    identity?.role === "staff" &&
    !["bookings", "checkins", "free-tickets", "event-settings"].includes(section);
  const scannerOnly = identity?.gateScannerOnly === true;
  const redirectTo = scannerOnly
    ? path === "/admin" ? null : "/scanner"
    : restrictedOverview ? "/admin/bookings" : null;
  const canManageEventSettings = identity?.role === "ADMIN";
  useEffect(() => {
    if (redirectTo) router.replace(redirectTo);
  }, [redirectTo, router]);
  if (!identity || redirectTo) return <Loading />;
  return (
    <div className="admin-layout">
      <aside
        id="admin-navigation"
        className={`admin-sidebar ${open ? "open" : ""}`}
      >
        <Link href="/" target="_blank" rel="noopener noreferrer">
          <Wordmark variant="white" />
        </Link>
        <p className="eyebrow">EVENT MANAGEMENT</p>
        <nav aria-label="Event management">
          {navigation
            .filter(([key]) => !scannerOnly && (identity.role !== "staff" || key !== "dashboard"))
            .map(([key, label, Icon]) => (
              <Link
                onClick={() => setOpen(false)}
                key={key}
                href={`/admin/${key}`}
                className={section === key ? "active" : ""}
                aria-current={section === key ? "page" : undefined}
              >
                <Icon size={19} />
                {label}
              </Link>
            ))}
          {["ADMIN", "staff"].includes(identity.role) && (
            <Link href="/scanner">
              <ScanLine size={19} />
              Open gate scanner
            </Link>
          )}
          {identity.canIssueFreeTickets && (
            <Link
              href="/admin/free-tickets"
              onClick={() => setOpen(false)}
              className={section === "free-tickets" ? "active" : ""}
              aria-current={section === "free-tickets" ? "page" : undefined}
            >
              <Ticket size={19} />
              Special Invitations
            </Link>
          )}
          {canManageEventSettings && (
            <Link
              href="/admin/event-settings"
              onClick={() => setOpen(false)}
              className={section === "event-settings" ? "active" : ""}
              aria-current={section === "event-settings" ? "page" : undefined}
            >
              <Settings size={19} />
              Event Settings
            </Link>
          )}
        </nav>
        <div className="admin-profile">
          <span>{identity.name?.charAt(0)}</span>
          <div>
            <b>{identity.name}</b>
            <small>{identity.role}</small>
          </div>
          <button
            aria-label="Sign out"
            onClick={() => logout().catch((e) => setError(e.message))}
          >
            <LogOut size={18} />
          </button>
        </div>
      </aside>
      <div
        className={`admin-main ${["ADMIN", "staff"].includes(identity.role) ? "admin-with-scanner-shortcut" : ""}`}
      >
        <div className="admin-topbar">
          <button
            className="menu-button"
            aria-label="Toggle menu"
            aria-expanded={open}
            aria-controls="admin-navigation"
            onClick={() => setOpen(!open)}
          >
            <Menu />
          </button>
          <span>
            Santa Social <b>9th Edition</b>
          </span>
          <Link href="/" target="_blank">
            View event website <ArrowUpRight size={15} />
          </Link>
        </div>
        <DemoBanner />
        <main className="admin-content">
          {error && <Notice>{error}</Notice>}
          {scannerOnly ? (
            <Link className="button" href="/scanner">
              <ScanLine size={19} />
              Open gate scanner
            </Link>
          ) : section === "dashboard" ? (
            <Dashboard />
          ) : section === "bookings" ? (
            id ? (
              <BookingDetail id={id} />
            ) : (
              <Bookings />
            )
          ) : section === "checkins" ? (
            <OperationsTable />
          ) : section === "free-tickets" ? (
            identity.canIssueFreeTickets ? (
              <FreeTickets />
            ) : (
              <Notice>Your account cannot access Special Invitations.</Notice>
            )
          ) : section === "event-settings" ? (
            canManageEventSettings ? (
              <EventSettings />
            ) : (
              <Notice>Your account cannot access Event Settings.</Notice>
            )
          ) : (
            <Dashboard />
          )}
        </main>
        {!scannerOnly && ["ADMIN", "staff"].includes(identity.role) && (
          <Link
            className="button admin-scanner-shortcut"
            href="/scanner"
            aria-label="Open Gate Scanner"
          >
            <ScanLine size={38} aria-hidden="true" />
          </Link>
        )}
      </div>
    </div>
  );
}
function DateFilter({ value, onChange }) {
  return (
    <div className="date-filter">
      {[
        ["all", "Both days"],
        ...EVENT_DATES.map((date) => [
          date,
          new Intl.DateTimeFormat("en-US", {
            month: "short",
            day: "numeric",
            timeZone: "Asia/Kolkata",
          }).format(new Date(date)),
        ]),
      ].map(([v, label]) => (
        <button
          key={v}
          className={value === v ? "active" : ""}
          onClick={() => onChange(v)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
function ResourceLoading({ error, retry }) {
  if (!error) return <Loading />;
  return (
    <div className="empty">
      <button className="button outline" onClick={retry}>
        Try again
      </button>
      <Link className="back-link" href="/login">
        Admin Login
      </Link>
    </div>
  );
}
function Dashboard() {
  const [date, setDate] = useState("all");
  return (
    <>
      <div className="admin-page-heading">
        <div>
          <p className="eyebrow">A LITTLE OVERVIEW OF THE BIG CELEBRATION</p>
          <h1>Let’s make it a merry one.</h1>
          <p>{EVENT_DATE_LABEL} · Park Grounds, CODISSIA</p>
        </div>
        <DateFilter value={date} onChange={setDate} />
      </div>
      <DashboardStatistics key={date} date={date} />
      <Bookings compact />
    </>
  );
}

function DashboardStatistics({ date }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const result = await api(`/admin/dashboard?date=${date}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!controller.signal.aborted) {
          setData(result);
          setError("");
        }
      } catch {
        if (!controller.signal.aborted)
          setError("Unable to load dashboard statistics. Please try again.");
      } finally {
        loading = false;
      }
    }
    void load();
    const timer = setInterval(load, 30000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [date, revision]);
  const retry = () => {
    setData(null);
    setError("");
    setRevision((value) => value + 1);
  };
  return (
    <>
      {error && <Notice>{error}</Notice>}
      {!data || error ? (
        <ResourceLoading error={error} retry={retry} />
      ) : (
        <>
          <div className="stat-grid">
            <div className="stat-card paid-customers-stat">
              <div>
                <span>Paid Adult Customers</span>
                <UserCheck size={20} aria-hidden="true" />
              </div>
              {data.paidAdultCustomers ? (
                <>
                  <strong>{data.paidAdultCustomers.total}</strong>
                  <dl className="stat-breakdown">
                    <div>
                      <dt>Paid Online</dt>
                      <dd>{data.paidAdultCustomers.online}</dd>
                    </div>
                    <div>
                      <dt>Paid Cash</dt>
                      <dd>{data.paidAdultCustomers.cash}</dd>
                    </div>
                  </dl>
                </>
              ) : <small>Paid adult counts are unavailable.</small>}
            </div>
            {[
              [
                Users,
                "Confirmed guests",
                data.attendees,
                <>
                  <b className="stat-adult-count">{data.adults} adults</b>
                  {` · ${data.kids} kids`}
                </>,
              ],
              [
                IndianRupee,
                "Captured revenue",
                money(data.revenue),
                `${money(data.cashRevenue)} cash · ${money(data.onlineRevenue)} online`,
              ],
              [
                Ticket,
                "Total bookings",
                `${data.confirmedBookings} / ${data.totalBookings}`,
                `${data.groupTickets} group QR tickets issued`,
              ],
              [
                CheckCircle,
                "People welcomed",
                data.entered,
                `${data.approvedGroupEntries} group entries approved`,
              ],
            ].map(([Icon, label, value, sub]) => {
              const I = Icon;
              return (
                <div className="stat-card" key={label}>
                  <div>
                    <span>{String(label)}</span>
                    <I size={20} />
                  </div>
                  <strong>{String(value)}</strong>
                  <small>{sub}</small>
                </div>
              );
            })}
            <div className="stat-card follow-up-stat">
              <div>
                <span>A little follow-up.</span>
                <Clock size={20} />
              </div>
              <strong>{data.pendingCash}</strong>
              <small>Cash bookings awaiting payment</small>
              <Link
                className="follow-up-link"
                href="/admin/bookings?status=PENDING_CASH"
              >
                Review bookings <ArrowUpRight size={16} />
              </Link>
              {data.notificationFailures > 0 && (
                <p className="error-text">
                  {data.notificationFailures} messages need a delivery retry.
                </p>
              )}
            </div>
            <div className="stat-card">
              <div>
                <span>Special Invitations</span>
                <Ticket size={20} aria-hidden="true" />
              </div>
              {data.specialInvitations ? (
                <dl className="stat-breakdown">
                  <div>
                    <dt>Single Special Invitations</dt>
                    <dd>{data.specialInvitations.single}</dd>
                  </div>
                  <div>
                    <dt>Bulk Special Invitations</dt>
                    <dd>{data.specialInvitations.bulk}</dd>
                  </div>
                </dl>
              ) : <small>Invitation counts are unavailable.</small>}
            </div>
          </div>
          <div className="overview-analytics">
            <SourceCard sources={data.sources ?? []} instagramBreakdown={data.instagramBreakdown ?? []} />
            <DiscoveryChart
              sources={data.discoverySources ?? []}
              total={data.discoveryTotal ?? 0}
            />
          </div>
        </>
      )}
    </>
  );
}

function SourceCard({ sources, instagramBreakdown }) {
  const [expanded, setExpanded] = useState(false);
  const instagram = sources.find(({ source }) => source === "Instagram");
  return (
    <section className="admin-card source-card" aria-labelledby="source-heading">
      <div className="card-heading">
        <h2 id="source-heading">Source</h2>
        <BarChart3 size={20} aria-hidden="true" />
      </div>
      {sources.length === 0 ? (
        <p>No lead source data available yet.</p>
      ) : (
        <>
          <div className="source-columns" aria-hidden="true">
            <span>Source</span>
            <span>Bookings</span>
          </div>
          <dl>
            {sources.map(({ source, bookings }) => (
              <div className="source-columns" key={source}>
                <dt>
                  {source === "Instagram" ? (
                    <button
                      className="source-toggle"
                      type="button"
                      aria-expanded={expanded}
                      aria-controls="instagram-breakdown"
                      onClick={() => setExpanded(!expanded)}
                    >
                      Instagram <ChevronDown size={16} aria-hidden="true" />
                    </button>
                  ) : source === "Unknown" ? "Pre-Integration" : source}
                </dt>
                <dd aria-label={`${bookings} ${bookings === 1 ? "booking" : "bookings"}`}>
                  {bookings.toLocaleString("en-IN")}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {instagram ? (
        <section
          className="source-breakdown"
          id="instagram-breakdown"
          aria-labelledby="instagram-breakdown-title"
          hidden={!expanded}
        >
          <h3 id="instagram-breakdown-title">Instagram Campaign Breakdown</h3>
          <p>Linktree referrals are grouped under Instagram for reporting.</p>
          {instagramBreakdown.length ? (
            <>
              <div className="source-columns" aria-hidden="true">
                <span>Campaign / Channel</span>
                <span>Bookings</span>
              </div>
              <dl>
                {instagramBreakdown.map(({ key, label, count }) => (
                  <div className="source-columns" key={key}>
                    <dt>{label}</dt>
                    <dd>{count.toLocaleString("en-IN")}</dd>
                  </div>
                ))}
                <div className="source-columns">
                  <dt><strong>Total Instagram bookings</strong></dt>
                  <dd>{instagram.bookings.toLocaleString("en-IN")}</dd>
                </div>
              </dl>
            </>
          ) : (
            <p>No Instagram campaign data available.</p>
          )}
        </section>
      ) : (
        <p className="source-empty">No Instagram campaign data available.</p>
      )}
    </section>
  );
}
function Bookings({ compact = false }) {
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [date, setDate] = useState("all");
  const [status, setStatus] = useState("all");
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const value = new URLSearchParams(location.search).get("status");
    if (value) setStatus(value);
  }, []);
  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(query);
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [query]);
  const params = new URLSearchParams({
    q: search,
    date,
    status,
    page: String(page),
  });
  useEffect(() => {
    let cancelled = false;
    setError("");
    api(
      `/admin/bookings?${new URLSearchParams({ q: search, date, status, page: String(page) })}`,
    )
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [search, date, status, page, revision]);
  return (
    <section className="admin-card bookings-card">
      {!compact && (
        <div className="admin-page-heading">
          <div>
            <h1>Every booking, in one place.</h1>
            <p>Manage guests, payments, and tickets.</p>
          </div>
        </div>
      )}
      <div className="card-heading">
        <h2>
          {compact ? "Recent bookings" : "Guest bookings"}{" "}
          {data && <span className="count-badge">{data.total}</span>}
        </h2>
        {compact ? (
          <Link href="/admin/bookings">
            View all <ArrowUpRight size={15} />
          </Link>
        ) : (
          <a
            className="button outline small"
            href={`/api/admin/bookings?${params}&format=csv`}
          >
            <Download size={16} />
            Export CSV
          </a>
        )}
      </div>
      <div className="table-tools">
        <div className="search-input">
          <Search size={17} />
          <input
            aria-label="Search bookings"
            placeholder="Search name, mobile or booking reference…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {!compact && (
          <>
            <select
              aria-label="Filter payment status"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(1);
              }}
            >
              {[
                "all",
                "PENDING_CASH",
                "PENDING_PAYMENT",
                "PAID",
                "FREE",
                "EXPIRED",
                "CANCELLED",
                "PAYMENT_REVIEW",
              ].map((s) => (
                <option key={s} value={s}>
                  {s === "all" ? "All payment states" : statusLabel(s)}
                </option>
              ))}
            </select>
            <DateFilter
              value={date}
              onChange={(v) => {
                setDate(v);
                setPage(1);
              }}
            />
          </>
        )}
      </div>
      {error && <Notice>{error}</Notice>}
      {!data ? (
        <ResourceLoading
          error={error}
          retry={() => setRevision((value) => value + 1)}
        />
      ) : (
        <>
          <div
            className="table-scroll"
            role="region"
            aria-label="Booking records"
            tabIndex={0}
          >
            <table>
              <thead>
                <tr>
                  <th>Booking / guest</th>
                  <th>Event date</th>
                  <th>Group</th>
                  <th>Amount</th>
                  <th>Payment</th>
                  <th>Entry</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.rows.slice(0, compact ? 5 : 25).map((b) => (
                  <tr key={b.id}>
                    <td>
                      <Link href={`/admin/bookings/${b.id}`}>
                        <b>{b.name}</b>
                        <small>{b.reference}</small>
                      </Link>
                    </td>
                    <td>
                      {b.eitherDayInvitation ? bulkInvitationValidity : new Date(
                        `${b.eventDate}T12:00:00+05:30`,
                      ).toLocaleDateString("en-IN", {
                        day: "numeric",
                        month: "short",
                        year: "numeric",
                        timeZone: "Asia/Kolkata",
                      })}
                      <small>{b.mobile}</small>
                    </td>
                    <td>
                      {b.people} guests
                      <small>
                        {b.adults} adults · {b.kids} kids
                      </small>
                    </td>
                    <td>
                      <b>{money(b.amount)}</b>
                      <small>{statusLabel(b.method)}</small>
                    </td>
                    <td>
                      <Status value={b.status} />
                    </td>
                    <td>
                      <span
                        className={`entry-dot ${b.checkedInAt ? "entered" : ""}`}
                      />
                      {b.entryMode === "INDIVIDUAL"
                        ? `${b.approvedTickets} of ${b.people} entered`
                        : b.checkedInAt
                          ? "Checked in"
                          : "Not entered"}
                    </td>
                    <td>
                      <Link
                        aria-label={`View ${b.reference}`}
                        href={`/admin/bookings/${b.id}`}
                      >
                        <ArrowUpRight size={18} />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!data.rows.length && (
              <div className="empty">No bookings match these filters.</div>
            )}
          </div>
          {!compact && (
            <div className="pagination">
              <small>
                {data.total} bookings · Page {page} of{" "}
                {Math.max(1, data.pages)}
              </small>
              <div>
                <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
                  Previous
                </button>
                <button
                  disabled={page >= data.pages}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
function BookingQr({ booking }) {
  const [qr, setQr] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setQr(null);
    setError("");
    if (booking.qrToken)
      QRCode.toDataURL(booking.qrToken, {
        width: 600,
        margin: 4,
        errorCorrectionLevel: "M",
        color: { dark: "#153622", light: "#ffffff" },
      })
        .then((image) => {
          if (active) setQr(image);
        })
        .catch(() => {
          if (active)
            setError(
              "Unable to display this QR code. Please reload and try again.",
            );
        });
    return () => {
      active = false;
    };
  }, [booking.qrToken]);
  if (!booking.qrToken)
    return (
      <p className="field-hint">
        {booking.status === "PENDING_PAYMENT"
          ? "The QR ticket will be available after successful payment."
          : "This booking has no active QR ticket."}
      </p>
    );
  return (
    <div className="booking-qr-content">
      {error ? (
        <Notice>{error}</Notice>
      ) : qr ? (
        <img
          src={qr}
          width={240}
          height={240}
          alt="Unique QR code for this booking"
        />
      ) : (
        <Loading />
      )}
      {booking.status === "PENDING_CASH" && (
        <p className="field-hint">
          Cash due: {money(booking.amount)}. Payment approval is required before
          entry.
        </p>
      )}
    </div>
  );
}
const mediumLabels = new Map([
  ["paid_social", "Paid Social"], ["organic_social", "Organic Social"],
  ["cpc", "CPC"], ["ppc", "PPC"], ["organic", "Organic"],
  ["paid_search", "Paid Search"], ["referral", "Referral"],
]);

function LeadSourceDetails({ attribution: { source, utm } }) {
  const { medium, campaign, content, term } = utm ?? {};
  return (
    <>
      <dt>Lead Source</dt>
      <dd>{source}</dd>
      {[
        ["Medium", mediumLabels.get(medium?.toLowerCase().replace(/[ -]/g, "_")) ?? medium],
        ["Campaign", campaign],
        ["Content", content],
        ["Keyword", term],
      ].map(([label, value]) => value && (
        <Fragment key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </Fragment>
      ))}
    </>
  );
}

function BookingDetail({ id }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    return api(`/admin/bookings/${id}`)
      .then(setData)
      .catch((e) => setError(e.message));
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  const b = data?.booking;
  const payment = data?.payments?.[0];
  return (
    <>
      <Link className="back-link" href="/admin/bookings">
        <ArrowLeft size={16} />
        All bookings
      </Link>
      {error && <Notice>{error}</Notice>}
      {!b ? (
        <ResourceLoading error={error} retry={load} />
      ) : (
        <>
          <div className="admin-page-heading">
            <div>
              <p className="eyebrow">{b.reference}</p>
              <h1>{b.name}</h1>
              <p>
                {b.mobile} · {b.email}
              </p>
            </div>
            <Status value={b.status} />
          </div>
          <div className="dashboard-panels">
            <div className="admin-card">
              <h2>Booking details</h2>
              <dl className="detail-list">
                <dt>{b.eitherDayInvitation ? "Valid Dates" : "Event day"}</dt>
                <dd>{b.eitherDayInvitation ? bulkInvitationDates : eventDate(b.eventDate)}</dd>
                {b.eitherDayInvitation && (
                  <>
                    <dt>Entry Eligibility</dt>
                    <dd>Either day — one day only</dd>
                    {data.checkins[0] && (
                      <>
                        <dt>Actual Entry Date</dt>
                        <dd>{eventDate(data.checkins[0].eventDate)}</dd>
                      </>
                    )}
                  </>
                )}
                {b.method === "FREE" && (
                  <>
                    <dt>Ticket Type</dt>
                    <dd>{statusLabel(b.method)}</dd>
                  </>
                )}
                <dt>Guests</dt>
                <dd>
                  {b.adults} adults + {b.kids} kids = {b.people}
                </dd>
                <dt>Ticket Subtotal</dt>
                <dd>{money(b.ticketSubtotal)}</dd>
                <dt>Platform Fee</dt>
                <dd>{money(b.platformFee)}</dd>
                <dt>Grand Total</dt>
                <dd>
                  {money(b.amount)}
                  {b.method !== "FREE" && ` · ${statusLabel(b.method)}`}
                </dd>
                <dt>Created</dt>
                <dd>{dateTime(b.createdAt)}</dd>
                {data.issuance && (
                  <>
                    <dt>Issued by</dt>
                    <dd>{data.issuance.name || data.issuance.userId}</dd>
                  </>
                )}
                <dt>How did you hear about us?</dt>
                <dd>{discoverySources[b.discoverySource] ?? "Not recorded"}</dd>
                {data.leadAttribution && (
                  <LeadSourceDetails attribution={data.leadAttribution} />
                )}
                <dt>Entry</dt>
                <dd>
                  {b.entryMode === "INDIVIDUAL"
                    ? `${b.approvedTickets} of ${b.people} entered (${b.entryStatus.replaceAll("_", " ").toLowerCase()})`
                    : b.checkedInAt
                      ? dateTime(b.checkedInAt)
                      : "Not entered"}
                </dd>
                {b.method === "RAZORPAY" && payment && (
                  <>
                    <dt>Razorpay order</dt>
                    <dd>{payment.orderId || "Not created"}</dd>
                    <dt>Razorpay payment</dt>
                    <dd>{payment.paymentId || "Not captured"}</dd>
                    <dt>Payment status</dt>
                    <dd>
                      <Status value={payment.status} />
                    </dd>
                  </>
                )}
              </dl>
            </div>
            <div className="admin-card booking-qr-card">
              <h2>Customer QR code</h2>
              {b.entryMode === "INDIVIDUAL" ? (
                <>
                  <p>
                    Total: {b.people} | Approved: {b.approvedTickets} | Pending:{" "}
                    {b.pendingTicketCount}
                  </p>
                  <h3>Pending tickets</h3>
                  {data.tickets
                    .filter((t) => t.status === "NOT_SCANNED")
                    .map((t) => (
                      <div key={t.id}>
                        <p>
                          {t.number} /{" "}
                          {t.category === "ADULT" ? "Adult" : "Kid"} / Not
                          Scanned
                        </p>
                        <BookingQr booking={{ ...b, qrToken: t.qrToken }} />
                      </div>
                    ))}
                  {!data.tickets.length && (
                    <p>Tickets will be issued after successful payment.</p>
                  )}
                  <h3>Entry history</h3>
                  {data.tickets
                    .filter((t) => t.status === "APPROVED")
                    .map((t) => (
                      <p key={t.id}>
                        {t.number} / Approved / {dateTime(t.approvedAt)}
                      </p>
                    ))}
                </>
              ) : (
                <BookingQr booking={b} />
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}
function OperationsTable() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    return api("/admin/checkins")
      .then(setRows)
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    setRows(null);
    void load();
  }, [load]);
  return (
    <div className="admin-card">
      <h1>Ticket entry history</h1>
      <p className="muted">
        All recorded ticket entries, displayed in Asia/Kolkata.
      </p>
      {error && <Notice>{error}</Notice>}
      {!rows ? (
        <ResourceLoading error={error} retry={load} />
      ) : (
        <div
          className="table-scroll"
          role="region"
          aria-label="Ticket entry records"
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                <th>Booking</th>
                <th>Guest</th>
                <th>People</th>
                <th>Entered at</th>
                <th>Staff ID</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/admin/bookings/${r.bookingId}`}>
                      {r.reference}
                    </Link>
                    {r.ticketNumber && (
                      <small>
                        {r.ticketNumber} /{" "}
                        {r.category === "ADULT" ? "Adult" : "Kid"}
                      </small>
                    )}
                  </td>
                  <td>{r.name}</td>
                  <td>{r.people}</td>
                  <td>{dateTime(r.createdAt)}</td>
                  <td>{r.staffId}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!rows.length && <div className="empty">No records yet.</div>}
        </div>
      )}
    </div>
  );
}
