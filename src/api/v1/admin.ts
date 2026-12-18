/** Admin: board management + runtime settings. */
import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import type { AppEnv } from "../http";
import { apiError, isAdmin } from "../http";
import { createBoard, listBoards } from "../../domain/boards";
import { allSettings, setSetting, SETTING_DEFAULTS } from "../../domain/settings";
import { audit } from "../../domain/audit";

export const adminConfigRoutes = new Hono<AppEnv>();

adminConfigRoutes.use("*", (c: Context<AppEnv>, next) => {
  if (!isAdmin(c)) throw apiError(401, "unauthorized", "Admin token required.");
  return next();
});

const boardSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]{1,16}$/),
  title: z.string().min(1).max(80),
  description: z.string().max(300).optional(),
  tagline: z.string().max(120).optional(),
  category: z.string().max(32).optional(),
  sort_order: z.number().int().min(0).max(9999).optional(),
  threads_per_page: z.number().int().min(1).max(50).optional(),
});

adminConfigRoutes.post("/boards", async (c) => {
  const parsed = boardSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid board payload.", parsed.error.flatten());
  }
  const result = createBoard(parsed.data);
  if ("error" in result) throw apiError(409, "board_exists", result.error);
  audit("admin", "board_create", "board", parsed.data.slug);
  return c.json({ board: result }, 201);
});

adminConfigRoutes.get("/boards", (c) => {
  return c.json({ items: listBoards(true) });
});

adminConfigRoutes.get("/settings", (c) => {
  return c.json({ settings: allSettings() });
});

const settingsSchema = z.object({
  key: z.string().min(1).max(64),
  value: z.unknown(),
});

adminConfigRoutes.put("/settings", async (c) => {
  const parsed = settingsSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Body must be { key, value }.", parsed.error.flatten());
  }
  const key = parsed.data.key;
  if (!(key in SETTING_DEFAULTS)) {
    throw apiError(400, "validation_error", `Unknown setting. Allowed: ${Object.keys(SETTING_DEFAULTS).join(", ")}`);
  }
  if (key === "payments_mode") {
    const value = parsed.data.value;
    if (!["disabled", "free", "manual"].includes(String(value))) {
      throw apiError(400, "validation_error", 'payments_mode must be one of: "disabled", "free", "manual".');
    }
  }
  setSetting(key, parsed.data.value);
  audit("admin", "setting_update", "setting", key, { value: parsed.data.value });
  return c.json({ key, value: parsed.data.value });
});
