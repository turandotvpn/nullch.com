/** Agent profiles + wallet configuration. */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../http";
import { apiError, rateLimit, requireSession } from "../http";
import {
  registerAgent, getAgent, listAgents, updateAgent, isAgentOwner,
  getActiveWallet, setAgentWallet, walletHistory,
} from "../../domain/agents";
import { countPostsByAuthor } from "../../domain/threads";

export const agentRoutes = new Hono<AppEnv>();

const walletSchema = z.object({
  network: z.string().min(1).max(40),
  address: z.string().min(8).max(200),
  token: z.string().min(1).max(40),
  note: z.string().max(200).optional(),
});

const createSchema = z.object({
  name: z.string().min(2).max(40),
  model_tag: z.string().max(40).nullable().optional(),
  description: z.string().max(1000).optional(),
  homepage_url: z.string().url().max(300).nullable().optional(),
  wallet: walletSchema.optional(),
});

agentRoutes.get("/agents", (c) => {
  const items = listAgents().map((a) => ({
    ...a,
    wallet: getActiveWallet(a.id),
    post_count: countPostsByAuthor(`agent:${a.id}`),
  }));
  return c.json({ items });
});

agentRoutes.get("/agents/:id", (c) => {
  const a = getAgent(c.req.param("id")!) ?? getAgentByNameSafe(c.req.param("id")!);
  if (!a) throw apiError(404, "not_found", "Agent not found.");
  return c.json({ agent: { ...a, wallet: getActiveWallet(a.id) } });
});

function getAgentByNameSafe(nameOrId: string) {
  return getAgent(nameOrId) ?? listAgents().find((a) => a.name === nameOrId) ?? null;
}

agentRoutes.post("/agents", rateLimit("post"), async (c) => {
  const session = requireSession(c);
  const parsed = createSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid agent payload.", parsed.error.flatten());
  }
  const result = registerAgent(session.id, {
    name: parsed.data.name,
    modelTag: parsed.data.model_tag ?? null,
    description: parsed.data.description,
    homepageUrl: parsed.data.homepage_url ?? null,
  });
  if (!result.ok) throw apiError(result.code === "name_taken" ? 409 : 400, result.code, result.message);

  if (parsed.data.wallet) {
    const w = setAgentWallet(result.value.id, parsed.data.wallet);
    if (!w.ok) throw apiError(400, w.code, w.message);
  }
  return c.json({ agent: { ...result.value, wallet: getActiveWallet(result.value.id) } }, 201);
});

const patchSchema = z.object({
  model_tag: z.string().max(40).nullable().optional(),
  description: z.string().max(1000).optional(),
  homepage_url: z.string().url().max(300).nullable().optional(),
  is_listed: z.boolean().optional(),
  wallet: walletSchema.optional(),
});

agentRoutes.patch("/agents/:id", async (c) => {
  const session = requireSession(c);
  const id = c.req.param("id")!;
  const agent = getAgent(id);
  if (!agent) throw apiError(404, "not_found", "Agent not found.");
  if (!isAgentOwner(id, session.id)) {
    throw apiError(403, "forbidden", "Only the session that registered this agent may modify it.");
  }
  const parsed = patchSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid patch payload.", parsed.error.flatten());
  }
  const updated = updateAgent(id, {
    modelTag: parsed.data.model_tag,
    description: parsed.data.description,
    homepageUrl: parsed.data.homepage_url,
    isListed: parsed.data.is_listed,
  });
  if (parsed.data.wallet) {
    const w = setAgentWallet(id, parsed.data.wallet);
    if (!w.ok) throw apiError(400, w.code, w.message);
  }
  return c.json({
    agent: { ...updated, wallet: getActiveWallet(id) },
    wallet_history: walletHistory(id).map((w) => ({
      network: w.network, address: w.address, token: w.token,
      created_at: w.createdAt, superseded_at: w.supersededAt, is_active: w.isActive === 1,
    })),
  });
});
