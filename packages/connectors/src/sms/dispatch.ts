import { createHash } from "node:crypto";
import {
  CanonicalMessageSchema,
  ChannelCapabilitiesSchema,
  type CanonicalMessage,
} from "../../../core/src/messaging-contract.js";
import { normalizeSmsE164 } from "../../../core/src/sms.js";
import type { ConnectorConnectionContext } from "../slack/index.js";
import type { CustomProviderDefinition } from "../../../core/src/custom-http.js";
import type { OutboundResult } from "../custom-http/ssrf.js";
import { ProviderError } from "../types.js";

type Scope = Readonly<ConnectorConnectionContext>;
export type SmsDispatch<Request> = {
  /** Authorize every attempt in the same suppression transaction as send. */
  authorizeSend(input: Scope & { recipient: string }): Promise<boolean>;
  /** One bounded request through the scoped form transport. Never retry here. */
  send(
    request: Scope & Request & { retries: 0; idempotencyKey: string },
  ): Promise<OutboundResult>;
};

export function smsCapabilities(preset: CustomProviderDefinition) {
  return ChannelCapabilitiesSchema.parse({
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
  });
}

export function unknownOutcome() {
  return new ProviderError(
    "SMS delivery outcome unknown",
    false,
    "OUTCOME_UNKNOWN",
    undefined,
    false,
  );
}

export function outboundSms(
  input: CanonicalMessage,
  provider: string,
  sender: string,
) {
  const parsed = CanonicalMessageSchema.safeParse(input);
  const message = parsed.data;
  const recipient = normalizeSmsE164(message?.recipients[0].value);
  if (
    !message ||
    message.provider !== provider ||
    message.direction !== "OUTBOUND" ||
    message.sender.type !== "PHONE" ||
    normalizeSmsE164(message.sender.value) !== sender ||
    !recipient ||
    message.recipients.length !== 1 ||
    message.recipients[0].type !== "PHONE" ||
    message.type !== "TEXT" ||
    !message.text?.trim() ||
    /\p{Surrogate}/u.test(message.text) ||
    message.replyToExternalId ||
    message.threadExternalId ||
    message.commentId ||
    message.interactive ||
    message.mediaAttachments?.length ||
    message.metadata?.smsProviderHandled ||
    message.metadata?.smsOptOut
  ) {
    throw new ProviderError(
      "Invalid outbound SMS",
      false,
      "SMS_INVALID_MESSAGE",
    );
  }
  return { message, recipient, text: message.text };
}

// A raw or replayed send request is not authorization. Bind the exact
// in-flight request to its approved destination until send consumes it.
// The outbox still owns durable deduplication across dispatches.
const authorized = new WeakMap<object, Scope & { recipient: string }>();

export function takeSmsRecipient(request: Scope) {
  const approval = authorized.get(request);
  authorized.delete(request);
  if (
    approval &&
    approval.tenantId === request.tenantId &&
    approval.connectionId === request.connectionId
  )
    return approval.recipient;
}

export async function dispatchSms<Request>(
  scope: Scope,
  recipient: string,
  messageId: string,
  dependencies: SmsDispatch<Request>,
  request: Request,
): Promise<OutboundResult> {
  const idempotencyKey = createHash("sha256")
    .update(JSON.stringify([scope.tenantId, scope.connectionId, messageId]))
    .digest("hex");
  let allowed;
  try {
    allowed = await dependencies.authorizeSend({ ...scope, recipient });
  } catch {
    throw new ProviderError(
      "SMS authorization unavailable",
      false,
      "SMS_AUTHORIZATION_UNAVAILABLE",
    );
  }
  if (allowed !== true)
    throw new ProviderError(
      "SMS sending not authorized",
      false,
      "SMS_SEND_BLOCKED",
    );

  let result: OutboundResult;
  const attempt = { ...request, ...scope, idempotencyKey, retries: 0 as const };
  authorized.set(attempt, { ...scope, recipient });
  try {
    result = await dependencies.send(attempt);
  } catch {
    return { state: "OUTCOME_UNKNOWN", attempts: 1 };
  } finally {
    authorized.delete(attempt);
  }
  if (
    !result ||
    result.attempts !== 1 ||
    result.state === "OUTCOME_UNKNOWN" ||
    !Number.isInteger(result.status) ||
    result.status === undefined
  )
    // A multipart provider may still have returned accepted IDs. Allow
    // reconciliation while preventing an ambiguous response from succeeding.
    return { ...result, state: "OUTCOME_UNKNOWN" };
  return result;
}
