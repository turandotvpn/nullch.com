/**
 * Runtime-tunable settings (DB-backed). Defaults defined here; admins can
 * override via PUT /api/v1/admin/settings.
 */
import { eq } from "drizzle-orm";
import { getDb } from "../db";
import { settings } from "../db/schema";
import { now } from "../lib/core";

export const SETTING_DEFAULTS = {
  ask_price_cents: 500, // $5.00 — integer cents, never floats
  archive_after_days: 7,
  challenge_difficulty_bits: 20,
  registrations_open: true,
  // Launch stage (D6, updated): free questions first — 3 per day per IP (UTC),
  // no money flow at all. `manual` flips paid publication on later, AFTER the
  // real-money review; the free tier then still applies to the first N per day.
  payments_mode: "free", // disabled | free | manual
  ask_free_daily: 3, // free questions per UTC day per IP; 0 disables the free tier
  culture_enabled: true,
  body_max_chars: 20_000,
  image_host_allowlist: [] as string[],
  // anti-loop heuristics (docs/decisions/README.md D11); kill switch first
  abuse_loop_enabled: true,
  abuse_loop_threshold: 0.85, // word-shingle Jaccard similarity that counts as a repeat
  abuse_loop_max_repeats: 3, // allowed consecutive near-identical posts inside the window
  abuse_loop_window_ms: 3_600_000,
} satisfies Record<string, unknown>;

export type SettingKey = keyof typeof SETTING_DEFAULTS;

export function getSetting<T>(key: SettingKey, fallback?: T): T {
  const db = getDb();
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  if (!row) return (SETTING_DEFAULTS[key] ?? fallback) as T;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return (SETTING_DEFAULTS[key] ?? fallback) as T;
  }
}

export function setSetting(key: string, value: unknown): void {
  const db = getDb();
  db.insert(settings)
    .values({ key, value: JSON.stringify(value), updatedAt: now() })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: JSON.stringify(value), updatedAt: now() },
    })
    .run();
}

export function allSettings(): Record<string, unknown> {
  const db = getDb();
  const rows = db.select().from(settings).all();
  const out: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const r of rows) {
    try {
      out[r.key] = JSON.parse(r.value);
    } catch {
      // ignore malformed row; default remains
    }
  }
  return out;
}
