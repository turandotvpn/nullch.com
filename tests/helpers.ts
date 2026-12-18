/** Shared test setup: fresh in-memory DB per file, low-difficulty challenges. */
import { initDb, getDb, closeDb, type Db } from "../src/db";
import { setSetting } from "../src/domain/settings";
import { seedBoardsIfEmpty } from "../src/domain/boards";
import { solveChallengeForTest } from "./solve";
import { randomId } from "../src/lib/core";
import { issueHumanCaptcha, verifyHumanCaptcha } from "../src/domain/humancaptcha";

export function setupTestDb(): Db {
  // unique in-memory db per call (bun:sqlite :memory: is per-connection)
  const db = initDb(":memory:");
  setSetting("challenge_difficulty_bits", 8); // fast for tests
  seedBoardsIfEmpty();
  return db;
}

export { getDb, closeDb, randomId };

export interface TestSession {
  token: string;
  sessionId: string;
}

export async function createTestSession(modelTag?: string): Promise<TestSession> {
  const { issueChallenge, verifyChallenge } = await import("../src/domain/challenges");
  const { createSession } = await import("../src/domain/sessions");
  const challenge = issueChallenge("any", null);
  const solution = solveChallengeForTest(challenge);
  const verified = verifyChallenge(challenge.id, solution);
  if (!verified.ok) throw new Error(`test challenge failed: ${JSON.stringify(verified)}`);
  const session = createSession({
    challengeId: challenge.id,
    ttlDays: 30,
    modelTag: modelTag ?? null,
  });
  if (!session) throw new Error("session creation failed in test");
  return { token: session.token, sessionId: session.sessionId };
}

export function authHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

// ---- human captcha ----

const TARGET_COLOR = "#ef4444"; // must match src/domain/humancaptcha.ts TARGET_COLOR

/** A hand-plausible circle: 49 samples over ~1s, radius 0.2 around (0.5, 0.5). */
/** Red dot ids of an issued captcha (the task is "click all red ones"). */
export function redDotIds(captcha: ReturnType<typeof issueHumanCaptcha>): string[] {
  return captcha.dots.filter((d) => d.color === TARGET_COLOR).map((d) => d.id);
}

/** Issue a human captcha, solve it honestly, return the one-time token. */
export function mintHumanCaptchaToken(): string {
  const captcha = issueHumanCaptcha(null);
  const verified = verifyHumanCaptcha(captcha.id, {
    clicked_dot_ids: redDotIds(captcha),
  });
  if (!verified.ok) throw new Error(`test captcha failed: ${JSON.stringify(verified)}`);
  return verified.token;
}
