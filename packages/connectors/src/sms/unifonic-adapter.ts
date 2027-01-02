import { z } from "zod";
import {
  CanonicalReceiptSchema,
  type CanonicalMessagingAdapter,
  type CanonicalMessagingEvent,
} from "../../../core/src/messaging-contract.js";
import { normalizeSmsE164 } from "../../../core/src/sms.js";
import { customHttpPresets } from "../custom-http/presets.js";
import { secretReference } from "../custom-http/schema.js";
import { ProviderError } from "../types.js";
import {
  dispatchSms,
  outboundSms,
  nativeSmsCapabilities,
  type SmsDispatch,
} from "./dispatch.js";
import {
  decodeUnifonicDlr,
  prepareUnifonicSms,
  unifonicProvider as provider,
} from "./unifonic.js";

const preset = customHttpPresets.unifonicSms;
const segment = z.string().regex(/^[\w-]{1,128}$/u);
const binding = z
  .strictObject({
    tenantId: segment,
    connectionId: segment,
    accountId: segment,
    // Canonical routing uses a phone address. The wire SenderID is registered
    // separately and validated by prepareUnifonicSms before authorization.
    sender: z.string().refine((value) => normalizeSmsE164(value) === value),
    senderId: z.string().min(1),
    appSidRef: secretReference,
    webhookSecretRef: secretReference,
  })
  .refine(({ tenantId, connectionId, appSidRef, webhookSecretRef }) => {
    const prefix = `secret://${tenantId}/connections/${connectionId}/unifonic/`;
    return (
      appSidRef !== webhookSecretRef &&
      [appSidRef, webhookSecretRef].every(
        (ref) =>
          ref.startsWith(prefix) &&
          segment.safeParse(ref.slice(prefix.length)).success,
      )
    );
  });

export { binding as unifonicSmsBinding };
export type UnifonicSmsConfig = z.input<typeof binding>;
type Account = Pick<
  UnifonicSmsConfig,
  "tenantId" | "connectionId" | "accountId"
>;
type SecretScope = Account & Pick<UnifonicSmsConfig, "webhookSecretRef">;
type Lookup = Account & {
  provider: string;
  externalMessageId: string;
  recipient: string;
};
type Delivery = Lookup & {
  messageId: string;
  status: "SENT" | "DELIVERED" | "FAILED";
};
type Events = readonly CanonicalMessagingEvent[];

export type UnifonicSmsDependencies = SmsDispatch<
  ReturnType<typeof prepareUnifonicSms>["request"] & { accountId: string }
> & {
  now(): Date;
  resolveWebhookSecret(
    input: Readonly<SecretScope>,
  ): Promise<(SecretScope & { webhookSecret: string }) | undefined>;
  /** In one tenant transaction, lock the matching outbox delivery, claim the
   * connection-scoped dedupe key, call normalize with pre-update state, then
   * persist the transition and enqueue its events. Roll back on throw (a DLR
   * may precede the send commit). Return true after commit, false on replay. */
  persistWebhook(
    input: Readonly<Lookup & { dedupeKey: string }>,
    normalize: (stored?: Delivery) => Events,
    // Quarantined attempts may retain part evidence without emitting events.
    evidence: Readonly<ReturnType<typeof decodeUnifonicDlr>["receipt"]>,
  ): Promise<boolean>;
};

function invalidReceipt() {
  return new ProviderError(
    "Invalid Unifonic delivery receipt",
    false,
    "UNIFONIC_INVALID_DLR",
  );
}

function receiptEvents(
  lookup: Lookup,
  receipt: ReturnType<typeof decodeUnifonicDlr>["receipt"],
  stored?: Delivery,
): Events {
  if (!stored) throw new Error("Missing SMS delivery");
  const id = CanonicalReceiptSchema.shape.messageId.safeParse(stored.messageId);
  if (
    !id.success ||
    id.data !== stored.messageId ||
    stored.tenantId !== lookup.tenantId ||
    stored.connectionId !== lookup.connectionId ||
    stored.accountId !== lookup.accountId ||
    stored.provider !== lookup.provider ||
    stored.externalMessageId !== lookup.externalMessageId ||
    stored.recipient !== lookup.recipient
  )
    throw invalidReceipt();
  // A changed finalStatus has a different dedupe key. Never replace a
  // terminal result, even when two callbacks raced each other.
  if (stored.status === "DELIVERED" || stored.status === "FAILED") return [];
  if (stored.status !== "SENT") throw invalidReceipt();
  return [{ type: "RECEIPT", receipt: { ...receipt, messageId: id.data } }];
}

/** Register per connection. The outbox owns the durable send claim and the
 * returned externalId. Bind authorizeSend and the single bounded form send
 * to that attempt's suppression transaction, resolving AppSid only in send. */
export function createUnifonicSmsAdapter(
  config: UnifonicSmsConfig,
  dependencies: UnifonicSmsDependencies,
): CanonicalMessagingAdapter {
  const bound = binding.safeParse(config).data;
  if (
    !bound ||
    !dependencies ||
    [
      dependencies.authorizeSend,
      dependencies.send,
      dependencies.now,
      dependencies.resolveWebhookSecret,
      dependencies.persistWebhook,
    ].some((fn) => typeof fn !== "function")
  )
    throw new TypeError("Invalid Unifonic SMS binding");

  const { tenantId, connectionId, sender, accountId, webhookSecretRef } = bound;
  const scope = { tenantId, connectionId };
  const account = { ...scope, accountId };
  const secretScope = Object.freeze({ ...account, webhookSecretRef });

  async function verify(payload: unknown, headers: Headers) {
    if (typeof payload !== "string" || !(headers instanceof Headers)) return;
    let key;
    try {
      key = await dependencies.resolveWebhookSecret(secretScope);
    } catch {
      throw new ProviderError(
        "SMS webhook key unavailable",
        false,
        "SMS_KEY_UNAVAILABLE",
      );
    }
    if (
      !key ||
      key.tenantId !== tenantId ||
      key.connectionId !== connectionId ||
      key.accountId !== accountId ||
      key.webhookSecretRef !== webhookSecretRef
    )
      return;
    try {
      return decodeUnifonicDlr(
        { accountId, webhookSecret: key.webhookSecret },
        payload,
        headers,
        dependencies.now().getTime(),
      );
    } catch (error) {
      if (
        error instanceof ProviderError &&
        error.code === "UNIFONIC_INVALID_DLR"
      )
        return;
      throw error;
    }
  }

  return {
    provider,
    channelType: preset.channelKind,
    capabilities: nativeSmsCapabilities(),
    async sendCanonicalMessage(input) {
      const { message, recipient, text } = outboundSms(input, provider, sender);
      const submission = prepareUnifonicSms(bound, {
        from: bound.senderId,
        to: recipient,
        text,
      });
      const result = await dispatchSms(
        scope,
        submission.recipient,
        message.id,
        dependencies,
        { ...submission.request, accountId },
      );
      return { ...message, externalId: submission.decode(result) };
    },
    async verifyWebhook(payload, headers) {
      return !!(await verify(payload, headers));
    },
    async normalizeWebhookEvents(payload, headers) {
      const report = await verify(payload, headers);
      if (!report) throw invalidReceipt();
      const { recipient, receipt, dedupeKey } = report;
      const { externalMessageId } = receipt;
      const lookup = Object.freeze({
        ...account,
        provider,
        externalMessageId,
        recipient,
        dedupeKey,
      });
      let events: Events | undefined;
      try {
        const committed = await dependencies.persistWebhook(
          lookup,
          (stored) => {
            events = receiptEvents(lookup, receipt, stored);
            return events;
          },
          receipt,
        );
        if (committed === false) return [];
        if (committed === true && events) return events;
      } catch (error) {
        if (
          error instanceof ProviderError &&
          error.code === "UNIFONIC_INVALID_DLR"
        )
          throw invalidReceipt();
      }
      throw new ProviderError(
        "SMS webhook storage unavailable",
        true,
        "SMS_STORAGE_UNAVAILABLE",
      );
    },
  };
}
