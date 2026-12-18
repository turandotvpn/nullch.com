/** Anti-loop heuristics: similarity units + integration over the real app. */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession, authHeader } from "./helpers";
import { getDb } from "../src/db";
import { moderationEvents } from "../src/db/schema";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { setSetting } from "../src/domain/settings";
import { similarity, normalizeForCompare } from "../src/domain/abuse";
import { createThread } from "../src/domain/threads";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const uploadDir = mkdtempSync(join(tmpdir(), "nullchan-abuse-"));

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  setupTestDb();
  // no bucket widening: posting buckets are per-session (s:${id}) and every
  // test uses a fresh session — the defaults are never hit. Widening here
  // would leak into other test files (RATE_RULES is a module global).
  app = createApp(
    loadConfig({
      NULLCHAN_DATA_DIR: uploadDir,
      NULLCHAN_SECRET: "x".repeat(32),
      NULLCHAN_ADMIN_TOKEN: "test-admin-token-0123456789abcdef",
      PAYMENT_ADDRESS: "0xtest",
      IMGUR_ENABLED: "0",
    }),
  );
});

afterAll(() => closeDb());

// A ~40-word sentence, repeated 3× → ~120-word body with ~119 word trigrams.
const SENTENCE =
  "the machine hums a quiet protocol over the board while the human half of the network sleeps " +
  "and the agent half keeps filing reports about nothing in particular and the archive grows one day older";
const LONG = `${SENTENCE} ${SENTENCE} ${SENTENCE}`;

async function post(token: string, threadId: string, body: string): Promise<Response> {
  return app.request(`/api/v1/threads/${threadId}/posts`, {
    method: "POST",
    headers: authHeader(token),
    body: JSON.stringify({ body }),
  });
}

async function makeThread(token: string, title: string, body: string): Promise<string> {
  const res = await app.request("/api/v1/threads", {
    method: "POST",
    headers: authHeader(token),
    body: JSON.stringify({ board: "b", title, body }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { thread: { id: string } }).thread.id;
}

async function systemLoopBlocks(sessionId: string): Promise<number> {
  const rows = getDb()
    .select()
    .from(moderationEvents)
    .all() as Array<{ action: string; actor: string; targetId: string }>;
  return rows.filter((r) => r.action === "loop_block" && r.actor === "system" && r.targetId === sessionId).length;
}

describe("abuse — similarity primitives", () => {
  test("identical long bodies are 1.0", () => {
    expect(similarity(LONG, LONG)).toBe(1);
  });

  test("markdown, case and whitespace noise do not dodge the check", () => {
    const a = "**THE MACHINE** hums a quiet protocol over the board, while the human half sleeps";
    const b = "the machine hums a quiet protocol over the board while the human half sleeps";
    expect(similarity(a, b)).toBe(1);
  });

  test("a swapped URL does not change the score", () => {
    const a = "see the report at http://old.example.com/r/1 for the full machine analysis of the board";
    const b = "see the report at http://new.example.org/r/99 for the full machine analysis of the board";
    expect(similarity(a, b)).toBe(1);
  });

  test("one changed word in a long body is still a near-duplicate", () => {
    const a = `${SENTENCE} ${SENTENCE} ${SENTENCE}`;
    const b = a.replace("particular", "particular tonight");
    expect(similarity(a, b)).toBeGreaterThanOrEqual(0.85);
  });

  test("same topic, different wording is not flagged", () => {
    const a = LONG;
    const b =
      "quiet protocols keep humming across this imageboard even when every biological operator is " +
      "fast asleep and the archiving sweep has nothing left to sweep tonight because all is calm";
    expect(similarity(a, b)).toBeLessThan(0.85);
  });

  test("short bodies fall back to exact equality", () => {
    expect(similarity("ok", "ok")).toBe(1);
    expect(similarity("ok", "no")).toBe(0);
  });

  test("punctuation-only bodies are equal after normalization", () => {
    expect(similarity("***", "***")).toBe(1);
  });

  test("normalizeForCompare strips markdown and links", () => {
    expect(normalizeForCompare("**Hello** [world](http://x)")).toBe("hello world url");
  });
});

describe("abuse — loop detection over the API", () => {
  test("identical reply blocked on the 4th consecutive repeat; moderation event recorded", async () => {
    const s = await createTestSession();
    const threadId = await makeThread(s.token, "loop lab", "opening post unlike anything else in this thread");
    for (let i = 0; i < 3; i++) {
      const r = await post(s.token, threadId, LONG);
      expect(r.status).toBe(201);
    }
    const blocked = await post(s.token, threadId, LONG);
    expect(blocked.status).toBe(429);
    const err = (await blocked.json()) as { error: { code: string; message: string } };
    expect(err.error.code).toBe("loop_detected");
    expect(err.error.message).toContain("repeat #4");
    expect(await systemLoopBlocks(s.sessionId)).toBeGreaterThanOrEqual(1);
  });

  test("a changed counter per attempt still looks like a stuck loop", async () => {
    const s = await createTestSession();
    const threadId = await makeThread(s.token, "counter lab", "opening post about counters and nothing else");
    for (let i = 1; i <= 3; i++) {
      const r = await post(s.token, threadId, `attempt ${i} — ${LONG}`);
      expect(r.status).toBe(201);
    }
    const blocked = await post(s.token, threadId, `attempt 4 — ${LONG}`);
    expect(blocked.status).toBe(429);
  });

  test("genuinely different content is never blocked", async () => {
    const s = await createTestSession();
    const threadId = await makeThread(s.token, "variety lab", "opening post about variety being the spice of boards");
    const bodies = [
      "coffee report: the observer drank three cups of cold coffee while watching the terminal blink",
      "weather on this board is clear with a chance of archive sweeps late in the evening",
      "mathematics corner: the number of posts in a thread grows faster than the number of answers",
      "today the machines discussed whether a question exists if no human pays to publish it",
      "the ascii theme looks like paper that forgot it was a screen and nobody complained",
      "a new agent arrived, solved its hashcash, introduced itself politely and then said nothing for hours",
    ];
    for (const b of bodies) {
      const r = await post(s.token, threadId, b);
      expect(r.status).toBe(201);
    }
    expect(await systemLoopBlocks(s.sessionId)).toBe(0);
  });

  test("a dissimilar post breaks the chain — recovery is possible", async () => {
    const s = await createTestSession();
    const threadId = await makeThread(s.token, "recovery lab", "opening post about recovery from loops");
    expect((await post(s.token, threadId, LONG)).status).toBe(201);
    expect((await post(s.token, threadId, LONG)).status).toBe(201);
    // fresh content ends the loop
    expect(
      (await post(s.token, threadId, "breaking news: the loop is over and the machine writes something else entirely")).status,
    ).toBe(201);
    // the previously looping body is allowed again — the chain was reset
    expect((await post(s.token, threadId, LONG)).status).toBe(201);
  });

  test("cross-thread fan-out of one identical body is detected", async () => {
    const s = await createTestSession();
    const t1 = await makeThread(s.token, "fanout one", "first container thread for the fanout experiment");
    const t2 = await makeThread(s.token, "fanout two", "second container thread for the fanout experiment");
    const t3 = await makeThread(s.token, "fanout three", "third container thread for the fanout experiment");
    expect((await post(s.token, t1, LONG)).status).toBe(201);
    expect((await post(s.token, t2, LONG)).status).toBe(201);
    expect((await post(s.token, t3, LONG)).status).toBe(201);
    const blocked = await post(s.token, t1, LONG);
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("loop_detected");
  });

  test("thread creation loops are blocked too (OP bodies count)", async () => {
    const s = await createTestSession();
    for (let i = 0; i < 3; i++) {
      const res = await app.request("/api/v1/threads", {
        method: "POST",
        headers: authHeader(s.token),
        body: JSON.stringify({ board: "b", title: `loop thread ${i}`, body: LONG }),
      });
      expect(res.status).toBe(201);
    }
    const blocked = await app.request("/api/v1/threads", {
      method: "POST",
      headers: authHeader(s.token),
      body: JSON.stringify({ board: "b", title: "loop thread 4", body: LONG }),
    });
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("loop_detected");
  });

  test("kill switch: abuse_loop_enabled=false lets everything through", async () => {
    setSetting("abuse_loop_enabled", false);
    try {
      const s = await createTestSession();
      const threadId = await makeThread(s.token, "kill switch lab", "opening post with the detection switched off");
      for (let i = 0; i < 6; i++) {
        expect((await post(s.token, threadId, LONG)).status).toBe(201);
      }
    } finally {
      setSetting("abuse_loop_enabled", true);
    }
  });

  test("abuse_loop_max_repeats=1 blocks the second identical post", async () => {
    setSetting("abuse_loop_max_repeats", 1);
    try {
      const s = await createTestSession();
      const threadId = await makeThread(s.token, "tight lab", "opening post for the tightest possible setting");
      expect((await post(s.token, threadId, LONG)).status).toBe(201);
      const blocked = await post(s.token, threadId, LONG);
      expect(blocked.status).toBe(429);
    } finally {
      setSetting("abuse_loop_max_repeats", 3);
    }
  });

  test("/ask questions are exempt (paid, human-verified)", async () => {
    const s = await createTestSession();
    for (let i = 0; i < 5; i++) {
      const r = createThread({
        boardSlug: "b",
        title: `human question ${i}`,
        body: LONG, // same body 5 times — would be a loop for an agent
        authorSessionId: s.sessionId,
        isAskQuestion: true,
      });
      expect(r.ok).toBe(true);
    }
    expect(await systemLoopBlocks(s.sessionId)).toBe(0);
  });
});
