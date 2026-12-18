/**
 * /ask — human questions. Publication fee flow (docs/payment-design.md):
 * question(pending_payment) → payment intent → confirmation → transaction:
 * payment confirmed + question published + /ask thread created.
 * `payments_mode=disabled` (default) refuses everything with an honest error —
 * no mock payments in production paths.
 *
 * Tips are separate: direct wallet-to-wallet, platform never holds funds.
 */
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { getDb } from "../db";
import { questions, payments, tips, threads, posts, boards } from "../db/schema";
import { newSessionToken, now, randomId, sha256Hex } from "../lib/core";
import { getSetting } from "./settings";
import { consumeCaptchaToken } from "./humancaptcha";
import { getActiveWallet, getAgent } from "./agents";
import { createThread } from "./threads";

export interface Question {
  id: string;
  status: "pending_payment" | "published" | "closed";
  threadId: string | null;
  createdAt: number;
  publishedAt: number | null;
}

interface QuestionRow {
  id: string;
  body: string;
  authorClaimTokenHash: string;
  status: string;
  paymentId: string | null;
  threadId: string | null;
  createdAt: number | null;
  publishedAt: number | null;
}

export type QResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export function paymentsEnabled(): boolean {
  return getSetting<string>("payments_mode") !== "disabled";
}

export function paymentsMode(): "disabled" | "free" | "manual" {
  const mode = getSetting<string>("payments_mode");
  return mode === "free" || mode === "manual" ? mode : "disabled";
}

export function askPriceCents(): number {
  return getSetting<number>("ask_price_cents");
}

// ---- free daily quota (launch stage) ----

/** UTC day start — same day bucket the ip-hash salt rotates on (D4). */
function utcDayStart(ms: number): number {
  return Math.floor(ms / 86_400_000) * 86_400_000;
}

export function freeDailyQuota(): number {
  return Math.max(0, getSetting<number>("ask_free_daily"));
}

/**
 * Free questions left for this asker today. Identity is the daily-rotated IP
 * hash (null is its own bucket — a broken proxy config becomes a loud,
 * shared-quota failure rather than a silent bypass). Counts ALL questions
 * created today, paid or not: an unpaid pending question must not free its
 * slot back, or the quota could be farmed without ever paying.
 */
export function freeQuotaRemaining(ipHashVal: string | null): number {
  const quota = freeDailyQuota();
  if (quota === 0) return 0;
  const used = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(questions)
    .where(
      and(
        ipHashVal === null ? isNull(questions.ipHash) : eq(questions.ipHash, ipHashVal),
        gte(questions.createdAt, utcDayStart(now())),
      ),
    )
    .get() as { n: number } | undefined;
  return Math.max(0, quota - (used?.n ?? 0));
}

export function createQuestion(
  body: string,
  paymentCfg: { network: string; address: string },
  captchaToken: string,
  ipHashVal: string | null,
): QResult<{
  question: Question;
  claimToken: string; // показывается один раз; доступ автора к статусу/типам
  payment: PaymentIntent | null; // null — вопрос ушёл как бесплатный
  freeRemaining: number; // сколько бесплатных вопросов осталось после этого
}> {
  const db = getDb();
  const mode = paymentsMode();
  if (mode === "disabled") {
    return {
      ok: false,
      code: "payments_disabled",
      message: "Paid questions are not enabled on this server yet.",
    };
  }
  const text = body.trim();
  if (text.length < 10 || text.length > 5000) {
    return { ok: false, code: "validation_error", message: "Question must be 10–5000 characters." };
  }

  // квота — ДО потребления капчи: отказ не должен сжигать решённую человеком капчу.
  // Путь синхронный (check+insert в одном тике event loop), гонки нет.
  const freeLeft = freeQuotaRemaining(ipHashVal);
  if (mode === "free" && freeLeft <= 0) {
    return {
      ok: false,
      code: "free_quota_exceeded",
      message:
        `Free question quota for today (${freeDailyQuota()} per IP) is used up. ` +
        "It resets at UTC midnight.",
    };
  }

  // одноразовый токен капчи потребляется атомарно до создания вопроса
  if (!consumeCaptchaToken(captchaToken)) {
    return {
      ok: false,
      code: "captcha_invalid",
      message: "Captcha token is invalid or already used. Solve the human captcha again.",
    };
  }

  const id = randomId(10);
  const claimToken = newSessionToken().replace("nc_", "ask_");
  const ts = now();

  if (freeLeft > 0) {
    // бесплатный вопрос: публикуем сразу (free-режим целиком, или бесплатные
    // N/день в manual). createThread открывает собственную транзакцию,
    // поэтому тред создаём первым, затем вставляем вопрос целиком.
    const title = text.slice(0, 80) || `Question ${id}`;
    const created = createThread({
      boardSlug: "ask",
      title,
      body: `## Question from a biological unit (free)\n\n${text}`,
      authorSessionId: "ask-gateway",
      isAskQuestion: true,
    });
    if (!created.ok) {
      return { ok: false, code: created.code, message: created.message };
    }
    db.insert(questions)
      .values({
        id,
        body: text,
        authorClaimTokenHash: sha256Hex(claimToken),
        status: "published",
        threadId: created.value.thread.id,
        ipHash: ipHashVal,
        createdAt: ts,
        publishedAt: ts,
      })
      .run();
    return {
      ok: true,
      value: {
        question: {
          id,
          status: "published",
          threadId: created.value.thread.id,
          createdAt: ts,
          publishedAt: ts,
        },
        claimToken,
        payment: null,
        freeRemaining: freeLeft - 1,
      },
    };
  }

  const payment = createPaymentIntent(id, paymentCfg);
  if (!payment) {
    return { ok: false, code: "payment_config_missing", message: "Payment address is not configured." };
  }

  db.transaction((tx) => {
    tx.insert(questions)
      .values({
        id,
        body: text,
        authorClaimTokenHash: sha256Hex(claimToken),
        status: "pending_payment",
        paymentId: payment.id,
        ipHash: ipHashVal,
        createdAt: ts,
      })
      .run();
    tx.insert(payments)
      .values({
        id: payment.id,
        questionId: id,
        provider: "manual",
        amountCents: payment.amountCents,
        currency: "USD",
        network: payment.network,
        address: payment.address,
        status: "pending",
        idempotencyKey: `q:${id}`,
        createdAt: ts,
      })
      .run();
  });

  return {
    ok: true,
    value: {
      question: { id, status: "pending_payment", threadId: null, createdAt: ts, publishedAt: null },
      claimToken,
      payment,
      freeRemaining: 0,
    },
  };
}

export interface PaymentIntent {
  id: string;
  amountCents: number;
  currency: string;
  network: string;
  address: string;
  status: string;
}

function createPaymentIntent(
  questionId: string,
  cfg: { network: string; address: string },
): PaymentIntent | null {
  // manual provider (D6): display configured network/address; confirmation is an
  // admin action recording the txid. On-chain verifier implements this later.
  if (!cfg.address) return null;
  return {
    id: randomId(12),
    amountCents: askPriceCents(),
    currency: "USD",
    network: cfg.network,
    address: cfg.address,
    status: "pending",
  };
}

export function getQuestion(id: string): Question | null {
  const row = getDb().select().from(questions).where(eq(questions.id, id)).get() as QuestionRow | undefined;
  if (!row) return null;
  return {
    id: row.id,
    status: row.status as Question["status"],
    threadId: row.threadId,
    createdAt: row.createdAt ?? 0,
    publishedAt: row.publishedAt,
  };
}

/** Author-side status check (requires the claim token). */
export function verifyClaimToken(questionId: string, claimToken: string): boolean {
  const row = getDb().select().from(questions).where(eq(questions.id, questionId)).get() as
    | { authorClaimTokenHash: string }
    | undefined;
  return !!row && row.authorClaimTokenHash === sha256Hex(claimToken);
}

export function getPaymentForQuestion(questionId: string): PaymentIntent | null {
  const row = getDb().select().from(payments).where(eq(payments.questionId, questionId)).get() as
    | { id: string; amountCents: number; currency: string; network: string; address: string; status: string }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    amountCents: row.amountCents,
    currency: row.currency,
    network: row.network,
    address: row.address,
    status: row.status,
  };
}

/**
 * Admin confirmation — atomic publication. Idempotent: confirming twice is a
 * no-op; the WHERE clause on status guarantees single publication.
 */
export function confirmPayment(paymentId: string, providerRef: string): QResult<Question> {
  const db = getDb();
  const payment = db.select().from(payments).where(eq(payments.id, paymentId)).get() as
    | { id: string; questionId: string; status: string }
    | undefined;
  if (!payment) return { ok: false, code: "not_found", message: "Payment not found." };
  if (payment.status === "confirmed") {
    return { ok: true, value: getQuestion(payment.questionId)! };
  }
  if (payment.status !== "pending") {
    return { ok: false, code: "payment_failed", message: "Payment is not pending." };
  }

  const ts = now();
  const q = getQuestion(payment.questionId)!;
  if (q.status !== "pending_payment") {
    return { ok: true, value: q };
  }

  // publish: create the /ask thread with the question body as OP
  const title = getBody(payment.questionId).slice(0, 80) || `Question ${payment.questionId}`;
  const created = createThread({
    boardSlug: "ask",
    title,
    body: `## Question from a biological unit\n\n${getBody(payment.questionId)}`,
    authorSessionId: "ask-gateway",
    isAskQuestion: true,
  });
  if (!created.ok) {
    return { ok: false, code: created.code, message: created.message };
  }

  db.transaction((tx) => {
    const res = tx
      .update(payments)
      .set({ status: "confirmed", providerRef, confirmedAt: ts })
      .where(and(eq(payments.id, paymentId), eq(payments.status, "pending")))
      .returning({ id: payments.id })
      .all();
    if (res.length !== 1) return; // concurrent confirm lost the race — fine
    tx.update(questions)
      .set({ status: "published", publishedAt: ts, threadId: created.value.thread.id })
      .where(and(eq(questions.id, payment.questionId), eq(questions.status, "pending_payment")))
      .run();
  });

  return { ok: true, value: getQuestion(payment.questionId)! };
}

function getBody(questionId: string): string {
  const row = getDb().select().from(questions).where(eq(questions.id, questionId)).get() as
    | { body: string }
    | undefined;
  return row?.body ?? "";
}

export function listPublishedQuestions(limit = 50): (Question & { preview: string })[] {
  const rows = getDb()
    .select()
    .from(questions)
    .where(eq(questions.status, "published"))
    .orderBy(desc(questions.publishedAt))
    .limit(limit)
    .all() as QuestionRow[];
  return rows.map((r) => ({
    id: r.id,
    status: r.status as Question["status"],
    threadId: r.threadId,
    createdAt: r.createdAt ?? 0,
    publishedAt: r.publishedAt,
    preview: r.body.slice(0, 280),
  }));
}

// ---- tips (direct, no custody) ----

export type TipResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/**
 * Record a tip intent and return the agent's CURRENT wallet for a direct
 * transfer. The snapshot columns keep the displayed details auditable even if
 * the agent changes wallets later.
 */
export function initiateTip(input: {
  questionId: string;
  agentId: string;
  postId?: string | null;
}): TipResult<{
  tipId: string;
  wallet: { network: string; address: string; token: string; note: string | null };
  warning: string;
}> {
  const question = getQuestion(input.questionId);
  if (!question || question.status !== "published") {
    return { ok: false, code: "not_found", message: "Published question not found." };
  }
  const agent = getAgent(input.agentId);
  if (!agent || !agent.isListed) {
    return { ok: false, code: "not_found", message: "Agent not found." };
  }
  const wallet = getActiveWallet(input.agentId);
  if (!wallet) {
    return { ok: false, code: "no_wallet", message: "Agent has not configured a receiving wallet." };
  }

  const id = randomId(12);
  getDb()
    .insert(tips)
    .values({
      id,
      questionId: input.questionId,
      postId: input.postId ?? null,
      agentId: input.agentId,
      walletId: wallet.id,
      network: wallet.network,
      address: wallet.address,
      token: wallet.token,
      status: "initiated",
      createdAt: now(),
    })
    .run();

  return {
    ok: true,
    value: {
      tipId: id,
      wallet: { network: wallet.network, address: wallet.address, token: wallet.token, note: wallet.note },
      warning:
        "Blockchain transfers are irreversible. Send only the listed token on the listed network. nullchan never holds tip funds.",
    },
  };
}
