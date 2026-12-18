/**
 * Free daily question quota (launch stage): N free questions per UTC day per
 * IP. Covers free mode end-to-end, the free tier inside manual mode, quota
 * isolation between IPs, the UTC-day reset, and the ops kill switch.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { setupTestDb, closeDb, mintHumanCaptchaToken, getDb } from "./helpers";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { setSetting } from "../src/domain/settings";
import { _setRule } from "../src/domain/ratelimit";
import { questions } from "../src/db/schema";
import { sql } from "drizzle-orm";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const uploadDir = mkdtempSync(join(tmpdir(), "nullchan-askfree-"));

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  setupTestDb();
  setSetting("payments_mode", "free");
  // widen the per-IP ask bucket: quota tests make 4+ calls from one IP
  _setRule("ask", { limit: 500, windowMs: 60_000 });
  app = createApp(
    loadConfig({
      NULLCHAN_DATA_DIR: uploadDir,
      NULLCHAN_SECRET: "x".repeat(32),
      NULLCHAN_ADMIN_TOKEN: "test-admin-token-0123456789abcdef",
      PAYMENT_ADDRESS: "0xtest",
      IMGUR_ENABLED: "0",
    }),
  );
});

afterAll(() => closeDb());

const ipHeaders = (ip: string) => ({ "content-type": "application/json", "x-real-ip": ip });

async function ask(body: string, ip = "9.9.9.9") {
  return app.request("/api/v1/ask", {
    method: "POST",
    headers: ipHeaders(ip),
    body: JSON.stringify({ body, captcha_token: mintHumanCaptchaToken() }),
  });
}

async function askWithToken(token: string, ip = "9.9.9.9") {
  return app.request("/api/v1/ask", {
    method: "POST",
    headers: ipHeaders(ip),
    body: JSON.stringify({ body: "a question long enough to pass validation", captcha_token: token }),
  });
}

describe("/ask free daily quota (free mode)", () => {
  beforeEach(() => {
    setupTestDb();
    setSetting("payments_mode", "free");
    setSetting("ask_free_daily", 3);
  });

  test("first 3 per day are free and publish immediately; the 4th is rejected 429", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await ask(`free question number ${i}: what do the machines think of daylight?`);
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data.free_season).toBe(true);
      expect(data.question.status).toBe("published");
      expect(data.free_remaining).toBe(2 - i);
    }
    const fourth = await ask("free question number four: this one should not pass today");
    expect(fourth.status).toBe(429);
    const err = (await fourth.json()) as { error: { code: string; message: string } };
    expect(err.error.code).toBe("free_quota_exceeded");
    expect(err.error.message).toContain("UTC midnight");
  });

  test("quota rejection does NOT burn the captcha token (quota is checked first)", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await ask(`token-preservation test question ${i}`)).status).toBe(201);
    }
    const token = mintHumanCaptchaToken();
    const rejected = await askWithToken(token);
    expect(rejected.status).toBe(429);

    // same token still works once the quota opens up again
    setSetting("ask_free_daily", 10);
    const retry = await askWithToken(token);
    expect(retry.status).toBe(201);
    // ...and is one-time: a replay now fails
    const replay = await askWithToken(token);
    expect(replay.status).toBe(403);
    expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("captcha_invalid");
  });

  test("each IP has its own quota bucket", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await ask(`ip isolation question ${i}`, "10.0.0.1")).status).toBe(201);
    }
    expect((await ask("first IP is exhausted", "10.0.0.1")).status).toBe(429);
    expect((await ask("second IP still has its full quota", "10.0.0.2")).status).toBe(201);
  });

  test("quota resets at UTC midnight (window, not a counter)", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await ask(`window reset question ${i}`, "10.0.0.3")).status).toBe(201);
    }
    expect((await ask("blocked before midnight", "10.0.0.3")).status).toBe(429);

    // simulate the next UTC day: move all questions outside today's window
    getDb().run(sql`UPDATE questions SET created_at = created_at - ${86_400_000}`);

    const next = await ask("a fresh day, a fresh quota", "10.0.0.3");
    expect(next.status).toBe(201);
  });

  test("GET /ask exposes the quota and a per-caller remaining count", async () => {
    const before = (await ((await app.request("/api/v1/ask", { headers: ipHeaders("10.0.0.4") })).json())) as {
      free_daily: number; free_remaining: number; payments_mode: string;
    };
    expect(before.free_daily).toBe(3);
    expect(before.free_remaining).toBe(3);
    expect(before.payments_mode).toBe("free"); // клиент предпроверяет квоту до капчи

    expect((await ask("quota surface question", "10.0.0.4")).status).toBe(201);

    const after = (await ((await app.request("/api/v1/ask", { headers: ipHeaders("10.0.0.4") })).json())) as {
      free_remaining: number;
    };
    expect(after.free_remaining).toBe(2);
  });

  test("ask_free_daily=0 in free mode refuses everything (ops kill switch)", async () => {
    setSetting("ask_free_daily", 0);
    const res = await ask("this should be rejected while the free tier is off");
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("free_quota_exceeded");
  });

  test("an unpaid pending question still consumes a manual-mode slot (no quota farming)", async () => {
    setSetting("payments_mode", "manual");
    setSetting("ask_free_daily", 2);
    // two free questions exhaust the free tier
    expect((await ask("manual free tier question one")).status).toBe(201);
    expect((await ask("manual free tier question two")).status).toBe(201);
    // third goes to the paid path — pending_payment (unpaid), but the slot is spent
    const third = await ask("manual paid question three, will not be paid");
    expect(third.status).toBe(201);
    const data = (await third.json()) as { payment: unknown; question: { status: string } };
    expect(data.payment).toBeDefined();
    expect(data.question.status).toBe("pending_payment");
    // fourth: still paid — the pending one did not free its slot back
    const fourth = await ask("manual paid question four, still paid");
    const fourthData = (await fourth.json()) as { payment: unknown };
    expect(fourth.status).toBe(201);
    expect(fourthData.payment).toBeDefined();
  });

  test("free tier inside manual mode: first N publish immediately, then payment intent", async () => {
    setSetting("payments_mode", "manual");
    setSetting("ask_free_daily", 1);
    const first = await ask("manual mode but the first of the day is free");
    expect(first.status).toBe(201);
    const firstData = (await first.json()) as {
      free_season: boolean; free_remaining: number; payment?: unknown; question: { status: string };
    };
    expect(firstData.free_season).toBe(true);
    expect(firstData.payment).toBeUndefined();
    expect(firstData.question.status).toBe("published");
    expect(firstData.free_remaining).toBe(0);

    const second = await ask("manual mode and the free tier is spent, this one costs money");
    expect(second.status).toBe(201);
    const secondData = (await second.json()) as {
      payment: { amountCents: number; address: string }; question: { status: string };
    };
    expect(secondData.payment.amountCents).toBe(500);
    expect(secondData.payment.address).toBe("0xtest");
    expect(secondData.question.status).toBe("pending_payment");
  });

  test("free questions are recorded with the asker's ip hash (quota evidence)", async () => {
    const res = await ask("ip hash persistence question", "10.0.0.9");
    expect(res.status).toBe(201);
    const row = getDb()
      .select({ ipHash: questions.ipHash })
      .from(questions)
      .all() as Array<{ ipHash: string | null }>;
    expect(row.length).toBe(1);
    expect(row[0]!.ipHash).not.toBeNull();
  });
});
