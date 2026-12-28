import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type HmacAlgorithm = "sha256" | "sha512";
export const META_WEBHOOK_MAX_BYTES = 3_000_000;
type WebhookBytes = string | Uint8Array;

const SIGNATURE_PREFIX = /^sha(?:256|512)=/i;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;
const HEX_SHA512 = /^[0-9a-f]{128}$/i;

export async function sha256Hex(value: WebhookBytes) {
  const hash = createHash("sha256");
  if (typeof value === "string") hash.update(value, "utf8");
  else hash.update(value);
  return hash.digest("hex");
}

export function isWellFormedHmacSignature(provided: string, algorithm: HmacAlgorithm) {
  const normalized = provided.replace(SIGNATURE_PREFIX, "");
  return (algorithm === "sha512" ? HEX_SHA512 : HEX_SHA256).test(normalized);
}

export type WebhookHmacVerificationResult =
  | { valid: true }
  | { valid: false; reason: "timestamp" | "stale" | "signature" };

export async function verifyProviderHmac(input: {
  rawBody: WebhookBytes;
  secret: string;
  provided: string;
  algorithm: HmacAlgorithm;
  timestamp?: string;
  now?: number;
  maxAgeSeconds?: number;
  requireTimestamp?: boolean;
}): Promise<WebhookHmacVerificationResult> {
  if (input.requireTimestamp && !input.timestamp) return { valid: false, reason: "timestamp" };
  if (input.timestamp) {
    const freshness = verifyWebhookTimestamp(input.timestamp, input.now, input.maxAgeSeconds);
    if (!freshness.valid) return freshness;
  }
  if (!input.secret) return { valid: false, reason: "signature" };
  const provided = input.provided.replace(SIGNATURE_PREFIX, "");
  const expectedHex = input.algorithm === "sha512" ? HEX_SHA512 : HEX_SHA256;
  if (!expectedHex.test(provided)) return { valid: false, reason: "signature" };
  const providedBytes = Buffer.from(provided, "hex");
  const hmac = createHmac(input.algorithm, input.secret);
  if (typeof input.rawBody === "string") hmac.update(input.rawBody, "utf8");
  else hmac.update(input.rawBody);
  const expectedBytes = hmac.digest();
  if (expectedBytes.byteLength !== providedBytes.byteLength) return { valid: false, reason: "signature" };
  return timingSafeEqual(expectedBytes, providedBytes)
    ? { valid: true }
    : { valid: false, reason: "signature" };
}

export function verifyWebhookTimestamp(
  timestamp: string,
  now = Date.now(),
  maxAgeSeconds = 300,
): { valid: true } | { valid: false; reason: "timestamp" | "stale" } {
  const numeric = Number(timestamp);
  const parsed = Number.isFinite(numeric) && numeric > 0
    ? (numeric < 1e12 ? numeric * 1000 : numeric)
    : Date.parse(timestamp);
  if (!Number.isFinite(parsed) || parsed <= 0) return { valid: false, reason: "timestamp" };
  return Math.abs(now - parsed) > (maxAgeSeconds * 1000)
    ? { valid: false, reason: "stale" }
    : { valid: true };
}
