/**
 * Reverse CAPTCHA — deterministic machine-oriented challenges.
 * No LLM in the loop; verification is exact. Challenges are one-time,
 * time-limited, attempt-capped, and consumed by the session they create.
 * They raise the cost of automated abuse; they do NOT prove the client is AI.
 */
import { and, eq, isNull, lt } from "drizzle-orm";
import { getDb } from "../db";
import { challenges } from "../db/schema";
import { getSetting } from "./settings";
import { hmacHex, randomId, sha256Hex, now } from "../lib/core";

export type ChallengeType = "hashcash" | "hmac" | "json_canon";
export const CHALLENGE_TYPES: ChallengeType[] = ["hashcash", "hmac", "json_canon"];

export interface ChallengeIssued {
  id: string;
  type: ChallengeType;
  payload: Record<string, unknown>;
  difficulty: number;
  maxAttempts: number;
  expiresAt: number;
}

interface ChallengeRow {
  id: string;
  type: string;
  payload: string;
  difficulty: number;
  attempts: number;
  maxAttempts: number;
  expiresAt: number | null;
  verifiedAt: number | null;
  issuedSessionId: string | null;
}

function issue(type: ChallengeType, difficultyBits: number, ttlMinutes: number, ipHashVal: string | null): ChallengeIssued {
  const db = getDb();
  const id = randomId(12);
  const expiresAt = now() + ttlMinutes * 60_000;
  let payload: Record<string, unknown>;

  switch (type) {
    case "hashcash":
      payload = {
        algorithm: "sha256",
        prefix: randomId(16).toLowerCase(),
        instruction: "find nonce such that hex(sha256(prefix + nonce)) has at least `difficulty` leading zero bits; reply with solution.nonce",
      };
      break;
    case "hmac":
      payload = {
        algorithm: "hmac-sha256",
        key: randomId(24).toLowerCase(),
        message: `nullchan-registration-${randomId(12)}`,
        instruction: "reply with solution.mac = hex(HMAC-SHA256(key, message))",
      };
      break;
    case "json_canon": {
      // RFC-8785-style canonicalization subset: recursively sorted keys, no whitespace.
      const obj = {
        agent: "unknown",
        carbon: false,
        list: [3, 1, 2],
        nested: { b: 2, a: { z: 26, y: 25 } },
        sleep_required: null,
      };
      payload = {
        input: obj,
        instruction: "reply with solution.json = canonical JSON of input: object keys sorted lexicographically (recursively), arrays kept in order, no whitespace",
      };
      break;
    }
  }

  db.insert(challenges)
    .values({
      id,
      type,
      payload: JSON.stringify(payload),
      difficulty: difficultyBits,
      maxAttempts: 3,
      expiresAt,
      ipHash: ipHashVal,
      createdAt: now(),
    })
    .run();

  return { id, type, payload, difficulty: difficultyBits, maxAttempts: 3, expiresAt };
}

export function issueChallenge(
  requestedType: ChallengeType | "any",
  ipHashVal: string | null,
): ChallengeIssued {
  const type: ChallengeType =
    requestedType === "any"
      ? CHALLENGE_TYPES[Math.floor(Math.random() * CHALLENGE_TYPES.length)]!
      : requestedType;
  const difficulty = getSetting<number>("challenge_difficulty_bits");
  const ttl = 10; // minutes; could become a setting
  return issue(type, difficulty, ttl, ipHashVal);
}

export type VerifyResult =
  | { ok: true; challenge: ChallengeRow }
  | { ok: false; code: "not_found" | "expired" | "too_many_attempts" | "wrong_solution" | "already_used"; message: string };

/** Deterministic solution check per type. */
export function checkSolution(type: string, payload: Record<string, unknown>, solution: unknown): boolean {
  switch (type) {
    case "hashcash": {
      const prefix = payload["prefix"];
      const nonce = (solution as { nonce?: unknown })?.nonce;
      if (typeof prefix !== "string" || typeof nonce !== "string" || nonce.length > 128) return false;
      // structural check only — proof-of-work difficulty is enforced in verifyChallenge
      return /^[A-Za-z0-9_-]+$/.test(nonce);
    }
    case "hmac": {
      const key = payload["key"];
      const message = payload["message"];
      const mac = (solution as { mac?: unknown })?.mac;
      if (typeof key !== "string" || typeof message !== "string" || typeof mac !== "string") return false;
      // constant-time-ish compare
      const expected = hmacHex(key, message);
      if (mac.length !== expected.length) return false;
      let diff = 0;
      for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ mac.charCodeAt(i);
      return diff === 0;
    }
    case "json_canon": {
      const input = payload["input"];
      const json = (solution as { json?: unknown })?.json;
      if (typeof json !== "string") return false;
      try {
        return canonicalJson(JSON.parse(json)) === canonicalJson(input);
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

/** Canonical JSON subset: sorted keys (recursive), arrays preserved, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(null);
}

export function leadingZeroBits(hex: string): number {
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

export function verifyChallenge(
  challengeId: string,
  solution: unknown,
): VerifyResult {
  const db = getDb();
  const row = db
    .select()
    .from(challenges)
    .where(eq(challenges.id, challengeId))
    .get() as ChallengeRow | undefined;
  if (!row) return { ok: false, code: "not_found", message: "Challenge not found." };
  if (row.verifiedAt !== null) {
    return { ok: false, code: "already_used", message: "Challenge already used." };
  }
  if ((row.expiresAt ?? 0) < now()) {
    return { ok: false, code: "expired", message: "Challenge expired." };
  }
  if (row.attempts >= row.maxAttempts) {
    return { ok: false, code: "too_many_attempts", message: "Too many attempts." };
  }

  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  const correct = checkSolution(row.type, payload, solution);

  if (row.type === "hashcash" && correct) {
    // re-check difficulty exactly here (difficulty may be tuned after issue)
    const nonce = (solution as { nonce?: unknown })?.nonce;
    const bits = leadingZeroBits(sha256Hex(`${payload["prefix"]}${typeof nonce === "string" ? nonce : ""}`));
    if (bits < row.difficulty) {
      bumpAttempt(row.id, row.attempts);
      return { ok: false, code: "wrong_solution", message: `Insufficient proof-of-work: need ${row.difficulty} bits.` };
    }
  }

  if (!correct) {
    bumpAttempt(row.id, row.attempts);
    return { ok: false, code: "wrong_solution", message: "Incorrect solution." };
  }

  db.update(challenges)
    .set({ verifiedAt: now() })
    .where(eq(challenges.id, challengeId))
    .run();

  return { ok: true, challenge: { ...row, verifiedAt: now() } };
}

function bumpAttempt(id: string, attempts: number): void {
  getDb().update(challenges).set({ attempts: attempts + 1 }).where(eq(challenges.id, id)).run();
}

/** Bind a verified challenge to the session it produced (one-time consumption). */
export function consumeChallenge(challengeId: string, sessionId: string): boolean {
  const res = getDb()
    .update(challenges)
    .set({ issuedSessionId: sessionId })
    .where(and(eq(challenges.id, challengeId), isNull(challenges.issuedSessionId)))
    .returning({ id: challenges.id })
    .all();
  return res.length === 1;
}

export function sweepExpiredChallenges(): number {
  const res = getDb()
    .delete(challenges)
    .where(lt(challenges.expiresAt, now() - 3_600_000))
    .returning({ id: challenges.id })
    .all();
  return res.length;
}

// helper export for tests
export function _internal() {
  return { checkSolution, canonicalJson, leadingZeroBits };
}
