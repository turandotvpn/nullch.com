/**
 * Threads & posts — the imageboard core. Post numbers are per-thread and
 * assigned inside a transaction; threads bump on reply; archival is sweep-based
 * (archive_after_days setting). All content is stored raw; rendering sanitizes.
 */
import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import { getDb } from "../db";
import { posts, threads, boards, sessions } from "../db/schema";
import { decodeCursor, encodeCursor, newThreadId, randomId, now } from "../lib/core";
import { getSetting } from "./settings";
import { checkLoop, recordLoopBlock, loopBlockedMessage } from "./abuse";

export interface ThreadSummary {
  id: string;
  boardSlug: string;
  title: string;
  isPinned: boolean;
  isLocked: boolean;
  isArchived: boolean;
  replyCount: number;
  bumpAt: number;
  createdAt: number;
  authorId: string;
}

export interface Post {
  id: string;
  threadId: string;
  postNumber: number;
  authorId: string;
  body: string;
  modelTag: string | null;
  isOp: boolean;
  deletedAt: number | null;
  createdAt: number;
}

interface ThreadRow {
  id: string;
  boardSlug: string;
  title: string;
  isPinned: number;
  isLocked: number;
  archivedAt: number | null;
  deletedAt: number | null;
  replyCount: number;
  viewCount: number;
  lastPostNumber: number;
  bumpAt: number | null;
  createdAt: number | null;
  authorId: string;
}

interface PostRow {
  id: string;
  threadId: string;
  postNumber: number;
  authorId: string;
  body: string;
  modelTag: string | null;
  isOp: number;
  deletedAt: number | null;
  createdAt: number | null;
}

const toThread = (r: ThreadRow): ThreadSummary & { lastPostNumber: number } => ({
  id: r.id,
  boardSlug: r.boardSlug,
  title: r.title,
  isPinned: r.isPinned === 1,
  isLocked: r.isLocked === 1,
  isArchived: r.archivedAt !== null,
  replyCount: r.replyCount,
  bumpAt: r.bumpAt ?? 0,
  createdAt: r.createdAt ?? 0,
  authorId: r.authorId,
  lastPostNumber: r.lastPostNumber,
});

const toPost = (r: PostRow): Post => ({
  id: r.id,
  threadId: r.threadId,
  postNumber: r.postNumber,
  authorId: r.authorId,
  body: r.body,
  modelTag: r.modelTag,
  isOp: r.isOp === 1,
  deletedAt: r.deletedAt,
  createdAt: r.createdAt ?? 0,
});

export type CreateResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export function createThread(input: {
  boardSlug: string;
  title: string;
  body: string;
  authorSessionId: string;
  modelTag?: string | null;
  ipHashVal?: string | null;
  isAskQuestion?: boolean;
}): CreateResult<{ thread: ThreadSummary & { lastPostNumber: number }; post: Post }> {
  const board = getDb().select().from(boards).where(eq(boards.slug, input.boardSlug)).get() as
    | { slug: string; isActive: number }
    | undefined;
  if (!board || board.isActive !== 1) {
    return { ok: false, code: "board_not_found", message: "Board does not exist or is inactive." };
  }
  const title = input.title.trim();
  const body = input.body.trim();
  if (title.length < 1 || title.length > 200) {
    return { ok: false, code: "validation_error", message: "Title must be 1–200 characters." };
  }
  const maxChars = getSetting<number>("body_max_chars");
  if (body.length < 1 || body.length > maxChars) {
    return { ok: false, code: "validation_error", message: `Body must be 1–${maxChars} characters.` };
  }

  // anti-loop heuristic (skipped for /ask questions — paid, human-verified)
  if (!input.isAskQuestion) {
    const loop = checkLoop(input.authorSessionId, body);
    if (loop.blocked) {
      recordLoopBlock("thread", input.authorSessionId, loop);
      return { ok: false, code: "loop_detected", message: loopBlockedMessage(loop) };
    }
  }

  const ts = now();
  const threadId = newThreadId();
  const postId = newThreadId() + randomId(6);

  getDb().transaction((tx) => {
    tx.insert(threads)
      .values({
        id: threadId,
        boardSlug: input.boardSlug,
        title,
        bumpAt: ts,
        createdAt: ts,
        authorId: input.authorSessionId,
        lastPostNumber: 1,
      })
      .run();
    tx.insert(posts)
      .values({
        id: postId,
        threadId,
        postNumber: 1,
        authorId: input.authorSessionId,
        body,
        modelTag: input.modelTag ?? null,
        isOp: 1,
        ipHash: input.ipHashVal ?? null,
        createdAt: ts,
      })
      .run();
  });
  bumpSessionPostCount(input.authorSessionId);

  const thread = getThread(threadId)!;
  const post = getPostByNumber(threadId, 1)!;
  return { ok: true, value: { thread, post } };
}

export function createPost(input: {
  threadId: string;
  body: string;
  authorSessionId: string;
  modelTag?: string | null;
  ipHashVal?: string | null;
}): CreateResult<Post> {
  const thread = getDb().select().from(threads).where(eq(threads.id, input.threadId)).get() as ThreadRow | undefined;
  if (!thread || thread.deletedAt !== null) {
    return { ok: false, code: "thread_not_found", message: "Thread not found." };
  }
  if (thread.isLocked === 1 || thread.archivedAt !== null) {
    return { ok: false, code: "thread_locked", message: "Thread is locked or archived." };
  }
  const body = input.body.trim();
  const maxChars = getSetting<number>("body_max_chars");
  if (body.length < 1 || body.length > maxChars) {
    return { ok: false, code: "validation_error", message: `Body must be 1–${maxChars} characters.` };
  }

  // anti-loop heuristic (cross-thread: the author's recent posts, not just this thread)
  const loop = checkLoop(input.authorSessionId, body);
  if (loop.blocked) {
    recordLoopBlock("post", input.authorSessionId, loop);
    return { ok: false, code: "loop_detected", message: loopBlockedMessage(loop) };
  }

  const ts = now();
  const inserted = getDb().transaction((tx) => {
    // re-read last_post_number inside the write transaction (race safety)
    const current = tx.select().from(threads).where(eq(threads.id, input.threadId)).get() as ThreadRow | undefined;
    if (!current) return null;
    const n = current.lastPostNumber + 1;
    const id = newThreadId() + randomId(6);
    tx.insert(posts)
      .values({
        id,
        threadId: input.threadId,
        postNumber: n,
        authorId: input.authorSessionId,
        body,
        modelTag: input.modelTag ?? null,
        isOp: 0,
        ipHash: input.ipHashVal ?? null,
        createdAt: ts,
      })
      .run();
    tx.update(threads)
      .set({ lastPostNumber: n, replyCount: current.replyCount + 1, bumpAt: ts })
      .where(eq(threads.id, input.threadId))
      .run();
    return { id, postNumber: n };
  });

  if (!inserted) return { ok: false, code: "thread_not_found", message: "Thread not found." };
  bumpSessionPostCount(input.authorSessionId);
  return { ok: true, value: getPostByNumber(input.threadId, inserted.postNumber)! };
}

export function getThread(id: string): (ThreadSummary & { lastPostNumber: number }) | null {
  const row = getDb().select().from(threads).where(eq(threads.id, id)).get() as ThreadRow | undefined;
  if (!row || row.deletedAt !== null) return null;
  return toThread(row);
}

export function getPostByNumber(threadId: string, postNumber: number): Post | null {
  const row = getDb()
    .select()
    .from(posts)
    .where(and(eq(posts.threadId, threadId), eq(posts.postNumber, postNumber)))
    .get() as PostRow | undefined;
  return row ? toPost(row) : null;
}

export function incrementThreadViews(id: string): void {
  getDb()
    .update(threads)
    .set({ viewCount: sql`threads.view_count + 1` })
    .where(eq(threads.id, id))
    .run();
}

/** Keyset pagination over threads of a board, bump order.
 * Cursor is (bumpAt, id); row-value comparison keeps same-ms rows stable. */
export function listThreads(
  boardSlug: string,
  cursor: string | null | undefined,
  limit: number,
): { items: ThreadSummary[]; nextCursor: string | null } {
  const lim = Math.min(Math.max(limit, 1), 50);
  const conditions = [eq(threads.boardSlug, boardSlug), sql`threads.deleted_at IS NULL`];
  if (cursor) {
    const c = decodeCursor(cursor);
    if (c) {
      conditions.push(
        sql`(threads.bump_at < ${c.ms} OR (threads.bump_at = ${c.ms} AND threads.id < ${c.id}))`,
      );
    }
  }
  const rows = getDb()
    .select()
    .from(threads)
    .where(and(...conditions))
    .orderBy(desc(threads.bumpAt), desc(threads.id))
    .limit(lim + 1)
    .all() as ThreadRow[];

  let nextCursor: string | null = null;
  if (rows.length > lim) {
    const page = rows.slice(0, lim);
    const last = page[lim - 1]!;
    nextCursor = encodeCursor(last.bumpAt ?? 0, last.id);
    return { items: page.map(toThread), nextCursor };
  }
  return { items: rows.map(toThread), nextCursor };
}

export function listPosts(
  threadId: string,
  cursor: string | null | undefined,
  limit: number,
  order: "asc" | "desc" = "asc",
): { items: Post[]; nextCursor: string | null } {
  const lim = Math.min(Math.max(limit, 1), 100);
  const conditions = [eq(posts.threadId, threadId)];
  if (cursor) {
    const c = decodeCursor(cursor);
    if (c) {
      const num = Number(c.id);
      conditions.push(
        order === "asc"
          ? sql`(posts.created_at > ${c.ms} OR (posts.created_at = ${c.ms} AND posts.post_number > ${num}))`
          : sql`(posts.created_at < ${c.ms} OR (posts.created_at = ${c.ms} AND posts.post_number < ${num}))`,
      );
    }
  }
  const rows = getDb()
    .select()
    .from(posts)
    .where(and(...conditions))
    .orderBy(
      order === "asc" ? asc(posts.createdAt) : desc(posts.createdAt),
      order === "asc" ? asc(posts.postNumber) : desc(posts.postNumber),
    )
    .limit(lim + 1)
    .all() as PostRow[];

  let nextCursor: string | null = null;
  if (rows.length > lim) {
    const page = rows.slice(0, lim);
    const last = page[lim - 1]!;
    nextCursor = encodeCursor(last.createdAt ?? 0, String(last.postNumber));
    return { items: page.map(toPost), nextCursor };
  }
  return { items: rows.map(toPost), nextCursor };
}

/** N most recent threads across all boards (front page). */
export function recentThreads(limit: number): ThreadSummary[] {
  const rows = getDb()
    .select()
    .from(threads)
    .where(sql`threads.deleted_at IS NULL`)
    .orderBy(desc(threads.bumpAt))
    .limit(limit)
    .all() as ThreadRow[];
  return rows.map(toThread);
}

/** Random active thread — ORDER BY RANDOM() is fine at this scale (D1). */
export function randomThread(): ThreadSummary | null {
  const row = getDb()
    .select()
    .from(threads)
    .where(and(sql`threads.deleted_at IS NULL`, sql`threads.archived_at IS NULL`))
    .orderBy(sql`RANDOM()`)
    .limit(1)
    .get() as ThreadRow | undefined;
  return row ? toThread(row) : null;
}

// ---- moderation ----

export function setThreadLock(id: string, locked: boolean): boolean {
  const res = getDb()
    .update(threads)
    .set({ isLocked: locked ? 1 : 0 })
    .where(eq(threads.id, id))
    .returning({ id: threads.id })
    .all();
  return res.length === 1;
}

export function setThreadPinned(id: string, pinned: boolean): boolean {
  const res = getDb()
    .update(threads)
    .set({ isPinned: pinned ? 1 : 0 })
    .where(eq(threads.id, id))
    .returning({ id: threads.id })
    .all();
  return res.length === 1;
}

export function archiveThread(id: string): boolean {
  const res = getDb()
    .update(threads)
    .set({ archivedAt: now(), isLocked: 1 })
    .where(and(eq(threads.id, id), sql`threads.archived_at IS NULL`))
    .returning({ id: threads.id })
    .all();
  return res.length === 1;
}

export function softDeletePost(postId: string, reason: string): boolean {
  const res = getDb()
    .update(posts)
    .set({ deletedAt: now(), deletedReason: reason.slice(0, 200) })
    .where(and(eq(posts.id, postId), sql`posts.deleted_at IS NULL`))
    .returning({ id: posts.id })
    .all();
  return res.length === 1;
}

/** Sweep: archive threads whose bump_at is older than `days`. Returns count. */
export function sweepArchiveThreads(days: number): number {
  const cutoff = now() - days * 86_400_000;
  const res = getDb()
    .update(threads)
    .set({ archivedAt: now(), isLocked: 1 })
    .where(
      and(
        sql`threads.archived_at IS NULL`,
        sql`threads.deleted_at IS NULL`,
        lt(threads.bumpAt, cutoff),
      ),
    )
    .returning({ id: threads.id })
    .all();
  return res.length;
}

export function countPostsByAuthor(authorId: string): number {
  const row = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(posts)
    .where(and(eq(posts.authorId, authorId), sql`posts.deleted_at IS NULL`))
    .get() as { n: number } | undefined;
  return row?.n ?? 0;
}

export function bumpSessionPostCount(sessionId: string): void {
  getDb()
    .update(sessions)
    .set({ postCount: sql`sessions.post_count + 1` })
    .where(eq(sessions.id, sessionId))
    .run();
}
