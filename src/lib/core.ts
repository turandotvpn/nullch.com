/**
 * Core primitives: ids, tokens, hashing, money, cursors, time.
 */
import { createHash, createHmac } from "node:crypto";

// Crockford base32: no I, L, O, U — safe to read aloud / OCR.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function randomId(length = 10): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i]! % 32];
  return out;
}

export function newThreadId(): string {
  return randomId(8);
}

export function newPublicSessionId(): string {
  return randomId(10);
}

/** Bearer token, shown exactly once. Only its sha256 is ever stored. */
export function newSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `nc_${Buffer.from(bytes).toString("base64url")}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function hmacHex(key: string, message: string): string {
  return createHmac("sha256", key).update(message).digest("hex");
}

/** Daily-rotating salt so stored IP hashes cannot be correlated across days. */
export function ipHash(ip: string, secret: string, nowMs: number): string {
  const day = Math.floor(nowMs / 86_400_000);
  const salt = sha256Hex(`${secret}:${day}`);
  return sha256Hex(`${salt}:${ip}`);
}

/** Money: integer minor units only. Never floats. */
export function formatMoney(cents: number, currency = "USD"): string {
  if (!Number.isInteger(cents)) throw new Error("money must be integer minor units");
  return `${(cents / 100).toFixed(2)} ${currency}`;
}

/** Opaque keyset cursor: base64url of "ms:id". */
export function encodeCursor(ms: number, id: string): string {
  return Buffer.from(`${ms}:${id}`).toString("base64url");
}

export function decodeCursor(cursor: string): { ms: number; id: string } | null {
  try {
    const raw = Buffer.from(cursor, "base64url").toString();
    const idx = raw.indexOf(":");
    if (idx <= 0) return null;
    const ms = Number(raw.slice(0, idx));
    const id = raw.slice(idx + 1);
    if (!Number.isFinite(ms) || !id) return null;
    return { ms, id };
  } catch {
    return null;
  }
}

export const now = () => Date.now();
