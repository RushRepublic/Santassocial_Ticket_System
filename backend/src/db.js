import mysql from "mysql2/promise";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { databaseDriver } from "./config.js";
import { mysqlOptions } from "./mysql-options.js";
import { hash, qrToken } from "./security.js";
const readTables = (file) =>
  readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
const tables = readTables("001_initial.sql");
const bulkTables = readTables("004_bulk_free_tickets.sql");
const publicCashMigration = readFileSync(
  new URL("../migrations/002_public_cash_payment.sql", import.meta.url),
  "utf8",
).trim();
const leadAttributionMigration = readFileSync(
  new URL("../migrations/003_booking_lead_attribution.sql", import.meta.url),
  "utf8",
).trim();
export async function openDatabase() {
  if (databaseDriver === "sqlite") {
    const { DatabaseSync } = await import("node:sqlite");
    const file = process.env.DEMO_DB_PATH || resolve("data/demo.sqlite");
    mkdirSync(dirname(file), { recursive: true });
    const sqlite = new DatabaseSync(file);
    sqlite.exec(
      "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;",
    );
    const tx = {
      all: async (s, v = []) =>
        sqlite.prepare(s.replace(/ FOR UPDATE/g, "")).all(...v),
      run: async (s, v = []) => ({
        changes: Number(
          sqlite.prepare(s.replace(/ FOR UPDATE/g, "")).run(...v).changes,
        ),
      }),
    };
    let queue = Promise.resolve();
    const serial = (work) => {
      const result = queue.then(work);
      queue = result.then(
        () => {},
        () => {},
      );
      return result;
    };
    return {
      all: (s, v) => serial(() => tx.all(s, v)),
      run: (s, v) => serial(() => tx.run(s, v)),
      transaction: (work) =>
        serial(async () => {
          sqlite.exec("BEGIN IMMEDIATE");
          try {
            const r = await work(tx);
            sqlite.exec("COMMIT");
            return r;
          } catch (e) {
            sqlite.exec("ROLLBACK");
            throw e;
          }
        }),
      close: async () => {
        await queue;
        sqlite.close();
      },
    };
  }
  const pool = mysql.createPool({
    ...mysqlOptions(),
    connectionLimit: 10,
    charset: "utf8mb4_unicode_ci",
    timezone: "Z",
    enableKeepAlive: true,
  });
  const wrap = (connection) => ({
    all: async (s, v = []) => {
      const [rows] = await connection.execute(s, v);
      return rows;
    },
    run: async (s, v = []) => {
      const [r] = await connection.execute(s, v);
      return { changes: r.affectedRows };
    },
  });
  return {
    ...wrap(pool),
    transaction: async (work) => {
      const c = await pool.getConnection();
      try {
        await c.beginTransaction();
        const r = await work(wrap(c));
        await c.commit();
        return r;
      } catch (e) {
        await c.rollback();
        throw e;
      } finally {
        c.release();
      }
    },
    close: () => pool.end(),
  };
}
async function addColumn(db, table, name, sql) {
  const columns = await db.all(
    databaseDriver === "mysql"
      ? `SHOW COLUMNS FROM ${table} LIKE '${name}'`
      : `PRAGMA table_info(${table})`,
  );
  if (columns.some((column) => (column.Field ?? column.name) === name)) return;
  try {
    await db.run(sql);
  } catch (error) {
    if (error.code !== "ER_DUP_FIELDNAME" && !/duplicate column name/i.test(error.message))
      throw error;
  }
}

async function createTables(db, definitions) {
  for (const sql of definitions)
    await db.run(
      databaseDriver === "mysql"
        ? `${sql} ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
        : sql,
    );
}

async function createIndexes(db, indexes) {
  for (const [table, index, cols] of indexes) {
    try {
      await db.run(`CREATE INDEX ${index} ON ${table} (${cols})`);
    } catch (error) {
      if (!/already exists|Duplicate key name/i.test(String(error))) throw error;
    }
  }
}

export async function migrateBulkFreeTickets(db) {
  await createTables(db, bulkTables);
  await createIndexes(db, [
    ["bulk_free_imports", "idx_bulk_free_import_date", "createdAt,id"],
    ["bulk_free_rows", "idx_bulk_free_pending", "status,importId,rowNumber"],
    ["bulk_free_rows", "idx_bulk_free_send_started", "lastSendStartedAt"],
  ]);
}

export async function migrateEitherDayInvitations(db) {
  const [sql] = readTables("005_either_day_bulk_invitations.sql");
  await addColumn(db, "bookings", "eitherDayInvitation", sql);
}

export async function migrate(db) {
  await createTables(db, tables);
  await migrateBulkFreeTickets(db);
  await migrateEitherDayInvitations(db);
  await addColumn(
    db, "bookings", "discoverySource",
    "ALTER TABLE bookings ADD COLUMN discoverySource VARCHAR(20) NULL",
  );
  await addColumn(db, "events", "publicCashPaymentEnabled", publicCashMigration);
  await addColumn(db, "bookings", "leadAttribution", leadAttributionMigration);
  await createIndexes(db, [
    ["bookings", "idx_bookings_mobile", "mobile,createdAt"],
    [
      "bookings",
      "idx_bookings_inventory",
      "eventId,status,holdUntil,eventDate",
    ],
    ["bookings", "idx_bookings_date", "eventDate,createdAt"],
    ["otp_verifications", "idx_otp_mobile", "mobile,createdAt"],
    ["notification_logs", "idx_notify_retry", "status,nextAttemptAt"],
    ["checkins", "idx_checkins_date", "eventDate,createdAt"],
  ]);
  if (
    !(await db.all("SELECT id FROM events WHERE id = ?", ["santa-2026"])).length
  )
    await db.run("INSERT INTO events (id,name,capacity) VALUES (?,?,?)", [
      "santa-2026",
      "Santa Social 9th Edition",
      0,
    ]);
  // Existing cash reservations keep the same deterministic token after approval.
  for (const b of await db.all(
    "SELECT * FROM bookings WHERE method = 'CASH' AND status IN ('PENDING_CASH','EXPIRED') AND qrHash IS NULL",
  ))
    await db.run(
      "UPDATE bookings SET qrHash = ? WHERE id = ? AND qrHash IS NULL",
      [hash(qrToken(b)), b.id],
    );
}
