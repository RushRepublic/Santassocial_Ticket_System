import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import request from "supertest";
import {
  BULK_FREE_HEADERS,
  bulkCsvCell,
  bulkFreeNotificationType,
} from "../../config/bulk-free-tickets.js";
import { createApp } from "../src/app.js";
import { createAskevaMessaging } from "../src/askeva.js";
import {
  normalizeBulkFreeRow,
  parseBulkFreeCsv,
} from "../src/bulk-free-csv.js";
import { dispatchBulkFreeNotification } from "../src/bulk-free-delivery.js";
import { processBulkFreeTickets } from "../src/bulk-free-tickets.js";
import { config } from "../src/config.js";
import { migrate, openDatabase } from "../src/db.js";
import { passwordHash, qrToken, signSession } from "../src/security.js";
import { dispatchNotifications } from "../src/providers.js";

const header = BULK_FREE_HEADERS.join(",");
const parse = (text, name = "customers.csv", limits) =>
  parseBulkFreeCsv(Buffer.from(text), name, limits);
assert.equal(header, "Name,Mobile Number,Adults,Kids");
const sample = "Sample Guest,9876543210,1,0";

test("CSV parser supports BOM, multiline and quoted fields, blank rows and reordered headers", () => {
  const rows = parse(
    `\uFEFF Kids ,ADULTS,mobile NUMBER,Name\r\n\r\n1,2,+91 98765-43210,"Kumar, Rahul ""R"""\r\n0,1,9876543211,"Line\nBreak"\r\n,,,\r\n`,
  );
  assert.deepEqual(
    rows.map(({ rowNumber, fields }) => [rowNumber, fields]),
    [
      [3, ['Kumar, Rahul "R"', "+91 98765-43210", "2", "1"]],
      [4, ["Line\nBreak", "9876543211", "1", "0"]],
    ],
  );
  assert.throws(() => parse("Name,Adults\nA,2"), /Missing CSV columns/);
  assert.throws(() => parse(`${header},Name\n${sample}`), /duplicate column/);
  assert.throws(() => parse(`${header},Event Date\n${sample}`), /exactly the four/);
  assert.throws(() => parse(`${header}\n"Bad Quote`), /Unclosed quoted/);
  assert.throws(() => parse(`${header}\n"Bad"quote`), /Malformed CSV/);
  assert.throws(() => parse(`${header}\n`), /no customer rows/);
  assert.throws(
    () => parse(`${header}\n${sample}`, "sample.xlsx"),
    /Choose a .csv/,
  );
  assert.throws(
    () => parse(`${header}\n${sample}`, "../sample.csv"),
    /Choose a .csv/,
  );
  assert.throws(
    () => parseBulkFreeCsv(Buffer.from([0xff]), "sample.csv"),
    /UTF-8/,
  );
  assert.throws(
    () => parse(`${header}\n${sample}`, "sample.csv", { maxBytes: 20 }),
    /size limit/,
  );
  assert.throws(
    () =>
      parse(`${header}\n${sample}\n${sample}`, "sample.csv", { maxRows: 1 }),
    /at most 1/,
  );
  assert.equal(bulkCsvCell('  =HYPERLINK("x")'), `"'  =HYPERLINK(""x"")"`);
  assert.equal(bulkCsvCell("@sum"), `"'@sum"`);
});

test("normalization applies the shared guest restrictions and closes after the last event day", () => {
  const previous = config.demoDate;
  config.demoDate = "2026-12-05";
  const event = { maxGroup: 5, allowKidsOnly: 0 };
  try {
    const row = (line, limits) =>
      normalizeBulkFreeRow(
        parse(`${header}\n${line}`, "sample.csv", limits)[0],
        event,
      );
    assert.deepEqual(
      row("Rahul Kumar, +91 (98765) 43210,2,1").data,
      {
        name: "Rahul Kumar",
        mobile: "9876543210",
        adults: 2,
        kids: 1,
      },
    );
    for (const [line, error] of [
      [",9876543210,1,0", /Name/],
      ["Test Guest,+1 9876543210,1,0", /Indian mobile/],
      ["Test Guest,9876543210,1.5,0", /Adults/],
      ["Test Guest,9876543210,1,-1", /Kids/],
      ["Test Guest,9876543210,0,2", /supervising adult/],
      ["Test Guest,9876543210,4,2", /between 1 and 5/],
    ])
      assert.match(row(line).error, error);
    assert.match(row(sample, { maxFieldLength: 4 }).error, /longer/);
    config.demoDate = "2026-12-06";
    assert.equal(row(sample).error, undefined);
    config.demoDate = "2026-12-07";
    assert.match(row(sample).error, /no longer available/);
  } finally {
    config.demoDate = previous;
  }
});

test("bulk import end to end persists results, uses Mathu access, rolls back rows and delivers safely", async () => {
  const folder = mkdtempSync(join(tmpdir(), "santa-bulk-"));
  const previousPath = process.env.DEMO_DB_PATH;
  const previousDate = config.demoDate;
  const previousOrigin = config.origin;
  process.env.DEMO_DB_PATH = join(folder, "bulk.sqlite");
  config.demoDate = "2026-12-05";
  config.origin = "https://tickets.example.test";
  let db = await openDatabase();
  let workerWakes = 0;
  let app = createApp(db, {
    notify: () => {
      workerWakes++;
    },
  });
  const base = "/api/admin/free-tickets/bulk";
  const single = "/api/admin/free-tickets";
  async function staff(name, role, email = `${name}@example.test`) {
    const id = randomUUID();
    await db.run(
      "INSERT INTO users (id,name,email,passwordHash,role,createdAt) VALUES (?,?,?,?,?,?)",
      [
        id,
        name,
        email,
        passwordHash("Only for local test!"),
        role,
        new Date().toISOString(),
      ],
    );
    return `santa_staff_session=${await signSession({ userId: id, role })}`;
  }
  function get(path, cookie = "") {
    return request(app).get(path).set("Cookie", cookie);
  }
  function post(path, cookie = "") {
    return request(app)
      .post(path)
      .set("Origin", config.origin)
      .set("Cookie", cookie);
  }
  const csv = `\uFEFF${header}\r\n"Rahul, Kumar",+91 9876543210,2,1\r\nPriya Sharma,9876543211,1,0\r\n"RAHUL, KUMAR",9876543210,2,1\r\n=5+5,invalid,1,0\r\nExisting Guest,9876543212,1,0\r\nRollback Guest,9876543213,1,0\r\nLate Match,9876543214,1,0\r\n`;
  function upload(
    path,
    cookie,
    content = csv,
    name = "customer list.csv",
    media = "text/csv",
  ) {
    return post(path, cookie)
      .set("X-CSV-Filename", encodeURIComponent(name))
      .set("Content-Type", media)
      .send(content);
  }
  const makeSingle = (name, mobile, cookie) =>
    post(single, cookie)
      .set("Idempotency-Key", randomUUID())
      .send({ name, mobile, adults: 1, kids: 0, eventDate: "2026-12-05" });
  try {
    await migrate(db);
    await migrate(db);
    const issuer = await staff("Mathu", "ADMIN", "mathu.y@thinkcodesoft.com");
    const other = await staff("other", "ADMIN");
    const scanner = await staff("scanner", "SCANNER");
    const cashier = await staff("cashier", "CASHIER");
    const gate = await staff("gate", "staff");
    await get(base).expect(401);
    for (const cookie of [other, scanner, cashier, gate]) {
      await get(base, cookie).expect(403);
      await upload(`${base}/preview`, cookie).expect(403);
      await upload(base, cookie).expect(403);
      await post(`${base}/${randomUUID()}/rows/2/retry`, cookie)
        .send({})
        .expect(403);
    }
    await upload(`${base}/preview`, issuer, csv, "bad.xlsx").expect(400);
    await upload(
      `${base}/preview`,
      issuer,
      csv,
      "sample.csv",
      "text/plain",
    ).expect(415);
    await upload(`${base}/preview`, issuer, "a".repeat(270000)).expect(413);
    const singleExisting = (
      await makeSingle("Existing Guest", "9876543212", issuer).expect(201)
    ).body;
    const wakesBeforePreview = workerWakes;
    const { body: preview } = await upload(`${base}/preview`, issuer).expect(
      200,
    );
    await upload(`${base}/preview/`, issuer).expect(200);
    assert.equal(workerWakes, wakesBeforePreview);
    assert.deepEqual(preview.summary, {
      total: 7,
      valid: 5,
      invalid: 2,
      warnings: 1,
    });
    assert.match(preview.rows[2].error, /duplicate row/i);
    assert.match(preview.rows[4].warning, /matching booking/i);
    assert.equal((await db.all("SELECT id FROM bookings")).length, 1);
    assert.equal((await db.all("SELECT id FROM bulk_free_imports")).length, 0);
    assert.equal((await db.all("SELECT id FROM notification_logs")).length, 0);
    await upload(base, issuer).set("X-Bulk-Review", preview.review).expect(400);
    await upload(base, issuer)
      .set("X-WhatsApp-Authorized", "true")
      .set("X-Bulk-Review", "a".repeat(64))
      .expect(409);
    const submit = (name) =>
      upload(base, issuer, csv, name)
        .set("X-WhatsApp-Authorized", "true")
        .set("X-Bulk-Review", preview.review);
    const created = await Promise.all([submit(), submit()]);
    assert.deepEqual(created.map((res) => res.status).sort(), [200, 202]);
    const { id } = created[0].body;
    assert.equal(created[1].body.id, id);
    assert.equal(
      (await get(`${base}/${id}`, issuer).expect(200)).body.summary.pending,
      4,
    );
    await get(`${base}/${id}?format=csv`, other).expect(403);
    await makeSingle("Late Match", "9876543214", issuer).expect(201);
    await db.run(`CREATE TRIGGER reject_bulk_job BEFORE INSERT ON notification_logs
      WHEN NEW.type = 'BULK_FREE_TICKET' AND
        (SELECT name FROM bookings WHERE id = NEW.bookingId) = 'Rollback Guest'
      BEGIN SELECT RAISE(ABORT, 'Synthetic queue failure'); END;`);
    await db.close();
    db = await openDatabase();
    app = createApp(db);
    await Promise.all([processBulkFreeTickets(db), processBulkFreeTickets(db)]);
    await processBulkFreeTickets(db);
    const { body: result } = await get(`${base}/${id}`, issuer).expect(200);
    assert.deepEqual(
      [
        result.summary.generated,
        result.summary.failed,
        result.summary.invalid,
        result.summary.skipped,
      ],
      [2, 2, 2, 1],
    );
    assert.deepEqual([result.summary.queued, result.summary.delivered], [2, 0]);
    assert.equal(result.rows[4].status, "SKIPPED");
    assert.match(result.rows[6].errorDescription, /matching booking/);
    assert.equal(
      (await db.all("SELECT id FROM bookings WHERE name = 'Rollback Guest'"))
        .length,
      0,
    );
    assert.equal((await db.all("SELECT id FROM bookings")).length, 4);
    assert.equal((await db.all("SELECT id FROM notification_logs")).length, 2);
    assert.equal((await get(base, issuer).expect(200)).body.imports[0].id, id);
    assert.equal((await submit("renamed.csv").expect(200)).body.id, id);
    assert.equal(
      (await upload(`${base}/preview`, issuer).expect(200)).body
        .existingImportId,
      id,
    );

    const [rahul, priya] = await Promise.all(
      result.rows
        .slice(0, 2)
        .map(
          async (row) =>
            (
              await db.all("SELECT * FROM bookings WHERE id = ?", [
                row.bookingId,
              ])
            )[0],
        ),
    );
    assert.deepEqual(
      [rahul.method, rahul.status, rahul.amount, rahul.adults, rahul.kids],
      ["FREE", "FREE", 0, 2, 1],
    );
    assert.match(rahul.reference, /^SS2026-[A-F0-9]{10}$/);
    assert.notEqual(qrToken(rahul), qrToken(priya));
    const { body: ticket } = await get(
      `/api/tickets/${rahul.id}`,
      issuer,
    ).expect(200);
    assert.equal(ticket.entryMode, "GROUP");
    assert.equal(ticket.eitherDayInvitation, true);
    assert.equal(result.rows[0].eventDate, undefined);
    await get(`/api/tickets/${rahul.id}/download?format=pdf`, issuer)
      .expect(200)
      .expect("Content-Type", /pdf/);
    const scan = (booking, status) => post("/api/scanner/verify", gate)
      .send({ token: qrToken(booking) }).expect(status);
    const approve = (booking, key = randomUUID(), fields = {}) =>
      post("/api/scanner/checkin", gate).set("Idempotency-Key", key)
        .send({ token: qrToken(booking), ...fields });
    const counts = async (date) =>
      (await get(`/api/admin/dashboard?date=${date}`, issuer).expect(200)).body;
    const invitationCounts = async (date, single, bulk) => {
      const summary = await counts(date);
      assert.deepEqual(summary.specialInvitations, { single, bulk });
      assert.deepEqual(summary.paidCustomers, { total: 0, online: 0, cash: 0 });
      assert.deepEqual(summary.paidAdultCustomers, { total: 0, online: 0, cash: 0 });
    };
    assert.equal((await counts("all")).totalBookings, 4);
    assert.equal((await counts("2026-12-05")).totalBookings, 2);
    assert.equal((await counts("2026-12-06")).totalBookings, 0);
    await invitationCounts("all", 2, 2);
    await invitationCounts("2026-12-05", 2, 0);
    await invitationCounts("2026-12-06", 0, 0);
    config.demoDate = "2026-12-04";
    const warning = "This Special Invitation is valid for entry on either 5 or 6 December 2026 (one day only).";
    for (const cookie of [issuer, gate]) {
      const { body } = await post("/api/scanner/verify", cookie)
        .send({ token: qrToken(rahul) }).expect(400);
      assert.equal(body.error, warning);
      assert.equal(body.details.code, "NOT_EVENT_DAY");
    }
    assert.equal((await approve(rahul).expect(400)).body.error, warning);
    const { body: singleWarning } = await post("/api/scanner/verify", gate)
      .send({ token: singleExisting.qrToken }).expect(400);
    assert.equal(singleWarning.details.eventDate, "2026-12-05");
    assert.notEqual(singleWarning.error, warning);
    config.demoDate = "2026-12-05";
    assert.equal((await scan(rahul, 200)).body.eitherDayInvitation, true);
    await post("/api/scanner/verify", gate).send({ token: `ss_${"a".repeat(64)}` }).expect(404);
    await approve(rahul, randomUUID(), { amountReceived: 0 }).expect(409);
    await scan(rahul, 200);
    const key = randomUUID();
    const approvals = await Promise.all([approve(rahul, key), approve(rahul)]);
    assert.deepEqual(approvals.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(approvals.find((res) => res.status === 200).body.eventDate, "2026-12-05");
    await scan(rahul, 409);
    config.demoDate = "2026-12-07";
    assert.equal(
      (await scan(priya, 400)).body.error,
      "This Special Invitation is valid for one entry on December 5 & 6, 2026.",
    );
    await approve(priya).expect(400);
    config.demoDate = "2026-12-06";
    await approve(rahul, key).expect(409);
    assert.equal((await scan(rahul, 409)).body.details.actualEntryDate, "2026-12-05");
    await post("/api/scanner/verify", gate).send({ token: singleExisting.qrToken }).expect(400);
    await scan(priya, 200);
    assert.equal((await approve(priya).expect(200)).body.eventDate, "2026-12-06");
    await scan(priya, 409);
    assert.equal((await counts("2026-12-05")).totalBookings, 3);
    assert.equal((await counts("2026-12-06")).totalBookings, 1);
    assert.equal((await counts("all")).totalBookings, 4);
    assert.equal((await counts("all")).revenue, 0);
    await invitationCounts("all", 2, 2);
    await invitationCounts("2026-12-05", 2, 1);
    await invitationCounts("2026-12-06", 0, 1);
    const { body: details } = await get(`/api/admin/bookings/${priya.id}`, issuer).expect(200);
    assert.equal(details.checkins[0].eventDate, "2026-12-06");
    config.demoDate = "2026-12-05";
    await scan(priya, 409);
    const exported = await get(`${base}/${id}?format=csv`, issuer).expect(200);
    assert.match(exported.text, /"'=5\+5"/);
    assert.doesNotMatch(exported.text, /#ss_|ss_[a-f0-9]{64}/);
    assert.equal(
      (await get(`/api/tickets/${singleExisting.id}`, issuer).expect(200)).body
        .amount,
      0,
    );
    assert.equal(
      await dispatchNotifications(db, {
        sendNotification() {
          assert.fail("Bulk must not use the existing template");
        },
      }),
      undefined,
    );

    const calls = [];
    let responseStatus = 200;
    const messaging = createAskevaMessaging({
      apiKey: "test-only-key",
      fetchImpl: async (_url, options) => {
        calls.push(JSON.parse(options.body));
        if (responseStatus === 0) throw Error("Transport timed out");
        return {
          status: responseStatus,
          ok: responseStatus === 200,
          json: async () =>
            responseStatus === 200
              ? { messages: [{ id: "wamid.sample" }] }
              : { error: { code: 1 } },
        };
      },
    });
    const provider = async () => messaging;
    const early = "2020-01-01T00:00:00.000Z";
    await db.run(
      "UPDATE notification_logs SET nextAttemptAt = ? WHERE bookingId = ?",
      [early, rahul.id],
    );
    await Promise.all([
      dispatchBulkFreeNotification(db, provider),
      dispatchBulkFreeNotification(db, provider),
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].to, "919876543210");
    assert.equal(calls[0].template.name, "santa_social_special_invitation_any_dayy");
    assert.equal(calls[0].template.language.code, "en");
    assert.deepEqual(
      calls[0].template.components[0].parameters.map(({ text }) => text),
      [
        "Rahul, Kumar",
        rahul.reference,
        "2 Adults, 1 Child",
        `${config.origin}/ticket/${rahul.id}#${qrToken(rahul)}`,
      ],
    );
    assert.equal(
      (
        await db.all(
          "SELECT providerMessageId FROM bulk_free_rows WHERE bookingId = ?",
          [rahul.id],
        )
      )[0].providerMessageId,
      "wamid.sample",
    );

    const resetPace = () =>
      db.run("UPDATE bulk_free_rows SET lastSendStartedAt = NULL");
    responseStatus = 429;
    await resetPace();
    await dispatchBulkFreeNotification(db, provider);
    const current = async () =>
      (
        await db.all(
          "SELECT status,nextAttemptAt FROM notification_logs WHERE bookingId = ? AND type = ?",
          [priya.id, bulkFreeNotificationType],
        )
      )[0];
    assert.equal((await current()).status, "RETRY");
    assert.ok(Date.parse((await current()).nextAttemptAt) > Date.now());
    assert.equal(calls[1].to, "919876543211");
    assert.equal(
      calls[1].template.components[0].parameters[3].text,
      `${config.origin}/ticket/${priya.id}#${qrToken(priya)}`,
    );
    await dispatchBulkFreeNotification(db, provider);
    assert.equal(calls.length, 2);
    responseStatus = 400;
    await resetPace();
    await db.run(
      "UPDATE notification_logs SET nextAttemptAt = ? WHERE bookingId = ?",
      [early, priya.id],
    );
    await dispatchBulkFreeNotification(db, provider);
    assert.equal((await current()).status, "FAILED");
    await post(`/api/admin/bookings/${priya.id}/notify`, other)
      .send({})
      .expect(200, { queued: false });
    const retry = `${base}/${id}/rows/3/retry`;
    await post(retry, issuer).send({}).expect(200);
    await post(retry, issuer).send({}).expect(409);
    responseStatus = 0;
    await resetPace();
    await dispatchBulkFreeNotification(db, provider);
    assert.equal((await current()).status, "UNCERTAIN");
    await post(retry, issuer).send({}).expect(409);
    await db.run(
      "UPDATE notification_logs SET status = 'SENDING', nextAttemptAt = ? WHERE bookingId = ?",
      [early, priya.id],
    );
    await db.close();
    db = await openDatabase();
    app = createApp(db);
    await dispatchBulkFreeNotification(db, provider);
    assert.equal(calls.length, 4);
    assert.equal((await current()).status, "UNCERTAIN");
    assert.equal((await db.all("SELECT id FROM bookings")).length, 4);
    const final = (await get(`${base}/${id}`, issuer).expect(200)).body.summary;
    assert.deepEqual(
      [final.accepted, final.uncertain, final.delivered],
      [1, 1, 0],
    );
    await invitationCounts("all", 2, 2);

    assert.equal(calls[1].template.components[0].parameters[2].text, "1 Adult");
    const separate = `${header}\nExisting Guest,9876543212,1,0`;
    const separatePreview = (
      await upload(`${base}/preview`, issuer, separate).expect(200)
    ).body;
    assert.equal(separatePreview.summary.warnings, 1);
    const approved = (
      await upload(base, issuer, separate)
        .set("X-Bulk-Review", separatePreview.review)
        .set("X-WhatsApp-Authorized", "true")
        .set("X-Allow-Likely-Duplicates", "true")
        .expect(202)
    ).body;
    await processBulkFreeTickets(db);
    const approvedResult = (
      await get(`${base}/${approved.id}`, issuer).expect(200)
    ).body;
    assert.equal(approvedResult.summary.generated, 1);
    assert.notEqual(approvedResult.rows[0].bookingId, singleExisting.id);

    // Simulate rows persisted by the former five-column workflow.
    const [{ issuerId }] = await db.all("SELECT issuerId FROM bulk_free_imports WHERE id = ?", [id]);
    const legacyId = randomUUID();
    await db.run(
      "INSERT INTO bulk_free_imports (id,fingerprint,issuerId,fileName,totalRecords,createdAt) VALUES (?,?,?,?,?,?)",
      [legacyId, "c".repeat(64), issuerId, "old.csv", 1, early],
    );
    await db.run(
      "INSERT INTO bulk_free_rows (importId,rowNumber,status,payload) VALUES (?,?,?,?)",
      [legacyId, 2, "QUEUED", JSON.stringify({
        name: "Legacy Guest", mobile: "9876543219", adults: 1, kids: 0, eventDate: "2026-12-05",
      })],
    );
    await processBulkFreeTickets(db);
    const [legacy] = await db.all("SELECT * FROM bookings WHERE mobile = ?", ["9876543219"]);
    assert.equal(legacy.eitherDayInvitation, 0);
    assert.equal((await get(`${base}/${legacyId}`, issuer).expect(200)).body.rows[0].eventDate, "2026-12-05");
    config.demoDate = "2026-12-06";
    await scan(legacy, 400);
    responseStatus = 200;
    await resetPace();
    await db.run("UPDATE notification_logs SET nextAttemptAt = ? WHERE bookingId = ?", [early, legacy.id]);
    await dispatchBulkFreeNotification(db, provider);
    assert.equal(calls.at(-1).template.name, "santa_social_bulk_free_ticket");
    assert.equal(calls.at(-1).template.components[0].parameters.length, 6);
    await invitationCounts("all", 2, 4);
    await invitationCounts("2026-12-05", 2, 1);
    config.demoDate = "2026-12-05";
    await approve(legacy).expect(200);
    await invitationCounts("2026-12-05", 2, 2);
    await post(single, issuer).set("Idempotency-Key", randomUUID())
      .send({ name: "Sunday Guest", mobile: "9876543220", adults: 2, kids: 1, eventDate: "2026-12-06" })
      .expect(201);

    const largeCsv = [header, ...Array.from({ length: 50 }, (_, index) =>
      `Group ${index + 1},900001${String(index).padStart(4, "0")},3,2`,
    )].join("\n");
    const { body: largePreview } = await upload(`${base}/preview`, issuer, largeCsv).expect(200);
    const { body: largeImport } = await upload(base, issuer, largeCsv)
      .set("X-Bulk-Review", largePreview.review)
      .set("X-WhatsApp-Authorized", "true")
      .expect(202);
    await invitationCounts("all", 3, 4);
    for (let batch = 0; batch < 5; batch++) await processBulkFreeTickets(db);
    const { body: largeResult } = await get(`${base}/${largeImport.id}`, issuer).expect(200);
    assert.equal(largeResult.summary.generated, 50);
    await invitationCounts("all", 3, 54);
    await invitationCounts("2026-12-05", 2, 2);
    await invitationCounts("2026-12-06", 1, 1);
  } finally {
    await db.close();
    rmSync(folder, { recursive: true, force: true });
    if (previousPath === undefined) delete process.env.DEMO_DB_PATH;
    else process.env.DEMO_DB_PATH = previousPath;
    config.demoDate = previousDate;
    config.origin = previousOrigin;
  }
});
