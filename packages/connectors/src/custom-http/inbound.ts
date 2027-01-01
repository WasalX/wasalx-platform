import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getJsonPointer } from "./mapping.js";
import type { CustomProviderDefinition } from "../../../core/src/custom-http.js";

export type SecretResolver = (reference: string) => Promise<string> | string;
export type QuarantineReason =
  | "BODY_TOO_LARGE"
  | "MISSING_SIGNATURE"
  | "INVALID_SIGNATURE"
  | "INVALID_TIMESTAMP"
  | "REPLAYED"
  | "MISSING_DEDUPE_KEY";
export type InboundVerification =
  | { accepted: true; dedupeKey: string }
  | { accepted: false; reason: QuarantineReason; dedupeKey?: undefined };

function headerValue(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const wanted = name.toLowerCase();
  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === wanted,
  );
  return entry?.[1];
}
function decodeSignature(value: string): Buffer | undefined {
  const normalized = value.trim().replace(/^(?:sha256|sha512)=/i, "");
  if (/^[0-9a-f]+$/i.test(normalized) && normalized.length % 2 === 0)
    return Buffer.from(normalized, "hex");
  try {
    const result = Buffer.from(normalized, "base64");
    return result.length ? result : undefined;
  } catch {
    return undefined;
  }
}
function safeEqual(actual: Buffer, expected: Buffer): boolean {
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function verifyInboundWebhook(
  definition: CustomProviderDefinition,
  rawBody: Uint8Array | string,
  headers: Headers | Record<string, string | undefined>,
  secretResolver: SecretResolver,
  now = Date.now(),
  payload?: unknown,
): Promise<InboundVerification> {
  const bytes =
    typeof rawBody === "string" ? Buffer.from(rawBody) : Buffer.from(rawBody);
  if (bytes.byteLength > definition.inbound.maxBodyBytes)
    return { accepted: false, reason: "BODY_TOO_LARGE" };
  const hmac = definition.auth.scheme === "HMAC" ? definition.auth : undefined;
  if (definition.inbound.signatureHeader || hmac) {
    const signatureHeader =
      definition.inbound.signatureHeader ?? hmac?.signatureHeader;
    const timestampHeader =
      definition.inbound.timestampHeader ?? hmac?.timestampHeader;
    if (!signatureHeader || !hmac?.secret || !hmac.algorithm)
      return { accepted: false, reason: "MISSING_SIGNATURE" };
    const signature = headerValue(headers, signatureHeader);
    if (!signature) return { accepted: false, reason: "MISSING_SIGNATURE" };
    const timestampText = timestampHeader
      ? headerValue(headers, timestampHeader)
      : undefined;
    if (timestampHeader && timestampText === undefined)
      return { accepted: false, reason: "INVALID_TIMESTAMP" };
    const timestamp =
      timestampText === undefined
        ? now
        : Number(timestampText) *
          (String(timestampText).length > 11 ? 1 : 1000);
    if (!Number.isFinite(timestamp))
      return { accepted: false, reason: "INVALID_TIMESTAMP" };
    if (
      Math.abs(now - timestamp) >
      definition.inbound.replayWindowSeconds * 1000
    )
      return { accepted: false, reason: "REPLAYED" };
    const secret = await secretResolver(hmac.secret);
    const algorithm = hmac.algorithm === "SHA512" ? "sha512" : "sha256";
    const expectedRaw = createHmac(algorithm, secret).update(bytes).digest();
    const expectedTimestamped =
      timestampText === undefined
        ? expectedRaw
        : createHmac(algorithm, secret)
            .update(
              Buffer.concat([
                Buffer.from(timestampText),
                Buffer.from("."),
                bytes,
              ]),
            )
            .digest();
    const supplied = decodeSignature(signature);
    const validSignature =
      timestampText === undefined
        ? supplied !== undefined && safeEqual(supplied, expectedRaw)
        : supplied !== undefined && safeEqual(supplied, expectedTimestamped);
    if (!validSignature)
      return { accepted: false, reason: "INVALID_SIGNATURE" };
  }
  const extracted =
    definition.inbound.dedupePointer && payload !== undefined
      ? getJsonPointer(payload, definition.inbound.dedupePointer)
      : undefined;
  if (
    definition.inbound.dedupePointer &&
    (extracted === undefined ||
      extracted === null ||
      (typeof extracted !== "string" && typeof extracted !== "number"))
  )
    return { accepted: false, reason: "MISSING_DEDUPE_KEY" };
  const dedupeKey =
    extracted === undefined ||
    extracted === null ||
    (typeof extracted !== "string" && typeof extracted !== "number")
      ? createHash("sha256").update(bytes).digest("hex")
      : String(extracted);
  if (!dedupeKey) return { accepted: false, reason: "MISSING_DEDUPE_KEY" };
  return { accepted: true, dedupeKey: dedupeKey.slice(0, 256) };
}
