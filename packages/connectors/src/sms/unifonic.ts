import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { measureSms, normalizeSmsE164 } from "../../../core/src/sms.js";
import type { CanonicalReceipt } from "../../../core/src/messaging-contract.js";
import { mapOutbound } from "../../../core/src/custom-http-mapping.js";
import { customHttpPresets } from "../custom-http/presets.js";
import { secretReference } from "../custom-http/schema.js";
import type { OutboundResult } from "../custom-http/ssrf.js";
import { ProviderError } from "../types.js";

const preset = customHttpPresets.unifonicSms;
export const unifonicProvider = preset.identity.id;
export const unifonicWebhookHeader = "x-unifonic-webhook-secret";

// https://docs.unifonic.com/articles/products-documentation/sms-03-sending-api
export const unifonicEndpoint =
  "https://el.cloud.unifonic.com/rest/SMS/messages";
// sms-05-pricing-latency caps each API submission at ten parts.
const maxParts = 10;
export { messageId as unifonicMessageId, senderId as unifonicSenderId };
export const unifonicWebhookSecret = z
  .string()
  .regex(/^[A-Za-z0-9._~+/=-]{16,256}$/u);
const messageId = z.string().regex(/^[1-9]\d{0,63}$/u);
const senderId = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,9}[A-Za-z0-9])?$/u);
const recipientDigits = z
  .string()
  .refine((value) => normalizeSmsE164("+" + value) === "+" + value);
const unitCount = z
  .string()
  .regex(/^(?:0|[1-9]\d?)$/u)
  .transform(Number)
  .pipe(z.number().max(maxParts));

// Node's JSON reviver exposes the original number token. Never stringify
// a rounded JS number or accept a decimal/exponent as a message ID.
function parseWireJson(raw: unknown, limit: number): unknown {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > limit) return;
  try {
    return JSON.parse(
      raw,
      (key: string, value: unknown, context?: { source?: string }) =>
        (key === "MessageID" || key === "messageId") &&
        typeof value === "number"
          ? context?.source
          : value,
    );
  } catch {
    // Parser errors can contain provider data. Callers classify missing proof.
    return;
  }
}

const accepted = z.object({
  success: z.union([z.literal(true), z.literal("true")]),
  errorCode: z.literal("ER-00"),
  data: z.object({
    MessageID: messageId,
    Status: z.enum(["Sent", "Queued"]),
    Recipient: recipientDigits,
    SenderID: senderId.optional(),
  }),
});
const rejected = z.object({
  success: z.union([z.literal(false), z.literal("false")]),
  errorCode: z.string().regex(/^ER-(?!00$)\d{2}$/u),
  data: z.strictObject({}).optional(),
});

const deliveryReport = z.object({
  productName: z.literal("sms"),
  eventName: z.literal("dlr"),
  accountId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  timeStamp: z.iso.datetime({ offset: true }),
  body: z.object({
    messageId,
    destinationAddress: recipientDigits,
    submitUnitCount: unitCount.optional(),
    deliveredUnitCount: unitCount.optional(),
    finalStatus: z.enum([
      "DELIVRD",
      "DELIVERED",
      "UNDELIV",
      "UNDELIVERED",
      "EXPIRED",
      "REJECTD",
      "REJECTED",
    ]),
  }),
});

export type UnifonicDlrBinding = Readonly<{
  accountId: string;
  webhookSecret: string;
}>;

function invalidWebhook(): ProviderError {
  return new ProviderError(
    "Invalid Unifonic delivery receipt",
    false,
    "UNIFONIC_INVALID_DLR",
  );
}

/**
 * Configure a dedicated HTTPS endpoint, sms/dlr, default mapping, batch size 1,
 * and a unique high-entropy custom header per binding (pf-07-webhook).
 * The header authenticates the request, it is not a payload signature.
 * Match the returned ID AND recipient to a persisted send in the same tenant
 * and connection, then atomically deduplicate there before applying the receipt.
 */
export function decodeUnifonicDlr(
  binding: UnifonicDlrBinding,
  rawBody: string,
  headers: Headers,
  nowMs: number,
): {
  receipt: Omit<CanonicalReceipt, "messageId">;
  recipient: string;
  dedupeKey: string;
} {
  const secret = binding.webhookSecret;
  const actual = headers.get(unifonicWebhookHeader);
  if (
    !unifonicWebhookSecret.safeParse(secret).success ||
    !actual ||
    actual.length > 256
  )
    throw invalidWebhook();
  const supplied = Buffer.from(actual);
  const expected = Buffer.from(secret);
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  )
    throw invalidWebhook();

  const parsed = deliveryReport.safeParse(
    parseWireJson(rawBody, preset.inbound.maxBodyBytes),
  );
  if (!parsed.success || parsed.data.accountId !== binding.accountId)
    throw invalidWebhook();
  const { accountId, body, timeStamp } = parsed.data;
  const receivedMs = Date.parse(timeStamp);
  if (
    !Number.isSafeInteger(nowMs) ||
    !Number.isFinite(receivedMs) ||
    Math.abs(nowMs - receivedMs) > preset.inbound.replayWindowSeconds * 1000
  )
    throw invalidWebhook();

  const status =
    body.finalStatus === "DELIVRD" || body.finalStatus === "DELIVERED"
      ? "DELIVERED"
      : "FAILED";
  // When both counts are present, the terminal status must agree with them.
  const { submitUnitCount: submitted, deliveredUnitCount: delivered } = body;
  const hasCounts = submitted !== undefined && delivered !== undefined;
  if (
    submitted === 0 ||
    (hasCounts && delivered > submitted) ||
    (status === "FAILED" && hasCounts && delivered === submitted) ||
    (status === "DELIVERED" &&
      (delivered === 0 || (hasCounts && submitted !== delivered)))
  )
    throw invalidWebhook();
  return {
    receipt: {
      provider: unifonicProvider,
      externalMessageId: body.messageId,
      status,
      receivedAt: new Date(receivedMs).toISOString(),
    },
    recipient: "+" + body.destinationAddress,
    dedupeKey: createHash("sha256")
      .update(
        JSON.stringify([unifonicProvider, accountId, body.messageId, status]),
      )
      .digest("hex"),
  };
}

export function encodeUnifonicForm(
  {
    SenderID,
    Recipient,
    Body,
  }: { SenderID: string; Recipient: string; Body: string },
  appSid: string,
) {
  if (
    typeof appSid !== "string" ||
    !/^[!-~]{1,4096}$/u.test(appSid) ||
    appSid.startsWith("secret://")
  )
    throw new ProviderError(
      "Invalid Unifonic credential",
      false,
      "UNIFONIC_INVALID_CREDENTIAL",
    );
  return new URLSearchParams({
    AppSid: appSid,
    SenderID,
    Recipient,
    Body,
    responseType: "JSON",
    async: "false",
  }).toString();
}

export type UnifonicSendBinding = Readonly<{
  senderId: string;
  appSidRef: string;
}>;

/** The scoped transport resolves appSidRef only after suppression authorization.
 * Hand the encoded form directly to the transport without logging or persisting
 * it. Return bounded raw JSON text in OutboundResult.body to preserve int64 IDs.
 */
export function prepareUnifonicSms(
  binding: UnifonicSendBinding,
  input: { from: string; to: string; text: string },
) {
  const { appSidRef, senderId: sender } = binding;
  const { from, to, text } = input;
  const recipient = normalizeSmsE164(to);
  if (
    !secretReference.safeParse(appSidRef).success ||
    !senderId.safeParse(sender).success ||
    from !== sender ||
    !recipient ||
    typeof text !== "string" ||
    text.length > preset.outbound.maxRequestBytes ||
    !text.trim() ||
    /\p{Surrogate}/u.test(text) ||
    measureSms(text).segments > maxParts
  )
    throw new ProviderError(
      "Invalid Unifonic SMS request",
      false,
      "UNIFONIC_INVALID_REQUEST",
    );

  const destination = recipient.slice(1);
  const mapped = mapOutbound(preset, { participantPhone: destination, text });
  if (mapped.recipient !== destination || mapped.body !== text)
    throw new ProviderError(
      "Invalid Unifonic SMS mapping",
      false,
      "SMS_INVALID_MAPPING",
    );
  const fields = Object.freeze({
    SenderID: sender,
    Recipient: destination,
    Body: text,
  });
  return {
    // Authorize the exact E.164 address encoded in this single-recipient form.
    recipient,
    request: {
      preset: "unifonicSms",
      appSidRef,
      retries: 0,
      url: unifonicEndpoint,
      method: "POST",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      fields,
      encodeBody: (appSid: string) => encodeUnifonicForm(fields, appSid),
    } as const,
    decode(result: OutboundResult): string {
      const { state, status, attempts, body } = result;
      const response = parseWireJson(body, preset.outbound.maxResponseBytes);
      const sent = state === "SENT" && status === 200;
      if (attempts === 1 && sent) {
        const parsed = accepted.safeParse(response).data;
        if (
          parsed &&
          parsed.data.Recipient === destination &&
          (parsed.data.SenderID === undefined ||
            parsed.data.SenderID === sender)
        )
          return parsed.data.MessageID;
      }
      const clientError =
        state === "FAILED" &&
        status !== undefined &&
        Number.isInteger(status) &&
        status >= 400 &&
        status < 500 &&
        ![408, 409, 425].includes(status);
      if (
        attempts === 1 &&
        (sent || clientError) &&
        rejected.safeParse(response).success
      )
        throw new ProviderError(
          "Unifonic rejected SMS",
          false,
          "UNIFONIC_REJECTED",
          status,
        );
      // A malformed success, duplicate or server error may already be billed.
      throw new ProviderError(
        "Unconfirmed Unifonic SMS submission",
        false,
        "OUTCOME_UNKNOWN",
        status,
        false,
      );
    },
  };
}
