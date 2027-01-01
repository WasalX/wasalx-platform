import { z } from "zod";
import { measureSms, normalizeSmsE164 } from "../../../core/src/sms.js";
import {
  CanonicalReceiptSchema,
  type CanonicalReceipt,
} from "../../../core/src/messaging-contract.js";
import { mapOutbound } from "../../../core/src/custom-http-mapping.js";
import { customHttpPresets } from "../custom-http/presets.js";
import { secretReference } from "../../../core/src/custom-http.js";
import type { OutboundResult } from "../custom-http/ssrf.js";
import { ProviderError } from "../types.js";
import { vonageId, type VonagePartReceipt } from "./vonage-webhook.js";

export { createVonageWebhookDecoder } from "./vonage-webhook.js";
const preset = customHttpPresets.vonageSms;
export const vonageProvider = preset.identity.id;

// https://developer.vonage.com/en/api/sms
// One request for the entire text. The account's signed DLR URL is configured
// in Vonage, never taken from the message. The transport resolves Basic auth
// in the same connection scope and encodes the form exactly once.
export function encodeVonageSms(
  sender: string,
  recipient: string,
  text: string,
  apiSecretRef: string,
  apiKeyRef?: string,
) {
  const from = normalizeSmsE164(sender);
  const destination = normalizeSmsE164(recipient);
  const username =
    apiKeyRef ??
    (preset.auth.scheme === "BASIC" ? preset.auth.username : preset.auth.key);
  if (
    !from ||
    !destination ||
    destination.slice(1).length < 7 ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 3200 ||
    /\p{Surrogate}/u.test(text) ||
    !username ||
    !secretReference.safeParse(username).success ||
    !secretReference.safeParse(apiSecretRef).success ||
    username === apiSecretRef
  )
    throw new ProviderError("Invalid Vonage SMS", false, "SMS_INVALID_MESSAGE");
  const { to, text: mappedText } = mapOutbound(preset, {
    participantPhone: destination.slice(1),
    text,
  });
  if (to !== destination.slice(1) || mappedText !== text)
    throw new ProviderError(
      "Invalid Vonage SMS mapping",
      false,
      "SMS_INVALID_MAPPING",
    );
  return {
    preset: "vonageSms",
    url: preset.outbound.url,
    method: preset.outbound.method,
    contentType: "application/x-www-form-urlencoded",
    auth: { scheme: "BASIC", username, password: apiSecretRef },
    retries: 0,
    fields: {
      from: from.slice(1),
      to,
      text: mappedText,
      type: measureSms(text).encoding === "GSM-7" ? "text" : "unicode",
      "status-report-req": "true",
    },
  } as const;
}

const part = z.object({
  to: z.string().optional(),
  "message-id": vonageId.optional(),
  "error-text": z.unknown().optional(),
  status: z.string().regex(/^(?:0|[1-9]\d{0,4})$/u),
});
const response = z.object({
  "message-count": z.unknown().optional(),
  messages: z.array(z.unknown()).min(1),
});

export type VonageSubmission = {
  outcome: "ACCEPTED" | "PARTIAL" | "REJECTED" | "UNKNOWN";
  recipient: string;
  partIds: string[];
  errorCodes: string[];
  retryable: false;
};

/** Retain accepted IDs for reconciliation even if a sibling is ambiguous.
 * HTTP success and status 0 mean queued, never delivered. */
export function decodeVonageSubmission(
  recipient: string,
  result: OutboundResult,
): VonageSubmission {
  const destination = normalizeSmsE164(recipient);
  if (!destination)
    throw new ProviderError(
      "Invalid Vonage recipient",
      false,
      "SMS_INVALID_MESSAGE",
    );
  const submission: VonageSubmission = {
    recipient: destination,
    outcome: "UNKNOWN",
    partIds: [],
    errorCodes: [],
    retryable: false,
  };
  const body = response.safeParse(result.body).data;
  if (!body) return submission;
  const ids = new Set<string>();
  let ambiguous =
    result.attempts !== 1 ||
    result.state !== "SENT" ||
    result.status !== 200 ||
    body["message-count"] !== String(body.messages.length);
  for (const item of body.messages) {
    const data = part.safeParse(item).data;
    if (!data || (data.to !== undefined && data.to !== destination.slice(1))) {
      ambiguous = true;
      continue;
    }
    const id = data["message-id"];
    if (data.status === "0") {
      if (data["error-text"] !== undefined) ambiguous = true;
      if (!id || !data.to || ids.has(id)) ambiguous = true;
      else ids.add(id);
    } else {
      if (id !== undefined) ambiguous = true;
      submission.errorCodes.push(data.status);
    }
  }
  submission.partIds = [...ids];
  if (!ambiguous)
    submission.outcome = !ids.size
      ? "REJECTED"
      : submission.errorCodes.length
        ? "PARTIAL"
        : "ACCEPTED";
  return submission;
}

// https://developer.vonage.com/en/messaging/sms/guides/delivery-receipts
// The runtime locks the scoped submission, deduplicates nonce/part transitions
// and persists terminal states. Never let a later success reverse a failure.
export type VonageDelivery = {
  messageId: string;
  sender: string;
  submission: VonageSubmission;
  deliveredPartIds: readonly string[];
  failed: boolean;
};

function matchesVonageDelivery(
  event: VonagePartReceipt,
  stored: VonageDelivery,
) {
  const { partIds, recipient } = stored.submission;
  if (
    stored.sender !== event.from ||
    recipient !== event.to ||
    !CanonicalReceiptSchema.shape.messageId.safeParse(stored.messageId)
      .success ||
    !Array.isArray(partIds) ||
    !Array.isArray(stored.deliveredPartIds) ||
    typeof stored.failed !== "boolean"
  )
    return false;
  const ids = new Set(partIds);
  return (
    ids.size === partIds.length &&
    ids.has(event.externalId) &&
    partIds.every((id) => vonageId.safeParse(id).success) &&
    stored.deliveredPartIds.every((id) => ids.has(id))
  );
}

export function vonagePartStatus(status: VonagePartReceipt["status"]) {
  switch (status) {
    case "expired":
    case "failed":
    case "rejected":
      return "FAILED";
    case "delivered":
      return "DELIVERED";
  }
}

export function normalizeVonageReceipt(
  event: VonagePartReceipt,
  stored: VonageDelivery,
  // The transactional adapter must roll back invalid bindings while still
  // committing valid intermediate receipts that emit no canonical event.
  onMismatch?: () => never,
): CanonicalReceipt | undefined {
  if (!matchesVonageDelivery(event, stored)) return onMismatch?.();
  const { messageId, submission, deliveredPartIds, failed } = stored;
  const { partIds, outcome } = submission;
  if (failed || outcome !== "ACCEPTED") return;
  const delivered = new Set(deliveredPartIds);
  if (partIds.every((id) => delivered.has(id))) return;
  const receipt = {
    messageId,
    provider: vonageProvider,
    externalMessageId: partIds[0],
    receivedAt: event.timestamp,
  };
  switch (vonagePartStatus(event.status)) {
    case "FAILED":
      return { ...receipt, status: "FAILED", errorCode: event.errorCode };
    case "DELIVERED": {
      if (delivered.has(event.externalId)) return;
      delivered.add(event.externalId);
      if (partIds.every((id) => delivered.has(id)))
        return { ...receipt, status: "DELIVERED" };
    }
  }
}
