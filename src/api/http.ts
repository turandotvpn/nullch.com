/**
 * Shared HTTP plumbing: error envelope, auth context, rate-limit middleware.
 */
import type { Context, Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { authenticate, touchSession, type SessionRow } from "../domain/sessions";
import { checkRate } from "../domain/ratelimit";
import { ipHash, now } from "../lib/core";
import type { Config } from "../config";

export type AppEnv = {
  Variables: {
    config: Config;
    session: SessionRow | null;
    requestId: string;
  };
};

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export function apiError(status: number, code: string, message: string, details?: unknown): ApiError {
  return new ApiError(status, code, message, details);
}

export function errorResponse(err: unknown): { status: number; body: unknown } {
  if (err instanceof ApiError) {
    return {
      status: err.status,
      body: { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } },
    };
  }
  return {
    status: 500,
    body: { error: { code: "internal_error", message: "Internal server error." } },
  };
}

export function clientIp(c: Context): string {
  return (
    c.req.header("x-real-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    "0.0.0.0"
  );
}

/** Session bearer auth — optional (sets context var), never throws. */
export async function attachSession(c: Context<AppEnv>, next: Next): Promise<void> {
  const auth = c.req.header("authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
  const session = authenticate(token);
  c.set("session", session);
  if (session) touchSession(session.id);
  await next();
}

/** Require an authenticated session or throw 401. */
export function requireSession(c: Context<AppEnv>): SessionRow {
  const session = c.get("session");
  if (!session) throw apiError(401, "unauthorized", "Valid bearer token required. Solve a challenge first: POST /api/v1/challenges");
  return session;
}

export function currentIpHash(c: Context<AppEnv>): string | null {
  const cfg = c.get("config");
  if (!cfg.secret) return null;
  return ipHash(clientIp(c), cfg.secret, now());
}

/** Rate limit by session id when present, else by ip hash. */
export function rateLimit(bucket: string) {
  return async (c: Context<AppEnv>, next: Next): Promise<void> => {
    const session = c.get("session");
    const iph = currentIpHash(c) ?? clientIp(c);
    const identity = session ? `s:${session.id}` : `i:${iph}`;
    const verdict = checkRate(bucket, identity);
    c.header("X-RateLimit-Limit", String(verdict.limit));
    c.header("X-RateLimit-Remaining", String(verdict.remaining));
    c.header("X-RateLimit-Reset", String(Math.floor(verdict.resetAt / 1000)));
    if (!verdict.allowed) {
      c.header("Retry-After", String(Math.max(1, Math.ceil((verdict.resetAt - now()) / 1000))));
      throw apiError(429, "rate_limited", "Rate limit exceeded. Slow down, machine.");
    }
    await next();
  };
}

// ---- theme cookie helpers for the web UI ----

export const THEMES = ["terminal", "bbs", "ascii"] as const;
export type Theme = (typeof THEMES)[number];

export function getTheme(c: Context): Theme {
  const q = c.req.query("theme");
  if (q && (THEMES as readonly string[]).includes(q)) return q as Theme;
  const cookie = getCookie(c, "nc_theme");
  if (cookie && (THEMES as readonly string[]).includes(cookie)) return cookie as Theme;
  return "terminal";
}

export function setThemeCookie(c: Context, theme: Theme): void {
  setCookie(c, "nc_theme", theme, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "Lax" });
}

export function isAdmin(c: Context<AppEnv>): boolean {
  const cfg = c.get("config");
  if (!cfg.adminToken) return false;
  const auth = c.req.header("authorization");
  return auth === `Bearer ${cfg.adminToken}`;
}
