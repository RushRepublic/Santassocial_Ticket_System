import { receiptTickets } from "./individual-tickets.js";
import { EVENT_DATES } from "../../config/event-dates.js";
import { resolveLeadAttribution } from "../../config/lead-attribution.js";
import { discoveryResponseLabel } from "../../config/discovery-sources.js";
import { BULK_FREE_HEADERS, bulkCsvCell, bulkFreeNotificationType, bulkInvitationValidity } from "../../config/bulk-free-tickets.js";
import { bulkFreeLimits, parseBulkFreeCsv } from "./bulk-free-csv.js";
import { bulkDeliveryAvailable } from "./bulk-free-delivery.js";
import {
  bulkFreeImportHistory, bulkFreeImportResult, enqueueBulkFreeTickets, missingBulkTables,
  previewBulkFreeTickets, retryBulkFreeNotification,
} from "./bulk-free-tickets.js";
import { freeTicketIssuerEmail, freeTicketSchema, guestNameSchema, guestQuantitySchema, mobileSchema } from "./free-ticket-schema.js";
import express from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { randomInt, randomUUID } from "node:crypto";
import { sendTicketDownload } from "./ticket-artwork.js";
import {
  adminBookingVisibility,
  hiddenSimulatedBooking,
} from "./admin-reporting.js";
import {
  config,
  demo,
  paymentDemo,
  publicCashPaymentEnabled,
  paymentMode,
  whatsappMode,
  whatsappDemo,
  production,
  databaseDriver,
} from "./config.js";
import {
  hmac,
  hash,
  equal,
  readSession,
  signSession,
  passwordMatches,
  qrToken,
} from "./security.js";
import {
  AppError,
  fail,
  now,
  lockEvent,
  settings,
  isPublicCashEnabled,
  expire,
  availability,
  createBooking,
  createComplimentaryBooking,
  complimentaryIssueAction,
  assertBookableDate,
  replacePaymentMethod,
  getBooking,
  publicBooking,
  settleCaptured,
  approveCash,
  inspectTicket,
  hasBookingQr,
  isEitherDayInvitation,
  checkin,
  audit,
} from "./services.js";
import { getMessaging, razorpay } from "./providers.js";
const bookingSchema = z.object({
  name: guestNameSchema,
  email: z
    .union([z.email().max(190), z.literal("")])
    .optional()
    .default(""),
  eventDate: z.enum(EVENT_DATES),
  adults: guestQuantitySchema,
  kids: guestQuantitySchema,
  method: z.enum(["RAZORPAY", "CASH"]),
  discoverySource: z.enum(
    ["instagram", "word_of_mouth", "google", "previous_visitor"],
    { error: "Please select how you heard about Santa Social." },
  ),
});
const requestKey = (req) =>
  z.string().min(16).max(100).parse(req.get("Idempotency-Key"));
const bulkRoute = "/api/admin/free-tickets/bulk";
const gateScannerOnly = (user) =>
  user.role === "staff" &&
  user.email.trim().toLowerCase() === "sivaraj@therushrepublic.com";

// Unused either-day invitations belong only to the combined view.
const reportingDate = (alias) => `CASE WHEN ${alias}.eitherDayInvitation = 1
  THEN (SELECT c.eventDate FROM checkins c WHERE c.bookingId = ${alias}.id)
  ELSE ${alias}.eventDate END`;

function bookingAttribution(booking) {
  if (!["RAZORPAY", "CASH"].includes(booking.method)) return null;
  try {
    const attribution = JSON.parse(booking.leadAttribution);
    if (attribution?.source) return attribution;
  } catch {
    // Historical records and installations without the migration have no attribution.
  }
  return { source: "Unknown", method: "unknown" };
}

function isLinktreeSource(source) {
  let host = source.toLowerCase();
  if (/^https?:\/\//.test(host)) {
    try {
      host = new URL(source).hostname;
    } catch {
      return false;
    }
  }
  return ["linktr.ee", "www.linktr.ee"].includes(host.replace(/\.$/, ""));
}

const attributionColumns = [
  "Lead Source", "UTM Medium", "UTM Campaign", "UTM Content", "UTM Term",
];

function csvAttribution(booking) {
  const attribution = bookingAttribution(booking);
  const { medium, campaign, content, term } = attribution?.utm ?? {};
  return [attribution?.source, medium, campaign, content, term];
}

const param = (req, name = "id") => String(req.params[name]);
const cookieOptions = {
  httpOnly: true,
  secure: production,
  sameSite: "lax",
  path: "/api",
};
export function createApp(
  db,
  { paymentGateway = razorpay, notify, allowPublicCash = publicCashPaymentEnabled } = {},
) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  app.use(helmet());
  if (notify)
    app.use("/api", (req, res, next) => {
      res.once("finish", () => {
        if (
          req.method === "POST" &&
          req.route?.path !== `${bulkRoute}/preview` &&
          res.statusCode >= 200 &&
          (res.statusCode < 300 ||
            (req.originalUrl.startsWith("/api/payments/razorpay/return?") &&
              res.statusCode === 303))
        )
          Promise.resolve()
            .then(notify)
            .catch(() => {
              console.error(
                "Queued WhatsApp notifications will retry in the background.",
              );
            });
      });
      next();
    });
  app.use(
    "/api",
    rateLimit({
      windowMs: 60000,
      limit: 300,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      message: { error: "Too many requests. Please wait a minute." },
    }),
  );
  // Raw webhook bytes must be read before the JSON parser or CSRF middleware.
  app.post(
    "/api/webhooks/razorpay",
    express.raw({ type: "application/json", limit: "256kb" }),
    async (req, res) => {
      if (paymentDemo) fail(400, "Live webhooks are disabled in demo mode.");
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (!secret) fail(503, "Webhook verification is not configured.");
      const signature = req.get("x-razorpay-signature") || "";
      if (
        !Buffer.isBuffer(req.body) ||
        !equal(hmac(req.body.toString("utf8"), secret), signature)
      )
        fail(400, "Invalid webhook signature.");
      const event = JSON.parse(req.body.toString("utf8"));
      const id = z
        .string()
        .min(1)
        .max(100)
        .parse(req.get("x-razorpay-event-id"));
      if (event.event === "payment.captured") {
        const p = event.payload?.payment?.entity;
        if (p?.status !== "captured") fail(400, "Payment is not captured.");
        await settleCaptured(db, p.order_id, p.id, p.amount, p.currency, {
          id,
          type: event.event,
        });
      }
      res.json({ received: true });
    },
  );
  // Razorpay mobile redirect is a signed form POST, not a customer-session
  // mutation. Keep this exception scoped to this route before the Origin guard.
  app.post(
    "/api/payments/razorpay/return",
    express.urlencoded({ extended: false, limit: "8kb" }),
    async (req, res) => {
      res.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      const id = z.uuid().safeParse(req.query.bookingId);
      if (!id.success) return res.redirect(303, "/checkout?payment=failed");
      try {
        const booking = await verifyPayment(id.data, req.body);
        if (["PAID", "FREE"].includes(booking.status))
          return res.redirect(303, `/ticket/${booking.id}#${booking.qrToken}`);
        return res.redirect(303, `/checkout?id=${id.data}&payment=pending`);
      } catch {
        // Never issue a ticket based on redirect parameters or unsigned input.
        return res.redirect(303, `/checkout?id=${id.data}&payment=failed`);
      }
    },
  );
  async function verifyPayment(id, body) {
    if (paymentDemo) fail(400, "Use the labelled demo payment endpoint.");
    const input = z
      .object({
        razorpay_order_id: z.string().min(1).max(100),
        razorpay_payment_id: z.string().min(1).max(100),
        razorpay_signature: z.string().min(1).max(128),
      })
      .parse(body);
    const p = (
      await db.all("SELECT * FROM payments WHERE bookingId = ?", [id])
    )[0];
    if (
      !p?.orderId ||
      p.orderId.startsWith("order_demo_") ||
      p.orderId !== input.razorpay_order_id ||
      !equal(
        hmac(
          `${p.orderId}|${input.razorpay_payment_id}`,
          process.env.RAZORPAY_KEY_SECRET || "",
        ),
        input.razorpay_signature,
      )
    )
      fail(400, "Payment signature is invalid.");
    const evidence = await paymentGateway().payments.fetch(
      input.razorpay_payment_id,
    );
    if (
      evidence?.order_id !== p.orderId ||
      evidence.id !== input.razorpay_payment_id
    )
      fail(400, "Payment order mismatch.");
    if (
      evidence.status === "captured" &&
      Number(evidence.amount_refunded || 0) === 0
    )
      await settleCaptured(
        db,
        p.orderId,
        evidence.id,
        Number(evidence.amount),
        evidence.currency,
      );
    return publicBooking(await getBooking(db, id));
  }
  app.use(express.json({ limit: "32kb" }), cookieParser());
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      req.get("origin") !== config.origin
    )
      return res.status(403).json({ error: "Request origin is not allowed." });
    next();
  });
  app.use("/api", async (req, res, next) => {
    async function identity(token) {
      try {
        if (!token) return undefined;
        const value = await readSession(token);
        if (value.userId) {
          if (
            (
              await db.all(
                "SELECT tokenHash FROM revoked_staff_sessions WHERE tokenHash = ?",
                [hash(token)],
              )
            ).length
          )
            return undefined;
          const user = (
            await db.all(
              "SELECT id,role,name,email FROM users WHERE id = ? AND active = 1",
              [value.userId],
            )
          )[0];
          return user
            ? {
                ...value,
                role: user.role,
                name: user.name,
                gateScannerOnly: gateScannerOnly(user) || undefined,
                canIssueFreeTickets:
                  user.role === "ADMIN" && user.email === freeTicketIssuerEmail,
              }
            : undefined;
        }
        return value.mobile ? value : undefined;
      } catch {
        return undefined;
      }
    }
    const customerOrLegacyStaff = await identity(req.cookies.santa_session);
    const staff = await identity(req.cookies.santa_staff_session);
    req.legacyStaff = Boolean(customerOrLegacyStaff?.userId);
    req.customerIdentity = customerOrLegacyStaff?.userId
      ? undefined
      : customerOrLegacyStaff;
    req.staffIdentity = staff?.userId
      ? staff
      : req.legacyStaff
        ? customerOrLegacyStaff
        : undefined;
    if (req.legacyStaff && !staff?.userId)
      res.cookie("santa_staff_session", req.cookies.santa_session, {
        ...cookieOptions,
        maxAge: Math.max(
          0,
          Number(customerOrLegacyStaff.exp) * 1000 - Date.now(),
        ),
      });
    const staffRoute = /^\/api\/(admin|scanner)(\/|$)/.test(req.originalUrl);
    req.identity = staffRoute
      ? req.staffIdentity || req.customerIdentity
      : req.customerIdentity || req.staffIdentity;
    next();
  });
  const auth = (roles) => (req, _res, next) => {
    if (!req.identity)
      return next(
        new AppError(401, "Please sign in or verify your mobile number."),
      );
    if (roles && !roles.includes(req.identity.role || ""))
      return next(
        new AppError(403, "Your account cannot perform this action."),
      );
    next();
  };
  const own = async (req, id) => {
    const b = await getBooking(db, id);
    if (
      req.identity?.mobile !== b.mobile &&
      (req.staffIdentity?.gateScannerOnly ||
        !["ADMIN", "CASHIER", "staff"].includes(req.staffIdentity?.role || ""))
    )
      fail(403, "This booking belongs to another customer.");
    return b;
  };
  const otpLimit = rateLimit({
    windowMs: 15 * 60000,
    limit: 10,
    message: { error: "Too many OTP requests. Try again in 15 minutes." },
  });
  app.get("/api/health", async (_req, res) => {
    await db.all("SELECT 1 AS ok");
    res.json({
      ok: true,
      mode: demo ? "demo" : "live",
      paymentMode,
      otpMode: whatsappMode,
      whatsappMode,
      database: databaseDriver,
      release: "mobile-payment-return-1",
    });
  });
  app.get("/api/events", async (_req, res) => {
    const event = await availability(db);
    res.json({
      event,
      publicCashPaymentEnabled: isPublicCashEnabled(event, allowPublicCash),
      demo: paymentDemo,
      demoEventDate: paymentDemo ? config.demoDate : undefined,
    });
  });
  app.get("/api/events/:id/availability", async (_req, res) =>
    res.json(await availability(db)),
  );
  app.post("/api/otp/send", otpLimit, async (req, res) => {
    const mobile = mobileSchema.parse(req.body.mobile);
    const latest = (
      await db.all(
        "SELECT createdAt FROM otp_verifications WHERE mobile = ? ORDER BY createdAt DESC LIMIT 1",
        [mobile],
      )
    )[0];
    if (latest && Date.now() - Date.parse(latest.createdAt) < 60000)
      fail(429, "Please wait 60 seconds before requesting another code.");
    const id = randomUUID(),
      otp = String(randomInt(100000, 1000000));
    await (await getMessaging()).sendOtp(mobile, otp);
    await db.transaction(async (tx) => {
      await tx.run(
        "UPDATE otp_verifications SET expiresAt = ? WHERE mobile = ? AND verifiedAt IS NULL",
        [now(), mobile],
      );
      await tx.run(
        "INSERT INTO otp_verifications (id,mobile,otpHash,expiresAt,createdAt) VALUES (?,?,?,?,?)",
        [
          id,
          mobile,
          hmac(`${id}:${mobile}:${otp}`, config.otpSecret),
          new Date(Date.now() + 5 * 60000).toISOString(),
          now(),
        ],
      );
    });
    res.json({
      challengeId: id,
      expiresIn: 300,
      resendIn: 60,
      demo: whatsappDemo,
      ...(whatsappDemo ? { demoCode: otp } : {}),
    });
  });
  app.post("/api/otp/verify", otpLimit, async (req, res) => {
    const input = z
      .object({
        challengeId: z.uuid(),
        mobile: mobileSchema,
        otp: z.string().regex(/^\d{6}$/),
      })
      .parse(req.body);
    const result = await db.transaction(async (tx) => {
      const otp = (
        await tx.all(
          "SELECT * FROM otp_verifications WHERE id = ? FOR UPDATE",
          [input.challengeId],
        )
      )[0];
      if (
        !otp ||
        otp.mobile !== input.mobile ||
        otp.verifiedAt ||
        otp.expiresAt <= now() ||
        otp.attempts >= 5
      )
        return false;
      await tx.run(
        "UPDATE otp_verifications SET attempts = attempts + 1 WHERE id = ?",
        [otp.id],
      );
      if (
        !equal(
          otp.otpHash,
          hmac(`${otp.id}:${input.mobile}:${input.otp}`, config.otpSecret),
        )
      )
        return false;
      await tx.run("UPDATE otp_verifications SET verifiedAt = ? WHERE id = ?", [
        now(),
        otp.id,
      ]);
      return true;
    });
    if (!result)
      fail(
        400,
        "Incorrect, expired, or exhausted verification code. Request a new code.",
      );
    res
      .cookie("santa_session", await signSession({ mobile: input.mobile }), {
        ...cookieOptions,
        maxAge: 30 * 60000,
      })
      .json({ verified: true });
  });
  app.post(
    "/api/auth/login",
    rateLimit({
      windowMs: 15 * 60000,
      limit: 15,
      message: { error: "Too many sign-in attempts. Try again later." },
    }),
    async (req, res) => {
      const input = z
        .object({
          email: z.string().trim().toLowerCase().pipe(z.email()),
          password: z.string().max(200),
        })
        .parse(req.body);
      const user = (
        await db.all(
          "SELECT * FROM users WHERE LOWER(email) = ? AND active = 1",
          [input.email.toLowerCase()],
        )
      )[0];
      if (!user || !passwordMatches(input.password, user.passwordHash))
        fail(401, "Incorrect email or password.");
      res.cookie(
        "santa_staff_session",
        await signSession(
          { userId: user.id, role: user.role, name: user.name },
          true,
        ),
        { ...cookieOptions, maxAge: 24 * 3600000 },
      );
      if (req.legacyStaff) res.clearCookie("santa_session", cookieOptions);
      res.json({
        role: user.role,
        name: user.name,
        gateScannerOnly: gateScannerOnly(user) || undefined,
      });
    },
  );
  app.post("/api/auth/logout", async (req, res) => {
    const scope = z
      .enum(["staff", "customer", "all"])
      .parse(req.body?.scope || "all");
    if (scope !== "customer") {
      // Persist revocation before clearing cookies. Replaying a logged-out JWT
      // must fail in every tab and after application restarts.
      const tokens = [req.cookies.santa_staff_session];
      if (req.legacyStaff) tokens.push(req.cookies.santa_session);
      await db.transaction(async (tx) => {
        for (const token of new Set(tokens.filter(Boolean))) {
          let value;
          try {
            value = await readSession(token);
          } catch {
            continue;
          }
          if (!value.userId) continue;
          // Serialize repeated logout requests for the same account.
          await tx.all("SELECT id FROM users WHERE id = ? FOR UPDATE", [
            value.userId,
          ]);
          const tokenHash = hash(token);
          if (
            !(
              await tx.all(
                "SELECT tokenHash FROM revoked_staff_sessions WHERE tokenHash = ?",
                [tokenHash],
              )
            ).length
          )
            await tx.run(
              "INSERT INTO revoked_staff_sessions (tokenHash,expiresAt) VALUES (?,?)",
              [tokenHash, new Date(value.exp * 1000).toISOString()],
            );
        }
      });
      res.clearCookie("santa_staff_session", cookieOptions);
    }
    if (scope !== "staff" || req.legacyStaff)
      res.clearCookie("santa_session", cookieOptions);
    res.json({ ok: true });
  });
  app.get(
    "/api/auth/me",
    (req, _res, next) => {
      const scope = z
        .enum(["staff", "customer", "auto"])
        .parse(req.query.scope || "auto");
      req.identity =
        scope === "staff"
          ? req.staffIdentity
          : scope === "customer"
            ? req.customerIdentity
            : req.staffIdentity || req.customerIdentity;
      next();
    },
    auth(),
    (req, res) =>
      res.json({
        ...req.identity,
        ...(req.identity.userId
          ? {
              sessionExpiresIn: Math.max(
                0,
                req.identity.exp * 1000 - Date.now(),
              ),
            }
          : {}),
      }),
  );
  app.post("/api/bookings", auth(), async (req, res) => {
    if (!req.identity?.mobile) fail(403, "Verify your mobile number first.");
    const input = bookingSchema.parse(req.body);
    const attribution = resolveLeadAttribution(
      req.body.leadSignals,
      URL.parse(config.origin)?.hostname,
    );
    const b = await createBooking(
      db,
      input,
      req.identity.mobile,
      requestKey(req),
      {
        publicCashDefault: allowPublicCash,
        leadAttribution: attribution && JSON.stringify(attribution),
      },
    );
    res.status(201).json(publicBooking(b));
  });
  app.get("/api/bookings/:id", auth(), async (req, res) => {
    await db.transaction(async (tx) => {
      await lockEvent(tx);
      await expire(tx);
    });
    res.json(publicBooking(await own(req, param(req))));
  });
  app.post("/api/bookings/:id/payment-method", auth(), async (req, res) => {
    if (!req.identity?.mobile) fail(403, "Verify your mobile number first.");
    const { method } = z
      .object({ method: z.enum(["RAZORPAY", "CASH"]) })
      .parse(req.body);
    res.json(
      publicBooking(
        await replacePaymentMethod(
          db,
          param(req),
          req.identity.mobile,
          method,
          requestKey(req),
          allowPublicCash,
        ),
      ),
    );
  });
  app.post("/api/tickets/retrieve", auth(), async (req, res) => {
    if (!req.identity?.mobile) fail(403, "Verify your mobile number first.");
    res.json(
      (
        await db.all(
          "SELECT b.*,p.orderId AS gatewayOrderId,p.paymentId AS gatewayPaymentId FROM bookings b LEFT JOIN payments p ON p.bookingId=b.id WHERE b.mobile = ? ORDER BY b.createdAt DESC",
          [req.identity.mobile],
        )
      ).map(publicBooking),
    );
  });
  app.post("/api/payments/razorpay/order", auth(), async (req, res) => {
    const b = await own(req, z.uuid().parse(req.body.bookingId));
    if (b.method !== "RAZORPAY" || b.status !== "PENDING_PAYMENT")
      fail(409, "This booking cannot accept an online payment.");
    assertBookableDate(b.eventDate);
    let payment = (
      await db.all("SELECT * FROM payments WHERE bookingId = ?", [b.id])
    )[0];
    if (!payment.orderId) {
      // Claim order creation first; never hold an inventory transaction over network I/O.
      const claim = `creating_${randomUUID()}`;
      const won = await db.run(
        "UPDATE payments SET orderId = ? WHERE id = ? AND orderId IS NULL",
        [claim, payment.id],
      );
      if (won.changes) {
        try {
          const order = paymentDemo
            ? { id: `order_demo_${randomUUID()}` }
            : await paymentGateway().orders.create({
                amount: b.amount,
                currency: "INR",
                receipt: b.reference,
              });
          await db.run(
            "UPDATE payments SET orderId = ? WHERE id = ? AND orderId = ?",
            [order.id, payment.id, claim],
          );
        } catch (e) {
          await db.run(
            "UPDATE payments SET orderId = NULL WHERE id = ? AND orderId = ?",
            [payment.id, claim],
          );
          throw e;
        }
      }
      payment = (
        await db.all("SELECT * FROM payments WHERE bookingId = ?", [b.id])
      )[0];
    }
    if (
      payment.orderId &&
      !payment.orderId.startsWith("creating_") &&
      payment.orderId.startsWith("order_demo_") !== paymentDemo
    )
      fail(
        409,
        "This booking was started in a different payment mode. Please create a new booking.",
      );
    if (payment.orderId?.startsWith("creating_"))
      fail(409, "Payment order is being created. Please retry shortly.");
    res.json({
      orderId: payment.orderId,
      amount: b.amount,
      currency: "INR",
      keyId: paymentDemo ? null : process.env.RAZORPAY_KEY_ID,
      demo: paymentDemo,
      callbackUrl: `${config.origin}/api/payments/razorpay/return?bookingId=${b.id}`,
    });
  });
  app.post("/api/payments/razorpay/verify", auth(), async (req, res) => {
    const id = z.uuid().parse(req.body.bookingId);
    await own(req, id);
    const booking = await verifyPayment(id, req.body);
    if (!["PAID", "FREE"].includes(booking.status))
      return res
        .status(202)
        .json({ pending: true, message: "Your payment is awaiting capture." });
    res.json(booking);
  });
  // Recover a missed SDK callback after switching to a UPI app. The provider,
  // not client return flags, supplies the captured-payment evidence.
  app.post("/api/payments/razorpay/status", auth(), async (req, res) => {
    const b = await own(req, z.uuid().parse(req.body.bookingId));
    if (
      !paymentDemo &&
      b.method === "RAZORPAY" &&
      b.status === "PENDING_PAYMENT"
    ) {
      const p = (
        await db.all("SELECT * FROM payments WHERE bookingId = ?", [b.id])
      )[0];
      if (p?.orderId && !/^(order_demo_|creating_)/.test(p.orderId)) {
        const result = await paymentGateway().orders.fetchPayments(p.orderId);
        const captured = result.items?.find(
          (item) =>
            item.order_id === p.orderId &&
            item.status === "captured" &&
            Number(item.amount_refunded || 0) === 0,
        );
        if (captured)
          await settleCaptured(
            db,
            p.orderId,
            captured.id,
            Number(captured.amount),
            captured.currency,
          );
      }
    }
    res.json(publicBooking(await getBooking(db, b.id)));
  });
  app.post("/api/demo/payments/complete", auth(), async (req, res) => {
    if (!paymentDemo) fail(404, "Not found.");
    const b = await own(req, z.uuid().parse(req.body.bookingId));
    const p = (
      await db.all("SELECT * FROM payments WHERE bookingId = ?", [b.id])
    )[0];
    if (!p.orderId?.startsWith("order_demo_"))
      fail(400, "Create a demo order first.");
    await settleCaptured(db, p.orderId, `pay_demo_${p.id}`, b.amount, "INR");
    res.json(publicBooking(await getBooking(db, b.id)));
  });
  app.get("/api/tickets/:id", async (req, res) => {
    const b = await getBooking(db, param(req));
    const bearer = req.get("authorization")?.replace(/^Bearer /, "");
    if (!bearer || bearer !== qrToken(b)) {
      await own(req, b.id);
    }
    if (!hasBookingQr(b))
      fail(403, "Your ticket will be available after payment approval.");
    res.json({ ...publicBooking(b), tickets: await receiptTickets(db, b) });
  });
  app.get("/api/tickets/:id/download", async (req, res) => {
    const b = await getBooking(db, param(req));
    const bearer = req.get("authorization")?.replace(/^Bearer /, "");
    if (
      !bearer?.startsWith("ss_") ||
      !equal(bearer.slice(3), qrToken(b).slice(3))
    )
      await own(req, b.id);
    if (!hasBookingQr(b)) fail(403, "Ticket is not active.");
    const tickets = await receiptTickets(db, b);
    const selected = req.query.ticketId
      ? tickets.find((t) => t.id === req.query.ticketId)
      : tickets[0];
    if (req.query.ticketId && !selected) fail(404, "Ticket not found.");
    await sendTicketDownload(
      res,
      {
        ...b,
        demo: publicBooking(b).demo,
        individualTicket: selected,
        individualTickets: tickets,
      },
      req.query.format,
    );
  });
  const staff = auth(["ADMIN", "CASHIER", "staff"]);
  const requireFreeTicketIssuer = [
    auth(["ADMIN"]),
    (req, _res, next) =>
      next(
        req.staffIdentity?.canIssueFreeTickets
          ? undefined
          : new AppError(403, "Your account cannot issue special invitations."),
      ),
  ];
  app.get("/api/admin/free-tickets", requireFreeTicketIssuer, async (_req, res) => {
    const { days, maxGroup, allowKidsOnly } = await availability(db);
    res.json({ days, maxGroup, allowKidsOnly });
  });
  app.post("/api/admin/free-tickets", requireFreeTicketIssuer, async (req, res) => {
    const booking = await createComplimentaryBooking(
      db,
      freeTicketSchema.parse(req.body),
      requestKey(req),
      req.staffIdentity.userId,
    );
    if (!hasBookingQr(booking)) fail(409, "This ticket is no longer active.");
    res.status(201).json({ id: booking.id, qrToken: qrToken(booking) });
  });
  const bulkUpload = express.raw({ type: "text/csv", limit: bulkFreeLimits.maxBytes });
  function readBulkCsv(req) {
    let fileName;
    try {
      fileName = decodeURIComponent(req.get("X-CSV-Filename") ?? "");
    } catch {
      fail(400, "Invalid CSV file name.");
    }
    if (!req.is("text/csv")) fail(415, "Upload a UTF-8 CSV file.");
    return { fileName, rows: parseBulkFreeCsv(req.body, fileName) };
  }
  app.get(bulkRoute, requireFreeTicketIssuer, async (req, res) => {
    const page = z.coerce.number().int().min(1).max(1000000).parse(req.query.page ?? 1);
    res.json({ ...await bulkFreeImportHistory(db, page), limits: bulkFreeLimits });
  });
  app.post(`${bulkRoute}/preview`, requireFreeTicketIssuer, bulkUpload, async (req, res) => {
    res.json(await previewBulkFreeTickets(db, readBulkCsv(req).rows));
  });
  app.post(bulkRoute, requireFreeTicketIssuer, bulkUpload, async (req, res) => {
    if (req.get("X-WhatsApp-Authorized") !== "true")
      fail(400, "Confirm that every recipient selected for generation has authorized these Marketing invitations on WhatsApp.");
    if (!bulkDeliveryAvailable())
      fail(503, "Bulk WhatsApp delivery requires the built-in AskEVA adapter.");
    const { rows, fileName } = readBulkCsv(req);
    const review = z.string().regex(/^[a-f0-9]{64}$/).parse(req.get("X-Bulk-Review"));
    const result = await enqueueBulkFreeTickets(db, rows, {
      fileName, review, issuerId: req.staffIdentity.userId,
      allowDuplicates: req.get("X-Allow-Likely-Duplicates") === "true",
    });
    res.status(result.reused ? 200 : 202).json(result);
  });
  app.get(`${bulkRoute}/:id`, requireFreeTicketIssuer, async (req, res) => {
    const result = await bulkFreeImportResult(db, z.uuid().parse(param(req)));
    if (req.query.format === "csv") {
      const headers = [...BULK_FREE_HEADERS, "Event Date", "Booking Reference", "Ticket Generation Status", "WhatsApp Status", "Error Description"];
      const records = result.rows.map((row) => [
        row.name, row.mobile, row.adults, row.kids, row.eventDate ?? bulkInvitationValidity, row.reference,
        row.status, row.whatsappLabel, [row.errorDescription, row.whatsappError].filter(Boolean).join(" "),
      ]);
      return res.type("text/csv").attachment("santa-social-bulk-free-tickets.csv")
        .send([headers, ...records].map((row) => row.map(bulkCsvCell).join(",")).join("\r\n"));
    }
    res.json(result);
  });
  app.post(`${bulkRoute}/:id/rows/:row/retry`, requireFreeTicketIssuer, async (req, res) => {
    res.json(await retryBulkFreeNotification(
      db, z.uuid().parse(param(req)), z.coerce.number().int().positive().parse(param(req, "row")),
      req.staffIdentity.userId,
    ));
  });
  const overviewAccess = auth(["ADMIN", "CASHIER"]);
  app.use(
    ["/api/admin/bookings", "/api/admin/checkins", "/api/admin/payments"],
    (req, _res, next) => {
      if (req.staffIdentity?.gateScannerOnly)
        fail(403, "Your account cannot perform this action.");
      next();
    },
  );
  app.post("/api/admin/bookings/:id/approve", staff, async (req, res) =>
    res.json(
      await approveCash(
        db,
        param(req),
        z.number().int().nonnegative().parse(req.body.amountReceived),
        req.identity.userId,
      ),
    ),
  );
  app.post("/api/admin/bookings/:id/restore", staff, async (req, res) => {
    res.json(
      await db.transaction(async (tx) => {
        await lockEvent(tx);
        await expire(tx);
        const b = await getBooking(tx, param(req));
        if (b.method !== "CASH" || b.status !== "EXPIRED")
          fail(409, "Only expired cash bookings can be restored.");
        await tx.run(
          "UPDATE bookings SET status = 'PENDING_CASH', holdUntil = ?, updatedAt = ?, qrHash = ? WHERE id = ?",
          [now(), now(), hash(qrToken(b)), b.id],
        );
        await audit(tx, req.identity.userId, "RESTORE_CASH", b.id);
        return publicBooking(await getBooking(tx, b.id));
      }),
    );
  });
  app.post(
    "/api/admin/bookings/:id/cancel",
    auth(["ADMIN", "staff"]),
    async (req, res) => {
      await db.transaction(async (tx) => {
        await lockEvent(tx);
        const b = await getBooking(tx, param(req));
        if (b.checkedInAt)
          fail(409, "A checked-in booking cannot be cancelled.");
        if (["PAID", "FREE", "PAYMENT_REVIEW"].includes(b.status))
          fail(
            409,
            "Paid bookings require a verified refund workflow. Contact the payment operator.",
          );
        await tx.run(
          "UPDATE bookings SET status = 'CANCELLED', updatedAt = ? WHERE id = ?",
          [now(), b.id],
        );
        await audit(tx, req.identity.userId, "CANCEL_BOOKING", b.id);
      });
      res.json({ ok: true });
    },
  );
  app.post("/api/admin/bookings/:id/notify", staff, async (req, res) => {
    const retry = await db.run(
      "UPDATE notification_logs SET status = 'QUEUED', attempts = 0, nextAttemptAt = ? WHERE bookingId = ? AND type <> ? AND status = 'FAILED' AND sentAt IS NULL",
      [now(), param(req), bulkFreeNotificationType],
    );
    if (retry.changes)
      await audit(db, req.identity.userId, "RESEND_NOTIFICATION", param(req));
    res.json({ queued: Boolean(retry.changes) });
  });
  app.get("/api/admin/bookings/:id", staff, async (req, res) => {
    const b = await getBooking(db, param(req));
    if (hiddenSimulatedBooking(b)) fail(404, "Booking not found.");
    const issuance =
      b.method === "FREE"
        ? (await db.all(
            "SELECT a.userId, a.createdAt, u.name FROM audit_logs a LEFT JOIN users u ON u.id = a.userId WHERE a.entityId = ? AND a.action = ?",
            [b.id, complimentaryIssueAction],
          ))[0]
        : null;
    const leadAttribution = bookingAttribution(b);
    res.json({
      booking: publicBooking(b),
      ...(leadAttribution && { leadAttribution }),
      issuance: issuance ?? null,
      tickets: await receiptTickets(db, b),
      payments: await db.all("SELECT * FROM payments WHERE bookingId = ?", [
        b.id,
      ]),
      notifications: await db.all(
        "SELECT * FROM notification_logs WHERE bookingId = ?",
        [b.id],
      ),
      checkins: await db.all("SELECT * FROM checkins WHERE bookingId = ?", [
        b.id,
      ]),
    });
  });
  app.get("/api/admin/bookings", staff, async (req, res) => {
    const q = z
      .string()
      .max(100)
      .parse(req.query.q || "");
    const date = z
      .union([z.literal("all"), z.iso.date()])
      .parse(req.query.date || "all");
    const status = z
      .string()
      .max(30)
      .parse(req.query.status || "all");
    const page = Math.max(1, Number(req.query.page) || 1);
    // Decide optional filters in JavaScript. Comparing a bound string with a
    // SQL literal can conflict with the host's connection/literal collations.
    const clauses = ["(reference LIKE ? OR name LIKE ? OR mobile LIKE ?)"];
    const values = [`%${q}%`, `%${q}%`, `%${q}%`];
    const visibility = adminBookingVisibility("bookings");
    clauses.push(visibility.sql);
    values.push(...visibility.values);
    if (date !== "all") {
      clauses.push(`(${reportingDate("bookings")}) = ?`);
      values.push(date);
    }
    if (status !== "all") {
      clauses.push("status = ?");
      values.push(status);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const total = Number(
      (await db.all(`SELECT COUNT(*) AS n FROM bookings ${where}`, values))[0]
        .n,
    );
    const rows = await db.all(
      `SELECT bookings.*,(SELECT orderId FROM payments WHERE bookingId=bookings.id) AS gatewayOrderId,(SELECT paymentId FROM payments WHERE bookingId=bookings.id) AS gatewayPaymentId FROM bookings ${where} ORDER BY createdAt DESC LIMIT 25 OFFSET ${Math.floor((page - 1) * 25)}`,
      values,
    );
    if (req.query.format === "csv") {
      const all = await db.all(
        `SELECT * FROM bookings ${where} ORDER BY createdAt DESC`,
        values,
      );
      const columns = [
        "reference",
        "name",
        "mobile",
        "email",
        "eventDate",
        "adults",
        "kids",
        "people",
        "amount",
        "method",
        "status",
        "checkedInAt",
        "createdAt",
      ];
      const quote = (v) =>
        `"${String(v ?? "")
          .replace(/^(?:[\t\r\n]|[\s\p{Cf}]*[=+@\-＝＋＠－])/u, "'$&")
          .replace(/"/g, '""')}"`;
      res
        .type("text/csv")
        .attachment("santa-social-bookings.csv")
        .send(
          [
            [...columns, ...attributionColumns].join(","),
            ...all.map((r) =>
              [...columns.map((c) => r[c]), ...csvAttribution(r)].map(quote).join(","),
            ),
          ].join("\r\n"),
        );
    } else
      res.json({
        rows: await Promise.all(
          rows.map(async (r) => publicBooking(await getBooking(db, r.id))),
        ),
        total,
        page,
        pages: Math.ceil(total / 25),
      });
  });
  app.get("/api/admin/dashboard", overviewAccess, async (req, res) => {
    const date = z
      .union([z.literal("all"), z.iso.date()])
      .parse(req.query.date || "all");
    const visibility = adminBookingVisibility("b");
    const rows = await db.all(
      "SELECT b.*,p.status AS paymentStatus," +
        "p.paymentId AS capturedPaymentId,p.approvedBy AS paymentApprovedBy,p.approvedAt AS paymentApprovedAt," +
        "COALESCE((SELECT c.people FROM checkins c WHERE c.bookingId = b.id),0) AS enteredPeople," +
        "NOT EXISTS (SELECT 1 FROM ticket_batches t WHERE t.bookingId = b.id) AS isGroupTicket " +
        "FROM bookings b JOIN payments p ON p.bookingId = b.id" +
        ` WHERE ${visibility.sql}` +
        (date === "all" ? "" : ` AND (${reportingDate("b")}) = ?`),
      [...visibility.values, ...(date === "all" ? [] : [date])],
    );
    const allDays = date === "all";
    // Staff issuance proves a complimentary booking was generated. Bulk rows
    // supply its origin, including imports from before either-day invitations.
    const [invitations] = await db.all(
      `SELECT
        COUNT(DISTINCT CASE WHEN bulk.bookingId IS NULL
          AND EXISTS (SELECT 1 FROM audit_logs a WHERE a.entityId = b.id AND a.action = ?)
          ${allDays ? "" : "AND b.eventDate = ?"} THEN b.id END) AS singleCount,
        COUNT(DISTINCT CASE WHEN bulk.status = 'GENERATED'
          ${allDays ? "" : "AND c.eventDate = ?"} THEN b.id END) AS bulkCount
      FROM bookings b
      LEFT JOIN bulk_free_rows bulk ON bulk.bookingId = b.id
      ${allDays ? "" : "LEFT JOIN checkins c ON c.bookingId = b.id"}
      WHERE b.method = 'FREE' AND b.status = 'FREE' AND b.eventDate IN (?, ?)`,
      [complimentaryIssueAction, ...(allDays ? [] : [date, date]), ...EVENT_DATES],
    ).catch((error) => {
      if (!missingBulkTables(error)) throw error;
      return [];
    });
    const sum = (rs, key) => rs.reduce((s, r) => s + Number(r[key]), 0);
    const confirmed = rows.filter((r) => ["PAID", "FREE"].includes(r.status));
    const entered = rows.filter((r) => r.enteredPeople > 0);
    const captured = rows.filter((r) => r.paymentStatus === "CAPTURED");
    const totalBookingIds = new Set();
    const confirmedBookingIds = new Set();
    const paidOnlineAdultsByBooking = new Map();
    const paidCashAdultsByBooking = new Map();
    const discoveryCounts = new Map();
    let discoveryTotal = 0;
    for (const booking of rows) {
      if (date === "all" && !EVENT_DATES.includes(booking.eventDate)) continue;
      const isOnlineOrCash = ["RAZORPAY", "CASH"].includes(booking.method);
      if (isOnlineOrCash && !totalBookingIds.has(booking.id)) {
        const response = discoveryResponseLabel(booking.discoverySource);
        discoveryCounts.set(response, (discoveryCounts.get(response) ?? 0) + 1);
        discoveryTotal++;
      }
      totalBookingIds.add(booking.id);
      const isPaid = isOnlineOrCash && booking.status === "PAID" &&
        booking.paymentStatus === "CAPTURED";
      if ((booking.method === "FREE" && booking.status === "FREE") || isPaid)
        confirmedBookingIds.add(booking.id);
      if (isPaid && EVENT_DATES.includes(booking.eventDate)) {
        if (booking.method === "RAZORPAY" && booking.capturedPaymentId)
          paidOnlineAdultsByBooking.set(booking.id, Number(booking.adults));
        if (booking.method === "CASH" && booking.paymentApprovedBy && booking.paymentApprovedAt)
          paidCashAdultsByBooking.set(booking.id, Number(booking.adults));
      }
    }
    const sourceCounts = new Map();
    const instagramGroups = new Map();
    const countedBookings = new Set();
    for (const booking of captured) {
      if (
        booking.status !== "PAID" ||
        !EVENT_DATES.includes(booking.eventDate) ||
        countedBookings.has(booking.id)
      )
        continue;
      const attribution = bookingAttribution(booking);
      if (!attribution) continue;
      const label = typeof attribution.source === "string" ? attribution.source.trim() : "";
      const linktree = isLinktreeSource(label);
      const source = linktree || label.toLowerCase() === "instagram"
        ? "Instagram"
        : label === "Direct" ? "Direct Website" : label || "Unknown";
      countedBookings.add(booking.id);
      sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + 1);
      if (source === "Instagram") {
        const campaign = typeof attribution.utm?.campaign === "string"
          ? attribution.utm.campaign.replace(/\s+/g, " ").trim()
          : "";
        const key = linktree ? "linktree" : campaign ? `campaign:${campaign.toLowerCase()}` : "unspecified";
        const group = instagramGroups.get(key) ?? {
          label: linktree ? "Linktree" : campaign || "Instagram — Campaign Not Specified",
          count: 0,
        };
        group.count++;
        instagramGroups.set(key, group);
      }
    }
    const onlineAdults = [...paidOnlineAdultsByBooking.values()].reduce(
      (total, adults) => total + adults, 0,
    );
    const cashAdults = [...paidCashAdultsByBooking.values()].reduce(
      (total, adults) => total + adults, 0,
    );
    res.json({
      bookings: rows.length,
      totalBookings: totalBookingIds.size,
      confirmedBookings: confirmedBookingIds.size,
      paidCustomers: {
        total: paidOnlineAdultsByBooking.size + paidCashAdultsByBooking.size,
        online: paidOnlineAdultsByBooking.size,
        cash: paidCashAdultsByBooking.size,
      },
      paidAdultCustomers: {
        total: onlineAdults + cashAdults,
        online: onlineAdults,
        cash: cashAdults,
      },
      specialInvitations: invitations ? {
        single: Number(invitations.singleCount),
        bulk: Number(invitations.bulkCount),
      } : null,
      attendees: sum(confirmed, "people"),
      adults: sum(confirmed, "adults"),
      kids: sum(confirmed, "kids"),
      revenue: sum(captured, "amount"),
      cashRevenue: sum(
        captured.filter((r) => r.method === "CASH"),
        "amount",
      ),
      onlineRevenue: sum(
        captured.filter((r) => r.method === "RAZORPAY"),
        "amount",
      ),
      pendingCash: rows.filter((r) => r.status === "PENDING_CASH").length,
      confirmed: confirmed.length,
      checkedGroups: entered.length,
      groupTickets: rows.filter((r) => r.isGroupTicket && r.qrHash && hasBookingQr(r))
        .length,
      approvedGroupEntries: entered.filter((r) => r.isGroupTicket).length,
      entered: sum(entered, "enteredPeople"),
      sources: Array.from(sourceCounts, ([source, bookings]) => ({
        source,
        bookings,
      })).sort((a, b) => b.bookings - a.bookings || a.source.localeCompare(b.source, "en")),
      instagramBreakdown: Array.from(instagramGroups, ([key, group]) => ({ key, ...group }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "en")),
      discoverySources: Array.from(discoveryCounts, ([label, count]) => ({
        label,
        count,
      })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "en")),
      discoveryTotal,
      availability: await availability(db),
      demo: paymentDemo,
      notificationFailures: Number(
        (
          await db.all(
            `SELECT COUNT(*) AS n FROM notification_logs n JOIN bookings b ON b.id = n.bookingId WHERE n.status = 'FAILED' AND ${visibility.sql}`,
            visibility.values,
          )
        )[0].n,
      ),
    });
  });
  app.get("/api/admin/payments", staff, async (_req, res) => {
    const visibility = adminBookingVisibility("b");
    res.json(
      await db.all(
        `SELECT p.*,b.reference,b.name,b.method FROM payments p JOIN bookings b ON b.id = p.bookingId WHERE ${visibility.sql} ORDER BY b.createdAt DESC LIMIT 500`,
        visibility.values,
      ),
    );
  });
  app.get(
    "/api/admin/checkins",
    auth(["ADMIN", "CASHIER", "SCANNER", "staff"]),
    async (req, res) => {
      const allStaff = ["ADMIN", "CASHIER", "staff"].includes(
        req.identity.role,
      );
      const visibility = adminBookingVisibility("b");
      const values = [
        ...visibility.values,
        ...(allStaff ? [] : [req.identity.userId]),
      ];
      const legacy = await db.all(
        `SELECT c.*,b.reference,b.name FROM checkins c JOIN bookings b ON b.id = c.bookingId WHERE ${visibility.sql} AND NOT EXISTS (SELECT 1 FROM ticket_batches tb WHERE tb.bookingId = b.id)` +
          (allStaff ? "" : " AND c.staffId = ?") +
          " ORDER BY c.createdAt DESC LIMIT 100",
        values,
      );
      const individual = await db.all(
        `SELECT t.id,t.bookingId,t.approvedBy AS staffId,t.eventDate,t.approvedAt AS createdAt,t.category,t.ordinal,b.reference,b.name FROM individual_tickets t JOIN bookings b ON b.id = t.bookingId WHERE t.approvedAt IS NOT NULL AND ${visibility.sql}` +
          (allStaff ? "" : " AND t.approvedBy = ?") +
          " ORDER BY t.approvedAt DESC LIMIT 100",
        values,
      );
      res.json(
        [
          ...legacy,
          ...individual.map((t) => ({
            ...t,
            people: 1,
            adults: t.category === "ADULT" ? 1 : 0,
            kids: t.category === "KID" ? 1 : 0,
            ticketNumber: `${t.reference}-${t.ordinal}`,
          })),
        ]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 100),
      );
    },
  );
  const eventSettingsAccess = auth(["ADMIN"]);
  app.get("/api/admin/event-settings", eventSettingsAccess, async (_req, res) =>
    res.json({ publicCashPaymentEnabled: isPublicCashEnabled(await settings(db), allowPublicCash) }),
  );
  app.put("/api/admin/event-settings", eventSettingsAccess, async (req, res) => {
    const { publicCashPaymentEnabled } = z
      .strictObject({ publicCashPaymentEnabled: z.boolean() })
      .parse(req.body);
    await db.transaction(async (tx) => {
      const event = await lockEvent(tx);
      if (!event || !Object.hasOwn(event, "publicCashPaymentEnabled"))
        fail(503, "Payment settings are unavailable until the database migration is applied.");
      const enabled = Number(publicCashPaymentEnabled);
      if (event.publicCashPaymentEnabled === enabled) return;
      await tx.run("UPDATE events SET publicCashPaymentEnabled = ? WHERE id = ?", [enabled, event.id]);
      await audit(tx, req.identity.userId, enabled ? "PUBLIC_CASH_ENABLED" : "PUBLIC_CASH_DISABLED", event.id);
    });
    res.json({ publicCashPaymentEnabled });
  });
  app.get("/api/admin/settings", eventSettingsAccess, async (_req, res) =>
    res.json(await availability(db)),
  );
  app.put("/api/admin/settings", eventSettingsAccess, async (req, res) => {
    const input = z
      .object({
        capacity: z
          .number()
          .int()
          .min(0)
          .max(1000000)
          .nullable()
          .transform(() => 0),
        day5Capacity: z
          .number()
          .int()
          .positive()
          .nullable()
          .transform(() => null),
        day6Capacity: z
          .number()
          .int()
          .positive()
          .nullable()
          .transform(() => null),
        maxGroup: z.number().int().min(1).max(100),
        holdMinutes: z
          .number()
          .int()
          .min(0)
          .max(1440)
          .nullable()
          .transform(() => 0),
        cashHoldMinutes: z
          .number()
          .int()
          .min(0)
          .max(10080)
          .nullable()
          .transform(() => 0),
        allowKidsOnly: z.number().int().min(0).max(1),
      })
      .parse(req.body);
    await db.transaction(async (tx) => {
      await lockEvent(tx);
      await tx.run(
        `UPDATE events SET ${Object.keys(input)
          .map((k) => `${k} = ?`)
          .join(",")} WHERE id = ?`,
        [...Object.values(input), "santa-2026"],
      );
      await audit(tx, req.identity.userId, "UPDATE_SETTINGS", "santa-2026");
    });
    res.json(await availability(db));
  });
  app.post(
    "/api/scanner/verify",
    auth(["ADMIN", "SCANNER", "staff"]),
    async (req, res) => {
      const b = await inspectTicket(
        db,
        z
          .string()
          .regex(/^ss_[a-f0-9]{64}$/)
          .parse(req.body.token),
      );
      res.json({
        id: b.id,
        reference: b.reference,
        name: b.name,
        adults: b.adults,
        kids: b.kids,
        people: b.people,
        eventDate: b.eventDate,
        ...(isEitherDayInvitation(b) && { eitherDayInvitation: true }),
        amount: b.amount,
        method: b.method,
        status: b.status,
        mobile: b.mobile,
        email: b.email,
        ticket: b.ticket,
        pendingTickets: b.pendingTickets,
        approvedTickets: b.approvedTickets,
        paymentStatus: b.status === "PENDING_CASH" ? "DUE" : "PAID",
        demo: paymentDemo,
      });
    },
  );
  app.post(
    "/api/scanner/checkin",
    auth(["ADMIN", "SCANNER", "staff"]),
    async (req, res) =>
      res.json(
        await checkin(
          db,
          z
            .string()
            .regex(/^ss_[a-f0-9]{64}$/)
            .parse(req.body.token),
          req.identity.userId,
          requestKey(req),
          req.body.amountReceived === undefined
            ? undefined
            : z.number().int().nonnegative().parse(req.body.amountReceived),
          z.literal(true).optional().parse(req.body.cashAcknowledged),
        ),
      ),
  );
  app.use("/api", (_req, res) =>
    res.status(404).json({ error: "API endpoint not found." }),
  );
  app.use((error, req, res, _next) => {
    if (req.path.startsWith(bulkRoute)) {
      if (error.type === "entity.too.large")
        return res.status(413).json({ error: "This CSV exceeds the upload size limit." });
      if (missingBulkTables(error))
        return res.status(503).json({ error: "Bulk Special Invitations require the database migration." });
    }
    if (error instanceof z.ZodError)
      return res.status(400).json({
        error: error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    if (error instanceof AppError)
      return res.status(error.status).json({
        error: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
    if (error instanceof SyntaxError)
      return res.status(400).json({ error: "Invalid request body." });
    const requestId = randomUUID();
    const diagnostic = (value) =>
      typeof value === "string" && /^[A-Za-z0-9_]{1,80}$/.test(value)
        ? value
        : undefined;
    console.error(
      "API request failed:",
      JSON.stringify({
        requestId,
        method: req.method,
        route: req.route?.path || "/api",
        name: diagnostic(error?.name),
        code: diagnostic(error?.code),
        errno: Number.isInteger(error?.errno) ? error.errno : undefined,
        sqlState: diagnostic(error?.sqlState),
      }),
    );
    res.status(500).json({
      error: "The service could not complete your request. Please try again.",
      requestId,
    });
  });
  return app;
}
