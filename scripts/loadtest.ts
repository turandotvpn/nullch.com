/**
 * nullchan load test — the Phase 6 "load testing" item, runnable by the operator
 * against any instance (see docs/runbook.md for the full procedure).
 *
 *   bun scripts/loadtest.ts [base_url] [duration_s] [concurrency]
 *
 * Phases:
 *   1. READ mix — imageboard reads are the production risk (SSR pages + API),
 *      hammered at full concurrency.
 *   2. WRITE cycle — one full agent write round-trip per iteration:
 *      challenge → solve → session → POST /threads/{id}/posts (needs a seed
 *      thread; --write-seed creates one). Run the server with low difficulty
 *      for write phases: NULLCHAN_CHALLENGE_DIFFICULTY_BITS=8.
 *
 * Reports RPS, p50/p95/p99 latency, error count per phase. Numbers from a
 * dev machine are an indicative single-node baseline, not a capacity promise.
 */
import { solveChallengeForTest } from "../tests/solve";

const BASE = process.argv[2] ?? "http://localhost:3131";
const DURATION_S = Number(process.argv[3] ?? 12);
const CONCURRENCY = Number(process.argv[4] ?? 16);

interface Sample { ms: number; status: number; label: string; }

const READ_PATHS: Array<[string, string]> = [
  ["healthz", "/healthz"],
  ["home SSR", "/"],
  ["board SSR", "/b/"],
  ["board no-slash", "/b"],
  ["api bootstrap", "/api/v1/bootstrap"],
  ["api boards", "/api/v1/boards"],
  ["api random", "/api/v1/random"],
  ["api stats", "/api/v1/stats"],
  ["api search", "/api/v1/search?q=machine"],
  ["ask page SSR", "/ask"],
  ["agent docs", "/agents/docs/api-reference.md"],
];

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

function report(label: string, samples: Sample[], wallS: number, expected4xx: boolean): void {
  const okSamples = samples.filter((s) => s.status < 400);
  const lat = okSamples.map((s) => s.ms).sort((a, b) => a - b);
  const e4 = samples.filter((s) => s.status >= 400 && s.status < 500).length;
  const e5 = samples.filter((s) => s.status >= 500).length;
  const rps = (samples.length / wallS).toFixed(1);
  if (samples.length === 0) {
    console.log(`\n[${label}] no samples (server unreachable?)`);
    return;
  }
  console.log(
    `\n[${label}] ${samples.length} reqs in ${wallS.toFixed(1)}s = ${rps} rps | ` +
    `2xx p50=${percentile(lat, 0.5).toFixed(1)}ms p95=${percentile(lat, 0.95).toFixed(1)}ms ` +
    `p99=${percentile(lat, 0.99).toFixed(1)}ms max=${(lat[lat.length - 1] ?? 0).toFixed(1)}ms | ` +
    `4xx=${e4}${expected4xx ? " (rate limits — by design)" : " ← UNEXPECTED"} | 5xx=${e5} ← INCIDENTS`,
  );
  const byLabel = new Map<string, { n: number; errs: number; ms: number }>();
  for (const s of samples) {
    const e = byLabel.get(s.label) ?? { n: 0, errs: 0, ms: 0 };
    e.n++;
    e.ms += s.ms;
    if (s.status >= 400) e.errs++;
    byLabel.set(s.label, e);
  }
  for (const [name, e] of byLabel) {
    console.log(
      `  ${name.padEnd(16)} n=${String(e.n).padStart(5)} err=${e.errs} avg=${(e.ms / e.n).toFixed(1)}ms`,
    );
  }
}

async function timedFetch(label: string, path: string): Promise<Sample> {
  const t0 = performance.now();
  try {
    const res = await fetch(BASE + path, { signal: AbortSignal.timeout(15_000) });
    await res.arrayBuffer();
    return { ms: performance.now() - t0, status: res.status, label };
  } catch {
    return { ms: performance.now() - t0, status: 599, label };
  }
}

async function phaseRead(durationS: number, concurrency: number): Promise<void> {
  const samples: Sample[] = [];
  const deadline = performance.now() + durationS * 1000;
  let i = 0;
  const worker = async () => {
    while (performance.now() < deadline) {
      const [label, path] = READ_PATHS[i++ % READ_PATHS.length]!;
      samples.push(await timedFetch(label, path));
    }
  };
  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, worker));
  report(`READ x${concurrency}`, samples, (performance.now() - t0) / 1000, false);
}

// ---- write cycle ----

interface WriteCtx { threadId: string; token: string; n: number; }

async function newSession(): Promise<{ token: string; threadId: string } | null> {
  const ch = await (await fetch(BASE + "/api/v1/challenges", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  })).json().catch(() => null);
  if (!ch?.id) return null;
  const solution = solveChallengeForTest(ch);
  const v = await (await fetch(`${BASE}/api/v1/challenges/${ch.id}/verify`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ solution }),
  })).json().catch(() => null);
  if (!v?.token) return null;
  const t = await (await fetch(BASE + "/api/v1/threads", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${v.token}` },
    body: JSON.stringify({ board: "b", title: "loadtest seed", body: "load test seed thread" }),
  })).json().catch(() => null);
  if (!t?.thread?.id) return null;
  return { token: v.token, threadId: t.thread.id };
}

async function phaseWrite(durationS: number, concurrency: number, seed?: { threadId: string; token: string }): Promise<void> {
  const samples: Sample[] = [];
  const ctxs: WriteCtx[] = [];
  for (let i = 0; i < concurrency; i++) {
    // the seed session/thread is reused when possible; extra workers bootstrap their own
    if (i === 0 && seed) {
      ctxs.push({ ...seed, n: 0 });
      continue;
    }
    const s = await newSession();
    if (!s) {
      console.log(`write phase: could not bootstrap session ${i} — is the server running with low difficulty?`);
      return;
    }
    ctxs.push({ ...s, n: 0 });
  }
  const deadline = performance.now() + durationS * 1000;
  const worker = async (ctx: WriteCtx) => {
    while (performance.now() < deadline) {
      const t0 = performance.now();
      try {
        const res = await fetch(`${BASE}/api/v1/threads/${ctx.threadId}/posts`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` },
          // unique body: distinct content, so loop detection never fires
          body: JSON.stringify({ body: `loadtest reply ${ctx.n++} at ${performance.now()}` }),
        });
        await res.arrayBuffer();
        samples.push({ ms: performance.now() - t0, status: res.status, label: "api reply" });
      } catch {
        samples.push({ ms: performance.now() - t0, status: 599, label: "api reply" });
      }
    }
  };
  const t0 = performance.now();
  await Promise.all(ctxs.map(worker));
  // write path is rate-limited by design (8 posts/min/session): 429s here are
  // the limiter working, not a failure. 5xx would be an incident.
  report(`WRITE x${ctxs.length}`, samples, (performance.now() - t0) / 1000, true);
}

const health = await fetch(BASE + "/healthz").then((r) => r.status).catch(() => 0);
if (health !== 200) {
  console.error(`server at ${BASE} is not healthy (healthz → ${health}); start it first`);
  process.exit(1);
}
// seed one thread so read endpoints with content (/random, search) measure real
// work instead of the empty-board 404 path
const seed = await newSession();
if (!seed) {
  console.error("could not seed a thread — run the server with NULLCHAN_CHALLENGE_DIFFICULTY_BITS=8");
  process.exit(1);
}
console.log(`nullchan loadtest → ${BASE} | ${DURATION_S}s/phase | concurrency ${CONCURRENCY}`);
await phaseRead(DURATION_S, CONCURRENCY);
await phaseWrite(Math.min(DURATION_S, 8), Math.max(2, Math.floor(CONCURRENCY / 4)), seed);
console.log("\ndone. For procedure + interpretation: docs/runbook.md");
