import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getJsonPointer } from "./mapping.js";
import type { CustomProviderDefinition } from "./schema.js";

export type SecretResolver = (reference: string) => Promise<string> | string;
export type QuarantineReason =
  | "INVALID_BODY"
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
  const bytes = Buffer.from(rawBody);
  const failure = await verificationFailure(
    definition,
    bytes,
    headers,
    secretResolver,
    now,
  );
  return failure ?? dedupe(definition, bytes, payload);
}

/** Authenticate a snapshot before decoding. Never trust a separately parsed body. */
export async function verifyInboundJsonWebhook(
  definition: CustomProviderDefinition,
  webhookSecretRef: string,
  rawBody: unknown,
  headers: Headers,
  secretResolver: SecretResolver,
  now: number,
): Promise<InboundVerification & { payload?: unknown }> {
  const { signatureHeader, timestampHeader, hmacAlgorithm } =
    definition.inbound;
  if (!signatureHeader || !hmacAlgorithm || !webhookSecretRef)
    return { accepted: false, reason: "MISSING_SIGNATURE" };
  if (
    !timestampHeader ||
    signatureHeader.toLowerCase() === timestampHeader.toLowerCase() ||
    !Number.isFinite(now)
  )
    return { accepted: false, reason: "INVALID_TIMESTAMP" };
  if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array))
    return { accepted: false, reason: "INVALID_BODY" };
  if (Buffer.byteLength(rawBody) > definition.inbound.maxBodyBytes)
    return { accepted: false, reason: "BODY_TOO_LARGE" };
  const bytes = Buffer.from(rawBody);
  const failure = await verificationFailure(
    definition,
    bytes,
    headers,
    secretResolver,
    now,
    { scheme: "HMAC", algorithm: hmacAlgorithm, secret: webhookSecretRef },
  );
  if (failure) return failure;
  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return { accepted: false, reason: "INVALID_BODY" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return { accepted: false, reason: "INVALID_BODY" };
  const result = dedupe(definition, bytes, payload);
  return result.accepted ? { ...result, payload } : result;
}

export function customHttpSignature(
  algorithm: "SHA256" | "SHA512",
  secret: string,
  body: Uint8Array | string,
  timestamp?: string,
) {
  const hmac = createHmac(algorithm.toLowerCase(), secret);
  if (timestamp !== undefined) hmac.update(timestamp).update(".");
  return hmac.update(body).digest();
}

async function verificationFailure(
  definition: CustomProviderDefinition,
  bytes: Buffer,
  headers: Headers | Record<string, string | undefined>,
  secretResolver: SecretResolver,
  now: number,
  auth: CustomProviderDefinition["auth"] = definition.auth,
): Promise<Extract<InboundVerification, { accepted: false }> | undefined> {
  if (bytes.byteLength > definition.inbound.maxBodyBytes)
    return { accepted: false, reason: "BODY_TOO_LARGE" };
  const hmac = auth.scheme === "HMAC" ? auth : undefined;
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
    const supplied = decodeSignature(signature);
    const validSignature =
      supplied !== undefined &&
      safeEqual(
        supplied,
        customHttpSignature(hmac.algorithm, secret, bytes, timestampText),
      );
    if (!validSignature)
      return { accepted: false, reason: "INVALID_SIGNATURE" };
  }
  return undefined;
}

function dedupe(
  definition: CustomProviderDefinition,
  bytes: Buffer,
  payload: unknown,
): InboundVerification {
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
  if (
    !dedupeKey.trim() ||
    dedupeKey.length > 256 ||
    (typeof extracted === "number" && !Number.isSafeInteger(extracted))
  )
    return { accepted: false, reason: "MISSING_DEDUPE_KEY" };
  return { accepted: true, dedupeKey };
}
