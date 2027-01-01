import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { mapInbound } from "../../../core/src/custom-http-mapping.js";
import { customHttpPresets } from "../custom-http/presets.js";
import {
  createSmsOptOutClassifier,
  normalizeSmsE164,
} from "../../../core/src/sms.js";

const preset = customHttpPresets.vonageSms;
const envelope = z.strictObject({
  method: z.literal("POST"),
  requestTarget: z.string(),
  rawBody: z.union([z.string(), z.instanceof(Uint8Array)]),
});

export const vonageId = z.string().regex(/^[a-zA-Z0-9-]{1,128}$/u);
const common = {
  "api-key": z.string(),
  msisdn: z.string().regex(/^[1-9]\d+$/u),
  to: z.string(),
  messageId: vonageId,
  "message-timestamp": z.string().optional(),
  timestamp: z.string().regex(/^[1-9]\d{0,11}$/u),
  nonce: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u),
  sig: z.string().regex(/^[a-f0-9]{64}$/iu),
};
const message = z.strictObject({
  ...common,
  type: z.enum(["text", "unicode"]),
  text: z.string().min(1).max(65_536),
  keyword: z.string().optional(),
});
const receipt = z.strictObject({
  ...common,
  status: z.enum([
    "accepted",
    "buffered",
    "delivered",
    "expired",
    "failed",
    "rejected",
    "unknown",
  ]),
  "err-code": z.string().regex(/^\d{1,5}$/u),
  "network-code": z.string().optional(),
  "client-ref": z.string().optional(),
  price: z.string().optional(),
  scts: z.string().optional(),
});
const callback = z.union([message, receipt]);

// Vonage SMS API POST JSON mode only. Reject duplicate keys, including escaped
// spellings, before using the parsed object as a signed set of parameters.
function parseCallback(body: string | Uint8Array) {
  if (Buffer.byteLength(body) > preset.inbound.maxBodyBytes) return;
  try {
    const raw =
      typeof body === "string"
        ? body
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            body,
          );
    const result = callback.safeParse(JSON.parse(raw));
    if (!result.success) return;
    const fields = result.data;
    // Valid flat string objects have exactly one structural colon per field.
    const structure = raw.replace(/"(?:[^"\\]|\\.)*"/gu, "");
    if (structure.split(":").length !== Object.keys(fields).length + 1) return;
    if (Object.values(fields).some((value) => /\p{Surrogate}/u.test(value)))
      return;
    return fields;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError))
      throw error;
    return;
  }
}

// https://developer.vonage.com/en/getting-started/concepts/signing-messages
function validSignature(fields: Record<string, string>, secret: string) {
  const mac = createHmac("sha256", secret);
  for (const name of Object.keys(fields).sort()) {
    if (name !== "sig")
      mac.update(`&${name}=${fields[name].replace(/[&=]/gu, "_")}`);
  }
  return timingSafeEqual(mac.digest(), Buffer.from(fields.sig, "hex"));
}

const mappedMessage = z.strictObject({
  messageId: vonageId,
  participantPhone: z.string(),
  text: z.string(),
});

export const vonageWebhookSettings = z.strictObject({
  signedWebhooks: z.literal("HMAC_SHA256"),
  signatureSecret: z
    .string()
    .min(1)
    .max(512)
    .refine((value) => !!value.trim()),
  apiKey: z.string().regex(/^[a-zA-Z0-9]{8}$/u),
  from: z.string().refine((value) => normalizeSmsE164(value) === value),
  webhookPath: z.string().regex(/^\/[a-zA-Z0-9_/-]+$/u),
  additionalOptOutKeywords: z.array(z.string()).optional(),
});

/** Create per connection with resolved credentials. The runtime must atomically
 * claim nonce and persist the event in that tenant/connection scope. Verification
 * probes must never consume a nonce. */
export function createVonageWebhookDecoder(
  config: z.input<typeof vonageWebhookSettings>,
) {
  const binding = vonageWebhookSettings.safeParse(config).data;
  if (!binding) throw new TypeError("Invalid Vonage SMS binding");
  const classify = createSmsOptOutClassifier(binding.additionalOptOutKeywords);
  return (payload: unknown, headers: Headers, nowMs: number) =>
    decodeVonageWebhook(binding, payload, headers, nowMs, classify);
}

export function decodeVonageWebhook(
  binding: z.infer<typeof vonageWebhookSettings>,
  payload: unknown,
  headers: Headers,
  nowMs: number,
  classify: (text: string) => "OPT_OUT" | "OTHER",
) {
  const request = envelope.safeParse(payload);
  if (
    !request.success ||
    request.data.requestTarget !== binding.webhookPath ||
    !/^application\/json(?:\s*;\s*charset=(?:"utf-8"|utf-8))?$/iu.test(
      headers.get("content-type") ?? "",
    ) ||
    headers.has("content-encoding") ||
    !Number.isSafeInteger(nowMs)
  )
    return;
  const fields = parseCallback(request.data.rawBody);
  if (
    !fields ||
    fields["api-key"] !== binding.apiKey ||
    fields.to !== binding.from.slice(1)
  )
    return;
  const sentMs = Number(fields.timestamp) * 1000;
  const windowMs = preset.inbound.replayWindowSeconds * 1000;
  if (
    Math.abs(nowMs - sentMs) > windowMs ||
    !validSignature(fields, binding.signatureSecret)
  )
    return;
  const verified = {
    nonce: fields.nonce,
    replayUntilMs: sentMs + windowMs,
    timestamp: new Date(sentMs).toISOString(),
  };
  if ("text" in fields) {
    const mapped = mappedMessage.parse(mapInbound(preset, fields));
    const from = normalizeSmsE164("+" + mapped.participantPhone);
    if (!from) return;
    return {
      ...verified,
      type: "MESSAGE" as const,
      externalId: mapped.messageId,
      from,
      to: binding.from,
      text: mapped.text,
      optOut: classify(mapped.text),
    };
  }

  // msisdn is the customer in both directions. A DLR addresses a single
  // part. Only a stored submission can bind it to an outbound recipient.
  const recipient = normalizeSmsE164("+" + fields.msisdn);
  if (
    !recipient ||
    (fields.status === "delivered" && fields["err-code"] !== "0")
  )
    return;
  return {
    ...verified,
    type: "PART_RECEIPT" as const,
    externalId: fields.messageId,
    from: binding.from,
    to: recipient,
    status: fields.status,
    errorCode: fields["err-code"],
  };
}

export type VonageWebhookEvent = NonNullable<
  ReturnType<typeof decodeVonageWebhook>
>;
export type VonagePartReceipt = Extract<
  VonageWebhookEvent,
  { type: "PART_RECEIPT" }
>;
