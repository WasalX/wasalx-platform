import { z } from "zod";
import {
  CanonicalMessagingEventsSchema,
  CanonicalReceiptSchema,
  ChannelCapabilitiesSchema,
  type CanonicalMessagingAdapter,
  type CanonicalReceipt,
} from "../../../core/src/messaging-contract.js";
import {
  createSmsOptOutClassifier,
  normalizeSmsE164,
} from "../../../core/src/sms.js";
import { mapInbound, mapOutbound } from "../custom-http/mapping.js";
import { customHttpPresets } from "../custom-http/presets.js";
import type { ConnectorConnectionContext } from "../slack/index.js";
import { smsPresetIdentities } from "../sms-presets.js";
import { ProviderError } from "../types.js";
import {
  dispatchSms,
  outboundSms,
  unknownOutcome,
  type SmsDispatch,
} from "./twilio-dispatch.js";
import {
  target,
  publicCallback,
  signedTwilioForm,
  signingSettings,
  type ResolveTwilioSigningKey,
} from "./twilio-webhook.js";
export type { TwilioWebhook } from "./twilio-webhook.js";

const preset = customHttpPresets.twilioSms;
const provider = smsPresetIdentities.twilioSms!.id;
const id = z.string().regex(/^[\w.-]{1,128}$/u);
const phone = z.string().refine((value) => normalizeSmsE164(value) === value);
const MAX_BODY = 1600;
const messageSid = z.string().regex(/^SM[\da-fA-F]{32}$/u);
const callback = z.string().max(2048).refine(publicCallback);
const binding = z.strictObject({
  tenantId: id,
  connectionId: id,
  accountSid: z.string().regex(/^AC[\da-fA-F]{32}$/u),
  sender: phone,
  inboundUrl: callback,
  statusCallbackUrl: callback,
  signing: signingSettings.optional(),
  additionalOptOutKeywords: z.array(z.string()).optional(),
});
export type TwilioSmsConfig = z.input<typeof binding>;

type Lookup = ConnectorConnectionContext & { externalMessageId: string };
type Delivery = Lookup & { messageId: string; recipient: string };
export type TwilioSmsDependencies = SmsDispatch<{
  preset: "twilioSms";
  accountId: string;
  fields: { To: string; Body: string; From: string; StatusCallback: string };
}> & {
  resolveSigningKey: ResolveTwilioSigningKey;
  resolveDelivery(input: Lookup): Promise<Delivery | undefined>;
  now(): Date;
};

const receiptStatus = new Map<string, CanonicalReceipt["status"] | null>([
  ["accepted", null],
  ["scheduled", null],
  ["queued", null],
  ["sending", null],
  ["sent", "SENT"],
  ["delivered", "DELIVERED"],
  ["failed", "FAILED"],
  ["undelivered", "FAILED"],
  ["canceled", "FAILED"],
]);
const form = z.object({
  MessageSid: messageSid,
  From: phone,
  To: phone,
  SmsSid: messageSid.optional(),
  SmsMessageSid: messageSid.optional(),
  MessageStatus: z.string().optional(),
  SmsStatus: z.string().optional(),
  Body: z.string().max(MAX_BODY).optional(),
  NumMedia: z.literal("0").optional(),
  OptOutType: z.enum(["START", "STOP", "HELP"]).optional(),
  ErrorCode: z
    .string()
    .regex(/^\d{4,6}$/u)
    .optional(),
});
const reserved = new Set(
  Object.keys(form.shape).map((name) => name.toLowerCase()),
);
const response = z.object({
  sid: messageSid,
  account_sid: z.string().optional(),
  from: phone.optional(),
  to: phone.optional(),
  status: z
    .enum(["accepted", "queued", "sending", "sent", "delivered"])
    .optional(),
  error_code: z.null().optional(),
});

/** Create one adapter per authenticated connection and register it in that scope only.
 * The runtime deduplicates message SIDs and receipt transitions, persists STOP before
 * routing, and skips automatic replies for provider-handled keywords.
 */
export function createTwilioSmsAdapter(
  config: TwilioSmsConfig,
  dependencies: TwilioSmsDependencies,
): CanonicalMessagingAdapter {
  const validated = binding.safeParse(config);
  if (
    !validated.success ||
    target(validated.data.inboundUrl) ===
      target(validated.data.statusCallbackUrl) ||
    !dependencies ||
    [
      dependencies.resolveSigningKey,
      dependencies.resolveDelivery,
      dependencies.now,
      dependencies.authorizeSend,
      dependencies.send,
    ].some((fn) => typeof fn !== "function")
  )
    throw new TypeError("Invalid Twilio SMS binding");
  const bound = validated.data;
  const { tenantId, connectionId, sender, accountSid, statusCallbackUrl } =
    bound;
  const { resolveSigningKey: resolve } = dependencies;
  const scope = { tenantId, connectionId };
  const classify = createSmsOptOutClassifier(bound.additionalOptOutKeywords);

  async function events(payload: unknown, headers: Headers) {
    const signed = await signedTwilioForm(bound, resolve, payload, headers);
    if (!signed) return;
    for (const key of Object.keys(signed.fields))
      if (reserved.has(key.toLowerCase()) && !Object.hasOwn(form.shape, key))
        return;
    const data = form.safeParse(signed.fields).data;
    if (!data) return;
    const { MessageSid: sid, From, To, Body, OptOutType, ErrorCode } = data;
    const status = data.MessageStatus ?? data.SmsStatus;
    if (
      (data.SmsSid ?? sid) !== sid ||
      (data.SmsMessageSid ?? sid) !== sid ||
      (data.SmsStatus ?? status) !== status
    )
      return;
    const receivedAt = dependencies.now().toISOString();
    if (signed.inbound) {
      if (
        To !== sender ||
        !Body?.trim() ||
        ErrorCode ||
        (status !== undefined && status !== "received")
      )
        return;
      const mapped = mapInbound(preset, data);
      const smsOptOut = OptOutType === "STOP" || classify(Body) === "OPT_OUT";
      return CanonicalMessagingEventsSchema.parse([
        {
          type: "MESSAGE",
          message: {
            id: mapped.messageId,
            externalId: mapped.messageId,
            conversationId: From,
            provider,
            direction: "INBOUND",
            type: "TEXT",
            text: mapped.text,
            sender: { type: "PHONE", value: mapped.participantPhone },
            recipients: [{ type: "PHONE", value: To }],
            sentAt: receivedAt,
            metadata: {
              smsOptOut,
              smsProviderHandled: !!OptOutType,
              ...(OptOutType && { smsOptOutType: OptOutType }),
            },
          },
        },
      ]);
    }

    const state = receiptStatus.get(status ?? "");
    if (
      state === undefined ||
      Body !== undefined ||
      OptOutType ||
      From !== sender ||
      (ErrorCode && state !== "FAILED")
    )
      return;
    let delivery;
    try {
      delivery = await dependencies.resolveDelivery({
        ...scope,
        externalMessageId: sid,
      });
    } catch {
      throw new ProviderError(
        "SMS delivery lookup unavailable",
        false,
        "SMS_DELIVERY_UNAVAILABLE",
      );
    }
    if (
      !delivery ||
      delivery.tenantId !== tenantId ||
      delivery.connectionId !== connectionId ||
      delivery.externalMessageId !== sid ||
      delivery.recipient !== To ||
      !CanonicalReceiptSchema.shape.messageId.safeParse(delivery.messageId)
        .success
    )
      return;
    // Intermediate states are not evidence of a carrier handoff.
    if (state === null) return [];
    return CanonicalMessagingEventsSchema.parse([
      {
        type: "RECEIPT",
        receipt: {
          messageId: delivery.messageId,
          externalMessageId: sid,
          provider,
          status: state,
          receivedAt,
          ...(ErrorCode && { errorCode: ErrorCode }),
        },
      },
    ]);
  }

  return {
    provider,
    channelType: preset.channelKind,
    capabilities: ChannelCapabilitiesSchema.parse({
      text: preset.capabilities.sendText && preset.capabilities.receiveText,
      deliveryReceipts: preset.capabilities.receipts,
      direct: true,
      media: false,
      groups: false,
      location: false,
      choices: "NONE",
      templates: false,
      flows: false,
      reactions: false,
      customerServiceWindowSeconds: null,
      authModes: ["API_KEY"],
    }),
    async verifyWebhook(payload, headers) {
      return (await events(payload, headers)) !== undefined;
    },
    async normalizeWebhookEvents(payload, headers) {
      const verified = await events(payload, headers);
      if (!verified)
        throw new ProviderError(
          "Invalid Twilio webhook",
          false,
          "TWILIO_INVALID_WEBHOOK",
        );
      return verified;
    },
    async sendCanonicalMessage(input) {
      const { message, recipient, text } = outboundSms(input, provider, sender);
      const { To, Body } = mapOutbound(preset, {
        participantPhone: recipient,
        text,
      });
      if (text.length > MAX_BODY || To !== recipient || Body !== text)
        throw new ProviderError(
          "Invalid Twilio SMS",
          false,
          "SMS_INVALID_MESSAGE",
        );
      const fields = {
        To: recipient,
        Body: text,
        From: sender,
        StatusCallback: statusCallbackUrl,
      };
      const request = {
        preset: "twilioSms" as const,
        accountId: accountSid,
        fields,
      };
      const result = await dispatchSms(
        scope,
        recipient,
        message.id,
        dependencies,
        request,
      );
      const { status } = result;
      if (
        status &&
        status >= 400 &&
        status < 500 &&
        ![408, 425].includes(status)
      )
        throw new ProviderError(
          "Twilio rejected SMS",
          false,
          "TWILIO_REJECTED",
          status,
        );
      const accepted = response.safeParse(result.body).data;
      if (
        result.state !== "SENT" ||
        status !== 201 ||
        !accepted ||
        (accepted.account_sid !== undefined &&
          accepted.account_sid !== accountSid) ||
        (accepted.to && accepted.to !== recipient) ||
        (accepted.from && accepted.from !== sender)
      )
        throw unknownOutcome();
      return { ...message, externalId: accepted.sid };
    },
  };
}
