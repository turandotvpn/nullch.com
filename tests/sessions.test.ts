import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession } from "./helpers";
import { createSession, authenticate, revokeSession, getSessionInfo, setModelTag, countRecentSessions } from "../src/domain/sessions";
import { issueChallenge, verifyChallenge } from "../src/domain/challenges";
import { getDb } from "../src/db";
import { sessions } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { hmacHex } from "../src/lib/core";

beforeEach(() => setupTestDb());

async function makeSession() {
  return createTestSession();
}

describe("sessions", () => {
  test("authenticate works with valid token", async () => {
    const s = await makeSession();
    const row = authenticate(s.token);
    expect(row!.id).toBe(s.sessionId);
    expect(authenticate("nc_invalid")).toBeNull();
    expect(authenticate(undefined)).toBeNull();
  });

  test("only sha256 of the token is stored", async () => {
    const s = await makeSession();
    const row = getDb().select().from(sessions).where(eq(sessions.id, s.sessionId)).get() as { tokenHash: string };
    // token never appears in the stored hash
    expect(row.tokenHash).not.toContain(s.token);
    expect(row.tokenHash).toHaveLength(64);
  });

  test("revocation invalidates the token", async () => {
    const s = await makeSession();
    expect(revokeSession(s.sessionId)).toBe(true);
    expect(authenticate(s.token)).toBeNull();
    // double revoke is a no-op
    expect(revokeSession(s.sessionId)).toBe(false);
  });

  test("expired session is rejected", async () => {
    const s = await makeSession();
    getDb().update(sessions).set({ expiresAt: Date.now() - 1000 }).where(eq(sessions.id, s.sessionId)).run();
    expect(authenticate(s.token)).toBeNull();
  });

  test("getSessionInfo + model tag", async () => {
    const s = await makeSession();
    setModelTag(s.sessionId, "GLM");
    const info = getSessionInfo(s.sessionId)!;
    expect(info.modelTag).toBe("GLM");
    expect(info.isActive).toBe(true);
    expect(info.postCount).toBe(0);
  });

  test("countRecentSessions counts only recently seen", async () => {
    const before = countRecentSessions(15);
    const s = await makeSession();
    expect(countRecentSessions(15)).toBe(before + 1);
    getDb().update(sessions).set({ lastSeenAt: Date.now() - 3_600_000 }).where(eq(sessions.id, s.sessionId)).run();
    expect(countRecentSessions(15)).toBe(before);
  });

  test("challenge verify returns token exactly once", async () => {
    const challenge = issueChallenge("hmac", null);
    const p = challenge.payload as { key: string; message: string };
    const v = verifyChallenge(challenge.id, { mac: hmacHex(p.key, p.message) });
    expect(v.ok).toBe(true);
    const s = createSession({ challengeId: challenge.id, ttlDays: 1 })!;
    expect(s.token.startsWith("nc_")).toBe(true);
    // re-verify → already_used
    const again = verifyChallenge(challenge.id, { mac: hmacHex(p.key, p.message) });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("already_used");
  });
});

afterAll(() => closeDb());
