/** Error-reporting webhook (ERROR_WEBHOOK_URL): 5xx delivery, 4xx silence, truncation. */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { setupTestDb, closeDb } from "./helpers";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { configureErrorHook, reportError, pendingErrorHooks, errorHookArmed } from "../src/lib/errorhook";
import { apiError } from "../src/api/http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const uploadDir = mkdtempSync(join(tmpdir(), "nullchan-hook-"));

interface Received { url: string; body: Record<string, unknown>; }

let app: ReturnType<typeof createApp>;
let server: ReturnType<typeof Bun.serve>;
let receiverUrl: string;
const received: Received[] = [];

beforeAll(() => {
  setupTestDb();
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      received.push({ url: req.url, body: (await req.json()) as Record<string, unknown> });
      return new Response("ok");
    },
  });
  receiverUrl = `http://localhost:${server.port}`;
  app = createApp(
    loadConfig({
      NULLCHAN_DATA_DIR: uploadDir,
      NULLCHAN_SECRET: "x".repeat(32),
      NULLCHAN_ADMIN_TOKEN: "test-admin-token-0123456789abcdef",
      PAYMENT_ADDRESS: "0xtest",
      IMGUR_ENABLED: "0",
    }),
  );
  // a deliberately broken route: exercises app.onError → reportError
  app.get("/boom/x", () => {
    throw new Error("kaboom in the load-bearing code");
  });
  app.get("/bad-request/x", () => {
    throw apiError(400, "validation_error", "Should not be reported");
  });
});

afterAll(() => {
  configureErrorHook(undefined);
  server.stop(true);
  closeDb();
});

describe("error hook", () => {
  test("disarmed by default", () => {
    configureErrorHook(undefined);
    expect(errorHookArmed()).toBe(false);
  });

  test("5xx requests deliver a compact JSON report to the webhook", async () => {
    configureErrorHook(receiverUrl);
    expect(errorHookArmed()).toBe(true);

    const res = await app.request("/boom/x");
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("internal_error");

    await pendingErrorHooks();
    const reports = received.filter((r) => r.body.kind === "http_5xx");
    expect(reports.length).toBe(1);
    expect(reports[0]!.body.path).toBe("/boom/x");
    expect(reports[0]!.body.status).toBe(500);
    expect(String(reports[0]!.body.error)).toContain("kaboom");
    expect(reports[0]!.body.service).toBe("nullchan");
    expect(reports[0]!.body.request_id).toBeTruthy();
  });

  test("4xx errors are NOT reported (client mistakes are not incidents)", async () => {
    const before = received.length;
    const res = await app.request("/bad-request/x");
    expect(res.status).toBe(400);
    await pendingErrorHooks();
    expect(received.length).toBe(before);
  });

  test("direct reportError works and truncates long error strings", async () => {
    reportError("unhandled_rejection", { error: "x".repeat(600) });
    await pendingErrorHooks();
    const last = received[received.length - 1]!;
    expect(last.body.kind).toBe("unhandled_rejection");
    expect(String(last.body.error).length).toBe(500);
  });

  test("payload carries no request bodies or tokens (metadata only)", async () => {
    await app.request("/boom/x", { method: "POST", body: "SECRET-PAYLOAD" });
    await pendingErrorHooks();
    const raw = received.map((r) => JSON.stringify(r.body)).join(" ");
    expect(raw.includes("SECRET-PAYLOAD")).toBe(false);
  });
});
