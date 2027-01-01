import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getJsonPointer } from "../../../core/src/custom-http-mapping.js";
import {
  customProviderDefinitionSchema,
  secretReference,
  type CustomProviderDefinition,
} from "../../../core/src/custom-http.js";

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

type WebhookHeaders = Headers | Record<string, string | undefined>;
const rules = customProviderDefinitionSchema.shape.inbound.shape;
const replayWindow = rules.replayWindowSeconds.removeDefault();
const bodyLimit = rules.maxBodyBytes.removeDefault();

function headerValue(
  headers: WebhookHeaders,
  name: string,
): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const wanted = name.toLowerCase();
  const entries = Object.entries(headers).filter(
    ([key]) => key.toLowerCase() === wanted,
  );
  const value = entries.length === 1 ? entries[0][1] : undefined;
  return typeof value === "string" ? value : undefined;
}

function decodeSignature(value: string, algorithm: string): Buffer | undefined {
  const text = value.trim();
  const prefix = /^(sha256|sha512)=/i.exec(text);
  if (prefix && prefix[1].toUpperCase() !== algorithm) return undefined;
  const normalized = prefix ? text.slice(prefix[0].length) : text;
  if (/^[0-9a-f]+$/i.test(normalized) && normalized.length % 2 === 0)
    return Buffer.from(normalized, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(normalized))
    return Buffer.from(normalized, "base64");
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

/** Legacy HMAC definitions. A caller's parsed payload is only a consistency check. */
export async function verifyInboundWebhook(
  definition: CustomProviderDefinition,
  rawBody: Uint8Array | string,
  headers: WebhookHeaders,
  secretResolver: SecretResolver,
  now = Date.now(),
  payload?: unknown,
): Promise<InboundVerification> {
  const result = await verifySignedWebhook(
    definition,
    rawBody,
    headers,
    secretResolver,
    now,
    { payload },
  );
  return result.accepted
    ? { accepted: true, dedupeKey: result.dedupeKey }
    : result;
}

/** Independent inbound signing credentials. Only the authenticated JSON reaches mapping. */
export function verifyInboundJsonWebhook(
  definition: CustomProviderDefinition,
  webhookSecretRef: string,
  rawBody: unknown,
  headers: WebhookHeaders,
  secretResolver: SecretResolver,
  now: number,
) {
  return verifySignedWebhook(
    definition,
    rawBody,
    headers,
    secretResolver,
    now,
    { webhookSecretRef },
  );
}

type SigningBinding = { webhookSecretRef: string } | { payload: unknown };
type VerifiedWebhook = InboundVerification & { payload?: unknown };

async function verifySignedWebhook(
  definition: CustomProviderDefinition,
  rawBody: unknown,
  headers: WebhookHeaders,
  secretResolver: SecretResolver,
  now: number,
  binding: SigningBinding,
): Promise<VerifiedWebhook> {
  const { inbound, auth } = definition;
  if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array))
    return { accepted: false, reason: "INVALID_BODY" };
  if (
    !bodyLimit.safeParse(inbound.maxBodyBytes).success ||
    Buffer.byteLength(rawBody) > inbound.maxBodyBytes
  )
    return { accepted: false, reason: "BODY_TOO_LARGE" };

  const independent = "webhookSecretRef" in binding;
  const legacy = !independent && auth.scheme === "HMAC" ? auth : undefined;
  const reference = independent ? binding.webhookSecretRef : legacy?.secret;
  const algorithm = inbound.hmacAlgorithm ?? legacy?.algorithm;
  const signatureHeader = inbound.signatureHeader ?? legacy?.signatureHeader;
  const timestampHeader = inbound.timestampHeader ?? legacy?.timestampHeader;
  if (
    !reference ||
    !secretReference.safeParse(reference).success ||
    (independent && Object.values(auth).includes(reference)) ||
    !signatureHeader ||
    !rules.signatureHeader.safeParse(signatureHeader).success ||
    !algorithm ||
    !rules.hmacAlgorithm.safeParse(algorithm).success
  )
    return { accepted: false, reason: "MISSING_SIGNATURE" };
  const signature = headerValue(headers, signatureHeader);
  if (!signature) return { accepted: false, reason: "MISSING_SIGNATURE" };
  if (
    !timestampHeader ||
    !rules.timestampHeader.safeParse(timestampHeader).success ||
    signatureHeader.toLowerCase() === timestampHeader.toLowerCase() ||
    !Number.isFinite(now) ||
    !replayWindow.safeParse(inbound.replayWindowSeconds).success
  )
    return { accepted: false, reason: "INVALID_TIMESTAMP" };
  const timestampText = headerValue(headers, timestampHeader);
  if (!timestampText || !/^(?:0|[1-9]\d{0,12})$/.test(timestampText))
    return { accepted: false, reason: "INVALID_TIMESTAMP" };
  const timestamp =
    Number(timestampText) * (timestampText.length > 11 ? 1 : 1000);
  if (Math.abs(now - timestamp) > inbound.replayWindowSeconds * 1000)
    return { accepted: false, reason: "REPLAYED" };

  // Snapshot mutable input before awaiting the scoped secret lookup.
  const bytes = Buffer.from(rawBody);
  const { dedupePointer } = inbound;
  const supplied = decodeSignature(signature, algorithm);
  if (!supplied) return { accepted: false, reason: "INVALID_SIGNATURE" };
  const secret = await secretResolver(reference);
  if (typeof secret !== "string" || !secret.trim())
    return { accepted: false, reason: "INVALID_SIGNATURE" };
  const expected = customHttpSignature(algorithm, secret, bytes, timestampText);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  )
    return { accepted: false, reason: "INVALID_SIGNATURE" };

  return readVerifiedBody(bytes, dedupePointer, binding);
}

function readVerifiedBody(
  bytes: Buffer,
  dedupePointer: string | undefined,
  binding: SigningBinding,
): VerifiedWebhook {
  const independent = "webhookSecretRef" in binding;
  let payload: unknown;
  if (
    independent ||
    dedupePointer !== undefined ||
    binding.payload !== undefined
  ) {
    try {
      payload = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      return { accepted: false, reason: "INVALID_BODY" };
    }
    if (
      independent &&
      (!payload || typeof payload !== "object" || Array.isArray(payload))
    )
      return { accepted: false, reason: "INVALID_BODY" };
  }
  if (!rules.dedupePointer.safeParse(dedupePointer).success)
    return { accepted: false, reason: "MISSING_DEDUPE_KEY" };
  const key =
    dedupePointer === undefined
      ? createHash("sha256").update(bytes).digest("hex")
      : getJsonPointer(payload, dedupePointer);
  if (typeof key !== "string" && !Number.isSafeInteger(key))
    return { accepted: false, reason: "MISSING_DEDUPE_KEY" };
  const dedupeKey = String(key);
  if (dedupeKey.length > 256 || !dedupeKey.trim())
    return { accepted: false, reason: "MISSING_DEDUPE_KEY" };
  if (!independent && binding.payload !== undefined) {
    try {
      if (!isDeepStrictEqual(payload, binding.payload))
        return { accepted: false, reason: "INVALID_BODY" };
    } catch {
      // A non-JSON caller object or excessive nesting can throw during comparison.
      return { accepted: false, reason: "INVALID_BODY" };
    }
  }
  return { accepted: true, dedupeKey, payload };
}
