import { randomUUID } from "node:crypto";
import { when } from "../meta-social-receipt-fixture.mjs";

export const inbound = {
  message: { mid: "m.inbound", text: "هل يمكنكم مساعدتي؟" },
};

// Match the canonical dispatcher's locked projection, with no inferred
// permissions. The outer transaction and outbox row belong to that caller.
export function delivery(binding, message) {
  const job = { id: randomUUID(), attempts: 1, lease: randomUUID() };
  const route = {
    tenantId: binding.tenantId,
    connectionId: binding.connectionId,
    revisionId: binding.revisionId,
    connectionVersion: binding.connectionVersion,
    channelType: binding.channelType,
    provider: binding.provider,
    providerConnectionId: binding.providerConnectionId,
    messageId: job.id,
    sourceRecordId: randomUUID(),
    conversationId: message.conversationId,
    direction: message.direction,
    sender: message.sender,
    recipients: message.recipients,
    sourceId: message.externalId,
    sourceTime: message.sentAt,
    messageType: message.type,
    commentId: message.commentId ?? null,
    threadExternalId: message.threadExternalId ?? null,
  };
  const outbound = {
    id: job.id,
    externalId: job.id,
    provider: binding.provider,
    direction: "OUTBOUND",
    type: "TEXT",
    conversationId: message.conversationId,
    sender: message.recipients[0],
    recipients: [message.sender],
    replyToExternalId: message.externalId,
    sentAt: new Date(when + 1000).toISOString(),
    text: "أهلًا، كيف نساعدك؟",
  };
  return { job, route, outbound };
}
