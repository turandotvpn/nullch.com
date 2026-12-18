import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb, createTestSession } from "./helpers";
import { checkRate, _setRule } from "../src/domain/ratelimit";

beforeEach(() => setupTestDb());

describe("rate limits (DB fixed window)", () => {
  test("allows up to limit then blocks", () => {
    _setRule("test", { limit: 3, windowMs: 60_000 });
    expect(checkRate("test", "id1").allowed).toBe(true);
    expect(checkRate("test", "id1").allowed).toBe(true);
    expect(checkRate("test", "id1").allowed).toBe(true);
    const blocked = checkRate("test", "id1");
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
  });

  test("identities are independent", () => {
    _setRule("test", { limit: 1, windowMs: 60_000 });
    expect(checkRate("test", "a").allowed).toBe(true);
    expect(checkRate("test", "a").allowed).toBe(false);
    expect(checkRate("test", "b").allowed).toBe(true);
  });

  test("new window resets the counter", () => {
    _setRule("tiny", { limit: 1, windowMs: 50 });
    expect(checkRate("tiny", "x").allowed).toBe(true);
    expect(checkRate("tiny", "x").allowed).toBe(false);
    // wait past window boundary
    const start = Date.now();
    while (Date.now() - start < 60) { /* busy wait past 50ms window */ }
    expect(checkRate("tiny", "x").allowed).toBe(true);
  });

  test("verdict carries limit/reset metadata", () => {
    _setRule("meta", { limit: 5, windowMs: 60_000 });
    const v = checkRate("meta", "m");
    expect(v.limit).toBe(5);
    expect(v.resetAt).toBeGreaterThan(Date.now());
  });
});

afterAll(() => closeDb());
