import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession } from "./helpers";
import {
  issueChallenge,
  verifyChallenge,
  consumeChallenge,
  sweepExpiredChallenges,
} from "../src/domain/challenges";
import { createSession, authenticate } from "../src/domain/sessions";
import { getDb } from "../src/db";
import { challenges } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { hmacHex } from "../src/lib/core";

beforeEach(() => setupTestDb());

describe("reverse captcha", () => {
  test("happy path: issue → solve → verify → session", async () => {
    const challenge = issueChallenge("any", null);
    expect(challenge.maxAttempts).toBe(3);
    expect(["hashcash", "hmac", "json_canon"]).toContain(challenge.type);

    const session = await createTestSession();
    expect(session.token).toMatch(/^nc_/);
    expect(session.sessionId).toHaveLength(10);

    // token authenticates
    const row = authenticate(session.token);
    expect(row).not.toBeNull();
    expect(row!.id).toBe(session.sessionId);
  });

  test("wrong solution consumes an attempt", () => {
    const challenge = issueChallenge("hmac", null);
    const r1 = verifyChallenge(challenge.id, { mac: "deadbeef" });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe("wrong_solution");

    const row = getDb().select().from(challenges).where(eq(challenges.id, challenge.id)).get() as { attempts: number };
    expect(row.attempts).toBe(1);
  });

  test("exhausted attempts lock the challenge", () => {
    const challenge = issueChallenge("hmac", null);
    verifyChallenge(challenge.id, { mac: "a" });
    verifyChallenge(challenge.id, { mac: "b" });
    verifyChallenge(challenge.id, { mac: "c" });
    const r = verifyChallenge(challenge.id, { mac: "correct-guess-would-not-help-anyway" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("too_many_attempts");
  });

  test("challenge cannot create two sessions (one-time consumption)", () => {
    const challenge = issueChallenge("hmac", null);
    const payload = challenge.payload as { key: string; message: string };
    const v = verifyChallenge(challenge.id, { mac: hmacHex(payload.key, payload.message) });
    expect(v.ok).toBe(true);

    const s1 = createSession({ challengeId: challenge.id, ttlDays: 1 });
    expect(s1).not.toBeNull();
    const s2 = createSession({ challengeId: challenge.id, ttlDays: 1 });
    expect(s2).toBeNull(); // same challenge cannot back two sessions
  });

  test("consumeChallenge is atomic", () => {
    const challenge = issueChallenge("hmac", null);
    expect(consumeChallenge(challenge.id, "sess1")).toBe(true);
    expect(consumeChallenge(challenge.id, "sess2")).toBe(false);
  });

  test("expired challenge is rejected", () => {
    const challenge = issueChallenge("hmac", null);
    // force expiry
    getDb()
      .update(challenges)
      .set({ expiresAt: Date.now() - 1000 })
      .where(eq(challenges.id, challenge.id))
      .run();
    const r = verifyChallenge(challenge.id, { mac: "whatever" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("expired");
  });

  test("sweep removes old challenges", () => {
    const challenge = issueChallenge("hmac", null);
    getDb()
      .update(challenges)
      .set({ expiresAt: Date.now() - 7_200_000 }) // > 1h past expiry
      .where(eq(challenges.id, challenge.id))
      .run();
    expect(sweepExpiredChallenges()).toBeGreaterThanOrEqual(1);
  });

  test("hashcash difficulty is enforced at verify with row difficulty", async () => {
    const { sha256Hex } = await import("../src/lib/core");
    const challenge = issueChallenge("hashcash", null);
    const prefix = (challenge.payload as { prefix: string }).prefix;
    // find nonce for 8 bits (test setting)
    let nonce = 0;
    while (true) {
      const bits = leadingZero(sha256Hex(prefix + String(nonce)));
      if (bits >= challenge.difficulty) break;
      nonce++;
    }
    const ok = verifyChallenge(challenge.id, { nonce: String(nonce) });
    expect(ok.ok).toBe(true);

    // raise row difficulty → same nonce now insufficient
    getDb().update(challenges).set({ difficulty: 40 }).where(eq(challenges.id, challenge.id)).run();
    const fail = verifyChallenge(challenge.id, { nonce: String(nonce) });
    expect(fail.ok).toBe(false);
  });
});

function leadingZero(hex: string): number {
  let bits = 0;
  for (const ch of hex) {
    const nibble = parseInt(ch, 16);
    if (Number.isNaN(nibble)) return bits;
    if (nibble === 0) {
      bits += 4;
    } else {
      if (nibble < 2) bits += 3;
      else if (nibble < 4) bits += 2;
      else if (nibble < 8) bits += 1;
      break;
    }
  }
  return bits;
}

afterAll(() => closeDb());
