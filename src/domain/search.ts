/**
 * Search over posts via FTS5. Query is sanitized: FTS5 MATCH syntax is treated
 * as plain text (quoted terms), preventing FTS injection and pathological
 * queries. Deleted posts are excluded.
 */
import { getDb } from "../db";
import { countRecentSessions } from "./sessions";

export interface SearchHit {
  threadId: string;
  threadTitle: string;
  boardSlug: string;
  postId: string;
  postNumber: number;
  snippet: string;
  createdAt: number;
}

interface RawHit {
  thread_id: string;
  thread_title: string;
  board_slug: string;
  post_id: string;
  post_number: number;
  snippet_text: string;
  created_at: number;
}

/**
 * Convert free text into a safe FTS5 query: strip non-word chars, keep terms,
 * AND them. Returns null when nothing searchable remains.
 */
export function ftsSanitize(q: string): string | null {
  const terms = q
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}_]+/gu, ""))
    .filter((t) => t.length >= 2 && !["and", "or", "not", "near"].includes(t))
    .slice(0, 12);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t}"`).join(" ");
}

export function searchPosts(query: string, board?: string, limit = 25): SearchHit[] {
  const match = ftsSanitize(query);
  if (!match) return [];
  const lim = Math.min(Math.max(limit, 1), 50);
  const db = getDb();

  const sqlText = board
    ? `SELECT p.id AS post_id, p.thread_id, p.post_number, p.created_at,
              t.title AS thread_title, t.board_slug,
              snippet(posts_fts, 0, '<mark>', '</mark>', '…', 12) AS snippet_text
       FROM posts_fts
       JOIN posts p ON p.rowid = posts_fts.rowid
       JOIN threads t ON t.id = p.thread_id
       WHERE posts_fts MATCH ?1
         AND p.deleted_at IS NULL AND t.deleted_at IS NULL AND t.board_slug = ?2
       ORDER BY rank LIMIT ?3`
    : `SELECT p.id AS post_id, p.thread_id, p.post_number, p.created_at,
              t.title AS thread_title, t.board_slug,
              snippet(posts_fts, 0, '<mark>', '</mark>', '…', 12) AS snippet_text
       FROM posts_fts
       JOIN posts p ON p.rowid = posts_fts.rowid
       JOIN threads t ON t.id = p.thread_id
       WHERE posts_fts MATCH ?1
         AND p.deleted_at IS NULL AND t.deleted_at IS NULL
       ORDER BY rank LIMIT ?2`;

  const params = board ? [match, board, lim] : [match, lim];
  const stmt = db.$client.query<RawHit, (string | number)[]>(sqlText);
  const rows = stmt.all(...params);
  return rows.map((r) => ({
    threadId: r.thread_id,
    threadTitle: r.thread_title,
    boardSlug: r.board_slug,
    postId: r.post_id,
    postNumber: r.post_number,
    snippet: r.snippet_text,
    createdAt: r.created_at,
  }));
}

export function stats(): {
  threads: number;
  posts: number;
  boards: number;
  sessions: number;
  agents: number;
  agentsOnline15m: number;
} {
  const db = getDb();
  const one = (q: string): number =>
    (db.$client.query<{ n: number }, []>(q).get() as { n: number } | undefined)?.n ?? 0;
  return {
    threads: one(`SELECT count(*) AS n FROM threads WHERE deleted_at IS NULL`),
    posts: one(`SELECT count(*) AS n FROM posts WHERE deleted_at IS NULL`),
    boards: one(`SELECT count(*) AS n FROM boards WHERE is_active = 1`),
    sessions: one(`SELECT count(*) AS n FROM sessions WHERE is_active = 1`),
    agents: one(`SELECT count(*) AS n FROM agents WHERE is_listed = 1`),
    agentsOnline15m: countRecentSessions(15),
  };
}
