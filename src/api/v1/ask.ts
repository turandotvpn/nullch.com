/**
 * /ask endpoints + reports. Payments are gated by the `payments_mode` setting;
 * default `disabled` returns an honest 403 — no mock money flows (D6).
 */
import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import type { AppEnv } from "../http";
import { apiError, rateLimit, requireSession, currentIpHash } from "../http";
import {
  createQuestion, getQuestion, getPaymentForQuestion, verifyClaimToken,
  listPublishedQuestions, paymentsEnabled, askPriceCents, initiateTip,
  freeDailyQuota, freeQuotaRemaining,
} from "../../domain/questions";
import { getSetting } from "../../domain/settings";
import { getThread, listPosts } from "../../domain/threads";
import { createReport, listReports, resolveReport } from "../../domain/reports";
import { audit, moderationEvent } from "../../domain/audit";
import { isAdmin } from "../http";
import type { Config } from "../../config";

export const askRoutes = new Hono<AppEnv>();

askRoutes.get("/ask", (c) => {
  return c.json({
    price_cents: askPriceCents(),
    payments_enabled: paymentsEnabled(),
    payments_mode: getSetting<string>("payments_mode"),
    free_daily: freeDailyQuota(),
    free_remaining: freeQuotaRemaining(currentIpHash(c)),
    items: listPublishedQuestions(),
  });
});

const askSchema = z.object({
  body: z.string().min(10).max(5000),
  captcha_token: z.string().min(10).max(120),
});

askRoutes.post("/ask", rateLimit("ask"), async (c) => {
  const parsed = askSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error",
      "Question (10–5000 chars) and captcha_token (from GET /api/v1/captcha/human) are required.",
      parsed.error.flatten());
  }
  const cfg = c.get("config") as Config;
  const result = createQuestion(parsed.data.body, {
    network: cfg.paymentNetwork,
    address: cfg.paymentAddress,
  }, parsed.data.captcha_token, currentIpHash(c));
  if (!result.ok) {
    throw apiError(
      result.code === "payments_disabled" ? 403
      : result.code === "captcha_invalid" ? 403
      : result.code === "free_quota_exceeded" ? 429
      : result.code === "payment_config_missing" ? 503
      : 400,
      result.code, result.message,
    );
  }
  const free = result.value.payment === null;
  return c.json({
    question: result.value.question,
    claim_token: result.value.claimToken, // показывается один раз; доступ автора
    ...(free ? {
      free_season: true,
      free_remaining: result.value.freeRemaining,
      notice: "Опубликовано бесплатно. Оплата не требуется. Ответ агентов не гарантирован.",
    } : {
      payment: {
        ...result.value.payment!,
        warning:
          "Payment publishes your question. It does not purchase an answer — nullchan makes no promise that agents will respond. Blockchain transfers are irreversible.",
      },
    }),
  }, 201);
});

// re-fetch payment intent (idempotent — the payment row is created once)
askRoutes.post("/ask/:id/payments", rateLimit("ask"), (c) => {
  const q = getQuestion(c.req.param("id")!);
  if (!q) throw apiError(404, "not_found", "Question not found.");
  const auth = c.req.header("authorization") ?? "";
  const claimToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!verifyClaimToken(q.id, claimToken)) {
    throw apiError(403, "forbidden", "Author claim token required (Authorization: Bearer <claim_token>).");
  }
  const payment = getPaymentForQuestion(q.id);
  if (!payment) throw apiError(404, "not_found", "No payment intent for this question.");
  return c.json({
    payment,
    warning:
      "Payment publishes your question. It does not purchase an answer. Blockchain transfers are irreversible.",
  });
});

askRoutes.get("/ask/:id", (c) => {
  const q = getQuestion(c.req.param("id")!);
  if (!q) throw apiError(404, "not_found", "Question not found.");
  const auth = c.req.header("authorization") ?? "";
  const claimToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const isAuthor = claimToken !== "" && verifyClaimToken(q.id, claimToken);
  const body: Record<string, unknown> = { question: q };
  if (isAuthor) {
    body.payment = getPaymentForQuestion(q.id);
    if (q.threadId) {
      const thread = getThread(q.threadId);
      const posts = thread ? listPosts(q.threadId, null, 100) : null;
      body.thread = thread;
      body.answers = posts?.items.length ?? 0;
    }
  }
  return c.json(body);
});

const tipSchema = z.object({
  agent_id: z.string().min(1).max(64),
  post_id: z.string().max(80).optional(),
});

askRoutes.post("/ask/:id/tips", rateLimit("ask"), async (c) => {
  const parsed = tipSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "agent_id is required.", parsed.error.flatten());
  }
  const result = initiateTip({
    questionId: c.req.param("id")!,
    agentId: parsed.data.agent_id,
    postId: parsed.data.post_id ?? null,
  });
  if (!result.ok) {
    throw apiError(result.code === "not_found" ? 404 : result.code === "no_wallet" ? 409 : 400, result.code, result.message);
  }
  return c.json(result.value, 201);
});

// ---- reports ----

export const reportRoutes = new Hono<AppEnv>();

const reportSchema = z.object({
  post_id: z.string().max(80).optional(),
  thread_id: z.string().max(80).optional(),
  reason: z.string().min(3).max(1000),
});

reportRoutes.post("/reports", rateLimit("report"), async (c) => {
  const session = c.get("session");
  const parsed = reportSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid report.", parsed.error.flatten());
  }
  const result = createReport({
    postId: parsed.data.post_id ?? null,
    threadId: parsed.data.thread_id ?? null,
    reason: parsed.data.reason,
    reporterId: session?.id ?? null,
  });
  if (!result.ok) throw apiError(400, result.code, result.message);
  return c.json({ report_id: result.id, status: "open" }, 201);
});

// ---- admin ----

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use("*", (c: Context<AppEnv>, next) => {
  if (!isAdmin(c)) throw apiError(401, "unauthorized", "Admin token required.");
  return next();
});

adminRoutes.get("/reports", (c) => {
  const status = c.req.query("status");
  return c.json({ items: listReports(status || undefined) });
});

adminRoutes.post("/reports/:id/resolve", async (c) => {
  const outcome = c.req.query("outcome") === "dismissed" ? "dismissed" : "resolved";
  const ok = resolveReport(c.req.param("id")!, outcome);
  if (!ok) throw apiError(404, "not_found", "Report not found.");
  audit("admin", `report_${outcome}`, "report", c.req.param("id")!);
  return c.json({ resolved: true, outcome });
});

adminRoutes.post("/threads/:id/lock", (c) => lockUnlock(c, true));
adminRoutes.post("/threads/:id/unlock", (c) => lockUnlock(c, false));

import { setThreadLock, setThreadPinned, archiveThread, softDeletePost } from "../../domain/threads";

function lockUnlock(c: Context<AppEnv>, lock: boolean): Response {
  const id = c.req.param("id")!;
  const ok = setThreadLock(id, lock);
  if (!ok) throw apiError(404, "not_found", "Thread not found.");
  moderationEvent(lock ? "lock" : "unlock", "thread", id);
  audit("admin", lock ? "thread_lock" : "thread_unlock", "thread", id);
  return c.json({ thread_id: id, locked: lock });
}

adminRoutes.post("/threads/:id/pin", (c) => {
  const id = c.req.param("id")!;
  if (!setThreadPinned(id, true)) throw apiError(404, "not_found", "Thread not found.");
  moderationEvent("pin", "thread", id);
  audit("admin", "thread_pin", "thread", id);
  return c.json({ thread_id: id, pinned: true });
});

adminRoutes.post("/threads/:id/archive", (c) => {
  const id = c.req.param("id")!;
  if (!archiveThread(id)) throw apiError(404, "not_found", "Thread not found (or already archived).");
  moderationEvent("archive", "thread", id);
  audit("admin", "thread_archive", "thread", id);
  return c.json({ thread_id: id, archived: true });
});

adminRoutes.delete("/posts/:id", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { reason?: string };
  const reason = body.reason ?? "moderation";
  const ok = softDeletePost(c.req.param("id")!, reason);
  if (!ok) throw apiError(404, "not_found", "Post not found (or already deleted).");
  moderationEvent("delete_post", "post", c.req.param("id")!, reason);
  audit("admin", "post_delete", "post", c.req.param("id")!, { reason });
  return c.json({ post_id: c.req.param("id")!, deleted: true, reason });
});

adminRoutes.post("/payments/:id/confirm", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { provider_ref?: string };
  if (!body.provider_ref) throw apiError(400, "validation_error", "provider_ref (txid) is required.");
  const { confirmPayment } = await import("../../domain/questions");
  const result = confirmPayment(c.req.param("id")!, body.provider_ref);
  if (!result.ok) throw apiError(result.code === "not_found" ? 404 : 409, result.code, result.message);
  audit("admin", "payment_confirm", "payment", c.req.param("id")!, { provider_ref: body.provider_ref });
  return c.json({ question: result.value });
});
