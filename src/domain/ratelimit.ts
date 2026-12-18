/**
 * DB-backed fixed-window rate limits (see D1 — no Redis until measured need).
 * Buckets: e.g. "post", "thread", "challenge", "read".
 */
import { eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import { rateLimits } from "../db/schema";
import { now } from "../lib/core";

export interface RateRule {
  limit: number;
  windowMs: number;
}

export const RATE_RULES: Record<string, RateRule> = {
  read: { limit: 240, windowMs: 60_000 },
  post: { limit: 8, windowMs: 60_000 },
  thread: { limit: 4, windowMs: 300_000 },
  challenge: { limit: 10, windowMs: 300_000 },
  upload: { limit: 10, windowMs: 300_000 },
  ask: { limit: 3, windowMs: 3_600_000 },
  report: { limit: 5, windowMs: 300_000 },
  captcha: { limit: 15, windowMs: 300_000 },
};

/** Test hook: override a bucket's rule. */
export function _setRule(bucket: string, rule: RateRule): void {
  RATE_RULES[bucket] = rule;
}

export interface RateVerdict {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number; // unix ms
}

export function checkRate(bucket: string, identity: string): RateVerdict {
  const rule = RATE_RULES[bucket] ?? { limit: 60, windowMs: 60_000 };
  const db = getDb();
  const ts = now();
  const windowStart = Math.floor(ts / rule.windowMs) * rule.windowMs;
  const key = `${bucket}:${identity}`;

  const row = db.select().from(rateLimits).where(eq(rateLimits.key, key)).get() as
    | { key: string; windowStart: number; count: number }
    | undefined;

  if (!row || row.windowStart !== windowStart) {
    upsertWindow(key, windowStart);
    return { allowed: true, limit: rule.limit, remaining: rule.limit - 1, resetAt: windowStart + rule.windowMs };
  }

  if (row.count >= rule.limit) {
    return { allowed: false, limit: rule.limit, remaining: 0, resetAt: windowStart + rule.windowMs };
  }

  db.update(rateLimits)
    .set({ count: sql`${rateLimits.count} + 1` })
    .where(eq(rateLimits.key, key))
    .run();
  return {
    allowed: true,
    limit: rule.limit,
    remaining: rule.limit - row.count - 1,
    resetAt: windowStart + rule.windowMs,
  };
}

function upsertWindow(key: string, windowStart: number): void {
  getDb()
    .insert(rateLimits)
    .values({ key, windowStart, count: 1 })
    .onConflictDoUpdate({ target: rateLimits.key, set: { windowStart, count: 1 } })
    .run();
}
