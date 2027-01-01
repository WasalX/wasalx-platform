import { z } from "zod";
import {
  CanonicalMessagingEventsSchema,
  type CanonicalMessagingAdapter,
  type CanonicalMessagingEvent,
} from "../../../core/src/messaging-contract.js";
import { nativeSmsCapabilities } from "../../../core/src/messaging-providers.js";
import { createSmsOptOutClassifier } from "../../../core/src/sms.js";
import { customHttpPresets } from "../custom-http/presets.js";
import { secretReference } from "../custom-http/schema.js";
import type { ConnectorConnectionContext as Scope } from "../slack/index.js";
import { ProviderError } from "../types.js";
import {
  dispatchSms,
  outboundSms,
  unknownOutcome,
  type SmsDispatch,
} from "./dispatch.js";
import {
  decodeVonageSubmission,
  encodeVonageSms,
  normalizeVonageReceipt,
  vonageProvider as provider,
  type VonageDelivery,
} from "./vonage.js";
import {
  decodeVonageWebhook,
  vonageWebhookSettings,
  type VonageWebhookEvent,
} from "./vonage-webhook.js";

const preset = customHttpPresets.vonageSms;
const segment = z.string().regex(/^[\w-]{1,128}$/u);
const binding = vonageWebhookSettings
  .omit({ from: true, apiKey: true, signatureSecret: true })
  .extend({
    sender: vonageWebhookSettings.shape.from,
    tenantId: segment,
    connectionId: segment,
    apiKeyRef: secretReference,
    apiSecretRef: secretReference,
    signatureSecretRef: secretReference,
  })
  .refine(
    ({
      tenantId,
      connectionId,
      apiKeyRef,
      apiSecretRef,
      signatureSecretRef,
    }) => {
      const prefix = `secret://${tenantId}/connections/${connectionId}/vonage/`;
      const refs = [apiKeyRef, apiSecretRef, signatureSecretRef];
      return (
        new Set(refs).size === refs.length &&
        refs.every(
          (ref) =>
            ref.startsWith(prefix) &&
            segment.safeParse(ref.slice(prefix.length)).success,
        )
      );
    },
  );
export { binding as vonageSmsBinding };
export type VonageSmsConfig = z.input<typeof binding>;
type SigningScope = Pick<
  VonageSmsConfig,
  "tenantId" | "connectionId" | "sender" | "apiKeyRef" | "signatureSecretRef"
>;
const credentials = vonageWebhookSettings.pick({
  apiKey: true,
  signatureSecret: true,
});
type Events = readonly CanonicalMessagingEvent[];

export type VonageSmsDependencies = SmsDispatch<
  ReturnType<typeof encodeVonageSms>
> & {
  now(): Date;
  resolveSigningKey(
    input: Readonly<SigningScope>,
  ): Promise<(SigningScope & z.infer<typeof credentials>) | undefined>;
  /** Reserve the idempotency key in send before transport. Keep it reserved on
   * uncertain writes. Persist every part ID, even for ambiguous submissions. */
  recordSubmission(
    input: Scope & Pick<VonageDelivery, "messageId" | "sender" | "submission">,
  ): Promise<void>;
  /** In one transaction claim (tenant, connection, nonce) through replayUntilMs
   * inclusive, lock the submission by part ID, call normalize with pre-update
   * state, then persist part transitions or STOP and enqueue the events. Roll
   * back on throw. Return false only for duplicates, true only after commit. */
  persistWebhook(
    input: Scope & { event: Readonly<VonageWebhookEvent> },
    normalize: (stored?: Scope & VonageDelivery) => Events,
  ): Promise<boolean>;
};

function invalidWebhook() {
  return new ProviderError(
    "Invalid Vonage webhook",
    false,
    "VONAGE_INVALID_WEBHOOK",
  );
}

function canonicalEvents(
  scope: Scope,
  event: VonageWebhookEvent,
  stored?: Scope & VonageDelivery,
) {
  if (event.type === "MESSAGE") {
    return CanonicalMessagingEventsSchema.parse([
      {
        type: "MESSAGE",
        message: {
          id: event.externalId,
          externalId: event.externalId,
          conversationId: event.from,
          provider,
          direction: "INBOUND",
          type: "TEXT",
          text: event.text,
          sender: { type: "PHONE", value: event.from },
          recipients: [{ type: "PHONE", value: event.to }],
          sentAt: event.timestamp,
          metadata: {
            smsOptOut: event.optOut === "OPT_OUT",
            smsProviderHandled: false,
          },
        },
      },
    ]);
  }
  // A DLR may race the submission write. Roll the claim back for redelivery.
  if (!stored) throw new Error("Missing SMS submission");
  if (
    stored.tenantId !== scope.tenantId ||
    stored.connectionId !== scope.connectionId
  )
    throw invalidWebhook();
  const receipt = normalizeVonageReceipt(event, stored, () => {
    throw invalidWebhook();
  });
  return receipt
    ? CanonicalMessagingEventsSchema.parse([{ type: "RECEIPT", receipt }])
    : [];
}

/** Register only in this connection's registry. Verification authenticates
 * without consuming a nonce. Receipt binding requires the locked submission. */
export function createVonageSmsAdapter(
  config: VonageSmsConfig,
  dependencies: VonageSmsDependencies,
): CanonicalMessagingAdapter {
  const bound = binding.safeParse(config).data;
  if (
    !bound ||
    !dependencies ||
    [
      dependencies.now,
      dependencies.resolveSigningKey,
      dependencies.persistWebhook,
      dependencies.authorizeSend,
      dependencies.send,
      dependencies.recordSubmission,
    ].some((fn) => typeof fn !== "function")
  )
    throw new TypeError("Invalid Vonage SMS binding");
  const {
    tenantId,
    connectionId,
    sender,
    apiKeyRef,
    apiSecretRef,
    signatureSecretRef,
    signedWebhooks,
    webhookPath,
  } = bound;
  const scope = { tenantId, connectionId };
  const signing = Object.freeze({
    ...scope,
    sender,
    apiKeyRef,
    signatureSecretRef,
  });
  const classify = createSmsOptOutClassifier(bound.additionalOptOutKeywords);

  async function verify(payload: unknown, headers: Headers) {
    let key;
    try {
      key = await dependencies.resolveSigningKey(signing);
    } catch {
      throw new ProviderError(
        "SMS signing key unavailable",
        false,
        "SMS_KEY_UNAVAILABLE",
      );
    }
    if (
      !key ||
      key.tenantId !== tenantId ||
      key.connectionId !== connectionId ||
      key.sender !== sender ||
      key.apiKeyRef !== apiKeyRef ||
      key.signatureSecretRef !== signatureSecretRef
    )
      return;
    const resolved = credentials.safeParse({
      apiKey: key.apiKey,
      signatureSecret: key.signatureSecret,
    }).data;
    if (
      !resolved ||
      resolved.signatureSecret.toLowerCase().startsWith("secret://")
    )
      return;
    return decodeVonageWebhook(
      { ...resolved, from: sender, signedWebhooks, webhookPath },
      payload,
      headers,
      dependencies.now().getTime(),
      classify,
    );
  }

  return {
    provider,
    channelType: preset.channelKind,
    capabilities: nativeSmsCapabilities,
    async verifyWebhook(payload, headers) {
      return !!(await verify(payload, headers));
    },
    async normalizeWebhookEvents(payload, headers) {
      const event = await verify(payload, headers);
      if (!event) throw invalidWebhook();
      let events: Events | undefined;
      try {
        const committed = await dependencies.persistWebhook(
          { ...scope, event: Object.freeze(event) },
          (stored) => {
            events = canonicalEvents(scope, event, stored);
            return events;
          },
        );
        if (committed === false) return [];
        if (committed === true && events) return events;
      } catch (error) {
        if (
          error instanceof ProviderError &&
          error.code === "VONAGE_INVALID_WEBHOOK"
        )
          throw invalidWebhook();
      }
      throw new ProviderError(
        "SMS webhook storage unavailable",
        true,
        "SMS_STORAGE_UNAVAILABLE",
      );
    },
    async sendCanonicalMessage(input) {
      const { message, recipient, text } = outboundSms(input, provider, sender);
      const request = encodeVonageSms(
        sender,
        recipient,
        text,
        apiSecretRef,
        apiKeyRef,
      );
      const result = await dispatchSms(
        scope,
        recipient,
        message.id,
        dependencies,
        request,
      );
      const submission = decodeVonageSubmission(recipient, result);
      const {
        outcome,
        partIds: [externalId],
      } = submission;
      try {
        await dependencies.recordSubmission({
          ...scope,
          messageId: message.id,
          sender,
          submission,
        });
      } catch {
        throw unknownOutcome();
      }
      if (outcome === "REJECTED")
        throw new ProviderError(
          "Vonage rejected SMS",
          false,
          "VONAGE_REJECTED",
        );
      if (outcome !== "ACCEPTED") throw unknownOutcome();
      return { ...message, externalId };
    },
  };
}
