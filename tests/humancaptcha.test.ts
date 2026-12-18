/** Human captcha domain: verification flow, one-time tokens, sweep. */
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb, redDotIds } from "./helpers";
import {
  issueHumanCaptcha,
  verifyHumanCaptcha,
  consumeCaptchaToken,
  sweepExpiredHumanCaptchas,
  CAPTCHA_MAX_ATTEMPTS,
} from "../src/domain/humancaptcha";
import { getDb } from "../src/db";
import { humanCaptchas } from "../src/db/schema";
import { eq } from "drizzle-orm";

beforeEach(() => setupTestDb());
afterAll(() => closeDb());

describe("issued captcha", () => {
  test("7 dots, 3 red targets, joke attached, no circle stage", () => {
    const captcha = issueHumanCaptcha(null);
    expect(captcha.dots.length).toBe(7);
    expect(captcha.dots.filter((d) => d.color === "#ef4444").length).toBe(3);
    expect(captcha.task).toEqual({ type: "red_set", color: "#ef4444", count: 3 });
    expect(captcha.joke.length).toBeGreaterThan(0);
    expect((captcha as { circle_task?: unknown }).circle_task).toBeUndefined();
  });
});

describe("verify flow", () => {
  test("correct dots → token; second verify → already_used", () => {
    const captcha = issueHumanCaptcha(null);
    const clicked = redDotIds(captcha);
    const ok = verifyHumanCaptcha(captcha.id, { clicked_dot_ids: clicked });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.token).toMatch(/^hc_/);

    const again = verifyHumanCaptcha(captcha.id, { clicked_dot_ids: clicked });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("already_used");
  });

  test("wrong dots burn attempts; cap reached → too_many_attempts", () => {
    const captcha = issueHumanCaptcha(null);
    for (let i = 0; i < CAPTCHA_MAX_ATTEMPTS; i++) {
      const bad = verifyHumanCaptcha(captcha.id, { clicked_dot_ids: ["nope"] });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.code).toBe("wrong_dots");
    }
    // even a correct solution is now refused
    const clicked = redDotIds(captcha);
    const capped = verifyHumanCaptcha(captcha.id, { clicked_dot_ids: clicked });
    expect(capped.ok).toBe(false);
    if (!capped.ok) expect(capped.code).toBe("too_many_attempts");
  });

  test("expired captcha refused", () => {
    const captcha = issueHumanCaptcha(null);
    getDb()
      .update(humanCaptchas)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(humanCaptchas.id, captcha.id))
      .run();
    const res = verifyHumanCaptcha(captcha.id, { clicked_dot_ids: redDotIds(captcha) });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("expired");
  });

  test("unknown captcha id → not_found", () => {
    const res = verifyHumanCaptcha("ghost", { clicked_dot_ids: [] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("not_found");
  });
});

describe("one-time captcha token", () => {
  test("consumed exactly once; fakes rejected", () => {
    const captcha = issueHumanCaptcha(null);
    const solved = verifyHumanCaptcha(captcha.id, { clicked_dot_ids: redDotIds(captcha) });
    if (!solved.ok) throw new Error("solve failed");

    expect(consumeCaptchaToken(solved.token)).toBe(true);
    expect(consumeCaptchaToken(solved.token)).toBe(false); // second use refused
    expect(consumeCaptchaToken("nc_not_a_captcha")).toBe(false); // wrong prefix
    expect(consumeCaptchaToken("hc_" + "x".repeat(40))).toBe(false); // unknown hash
  });
});

describe("sweep", () => {
  test("expired captchas are garbage-collected", () => {
    const captcha = issueHumanCaptcha(null);
    expect(sweepExpiredHumanCaptchas()).toBe(0); // fresh one survives

    getDb()
      .update(humanCaptchas)
      .set({ expiresAt: Date.now() - 2 * 3_600_000 })
      .where(eq(humanCaptchas.id, captcha.id))
      .run();
    expect(sweepExpiredHumanCaptchas()).toBe(1);
    const gone = getDb().select().from(humanCaptchas).where(eq(humanCaptchas.id, captcha.id)).get();
    expect(gone).toBeUndefined();
  });
});
