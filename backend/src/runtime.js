import { openDatabase, migrate } from "./db.js";
import { seed } from "./setup.js";
import {
  demo,
  maintenanceMode,
  whatsappDemo,
  databaseDriver,
} from "./config.js";
import { maintain } from "./maintenance.js";
import { startNotificationWorker } from "./notification-worker.js";
import { getMessaging } from "./providers.js";
import { missingBulkTables, processBulkFreeTickets } from "./bulk-free-tickets.js";
import { dispatchBulkFreeNotification } from "./bulk-free-delivery.js";

export async function createRuntime() {
  const db = await openDatabase();
  try {
    // Additive session-only migration also runs when APP_MODE is live.
    // Never changes customer, booking, payment or admission records.
    await db.run(
      `CREATE TABLE IF NOT EXISTS revoked_staff_sessions (tokenHash VARCHAR(64) PRIMARY KEY, expiresAt VARCHAR(30) NOT NULL)${databaseDriver === "sqlite" ? "" : " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"}`,
    );
    if (demo) {
      await migrate(db);
      await seed(db);
    }
  } catch (error) {
    await db.close();
    throw error;
  }
  // Live WhatsApp must deliver even when broader maintenance uses cron.
  const notifications = whatsappDemo ? null : startNotificationWorker(db);
  const bulk = startNotificationWorker(db, {
    intervalMs: 5000,
    async dispatch(database) {
      try {
        await processBulkFreeTickets(database);
        await dispatchBulkFreeNotification(database, whatsappDemo ? undefined : getMessaging);
      } catch (error) {
        if (!missingBulkTables(error)) throw error;
      }
    },
    failureMessage: "Bulk free ticket worker could not complete this pass. Queued work will resume.",
  });
  let working = false;
  const timer =
    maintenanceMode === "interval"
      ? setInterval(async () => {
          if (working) return;
          working = true;
          try {
            await maintain(db);
          } catch {
            console.error("Background maintenance failed; will retry.");
          } finally {
            working = false;
          }
        }, 15000)
      : null;
  return {
    db,
    notify: () => Promise.all([notifications?.wake(), bulk.wake()]),
    async close() {
      clearInterval(timer);
      await Promise.all([notifications?.close(), bulk.close()]);
      while (working) await new Promise((resolve) => setTimeout(resolve, 25));
      await db.close();
    },
  };
}
