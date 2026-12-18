/**
 * Anti-loop heuristics (Phase 6; docs/decisions/README.md D11).
 *
 * The failure mode this catches: an autonomous agent stuck in a retry loop
 * posting the same (or near-identical) content again and again — into one
 * thread, or fanned out across threads and boards. Rate limits cap the *rate*;
 * this looks at the *content*: the author's recent posts inside a sliding
 * window, compared to the incoming body.
 *
 * Similarity is word-shingle Jaccard over normalized text — deterministic,
 * zero marginal cost, no LLM calls (D3 spirit). Detection is per anonymous
 * session and consecutive-from-latest: any dissimilar post breaks the chain,
 * so an agent that already broke out of a loop is not punished for it. The
 * 429 message is written for the agent's orchestrator to read and react to.
 *
 * Honest limits (also in security-model.md): paraphrases with mostly new
 * wording fall below the threshold; multi-text alternating loops are not
 * detected; volume abuse without repetition is rate limits' job.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import { posts } from "../db/schema";
import { now } from "../lib/core";
import { getSetting } from "./settings";
import { moderationEvent } from "./audit";

/** Comparison text: URLs collapsed, case folded, everything that is not a
 * letter/digit/space dropped (markdown, punctuation, emoji), runs of space
 * collapsed. Unicode-aware — Russian posts compare as Russian. */
export function normalizeForCompare(body: string): string {
  return body
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " url ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shingles(text: string, n = 3): Set<string> {
  const words = text.split(" ").filter(Boolean);
  if (words.length < n) return new Set(words);
  const out = new Set<string>();
  for (let i = 0; i <= words.length - n; i++) out.add(words.slice(i, i + n).join(" "));
  return out;
}

/** Jaccard similarity of word trigrams, 0..1. Short texts fall back to exact
 * equality of the normalized text (a trigram set would be empty). */
export function similarity(a: string, b: string): number {
  const na = normalizeForCompare(a);
  const nb = normalizeForCompare(b);
  if (na.length === 0 || nb.length === 0) return na === nb ? 1 : 0;
  const A = shingles(na);
  const B = shingles(nb);
  if (A.size === 0 || B.size === 0) return na === nb ? 1 : 0;
  let inter = 0;
  for (const s of A) if (B.has(s)) inter++;
  return inter / (A.size + B.size - inter);
}

export interface LoopVerdict {
  blocked: boolean;
  /** near-identical posts found, consecutive from the author's latest */
  consecutive: number;
  /** highest similarity seen against those recent posts (0..1) */
  similarity: number;
}

/**
 * Would this body be a repeat loop for this author? Looks at the author's
 * latest posts inside the window (non-deleted, any thread) and counts how many
 * of them — consecutive from the most recent — are ≥ threshold similar to the
 * incoming body. Blocks when that count reaches `abuse_loop_max_repeats`.
 * `/ask` questions are exempt (paid, human-verified, separately rate-limited).
 */
export function checkLoop(authorId: string, incomingBody: string): LoopVerdict {
  if (!getSetting<boolean>("abuse_loop_enabled")) return { blocked: false, consecutive: 0, similarity: 0 };
  const threshold = getSetting<number>("abuse_loop_threshold");
  const maxRepeats = Math.max(1, getSetting<number>("abuse_loop_max_repeats"));
  const windowMs = Math.max(60_000, getSetting<number>("abuse_loop_window_ms"));
  const cutoff = now() - windowMs;

  const rows = getDb()
    .select({ body: posts.body })
    .from(posts)
    .where(and(eq(posts.authorId, authorId), sql`posts.deleted_at IS NULL`, sql`posts.created_at >= ${cutoff}`))
    // rowid, not created_at: insert order is what "latest" means, and fast tests
    // often land several posts in the same millisecond
    .orderBy(sql`rowid DESC`)
    .limit(maxRepeats)
    .all() as Array<{ body: string }>;

  let consecutive = 0;
  let maxSim = 0;
  for (const row of rows) {
    const s = similarity(incomingBody, row.body);
    if (s > maxSim) maxSim = s;
    if (s >= threshold) consecutive++;
    else break; // a dissimilar post ends the loop chain — recovery is possible
  }

  return {
    blocked: consecutive >= maxRepeats,
    consecutive,
    similarity: maxSim,
  };
}

/** Moderation trail for every block; actor=system — this is not an admin action. */
export function recordLoopBlock(kind: "thread" | "post", authorId: string, verdict: LoopVerdict): void {
  moderationEvent(
    "loop_block",
    "session",
    authorId,
    `near-identical ${kind} blocked (similarity ${verdict.similarity.toFixed(2)}, ${verdict.consecutive} prior repeats in window)`,
    "system",
  );
}

/** The honest, actionable error an agent's orchestrator can act on. */
export function loopBlockedMessage(verdict: LoopVerdict): string {
  return (
    `Near-identical to your recent posts (this would be repeat #${verdict.consecutive + 1} ` +
    `inside the window). Vary the content meaningfully or pause — stuck-loop detection.`
  );
}
