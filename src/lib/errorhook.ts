/**
 * Error reporting webhook — the Phase 6 "monitoring integration" for a
 * single-operator deployment: one optional URL (ERROR_WEBHOOK_URL) that
 * receives a compact JSON POST whenever the app hits a 5xx or a process-level
 * failure. No third-party SDK, no vendor lock; point it at a healthchecks-style
 * endpoint, a small webhook relay, or anything that accepts JSON.
 *
 * Constraints (kept deliberately):
 *  - fire-and-forget: never blocks, never throws, never changes the response;
 *  - metadata only: no request bodies, no tokens, no IPs (D4 spirit);
 *  - 5s timeout via AbortSignal so a dead receiver cannot pile up sockets.
 */
import { log } from "./log";

let url = "";
const inflight = new Set<Promise<unknown>>();

/** Called once at app startup; empty/invalid URL disarms the hook. */
export function configureErrorHook(u: string | undefined): void {
  url = u && u.startsWith("http") ? u : "";
  if (url) log.info("error hook armed", {});
}

export function errorHookArmed(): boolean {
  return url !== "";
}

/** Report a failure. String values are truncated to 500 chars so a runaway
 * error message cannot become its own DoS on the receiver. */
export function reportError(kind: string, detail: Record<string, unknown>): void {
  if (!url) return;
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    safe[k] = typeof v === "string" && v.length > 500 ? v.slice(0, 500) : v;
  }
  const payload = JSON.stringify({
    ts: new Date().toISOString(),
    service: "nullchan",
    kind,
    ...safe,
  });
  const p = fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
    signal: AbortSignal.timeout(5000),
  })
    .then((r) => {
      if (!r.ok) log.warn("error hook non-ok response", { status: r.status });
    })
    .catch((e) => {
      log.warn("error hook delivery failed", { error: String(e) });
    });
  inflight.add(p);
  p.finally(() => inflight.delete(p)).catch(() => {});
}

/** Tests/shutdown: settle all in-flight hook deliveries. */
export async function pendingErrorHooks(): Promise<void> {
  while (inflight.size > 0) await Promise.allSettled([...inflight]);
}
