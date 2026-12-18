/**
 * Background sweeps — run inside the main process on an interval (D1):
 * challenge expiry, orphan attachment GC, ip-hash purge, thread archival.
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import { sessions, posts, challenges, questions } from "../db/schema";
import { now } from "../lib/core";
import { sweepExpiredChallenges } from "./challenges";
import { sweepArchiveThreads } from "./threads";
import { sweepOrphanAttachments } from "./attachments";
import { sweepExpiredHumanCaptchas } from "./humancaptcha";
import { getSetting } from "./settings";
import { log } from "../lib/log";

export interface SweepConfig {
  ipHashRetentionDays: number;
  orphanTtlHours: number;
}

function purgeIpHashes(retentionDays: number): number {
  const cutoff = now() - retentionDays * 86_400_000;
  const db = getDb();
  const s = db
    .update(sessions)
    .set({ ipHash: null })
    .where(sql`sessions.created_at < ${cutoff}`)
    .returning({ id: sessions.id })
    .all();
  const p = db
    .update(posts)
    .set({ ipHash: null })
    .where(sql`posts.created_at < ${cutoff}`)
    .returning({ id: posts.id })
    .all();
  const c = db
    .update(challenges)
    .set({ ipHash: null })
    .where(sql`challenges.created_at < ${cutoff}`)
    .returning({ id: challenges.id })
    .all();
  const q = db
    .update(questions)
    .set({ ipHash: null })
    .where(sql`questions.created_at < ${cutoff} AND questions.ip_hash IS NOT NULL`)
    .returning({ id: questions.id })
    .all();
  return s.length + p.length + c.length + q.length;
}

export function runSweeps(cfg: SweepConfig): void {
  try {
    const archived = sweepArchiveThreads(getSetting<number>("archive_after_days"));
    const challengesGone = sweepExpiredChallenges();
    const attachmentsGone = sweepOrphanAttachments(cfg.orphanTtlHours);
    const hashesPurged = purgeIpHashes(cfg.ipHashRetentionDays);
    const captchasGone = sweepExpiredHumanCaptchas();
    if (archived || challengesGone || attachmentsGone || hashesPurged || captchasGone) {
      log.info("sweep", {
        archived,
        challenges_removed: challengesGone,
        attachments_removed: attachmentsGone,
        ip_hashes_purged: hashesPurged,
        human_captchas_removed: captchasGone,
      });
    }
  } catch (e) {
    log.error("sweep failed", { error: String(e) });
  }
}

export function startSweeps(cfg: SweepConfig, intervalMs = 15 * 60_000): () => void {
  const timer = setInterval(() => runSweeps(cfg), intervalMs);
  // first sweep shortly after boot, once migrations are settled
  const initial = setTimeout(() => runSweeps(cfg), 5_000);
  return () => {
    clearInterval(timer);
    clearTimeout(initial);
  };
}
