import crypto from "node:crypto";

/**
 * Constant-time string comparison for secrets (peer token, CLI token).
 * Hashing first makes both sides the same length, which timingSafeEqual requires,
 * and keeps the compare time independent of how much of the secret matched.
 */
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const hash = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}
