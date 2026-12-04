import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import request from "supertest";
import { createAdmin } from "../src/admin-accounts.js";
import { createApp } from "../src/app.js";
import { config, databaseDriver } from "../src/config.js";
import { migrate, openDatabase } from "../src/db.js";

const dayOne = "2026-12-05";
const dayTwo = "2026-12-06";

test("admin overview counts discovery for all non-free bookings and preserves paid-only sources by event day", async () => {
  assert.equal(databaseDriver, "sqlite");
  const folder = await mkdtemp(join(tmpdir(), "santa-dashboard-"));
  process.env.DEMO_DB_PATH = join(folder, "overview.sqlite");
  const db = await openDatabase();
  try {
    await migrate(db);
    const email = "overview@example.test";
    const password = "A unique test password 123";
    const approver = await createAdmin(db, { name: "Overview admin", email, password });

    let duplicateRow = false;
    const app = createApp({
      ...db,
      async all(sql, values) {
        const rows = await db.all(sql, values);
        if (duplicateRow && sql.startsWith("SELECT b.*,p.status AS paymentStatus,")) {
          const duplicated = rows.filter((row) => row.eventDate === dayOne);
          rows.push(...duplicated);
        }
        return rows;
      },
    });
    await request(app).get("/api/admin/dashboard").expect(401);
    const admin = request.agent(app);
    await admin.post("/api/auth/login").set("Origin", config.origin)
      .send({ email, password }).expect(200);
    const dashboard = async (date = "all") =>
      (await admin.get("/api/admin/dashboard").query({ date }).expect(200)).body;
    const assertBookingCounts = ({ confirmedBookings, totalBookings }, expected) => {
      assert.deepEqual([confirmedBookings, totalBookings], expected);
      assert.ok(confirmedBookings <= totalBookings);
    };
    const empty = await dashboard();
    assert.deepEqual(empty.paidCustomers, { total: 0, online: 0, cash: 0 });
    assert.deepEqual(empty.paidAdultCustomers, { total: 0, online: 0, cash: 0 });
    assert.deepEqual(empty.specialInvitations, { single: 0, bulk: 0 });
    assert.deepEqual(empty.sources, []);
    assert.deepEqual(empty.instagramBreakdown, []);
    assert.deepEqual(empty.discoverySources, []);
    assert.equal(empty.discoveryTotal, 0);
    assertBookingCounts(empty, [0, 0]);

    async function addBooking({
      source, eventDate = dayOne, method = "RAZORPAY", status = "PAID",
      paymentStatus = "CAPTURED", adults = 1, kids = 0, discovery = "google", utm,
      hasPaymentEvidence = paymentStatus === "CAPTURED",
    }) {
      const id = randomUUID();
      const createdAt = "2026-11-27T10:00:00.000Z";
      await db.run(
        `INSERT INTO bookings (id, reference, eventId, eventDate, name, mobile,
          email, adults, kids, people, amount, method, status, holdUntil,
          ticketNonce, createdAt, updatedAt, discoverySource, leadAttribution)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, id, "santa-2026", eventDate, "Test customer", "9876543210", "",
          adults, kids, adults + kids, method === "FREE" ? 0 : 22000, method, status,
          createdAt, id, createdAt, createdAt, discovery,
          source ? JSON.stringify({ source, method: "utm", utm }) : null],
      );
      await db.run(
        `INSERT INTO payments (id, bookingId, amount, status, paymentId, approvedBy, approvedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [randomUUID(), id, method === "FREE" ? 0 : 22000, paymentStatus,
          method === "RAZORPAY" && hasPaymentEvidence ? `pay_${id}` : null,
          method === "CASH" && hasPaymentEvidence ? approver.id : null,
          hasPaymentEvidence ? createdAt : null],
      );
    }

    await addBooking({ source: "Instagram", utm: { campaign: "Young Crowd" }, adults: 5, kids: 2, discovery: " instagram " });
    assert.deepEqual((await dashboard()).paidAdultCustomers, { total: 5, online: 5, cash: 0 });
    await addBooking({ source: "Facebook", method: "CASH", adults: 4, kids: 1, discovery: "word_of_mouth" });
    await addBooking({ source: "Google Ads", adults: 3 });
    await addBooking({ source: "Direct", adults: 4, discovery: "previous_visitor" });
    assert.deepEqual((await dashboard()).paidAdultCustomers, { total: 16, online: 12, cash: 4 });
    await addBooking({ discovery: null });
    await addBooking({ source: "Instagram", eventDate: dayTwo, discovery: "Instagram" });
    await addBooking({ source: "WhatsApp", eventDate: dayTwo, adults: 6, discovery: "Word of Mouth" });
    await addBooking({ source: "Google Organic", eventDate: dayTwo });
    await addBooking({ source: "linktr.ee", eventDate: dayTwo, discovery: "<invalid>" });
    await addBooking({ source: "Pending online", status: "PENDING_PAYMENT", paymentStatus: "PENDING", discovery: "instagram" });
    await addBooking({ source: "Failed online", status: "CANCELLED", paymentStatus: "FAILED" });
    await addBooking({ source: "Uncaptured online", status: "PAID", paymentStatus: "PENDING" });
    await addBooking({ source: "Pending cash", method: "CASH", status: "PENDING_CASH", paymentStatus: "PENDING", discovery: null });
    await addBooking({ source: "Excluded free", method: "FREE", status: "FREE", paymentStatus: "FREE" });
    await addBooking({ status: "EXPIRED", paymentStatus: "PENDING" });
    await addBooking({ status: "PAYMENT_REVIEW" });
    await addBooking({ source: "Earlier event", eventDate: "2026-11-21" });

    const count = (source, bookings = 1) => ({ source, bookings });
    const bothDays = await dashboard();
    const firstDay = await dashboard(dayOne);
    const secondDay = await dashboard(dayTwo);
    for (const overview of [bothDays, firstDay, secondDay])
      assert.deepEqual(overview.specialInvitations, { single: 0, bulk: 0 });
    const responses = (count, ...labels) => labels.map((label) => ({ label, count }));
    const common = ["Friends & Referrals", "Google", "Instagram", "Not specified"];
    assert.deepEqual(bothDays.discoverySources, [
      ...responses(6, "Google"),
      ...responses(3, "Instagram", "Not specified"),
      ...responses(2, "Friends & Referrals"),
      ...responses(1, "Already visited Santa's Social"),
    ]);
    assert.deepEqual(firstDay.discoverySources, [
      ...responses(5, "Google"),
      ...responses(2, "Instagram", "Not specified"),
      ...responses(1, "Already visited Santa's Social", "Friends & Referrals"),
    ]);
    assert.deepEqual(secondDay.discoverySources, responses(1, ...common));
    assert.equal(bothDays.discoveryTotal, bothDays.totalBookings - 1);
    assert.equal(firstDay.discoveryTotal, firstDay.totalBookings - 1);
    assert.equal(secondDay.discoveryTotal, secondDay.totalBookings);
    for (const summary of [bothDays, firstDay, secondDay]) {
      assert.equal(summary.discoveryTotal, summary.discoverySources.reduce((sum, row) => sum + row.count, 0));
    }
    assertBookingCounts(bothDays, [10, 16]);
    assertBookingCounts(firstDay, [6, 12]);
    assertBookingCounts(secondDay, [4, 4]);
    assert.deepEqual(bothDays.paidCustomers, { total: 9, online: 8, cash: 1 });
    assert.deepEqual(firstDay.paidCustomers, { total: 5, online: 4, cash: 1 });
    assert.deepEqual(secondDay.paidCustomers, { total: 4, online: 4, cash: 0 });
    assert.deepEqual(bothDays.paidAdultCustomers, { total: 26, online: 22, cash: 4 });
    assert.deepEqual(firstDay.paidAdultCustomers, { total: 17, online: 13, cash: 4 });
    assert.deepEqual(secondDay.paidAdultCustomers, { total: 9, online: 9, cash: 0 });
    const outsideEvent = await dashboard("2026-11-21");
    assert.deepEqual(outsideEvent.paidCustomers, empty.paidCustomers);
    assert.deepEqual(outsideEvent.paidAdultCustomers, empty.paidAdultCustomers);
    assert.deepEqual(bothDays.sources, [
      count("Instagram", 3), count("Direct Website"), count("Facebook"),
      count("Google Ads"), count("Google Organic"),
      count("Unknown"), count("WhatsApp"),
    ]);
    assert.deepEqual(firstDay.sources, [
      count("Direct Website"), count("Facebook"), count("Google Ads"), count("Instagram"), count("Unknown"),
    ]);
    assert.deepEqual(secondDay.sources, [
      count("Instagram", 2), count("Google Organic"), count("WhatsApp"),
    ]);
    assert.equal(bothDays.bookings, 17);
    assert.equal(bothDays.attendees, 32);
    assert.equal(bothDays.pendingCash, 1);
    assert.equal(bothDays.revenue, 242000);

    // The schema already makes payments.bookingId unique. Simulate a repeated
    // joined row to exercise the aggregation guard without weakening the schema.
    duplicateRow = true;
    const withDuplicate = await dashboard();
    assert.deepEqual(withDuplicate.sources, bothDays.sources);
    assert.deepEqual(withDuplicate.instagramBreakdown, bothDays.instagramBreakdown);
    assert.deepEqual(withDuplicate.discoverySources, bothDays.discoverySources);
    assert.equal(withDuplicate.discoveryTotal, bothDays.discoveryTotal);
    assertBookingCounts(withDuplicate, [10, 16]);
    assert.deepEqual(withDuplicate.paidCustomers, bothDays.paidCustomers);
    assert.deepEqual(withDuplicate.paidAdultCustomers, bothDays.paidAdultCustomers);
    duplicateRow = false;

    await addBooking({ method: "CASH", hasPaymentEvidence: false });
    await addBooking({ hasPaymentEvidence: false });
    const missingEvidence = await dashboard();
    assertBookingCounts(missingEvidence, [12, 18]);
    assert.deepEqual(missingEvidence.paidCustomers, bothDays.paidCustomers);
    assert.deepEqual(missingEvidence.paidAdultCustomers, bothDays.paidAdultCustomers);
    await addBooking({ paymentStatus: "REFUNDED", hasPaymentEvidence: true, adults: 9 });
    await addBooking({ status: "CANCELLED", adults: 8 });
    assert.deepEqual((await dashboard()).paidAdultCustomers, bothDays.paidAdultCustomers);

    await addBooking({ source: "instagram", eventDate: dayTwo, utm: { campaign: "  young   crowd " } });
    await addBooking({ source: "Instagram", utm: { campaign: "Reels", medium: "Medium" } });
    await addBooking({ source: "Instagram", utm: { campaign: " ", content: "Creative" } });
    await addBooking({ source: "WWW.LINKTR.EE", utm: { campaign: "Ignore this" } });
    await addBooking({ source: "https://www.linktr.ee/santasocial?example=1", eventDate: dayTwo });
    const unrelated = ["linktr.ee.example.test", "https://linktr.ee@different.example"];
    for (const source of unrelated) await addBooking({ source });
    await addBooking({ source: "Instagram", status: "PENDING_PAYMENT", paymentStatus: "PENDING" });
    await addBooking({ source: "linktr.ee", method: "FREE", status: "FREE" });

    const checkBreakdown = (summary, expected, total) => {
      const groups = summary.instagramBreakdown.map(({ label, count }) => [label, count]);
      assert.deepEqual(groups, expected);
      assert.equal(summary.sources.find(({ source }) => source === "Instagram").bookings, total);
      assert.equal(groups.reduce((sum, [, count]) => sum + count, 0), total);
    };
    const unspecified = "Instagram — Campaign Not Specified";
    const expanded = await dashboard();
    checkBreakdown(expanded, [
      ["Linktree", 3], [unspecified, 2], ["Young Crowd", 2], ["Reels", 1],
    ], 8);
    checkBreakdown(await dashboard(dayOne), [
      [unspecified, 1], ["Linktree", 1], ["Reels", 1], ["Young Crowd", 1],
    ], 4);
    checkBreakdown(await dashboard(dayTwo), [
      ["Linktree", 2], [unspecified, 1], ["young crowd", 1],
    ], 4);
    for (const source of unrelated) assert.ok(expanded.sources.some((row) => row.source === source));
    assert.ok(!expanded.sources.some(({ source }) => source === "linktr.ee" || source === "WWW.LINKTR.EE"));
    assert.equal((await db.all("SELECT COUNT(*) AS n FROM bookings WHERE leadAttribution LIKE ?", ['%"source":"linktr.ee"%']))[0].n, 2);
  } finally {
    await db.close();
    await rm(folder, { recursive: true, force: true });
  }
});
