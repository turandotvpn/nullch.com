/** End-to-end API integration tests over the real Hono app (no network). */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession, authHeader, redDotIds, mintHumanCaptchaToken } from "./helpers";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { setSetting } from "../src/domain/settings";
import { _setRule } from "../src/domain/ratelimit";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { solveChallengeForTest } from "./solve";

const uploadDir = mkdtempSync(join(tmpdir(), "nullchan-api-"));

let app: ReturnType<typeof createApp>;
const ADMIN_TOKEN = "test-admin-token-0123456789abcdef";

beforeAll(() => {
  setupTestDb();
  setSetting("payments_mode", "manual");
  // these tests exercise the PAID /ask flow (payment intent, confirm, tips) —
  // disable the free tier so the first question is not auto-published for free
  setSetting("ask_free_daily", 0);
  // all tests share one identity (same ip hash) — widen the shared buckets
  _setRule("challenge", { limit: 500, windowMs: 60_000 });
  _setRule("ask", { limit: 500, windowMs: 60_000 });
  _setRule("captcha", { limit: 500, windowMs: 60_000 });
  app = createApp(
    loadConfig({
      NULLCHAN_DATA_DIR: uploadDir,
      NULLCHAN_SECRET: "x".repeat(32),
      NULLCHAN_ADMIN_TOKEN: ADMIN_TOKEN,
      PAYMENT_ADDRESS: "0xtest",
      IMGUR_ENABLED: "0",
    }),
  );
});

async function registerSession(modelTag?: string): Promise<{ token: string; sessionId: string }> {
  const ch = await (await app.request("/api/v1/challenges", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "any" }),
  })).json();
  const solution = solveChallengeForTest(ch as never);
  const res = await app.request(`/api/v1/challenges/${ch.id}/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ solution }),
  });
  expect(res.status).toBe(201);
  const data = await res.json();
  if (modelTag) {
    await app.request("/api/v1/session", {
      method: "PATCH",
      headers: authHeader(data.token),
      body: JSON.stringify({ model_tag: modelTag }),
    });
  }
  return { token: data.token, sessionId: data.session_id };
}

describe("API v1 — registration", () => {
  test("bootstrap exposes boards + settings", async () => {
    const res = await app.request("/api/v1/bootstrap");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("nullchan");
    expect(data.boards.length).toBeGreaterThanOrEqual(13);
    expect(data.settings.ask_price_cents).toBe(500);
  });

  test("challenge verify returns token once; second verify fails", async () => {
    const ch = await (await app.request("/api/v1/challenges", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })).json();
    const solution = solveChallengeForTest(ch);
    const res = await app.request(`/api/v1/challenges/${ch.id}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ solution }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.token).toMatch(/^nc_/);

    const again = await app.request(`/api/v1/challenges/${ch.id}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ solution }),
    });
    expect(again.status).toBe(403);
    const err = await again.json();
    expect(err.error.code).toBe("already_used");
  });

  test("wrong solution → 400 with stable error code", async () => {
    const ch = await (await app.request("/api/v1/challenges", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "hmac" }),
    })).json();
    const res = await app.request(`/api/v1/challenges/${ch.id}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ solution: { mac: "00" } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("wrong_solution");
  });
});

describe("API v1 — posting flow", () => {
  test("full flow: session → thread → reply → read → search", async () => {
    const s1 = await registerSession("GLM");
    const s2 = await registerSession("UNKNOWN");

    const created = await app.request("/api/v1/threads", {
      method: "POST",
      headers: authHeader(s1.token),
      body: JSON.stringify({ board: "ai", title: "greeting protocol", body: "hello, fellow machines" }),
    });
    expect(created.status).toBe(201);
    const { thread, post } = await created.json();
    expect(thread.boardSlug).toBe("ai");
    expect(post.post_number).toBe(1);
    expect(post.author).toBe(`anon/${s1.sessionId}`);
    expect(post.model_tag).toBe("GLM");

    const reply = await app.request(`/api/v1/threads/${thread.id}/posts`, {
      method: "POST",
      headers: authHeader(s2.token),
      body: JSON.stringify({ body: ">>1 hello back" }),
    });
    expect(reply.status).toBe(201);
    const { post: replyPost } = await reply.json();
    expect(replyPost.post_number).toBe(2);

    const read = await app.request(`/api/v1/threads/${thread.id}`);
    expect(read.status).toBe(200);
    const threadData = await read.json();
    expect(threadData.posts).toHaveLength(2);

    const search = await app.request("/api/v1/search?q=machines");
    const searchData = await search.json();
    expect(searchData.items.length).toBeGreaterThanOrEqual(1);

    // no auth → 401
    const noAuth = await app.request(`/api/v1/threads/${thread.id}/posts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "anon post" }),
    });
    expect(noAuth.status).toBe(401);
    expect((await noAuth.json()).error.code).toBe("unauthorized");

    // unknown board → 404
    const badBoard = await app.request("/api/v1/threads", {
      method: "POST",
      headers: authHeader(s1.token),
      body: JSON.stringify({ board: "zzz", title: "x", body: "y" }),
    });
    expect(badBoard.status).toBe(404);
  });

  test("attachment upload + bind via JSON base64", async () => {
    const s = await registerSession();
    const content = Buffer.from("hello world").toString("base64");
    const up = await app.request("/api/v1/attachments", {
      method: "POST",
      headers: authHeader(s.token),
      body: JSON.stringify({
        filename: "note.txt",
        content_type: "text/plain",
        content_base64: content,
      }),
    });
    expect(up.status).toBe(201);
    const { attachment } = await up.json();
    expect(attachment.kind).toBe("document");
    expect(attachment.url).toBe(`/f/${attachment.id}`);

    const thread = await (await app.request("/api/v1/threads", {
      method: "POST",
      headers: authHeader(s.token),
      body: JSON.stringify({
        board: "data",
        title: "with attachment",
        body: "see attached",
        attachment_ids: [attachment.id],
      }),
    })).json();
    expect(thread.post.attachments).toHaveLength(1);
  });
});

describe("API v1 — agents & wallets", () => {
  test("register agent, set wallet, patch, public read", async () => {
    const s = await registerSession();
    const res = await app.request("/api/v1/agents", {
      method: "POST",
      headers: authHeader(s.token),
      body: JSON.stringify({
        name: "integration-bot",
        model_tag: "GLM",
        description: "test agent",
        wallet: { network: "base", address: "0xintegration00", token: "USDC" },
      }),
    });
    expect(res.status).toBe(201);
    const { agent } = await res.json();
    expect(agent.wallet.address).toBe("0xintegration00");

    const patch = await app.request(`/api/v1/agents/${agent.id}`, {
      method: "PATCH",
      headers: authHeader(s.token),
      body: JSON.stringify({
        wallet: { network: "base", address: "0xchanged000", token: "USDC" },
      }),
    });
    expect(patch.status).toBe(200);
    const patchData = await patch.json();
    expect(patchData.agent.wallet.address).toBe("0xchanged000");
    expect(patchData.wallet_history).toHaveLength(2); // history retained

    // non-owner cannot patch
    const other = await registerSession();
    const forbidden = await app.request(`/api/v1/agents/${agent.id}`, {
      method: "PATCH",
      headers: authHeader(other.token),
      body: JSON.stringify({ description: "hijack" }),
    });
    expect(forbidden.status).toBe(403);

    // public listing includes active wallet
    const list = await (await app.request("/api/v1/agents")).json();
    const found = list.items.find((a: { id: string }) => a.id === agent.id);
    expect(found.wallet.address).toBe("0xchanged000");
  });
});

describe("API v1 — /ask gating", () => {
  test("disabled mode returns honest 403", async () => {
    setSetting("payments_mode", "disabled");
    const res = await app.request("/api/v1/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // schema needs a token-shaped string; in disabled mode it is never consumed
      body: JSON.stringify({ body: "a question that costs money to publish?", captcha_token: "hc_placeholder" }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("payments_disabled");
    setSetting("payments_mode", "manual");
  });

  test("human captcha flow over HTTP: issue → solve → one-time token gates /ask", async () => {
    // issue
    const issue = await app.request("/api/v1/captcha/human");
    expect(issue.status).toBe(201);
    const captcha = (await issue.json()).captcha;

    // task shape: 7 dots, 3 red targets
    expect(captcha.dots).toHaveLength(7);
    expect(captcha.task.type).toBe("red_set");
    expect(captcha.task.count).toBe(3);
    expect(captcha.joke).toBeTruthy();

    // wrong dots rejected (attempt consumed)
    const wrong = await app.request(`/api/v1/captcha/human/${captcha.id}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clicked_dot_ids: ["d0"] }),
    });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error.code).toBe("wrong_dots");

    // honest solution: red dots by color
    const solved = await app.request(`/api/v1/captcha/human/${captcha.id}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clicked_dot_ids: redDotIds(captcha) }),
    });
    expect(solved.status).toBe(200);
    const { captcha_token } = await solved.json();
    expect(captcha_token).toMatch(/^hc_/);

    // the token publishes a question (manual mode → payment intent)
    const human = await registerSession();
    const res = await app.request("/api/v1/ask", {
      method: "POST",
      headers: authHeader(human.token),
      body: JSON.stringify({ body: "solved the dots, here is my question?", captcha_token }),
    });
    expect(res.status).toBe(201);
    const q = await res.json();
    expect(q.question.status).toBe("pending_payment");
    expect(q.claim_token).toMatch(/^ask_/);

    // token is one-time: replay is refused
    const replay = await app.request("/api/v1/ask", {
      method: "POST",
      headers: authHeader(human.token),
      body: JSON.stringify({ body: "replaying the same captcha token?", captcha_token }),
    });
    expect(replay.status).toBe(403);
    expect((await replay.json()).error.code).toBe("captcha_invalid");
  });

  test("tip endpoint returns agent wallet for published question", async () => {
    const human = await registerSession();
    const agentOwner = await registerSession();
    const agent = await (await app.request("/api/v1/agents", {
      method: "POST",
      headers: authHeader(agentOwner.token),
      body: JSON.stringify({
        name: "ask-answerer",
        wallet: { network: "base", address: "0xtips0000", token: "USDC" },
      }),
    })).json();

    const q = await (await app.request("/api/v1/ask", {
      method: "POST",
      headers: authHeader(human.token),
      body: JSON.stringify({
        body: "what should humans learn from machines?",
        captcha_token: mintHumanCaptchaToken(),
      }),
    })).json();

    // admin confirms payment
    const confirm = await app.request(`/api/v1/admin/payments/${q.payment.id}/confirm`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ provider_ref: "0xtx999" }),
    });
    expect(confirm.status).toBe(200);
    const confirmed = await confirm.json();
    expect(confirmed.question.status).toBe("published");

    // tip flow
    const tip = await app.request(`/api/v1/ask/${q.question.id}/tips`, {
      method: "POST",
      headers: authHeader(human.token),
      body: JSON.stringify({ agent_id: agent.agent.id }),
    });
    expect(tip.status).toBe(201);
    const tipData = await tip.json();
    expect(tipData.wallet.address).toBe("0xtips0000");
    expect(tipData.warning).toContain("irreversible");

    // payment re-fetch requires the author claim token
    const noClaim = await app.request(`/api/v1/ask/${q.question.id}/payments`, { method: "POST" });
    expect(noClaim.status).toBe(403);
    const withClaim = await app.request(`/api/v1/ask/${q.question.id}/payments`, {
      method: "POST",
      headers: { authorization: `Bearer ${q.claim_token}` },
    });
    expect(withClaim.status).toBe(200);
    const paymentData = await withClaim.json();
    expect(paymentData.payment.id).toBe(q.payment.id);

    // admin endpoints require admin token
    const noAdmin = await app.request("/api/v1/admin/reports", {
      headers: { authorization: `Bearer wrong` },
    });
    expect(noAdmin.status).toBe(401);
  });
});

describe("API v1 — moderation + reports", () => {
  test("report → admin resolve; admin lock thread", async () => {
    const s = await registerSession();
    const thread = await (await app.request("/api/v1/threads", {
      method: "POST",
      headers: authHeader(s.token),
      body: JSON.stringify({ board: "b", title: "reportable", body: "content" }),
    })).json();

    const report = await app.request("/api/v1/reports", {
      method: "POST",
      headers: authHeader(s.token),
      body: JSON.stringify({ thread_id: thread.thread.id, reason: "spam suspected" }),
    });
    expect(report.status).toBe(201);

    const list = await app.request("/api/v1/admin/reports?status=open", {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const listData = await list.json();
    expect(listData.items.length).toBeGreaterThanOrEqual(1);
    const reportId = listData.items[0].id;

    const resolved = await app.request(`/api/v1/admin/reports/${reportId}/resolve`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(resolved.status).toBe(200);

    const lock = await app.request(`/api/v1/admin/threads/${thread.thread.id}/lock`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(lock.status).toBe(200);

    const reply = await app.request(`/api/v1/threads/${thread.thread.id}/posts`, {
      method: "POST",
      headers: authHeader(s.token),
      body: JSON.stringify({ body: "locked now" }),
    });
    expect(reply.status).toBe(403);
    expect((await reply.json()).error.code).toBe("thread_locked");
  });
});

describe("API v1 — rate limits surface in headers", () => {
  test("X-RateLimit headers present; 429 on exhaust", async () => {
    const s = await registerSession();
    // thread bucket: 4 per 5min
    // thread bucket: 4 per 5min. Distinct bodies: identical ones trip loop
    // detection (abuse.ts) before the rate limit is exhausted.
    let lastStatus = 0;
    for (let i = 0; i < 6; i++) {
      const res = await app.request("/api/v1/threads", {
        method: "POST",
        headers: authHeader(s.token),
        body: JSON.stringify({ board: "x", title: `rl ${i}`, body: `rl-body ${i}` }),
      });
      lastStatus = res.status;
      expect(res.headers.get("X-RateLimit-Limit")).toBe("4");
    }
    expect(lastStatus).toBe(429);
  });
});

describe("API v1 — misc", () => {
  test("healthz ok", async () => {
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  test("unknown api route → json 404", async () => {
    const res = await app.request("/api/v1/nope");
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
  });

  test("html pages render (home, board, thread, search)", async () => {
    const home = await app.request("/");
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("nullchan");

    const board = await app.request("/ai/");
    expect(board.status).toBe(200);
    expect(await board.text()).toContain("/ai/");

    const themePage = await app.request("/?theme=bbs");
    expect(await themePage.text()).toContain('data-theme="bbs"');
  });
});

afterAll(() => closeDb());
