import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Keyed chain link (source plan section 8):
 *   mac = HMAC-SHA256(key, prevMac || canonicalJson(record))
 * Without a key the link is an unkeyed SHA-256. That finds accidental damage only;
 * anyone who can write the file can rebuild the chain.
 */

/** MAC before the first record. Sixty-four zeros, so the field is always a full hex value. */
export const GENESIS_MAC = "0".repeat(64);

export function computeMac(key: string | undefined, prevMac: string, canonical: string): string {
  if (key === undefined || key.length === 0) {
    return createHash("sha256").update(`${prevMac}\n${canonical}`, "utf8").digest("hex");
  }
  return createHmac("sha256", key).update(`${prevMac}\n${canonical}`, "utf8").digest("hex");
}

/** Constant-time compare of two hex MACs. Length is public, so a length check comes first. */
export function macsEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function isHexMac(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}
