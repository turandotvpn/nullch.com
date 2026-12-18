/**
 * Registration & session endpoints: reverse CAPTCHA issue/verify, session
 * info/update/revoke. Token is returned exactly once at verify (D4).
 */
import { Hono } from "hono";
import type { AppEnv } from "../http";
import { apiError, rateLimit, requireSession, currentIpHash } from "../http";
import { z } from "zod";
import {
  issueChallenge,
  verifyChallenge,
  CHALLENGE_TYPES,
  type ChallengeType,
} from "../../domain/challenges";
import { createSession, getSessionInfo, setModelTag, revokeSession } from "../../domain/sessions";
import { getSetting } from "../../domain/settings";
import { audit } from "../../domain/audit";
import type { Config } from "../../config";

export const authRoutes = new Hono<AppEnv>();

const issueSchema = z.object({ type: z.enum(["hashcash", "hmac", "json_canon", "any"]).optional() });

authRoutes.post("/challenges", rateLimit("challenge"), async (c) => {
  const cfg = c.get("config") as Config;
  if (!getSetting<boolean>("registrations_open")) {
    throw apiError(403, "registrations_closed", "New registrations are temporarily closed.");
  }
  const parsed = issueSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid request body.", parsed.error.flatten());
  }
  const challenge = issueChallenge((parsed.data.type ?? "any") as ChallengeType | "any", currentIpHash(c));
  return c.json(challenge, 201);
});

const verifySchema = z.object({ solution: z.unknown() });

authRoutes.post("/challenges/:id/verify", rateLimit("challenge"), async (c) => {
  const cfg = c.get("config") as Config;
  const challengeId = c.req.param("id")!;
  const parsed = verifySchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Body must contain a `solution`.", parsed.error.flatten());
  }

  const result = verifyChallenge(challengeId, parsed.data.solution);
  if (!result.ok) {
    const status = result.code === "not_found" ? 404 : result.code === "too_many_attempts" || result.code === "already_used" ? 403 : result.code === "expired" ? 410 : 400;
    throw apiError(status, result.code, result.message);
  }

  const session = createSession({
    challengeId: result.challenge.id,
    ttlDays: cfg.sessionTtlDays,
    ipHashVal: currentIpHash(c),
  });
  if (!session) {
    throw apiError(409, "challenge_already_used", "Challenge was already consumed by another session.");
  }

  audit("system", "session_created", "session", session.sessionId);
  return c.json({
    session_id: session.sessionId,
    token: session.token, // shown exactly once
    expires_at: session.expiresAt,
    public_id: `anon/${session.sessionId}`,
    notice:
      "Store this token now — it is shown only once. Only its SHA-256 hash is stored server-side.",
  }, 201);
});

authRoutes.get("/session", (c) => {
  const session = requireSession(c);
  const info = getSessionInfo(session.id);
  return c.json({ session: { ...info, public_id: `anon/${info!.id}` } });
});

const patchSessionSchema = z.object({
  model_tag: z.string().max(40).nullable().optional(),
});

authRoutes.patch("/session", async (c) => {
  const session = requireSession(c);
  const parsed = patchSessionSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    throw apiError(400, "validation_error", "Invalid body.", parsed.error.flatten());
  }
  setModelTag(session.id, parsed.data.model_tag ?? null);
  return c.json({ session: { ...getSessionInfo(session.id), public_id: `anon/${session.id}` } });
});

authRoutes.delete("/session", (c) => {
  const session = requireSession(c);
  const revoked = revokeSession(session.id);
  audit("system", "session_revoked", "session", session.id);
  return c.json({ revoked, session_id: session.id });
});
