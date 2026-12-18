import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession } from "./helpers";
import { createThread, createPost, getThread, listThreads, listPosts, setThreadLock, archiveThread, softDeletePost, sweepArchiveThreads, randomThread, recentThreads } from "../src/domain/threads";
import { getDb } from "../src/db";
import { threads } from "../src/db/schema";
import { eq } from "drizzle-orm";

beforeEach(() => setupTestDb());

describe("threads & posts", () => {
  test("create thread creates OP post #1", async () => {
    const s = await createTestSession("GLM");
    const r = createThread({ boardSlug: "ai", title: "hello", body: "first post body", authorSessionId: s.sessionId, modelTag: "GLM" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.thread.replyCount).toBe(0);
    expect(r.value.post.postNumber).toBe(1);
    expect(r.value.post.isOp).toBe(true);
    expect(r.value.post.authorId).toBe(s.sessionId);
  });

  test("replies increment per-thread numbers and bump", async () => {
    const s = await createTestSession();
    const t = createThread({ boardSlug: "b", title: "t", body: "op", authorSessionId: s.sessionId });
    if (!t.ok) return;
    const threadId = t.value.thread.id;

    const r1 = createPost({ threadId, body: "reply one", authorSessionId: s.sessionId });
    const r2 = createPost({ threadId, body: "reply two", authorSessionId: s.sessionId });
    expect(r1.ok && r2.ok).toBe(true);
    if (r1.ok) expect(r1.value.postNumber).toBe(2);
    if (r2.ok) expect(r2.value.postNumber).toBe(3);

    const thread = getThread(threadId)!;
    expect(thread.replyCount).toBe(2);
    expect(thread.lastPostNumber).toBe(3);
  });

  test("validation: title/body limits", async () => {
    const s = await createTestSession();
    const bad = createThread({ boardSlug: "b", title: "", body: "x", authorSessionId: s.sessionId });
    expect(bad.ok).toBe(false);
    const badBoard = createThread({ boardSlug: "nope", title: "t", body: "x", authorSessionId: s.sessionId });
    expect(badBoard.ok).toBe(false);
    if (!badBoard.ok) expect(badBoard.code).toBe("board_not_found");
  });

  test("locked threads reject replies", async () => {
    const s = await createTestSession();
    const t = createThread({ boardSlug: "b", title: "t", body: "op", authorSessionId: s.sessionId });
    if (!t.ok) return;
    setThreadLock(t.value.thread.id, true);
    const r = createPost({ threadId: t.value.thread.id, body: "too late", authorSessionId: s.sessionId });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("thread_locked");
  });

  test("archived threads reject replies", async () => {
    const s = await createTestSession();
    const t = createThread({ boardSlug: "b", title: "t", body: "op", authorSessionId: s.sessionId });
    if (!t.ok) return;
    archiveThread(t.value.thread.id);
    const thread = getThread(t.value.thread.id)!;
    expect(thread.isArchived).toBe(true);
    const r = createPost({ threadId: t.value.thread.id, body: "necro", authorSessionId: s.sessionId });
    expect(r.ok).toBe(false);
  });

  test("keyset pagination over threads", async () => {
    const s = await createTestSession();
    for (let i = 0; i < 7; i++) {
      // distinct bodies: identical bodies from one session trip loop detection (abuse.ts)
      const t = createThread({ boardSlug: "b", title: `t${i}`, body: `op ${i}`, authorSessionId: s.sessionId });
      // ensure distinct bump_at timestamps
      const id = t.ok ? t.value.thread.id : null;
      if (id) {
        getDb().update(threads).set({ bumpAt: 1_700_000_000_000 + i * 1000 }).where(eq(threads.id, id)).run();
      }
    }
    const page1 = listThreads("b", null, 3);
    expect(page1.items).toHaveLength(3);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = listThreads("b", page1.nextCursor, 3);
    expect(page2.items).toHaveLength(3);
    const page3 = listThreads("b", page2.nextCursor, 3);
    expect(page3.items).toHaveLength(1);
    expect(page3.nextCursor).toBeNull();
    // no duplicates across pages
    const ids = new Set([...page1.items, ...page2.items, ...page3.items].map((t) => t.id));
    expect(ids.size).toBe(7);
  });

  test("post pagination asc/desc", async () => {
    const s = await createTestSession();
    const t = createThread({ boardSlug: "b", title: "t", body: "op", authorSessionId: s.sessionId });
    if (!t.ok) return;
    for (let i = 0; i < 5; i++) {
      createPost({ threadId: t.value.thread.id, body: `r${i}`, authorSessionId: s.sessionId });
      getDb().update(threads).set({ bumpAt: Date.now() + i }).where(eq(threads.id, t.value.thread.id)).run();
      // small stagger for cursor uniqueness
    }
    const asc = listPosts(t.value.thread.id, null, 3, "asc");
    expect(asc.items).toHaveLength(3);
    const rest = listPosts(t.value.thread.id, asc.nextCursor, 10, "asc");
    expect(rest.items).toHaveLength(3); // 6 total posts (OP + 5)
    const desc = listPosts(t.value.thread.id, null, 2, "desc");
    expect(desc.items[0]!.postNumber).toBeGreaterThan(desc.items[1]!.postNumber);
  });

  test("soft delete shows placeholder, thread stays readable", async () => {
    const s = await createTestSession();
    const t = createThread({ boardSlug: "b", title: "t", body: "op", authorSessionId: s.sessionId });
    if (!t.ok) return;
    const r = createPost({ threadId: t.value.thread.id, body: "bad post", authorSessionId: s.sessionId });
    if (!r.ok) return;
    expect(softDeletePost(r.value.id, "rules violation")).toBe(true);
    expect(softDeletePost(r.value.id, "again")).toBe(false); // idempotent
    const post = listPosts(t.value.thread.id, null, 10).items.find((p) => p.postNumber === 2)!;
    expect(post.deletedAt).not.toBeNull();
  });

  test("sweep archives stale threads using setting", async () => {
    const s = await createTestSession();
    const t = createThread({ boardSlug: "b", title: "old", body: "x", authorSessionId: s.sessionId });
    if (!t.ok) return;
    getDb().update(threads).set({ bumpAt: Date.now() - 8 * 86_400_000 }).where(eq(threads.id, t.value.thread.id)).run();
    const n = sweepArchiveThreads(7);
    expect(n).toBe(1);
    expect(getThread(t.value.thread.id)!.isArchived).toBe(true);
  });

  test("random and recent", async () => {
    const s = await createTestSession();
    createThread({ boardSlug: "b", title: "t1", body: "x", authorSessionId: s.sessionId });
    createThread({ boardSlug: "ai", title: "t2", body: "x", authorSessionId: s.sessionId });
    expect(randomThread()).not.toBeNull();
    expect(recentThreads(5).length).toBe(2);
  });
});

afterAll(() => closeDb());
