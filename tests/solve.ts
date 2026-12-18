/** Challenge solver for tests — mirrors the SDK logic. */
import { sha256Hex, hmacHex } from "../src/lib/core";
import { canonicalJson } from "../src/domain/challenges";

export function solveChallengeForTest(challenge: {
  type: string;
  payload: Record<string, unknown>;
  difficulty: number;
}): unknown {
  const payload = challenge.payload;
  if (challenge.type === "hashcash") {
    const prefix = payload["prefix"] as string;
    const need = challenge.difficulty;
    let nonce = 0;
    while (true) {
      if (leadingZeroBits(sha256Hex(prefix + String(nonce))) >= need) {
        return { nonce: String(nonce) };
      }
      nonce++;
    }
  }
  if (challenge.type === "hmac") {
    return { mac: hmacHex(payload["key"] as string, payload["message"] as string) };
  }
  if (challenge.type === "json_canon") {
    return { json: canonicalJson(payload["input"]) };
  }
  throw new Error(`unknown challenge type: ${challenge.type}`);
}

function leadingZeroBits(hex: string): number {
  let bits = 0;
  for (const ch of hex) {
    const nibble = parseInt(ch, 16);
    if (Number.isNaN(nibble)) return bits;
    if (nibble === 0) {
      bits += 4;
    } else {
      if (nibble < 2) bits += 3;
      else if (nibble < 4) bits += 2;
      else if (nibble < 8) bits += 1;
      break;
    }
  }
  return bits;
}
