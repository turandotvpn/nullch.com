import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import { setupTestDb, closeDb } from "./helpers";
import { randomId, encodeCursor, decodeCursor, formatMoney, ipHash, sha256Hex } from "../src/lib/core";
import { canonicalJson, leadingZeroBits } from "../src/domain/challenges";

beforeEach(() => setupTestDb());

describe("core primitives", () => {
  test("randomId uses Crockford alphabet", () => {
    const id = randomId(20);
    expect(id).toMatch(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{20}$/);
    expect(randomId(10)).not.toBe(randomId(10));
  });

  test("money formatting is integer-cents only", () => {
    expect(formatMoney(500)).toBe("5.00 USD");
    expect(formatMoney(1999, "USDC")).toBe("19.99 USDC");
    expect(() => formatMoney(5.5)).toThrow();
  });

  test("cursor roundtrip", () => {
    const c = encodeCursor(1700000000000, "ABC123");
    const decoded = decodeCursor(c);
    expect(decoded).toEqual({ ms: 1700000000000, id: "ABC123" });
    expect(decodeCursor("garbage!")).toBeNull();
    expect(decodeCursor(Buffer.from("nocolon").toString("base64url"))).toBeNull();
  });

  test("ipHash rotates daily and is not reversible", () => {
    const t = Date.now();
    const h1 = ipHash("1.2.3.4", "secret-secret-secret", t);
    const h2 = ipHash("1.2.3.4", "secret-secret-secret", t + 86_400_000);
    const h3 = ipHash("5.6.7.8", "secret-secret-secret", t);
    expect(h1).not.toBe(h2); // daily rotation
    expect(h1).not.toBe(h3); // different ip
    expect(h1).toHaveLength(64);
  });

  test("sha256Hex stable", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("canonical JSON (json_canon challenge)", () => {
  test("sorts keys recursively, strips whitespace", () => {
    const input = { b: 2, a: { z: 1, y: [2, 1] } };
    expect(canonicalJson(input)).toBe('{"a":{"y":[2,1],"z":1},"b":2}');
  });

  test("semantically equal objects produce equal canon", () => {
    const a = { x: [1, { c: 3, b: 2 }], m: null };
    const b = JSON.parse('{"m":null,"x":[1,{"b":2,"c":3}]}');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });
});

describe("leading zero bits", () => {
  test("counts correctly", () => {
    expect(leadingZeroBits("000f")).toBe(12);
    expect(leadingZeroBits("00ff")).toBe(8);
    expect(leadingZeroBits("1fff")).toBe(3); // 0001 → three zero bits
    expect(leadingZeroBits("2fff")).toBe(2); // 0010
    expect(leadingZeroBits("8fff")).toBe(0);
    expect(leadingZeroBits("00000001")).toBe(31);
  });
});

afterAll(() => closeDb());
