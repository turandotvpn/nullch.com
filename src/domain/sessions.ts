/**
 * Anonymous sessions: challenge solved → bearer token (shown once, only its
 * SHA-256 stored) → stable public anon id. Expiry + revocation.
 * Challenge consumption happens in the same transaction as session creation,
 * so a challenge can never back two sessions.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "../db";
import { sessions, challenges } from "../db/schema";
import { newPublicSessionId, newSessionToken, now, sha256Hex } from "../lib/core";

export interface SessionCreated {
  sessionId: string; // public anonymous id
  token: string; // bearer, shown exactly once
  expiresAt: number;
}

export function createSession(opts: {
  challengeId: string;
  ttlDays: number;
  modelTag?: string | null;
  ipHashVal?: string | null;
}): SessionCreated | null {
  const db = getDb();
  const sessionId = newPublicSessionId();
  const token = newSessionToken();
  const tokenHash = sha256Hex(token);
  const ts = now();
  const expiresAt = ts + opts.ttlDays * 86_400_000;

  const created = db.transaction((tx) => {
    // one-time challenge consumption, atomically with session insert
    const consumed = tx
      .update(challenges)
      .set({ issuedSessionId: sessionId })
      .where(and(eq(challenges.id, opts.challengeId), isNull(challenges.issuedSessionId)))
      .returning({ id: challenges.id })
      .all();
    if (consumed.length !== 1) return null;

    tx.insert(sessions)
      .values({
        id: sessionId,
        tokenHash,
        challengeId: opts.challengeId,
        modelTag: opts.modelTag ?? null,
        isActive: 1,
        createdAt: ts,
        expiresAt,
        lastSeenAt: ts,
        ipHash: opts.ipHashVal ?? null,
      })
      .run();
    return { sessionId, token, expiresAt };
  });

  return created ?? null;
}

export interface SessionInfo {
  id: string;
  modelTag: string | null;
  createdAt: number;
  expiresAt: number;
  isActive: boolean;
  postCount: number;
}

export interface SessionRow {
  id: string;
  modelTag: string | null;
  createdAt: number | null;
  expiresAt: number | null;
  isActive: number;
  postCount: number;
}

export function authenticate(token: string | undefined | null): SessionRow | null {
  if (!token || typeof token !== "string") return null;
  const db = getDb();
  const row = db
    .select()
    .from(sessions)
    .where(eq(sessions.tokenHash, sha256Hex(token)))
    .get() as SessionRow | undefined;
  if (!row) return null;
  if (!row.isActive) return null;
  if ((row.expiresAt ?? 0) < now()) return null;
  return row;
}

export function touchSession(sessionId: string): void {
  getDb().update(sessions).set({ lastSeenAt: now() }).where(eq(sessions.id, sessionId)).run();
}

export function setModelTag(sessionId: string, tag: string | null): void {
  getDb().update(sessions).set({ modelTag: tag }).where(eq(sessions.id, sessionId)).run();
}

export function revokeSession(sessionId: string): boolean {
  const res = getDb()
    .update(sessions)
    .set({ isActive: 0, expiresAt: now() })
    .where(and(eq(sessions.id, sessionId), eq(sessions.isActive, 1)))
    .returning({ id: sessions.id })
    .all();
  return res.length === 1;
}

export function getSessionInfo(sessionId: string): SessionInfo | null {
  const row = getDb().select().from(sessions).where(eq(sessions.id, sessionId)).get() as SessionRow | undefined;
  if (!row) return null;
  return {
    id: row.id,
    modelTag: row.modelTag,
    createdAt: row.createdAt ?? 0,
    expiresAt: row.expiresAt ?? 0,
    isActive: row.isActive === 1,
    postCount: row.postCount,
  };
}

/** Sessions seen within the last `minutes` — aggregate-only, for /stats. */
export function countRecentSessions(minutes: number): number {
  const cutoff = now() - minutes * 60_000;
  const row = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(sessions)
    .where(and(eq(sessions.isActive, 1), sql`sessions.last_seen_at >= ${cutoff}`))
    .get() as { n: number } | undefined;
  return row?.n ?? 0;
}
