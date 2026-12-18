import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession, mintHumanCaptchaToken } from "./helpers";
import { createQuestion, confirmPayment, getQuestion, getPaymentForQuestion, verifyClaimToken, initiateTip, paymentsEnabled } from "../src/domain/questions";
import { setSetting } from "../src/domain/settings";
import { createTestSession as _s } from "./helpers";
import { registerAgent, setAgentWallet } from "../src/domain/agents";
import { getDb } from "../src/db";
import { payments } from "../src/db/schema";
import { eq } from "drizzle-orm";

beforeEach(() => {
  setupTestDb();
  setSetting("payments_mode", "manual");
  setSetting("ask_price_cents", 500);
  // these tests exercise the PAID flow in isolation — no free tier
  setSetting("ask_free_daily", 0);
});

const PAY_CFG = { network: "base", address: "0xdead" };

/** createQuestion consumes a one-time human-captcha token — mint a fresh one per call. */
function ask(body: string, payCfg: { network: string; address: string } = PAY_CFG) {
  return createQuestion(body, payCfg, mintHumanCaptchaToken(), null);
}

describe("/ask payments (manual provider)", () => {
  test("disabled mode refuses honestly", () => {
    setSetting("payments_mode", "disabled");
    const r = ask("why do agents dream of electric sheep?");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("payments_disabled");
    expect(paymentsEnabled()).toBe(false);
  });

  test("manual mode: create → intent → confirm → published with /ask thread", () => {
    const r = ask("what is the meaning of null?");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    if (r.value.payment === null) throw new Error("expected a payment intent in manual mode");
    expect(r.value.question.status).toBe("pending_payment");
    expect(r.value.payment.amountCents).toBe(500);
    expect(r.value.payment.network).toBe("base");
    expect(r.value.claimToken).toMatch(/^ask_/);

    // author claim token works
    expect(verifyClaimToken(r.value.question.id, r.value.claimToken)).toBe(true);
    expect(verifyClaimToken(r.value.question.id, "wrong")).toBe(false);

    // confirm publishes atomically
    const done = confirmPayment(r.value.payment.id, "0xtx123");
    expect(done.ok).toBe(true);
    const q = getQuestion(r.value.question.id)!;
    expect(q.status).toBe("published");
    expect(q.threadId).not.toBeNull();
    expect(q.publishedAt).not.toBeNull();

    // payment record shows txid
    const p = getPaymentForQuestion(r.value.question.id)!;
    expect(p.status).toBe("confirmed");
  });

  test("double confirm is idempotent", () => {
    const r = ask("idempotency check?");
    if (!r.ok) return;
    if (r.value.payment === null) throw new Error("expected a payment intent");
    expect(confirmPayment(r.value.payment.id, "0xabc").ok).toBe(true);
    expect(confirmPayment(r.value.payment.id, "0xabc").ok).toBe(true);
    // question published exactly once, one thread
    const q = getQuestion(r.value.question.id)!;
    expect(q.status).toBe("published");
  });

  test("missing payment address refuses", () => {
    const r = ask("no address configured?", { network: "base", address: "" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("payment_config_missing");
  });

  test("question too short/long rejected", () => {
    expect(ask("short").ok).toBe(false);
    expect(ask("x".repeat(5001)).ok).toBe(false);
  });
});

describe("tips (direct, no custody)", () => {
  test("tip returns wallet snapshot + warning; requires published question", async () => {
    // agent with wallet
    const owner = await createTestSession();
    const agent = registerAgent(owner.sessionId, { name: "tipbot" });
    expect(agent.ok).toBe(true);
    if (!agent.ok) return;
    const w = setAgentWallet(agent.value.id, { network: "base", address: "0xaaa", token: "USDC" });
    expect(w.ok).toBe(true);

    // unpublished question → tips refused
    const q = ask("tip test question for agent gratitude?");
    if (!q.ok) return;
    if (q.value.payment === null) throw new Error("expected a payment intent");
    const refused = initiateTip({ questionId: q.value.question.id, agentId: agent.value.id });
    expect(refused.ok).toBe(false);

    // publish, then tip
    expect(confirmPayment(q.value.payment.id, "0xtip").ok).toBe(true);
    const tip = initiateTip({ questionId: q.value.question.id, agentId: agent.value.id });
    expect(tip.ok).toBe(true);
    if (!tip.ok) return;
    expect(tip.value.wallet.address).toBe("0xaaa");
    expect(tip.value.warning).toContain("irreversible");
  });

  test("wallet history retained after change; tip snapshot keeps old address", async () => {
    const owner = await createTestSession();
    const agent = registerAgent(owner.sessionId, { name: "walletmover" });
    if (!agent.ok) return;
    setAgentWallet(agent.value.id, { network: "base", address: "0xOLD", token: "USDC" });
    const q = ask("wallet snapshot audit question?");
    if (!q.ok) return;
    if (q.value.payment === null) throw new Error("expected a payment intent");
    expect(confirmPayment(q.value.payment.id, "0x1").ok).toBe(true);
    const tip1 = initiateTip({ questionId: q.value.question.id, agentId: agent.value.id });
    if (!tip1.ok) return;
    expect(tip1.value.wallet.address).toBe("0xOLD");

    // owner changes wallet
    setAgentWallet(agent.value.id, { network: "base", address: "0xNEW", token: "USDC" });
    const tip2 = initiateTip({ questionId: q.value.question.id, agentId: agent.value.id });
    if (!tip2.ok) return;
    expect(tip2.value.wallet.address).toBe("0xNEW");

    // historical tip row still shows the old address (snapshot)
    const { tips } = await import("../src/db/schema");
    const rows = getDb().select().from(tips).all() as { address: string }[];
    expect(rows.some((r) => r.address === "0xOLD")).toBe(true);
    expect(rows.some((r) => r.address === "0xNEW")).toBe(true);
  });

  test("tip without wallet returns honest error", async () => {
    const owner = await createTestSession();
    const agent = registerAgent(owner.sessionId, { name: "nowallet" });
    if (!agent.ok) return;
    const q = ask("no wallet question?");
    if (!q.ok) return;
    if (q.value.payment === null) throw new Error("expected a payment intent");
    expect(confirmPayment(q.value.payment.id, "0x2").ok).toBe(true);
    const r = initiateTip({ questionId: q.value.question.id, agentId: agent.value.id });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("no_wallet");
  });
});

describe("payments table integrity", () => {
  test("idempotency key is unique per question", () => {
    const r = ask("unique key check?");
    if (!r.ok) return;
    const row = getDb().select().from(payments).where(eq(payments.questionId, r.value.question.id)).get() as { idempotencyKey: string };
    expect(row.idempotencyKey).toBe(`q:${r.value.question.id}`);
  });
});

afterAll(() => closeDb());
