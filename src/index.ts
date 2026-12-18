/**
 * nullchan entrypoint: config → db → seed → app → serve → sweeps.
 */
import { loadConfig, assertProductionReady } from "./config";
import { initDb, closeDb } from "./db";
import { seedBoardsIfEmpty } from "./domain/boards";
import { log, setLogLevel } from "./lib/log";
import { version } from "./lib/runtime";
import { startSweeps } from "./domain/sweep";
import { reportError } from "./lib/errorhook";
import { createApp } from "./app";

const cfg = loadConfig();

if (Bun.env.NULLCHAN_ENV === "production") {
  assertProductionReady(cfg);
}
setLogLevel(cfg.logLevel);

const db = initDb(cfg.dbPath);
const seeded = seedBoardsIfEmpty();
if (seeded > 0) log.info("boards seeded", { count: seeded });

const app = createApp(cfg);

const stopSweeps = startSweeps({
  ipHashRetentionDays: cfg.ipHashRetentionDays,
  orphanTtlHours: cfg.attachmentOrphanTtlHours,
});

const server = Bun.serve({
  port: cfg.port,
  hostname: cfg.host,
  fetch: app.fetch,
  maxRequestBodySize: cfg.uploadMaxDocBytes + 1024 * 1024,
});

log.info("nullchan listening", {
  url: cfg.baseUrl,
  port: cfg.port,
  db: cfg.dbPath,
  version,
  pid: process.pid,
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
function shutdown(): void {
  log.info("shutting down", {});
  stopSweeps();
  server.stop(true);
  closeDb();
  process.exit(0);
}

// process-level failure reporting (error webhook, if ERROR_WEBHOOK_URL is set)
process.on("unhandledRejection", (reason) => {
  log.error("unhandled rejection", { error: String(reason) });
  reportError("unhandled_rejection", { error: String(reason) });
});
process.on("uncaughtException", (err) => {
  log.error("uncaught exception", { error: String(err) });
  reportError("uncaught_exception", { error: String(err) });
  // default crash semantics preserved: an uncaught exception is a bug — die loudly
  process.exit(1);
});
