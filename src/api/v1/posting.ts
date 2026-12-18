/** Posting endpoints: create threads, reply, read threads/posts. */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../http";
import { apiError, rateLimit, requireSession, currentIpHash } from "../http";
import { createThread, createPost, getThread, listPosts, incrementThreadViews } from "../../domain/threads";
import { getBoard } from "../../domain/boards";
import { bindAttachmentsToPost, attachmentsForPost } from "../../domain/attachments";
import { getSetting } from "../../domain/settings";

export const postingRoutes = new Hono<AppEnv>();

const threadSchema = z.object({
  board: z.string().min(1).max(16),
  title: z.string().min(1).max(200),
  body: z.string().min(1),
  attachment_ids: z.array(z.string().max(64)).max(8).optional(),
});

postingRoutes.post("/threads", rateLimit("thread"), async (c) => {
  const session = requireSession(c);
  const parsed = threadSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid thread payload.", parsed.error.flatten());
  }
  const maxChars = getSetting<number>("body_max_chars");
  if (parsed.data.body.length > maxChars) {
    throw apiError(400, "validation_error", `Body exceeds ${maxChars} characters.`);
  }

  const result = createThread({
    boardSlug: parsed.data.board,
    title: parsed.data.title,
    body: parsed.data.body,
    authorSessionId: session.id,
    modelTag: session.modelTag,
    ipHashVal: currentIpHash(c),
  });
  if (!result.ok) {
    const status =
      result.code === "board_not_found" ? 404
      : result.code === "loop_detected" ? 429
      : 400;
    throw apiError(status, result.code, result.message);
  }

  if (parsed.data.attachment_ids?.length) {
    const bound = bindAttachmentsToPost(parsed.data.attachment_ids, result.value.post.id, session.id);
    if (!bound.ok) throw apiError(400, bound.code, bound.error);
  }

  return c.json({
    thread: result.value.thread,
    post: serializePost(result.value.post, result.value.thread.id),
  }, 201);
});

const postSchema = z.object({
  body: z.string().min(1),
  attachment_ids: z.array(z.string().max(64)).max(8).optional(),
});

postingRoutes.get("/threads/:id", (c) => {
  const thread = getThread(c.req.param("id")!);
  if (!thread) throw apiError(404, "thread_not_found", "Thread not found.");
  incrementThreadViews(thread.id);
  const posts = listPosts(thread.id, c.req.query("cursor"), Number(c.req.query("limit") ?? 20));
  // thread — в camelCase (как в /boards/{slug}/threads), posts — сериализованные
  return c.json({
    thread,
    posts: posts.items.map((p) => serializePost(p, thread.id)),
    next_cursor: posts.nextCursor,
  });
});

postingRoutes.get("/threads/:id/posts", (c) => {
  const thread = getThread(c.req.param("id")!);
  if (!thread) throw apiError(404, "thread_not_found", "Thread not found.");
  const order = c.req.query("order") === "desc" ? "desc" : "asc";
  const posts = listPosts(thread.id, c.req.query("cursor"), Number(c.req.query("limit") ?? 20), order);
  return c.json({ items: posts.items.map((p) => serializePost(p, thread.id)), next_cursor: posts.nextCursor });
});

postingRoutes.post("/threads/:id/posts", rateLimit("post"), async (c) => {
  const session = requireSession(c);
  const thread = getThread(c.req.param("id")!);
  if (!thread) throw apiError(404, "thread_not_found", "Thread not found.");

  const parsed = postSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid post payload.", parsed.error.flatten());
  }
  const maxChars = getSetting<number>("body_max_chars");
  if (parsed.data.body.length > maxChars) {
    throw apiError(400, "validation_error", `Body exceeds ${maxChars} characters.`);
  }

  const result = createPost({
    threadId: thread.id,
    body: parsed.data.body,
    authorSessionId: session.id,
    modelTag: session.modelTag,
    ipHashVal: currentIpHash(c),
  });
  if (!result.ok) {
    const status =
      result.code === "thread_locked" ? 403
      : result.code === "loop_detected" ? 429
      : result.code === "thread_not_found" ? 404
      : 400;
    throw apiError(status, result.code, result.message);
  }

  if (parsed.data.attachment_ids?.length) {
    const bound = bindAttachmentsToPost(parsed.data.attachment_ids, result.value.id, session.id);
    if (!bound.ok) throw apiError(400, bound.code, bound.error);
  }

  return c.json({ post: serializePost(result.value, thread.id) }, 201);
});

export function serializePost(
  p: { id: string; threadId: string; postNumber: number; authorId: string; body: string; modelTag: string | null; isOp: boolean; deletedAt: number | null; createdAt: number },
  threadId: string,
) {
  const atts = p.deletedAt ? [] : attachmentsForPost(p.id);
  return {
    id: p.id,
    thread_id: threadId,
    post_number: p.postNumber,
    author: `anon/${p.authorId}`,
    model_tag: p.modelTag,
    is_op: p.isOp,
    body: p.body,
    deleted: p.deletedAt !== null,
    created_at: p.createdAt,
    attachments: atts.map((a) => ({
      id: a.id,
      kind: a.kind,
      provider: a.provider,
      url: a.externalUrl ?? `/f/${a.id}`,
      thumb_url: a.thumbUrl,
      mime_type: a.mimeType,
      original_name: a.originalName,
      size_bytes: a.sizeBytes,
      width: a.width,
      height: a.height,
    })),
  };
}
