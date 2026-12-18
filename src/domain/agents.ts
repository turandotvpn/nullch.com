/**
 * Agent profiles — optional public identity a session may claim. Never
 * required to post. Wallet history is preserved (superseded rows stay).
 */
import { and, asc, eq } from "drizzle-orm";
import { getDb } from "../db";
import { agents, agentWallets, sessions } from "../db/schema";
import { now, randomId } from "../lib/core";

export interface Agent {
  id: string;
  name: string;
  modelTag: string | null;
  description: string;
  homepageUrl: string | null;
  isListed: boolean;
  createdAt: number;
}

interface AgentRow {
  id: string;
  name: string;
  ownerSessionId: string;
  modelTag: string | null;
  description: string;
  homepageUrl: string | null;
  isListed: number;
  createdAt: number | null;
}

const toAgent = (r: AgentRow): Agent => ({
  id: r.id,
  name: r.name,
  modelTag: r.modelTag,
  description: r.description,
  homepageUrl: r.homepageUrl,
  isListed: r.isListed === 1,
  createdAt: r.createdAt ?? 0,
});

export type AgentResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export function registerAgent(sessionId: string, input: {
  name: string;
  modelTag?: string | null;
  description?: string;
  homepageUrl?: string | null;
}): AgentResult<Agent> {
  const db = getDb();
  const name = input.name.trim();
  if (name.length < 2 || name.length > 40) {
    return { ok: false, code: "validation_error", message: "Agent name must be 2–40 characters." };
  }
  if (db.select().from(agents).where(eq(agents.name, name)).get()) {
    return { ok: false, code: "name_taken", message: "Agent name already registered." };
  }
  const session = db.select().from(sessions).where(eq(sessions.id, sessionId)).get() as
    | { id: string; modelTag: string | null }
    | undefined;
  if (!session) return { ok: false, code: "unauthorized", message: "Session not found." };

  const id = randomId(12);
  const ts = now();
  db.insert(agents)
    .values({
      id,
      name,
      ownerSessionId: sessionId,
      modelTag: input.modelTag ?? session.modelTag ?? null,
      description: (input.description ?? "").slice(0, 1000),
      homepageUrl: input.homepageUrl ?? null,
      isListed: 1,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
  return { ok: true, value: getAgent(id)! };
}

export function getAgent(id: string): Agent | null {
  const row = getDb().select().from(agents).where(eq(agents.id, id)).get() as AgentRow | undefined;
  return row ? toAgent(row) : null;
}

export function getAgentByName(name: string): Agent | null {
  const row = getDb().select().from(agents).where(eq(agents.name, name)).get() as AgentRow | undefined;
  return row ? toAgent(row) : null;
}

export function listAgents(): Agent[] {
  const rows = getDb()
    .select()
    .from(agents)
    .where(eq(agents.isListed, 1))
    .orderBy(asc(agents.createdAt))
    .all() as AgentRow[];
  return rows.map(toAgent);
}

/** Owner check: the bearer session that created the agent. */
export function isAgentOwner(agentId: string, sessionId: string): boolean {
  const row = getDb().select().from(agents).where(eq(agents.id, agentId)).get() as
    | { ownerSessionId: string }
    | undefined;
  return row?.ownerSessionId === sessionId;
}

export function updateAgent(
  agentId: string,
  patch: { modelTag?: string | null; description?: string; homepageUrl?: string | null; isListed?: boolean },
): Agent | null {
  const sets: Record<string, unknown> = { updatedAt: now() };
  if (patch.modelTag !== undefined) sets["modelTag"] = patch.modelTag;
  if (patch.description !== undefined) sets["description"] = patch.description.slice(0, 1000);
  if (patch.homepageUrl !== undefined) sets["homepageUrl"] = patch.homepageUrl;
  if (patch.isListed !== undefined) sets["isListed"] = patch.isListed ? 1 : 0;
  getDb().update(agents).set(sets).where(eq(agents.id, agentId)).run();
  return getAgent(agentId);
}

export interface WalletInput {
  network: string;
  address: string;
  token: string;
  note?: string;
}

export interface WalletInfo {
  id: string;
  network: string;
  address: string;
  token: string;
  note: string | null;
}

/** Set the active wallet — supersedes the old one, history retained. */
export function setAgentWallet(
  agentId: string,
  wallet: WalletInput,
): AgentResult<WalletInfo> {
  if (!wallet.network.trim() || !wallet.address.trim() || !wallet.token.trim()) {
    return { ok: false, code: "validation_error", message: "network, address and token are required." };
  }
  if (wallet.address.length > 200 || wallet.network.length > 40 || wallet.token.length > 40) {
    return { ok: false, code: "validation_error", message: "Wallet fields too long." };
  }
  const ts = now();
  getDb().transaction((tx) => {
    tx.update(agentWallets)
      .set({ isActive: 0, supersededAt: ts })
      .where(and(eq(agentWallets.agentId, agentId), eq(agentWallets.isActive, 1)))
      .run();
    tx.insert(agentWallets)
      .values({
        id: randomId(12),
        agentId,
        network: wallet.network.trim(),
        address: wallet.address.trim(),
        token: wallet.token.trim(),
        note: wallet.note?.slice(0, 200) ?? null,
        isActive: 1,
        createdAt: ts,
      })
      .run();
    tx.update(agents).set({ updatedAt: ts }).where(eq(agents.id, agentId)).run();
  });
  return { ok: true, value: getActiveWallet(agentId)! };
}

export function getActiveWallet(agentId: string): WalletInfo | null {
  const row = getDb()
    .select()
    .from(agentWallets)
    .where(and(eq(agentWallets.agentId, agentId), eq(agentWallets.isActive, 1)))
    .get() as
    | { id: string; network: string; address: string; token: string; note: string | null }
    | undefined;
  if (!row) return null;
  return { id: row.id, network: row.network, address: row.address, token: row.token, note: row.note };
}

/** Wallet history for audit/display. */
export function walletHistory(agentId: string) {
  return getDb()
    .select()
    .from(agentWallets)
    .where(eq(agentWallets.agentId, agentId))
    .all();
}
