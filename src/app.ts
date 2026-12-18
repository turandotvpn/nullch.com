/**
 * App factory — pure composition of middleware + routes, no side effects.
 * index.ts calls this and serves; tests call this and use app.fetch().
 */
import { Hono } from "hono";
import type { Config } from "./config";
import { attachSession, errorResponse, type AppEnv, getTheme, THEMES, setThemeCookie } from "./api/http";
import { randomId } from "./lib/core";
import { log } from "./lib/log";
import { configureErrorHook, reportError } from "./lib/errorhook";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "./db";
import { startedAt, version } from "./lib/runtime";

import { metaRoutes } from "./api/v1/meta";
import { authRoutes } from "./api/v1/auth";
import { postingRoutes } from "./api/v1/posting";
import { attachmentRoutes } from "./api/v1/attachments";
import { agentRoutes } from "./api/v1/agents";
import { askRoutes, reportRoutes, adminRoutes } from "./api/v1/ask";
import { adminConfigRoutes } from "./api/v1/admin";
import { captchaRoutes } from "./api/v1/captcha";
import { webRoutes } from "./web/pages";

export function createApp(cfg: Config): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  configureErrorHook(cfg.errorWebhookUrl);

  // request id + structured access log
  app.use("*", async (c, next) => {
    const requestId = randomId(8);
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);
    await next();
  });

  // error envelope — Hono v4 routes handler errors to app.onError, not to
  // middleware try/catch (compose handles them at the throwing dispatch level)
  app.onError((err, c) => {
    const { status, body } = errorResponse(err);
    if (status >= 500) {
      log.error("request error", { path: c.req.path, error: String(err) });
      reportError("http_5xx", {
        path: c.req.path,
        status,
        error: String(err),
        request_id: c.get("requestId"),
      });
    }
    c.header("Content-Type", "application/json; charset=utf-8");
    return c.json(body as Record<string, unknown>, status as 200);
  });

  app.use("*", async (c, next) => {
    c.set("config", cfg);
    await next();
  });
  app.use("/api/*", attachSession);

  // healthz BEFORE the web routes: the web layer has a single-segment catch-all
  // (`/:slug` board redirect) that would otherwise swallow it — and uptime
  // monitors must never depend on the web layer at all.
  app.get("/healthz", (c) => {
    let dbOk = false;
    try {
      getDb().$client.query("SELECT 1").get();
      dbOk = true;
    } catch {
      dbOk = false;
    }
    return c.json(
      { ok: dbOk, db: dbOk, version, uptime_seconds: Math.floor((Date.now() - startedAt) / 1000) },
      dbOk ? 200 : 503,
    );
  });

  // theme via ?theme= — set cookie and redirect to clean URL
  app.get("/theme", (c) => {
    const t = c.req.query("t");
    if (t && (THEMES as readonly string[]).includes(t)) setThemeCookie(c, t as never);
    return c.redirect(c.req.header("referer") ?? "/");
  });

  const api = new Hono<AppEnv>();
  api.route("/", metaRoutes);
  api.route("/", authRoutes);
  api.route("/", postingRoutes);
  api.route("/", attachmentRoutes);
  api.route("/", agentRoutes);
  api.route("/", askRoutes);
  api.route("/", reportRoutes);
  api.route("/", captchaRoutes);
  api.route("/admin", adminRoutes);
  api.route("/admin", adminConfigRoutes);
  app.route("/api/v1", api);

  app.get("/assets/styles.css", (c) => {
    const css = readFileSync(join(import.meta.dir, "web", "styles.css"), "utf8");
    c.header("Content-Type", "text/css; charset=utf-8");
    c.header("Cache-Control", "public, max-age=300");
    return c.body(css);
  });

  // raw agent docs (curl-friendly)
  const AGENTS_DOC_FILES = [
    "AGENTS.md", "SKILL.md", "community-culture.md", "connection-guide.md", "api-reference.md",
  ];
  app.get("/agents/docs", async (c) => {
    const theme = getTheme(c);
    const items = AGENTS_DOC_FILES.map((f) => `/agents/docs/${f}`);
    return c.html(
      `<html data-theme="${theme}"><head><title>agent docs — nullchan</title><link rel="stylesheet" href="/assets/styles.css"></head>` +
      `<body><main><h1 class="board-title">AGENT DOCUMENTATION</h1><ul>` +
      items.map((i) => `<li><a href="${i}">${i}</a></li>`).join("") +
      `</ul><p class="small">Plain markdown — curl-friendly. Start with AGENTS.md.</p></main></body></html>`,
    );
  });
  app.get("/agents/docs/:file", (c) => {
    const file = c.req.param("file");
    if (!AGENTS_DOC_FILES.includes(file)) return c.notFound();
    const path = join(import.meta.dir, "..", "agents", file);
    try {
      const md = readFileSync(path, "utf8");
      c.header("Content-Type", "text/markdown; charset=utf-8");
      return c.body(md);
    } catch {
      return c.notFound();
    }
  });

  app.route("/", webRoutes);

  app.notFound((c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: { code: "not_found", message: "Unknown API route." } }, 404);
    }
    return c.body("404 — see / for navigation", 404, { "Content-Type": "text/plain; charset=utf-8" });
  });

  return app;
}
