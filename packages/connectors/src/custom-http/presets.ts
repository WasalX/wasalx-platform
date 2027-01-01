import { SMS_PROVIDER_IDS } from "../../../core/src/sms.js";
import {
  parseCustomProviderDefinition,
  type CustomProviderDefinition,
} from "../../../core/src/custom-http.js";

const preset = (value: unknown): CustomProviderDefinition =>
  parseCustomProviderDefinition(value);

export const customHttpPresets = {
  twilioSms: preset({
    identity: {
      id: SMS_PROVIDER_IDS.twilio,
      name: "Twilio SMS",
      version: "1.0.0",
    },
    channelKind: "SMS",
    capabilities: {
      sendText: true,
      receiveText: true,
      receipts: true,
      media: false,
      groups: false,
    },
    auth: {
      scheme: "BASIC",
      username: "secret://twilio/account-id",
      password: "secret://twilio/auth-token",
    },
    outbound: {
      method: "POST",
      url: "https://api.twilio.com/2010-04-01/Accounts/{{/accountId}}/Messages.json",
      headers: {},
      body: { To: "{{/participantPhone}}", Body: "{{/text}}" },
      timeoutMs: 10_000,
      retries: 1,
      maxRequestBytes: 65_536,
      maxResponseBytes: 262_144,
      idempotencyHeader: "Idempotency-Key",
    },
    inbound: {
      path: "/twilio/webhook",
      methods: ["POST"],
      replayWindowSeconds: 300,
      dedupePointer: "/MessageSid",
      maxBodyBytes: 262_144,
    },
    mappings: {
      inbound: [
        { source: "/Body", target: "/text", required: true },
        { source: "/MessageSid", target: "/messageId", required: true },
        { source: "/From", target: "/participantPhone" },
        { source: "/To", target: "/groupId" },
      ],
      outbound: [
        { source: "/text", target: "/Body", required: true },
        { source: "/participantPhone", target: "/To", required: true },
      ],
    },
    limits: { maxMappingDepth: 8, maxMappingCount: 64 },
  }),
  vonageSms: preset({
    identity: {
      id: SMS_PROVIDER_IDS.vonage,
      name: "Vonage SMS",
      version: "1.0.0",
    },
    channelKind: "SMS",
    capabilities: {
      sendText: true,
      receiveText: true,
      receipts: true,
      media: false,
      groups: false,
    },
    auth: {
      scheme: "API_KEY_HEADER",
      header: "X-API-Key",
      key: "secret://vonage/api-key",
    },
    outbound: {
      method: "POST",
      url: "https://rest.nexmo.com/sms/json",
      headers: {},
      body: { to: "{{/participantPhone}}", text: "{{/text}}" },
      timeoutMs: 10_000,
      retries: 1,
      maxRequestBytes: 65_536,
      maxResponseBytes: 262_144,
      idempotencyHeader: "X-Idempotency-Key",
    },
    inbound: {
      path: "/vonage/webhook",
      methods: ["POST"],
      replayWindowSeconds: 300,
      dedupePointer: "/messageId",
      maxBodyBytes: 262_144,
    },
    mappings: {
      inbound: [
        { source: "/messageId", target: "/messageId", required: true },
        { source: "/text", target: "/text", required: true },
        { source: "/msisdn", target: "/participantPhone" },
      ],
      outbound: [
        { source: "/text", target: "/text", required: true },
        { source: "/participantPhone", target: "/to", required: true },
      ],
    },
    limits: { maxMappingDepth: 8, maxMappingCount: 64 },
  }),
  unifonicSms: preset({
    identity: {
      id: SMS_PROVIDER_IDS.unifonic,
      name: "Unifonic SMS",
      version: "1.0.0",
    },
    channelKind: "SMS",
    capabilities: {
      sendText: true,
      receiveText: true,
      receipts: true,
      media: false,
      groups: false,
    },
    auth: { scheme: "BEARER", token: "secret://unifonic/api-token" },
    outbound: {
      method: "POST",
      url: "https://api.unifonic.com/v1/messages",
      headers: {},
      body: { recipient: "{{/participantPhone}}", body: "{{/text}}" },
      timeoutMs: 10_000,
      retries: 1,
      maxRequestBytes: 65_536,
      maxResponseBytes: 262_144,
      idempotencyHeader: "Idempotency-Key",
    },
    inbound: {
      path: "/unifonic/webhook",
      methods: ["POST"],
      replayWindowSeconds: 300,
      dedupePointer: "/id",
      maxBodyBytes: 262_144,
    },
    mappings: {
      inbound: [
        { source: "/id", target: "/messageId", required: true },
        { source: "/body", target: "/text", required: true },
        { source: "/sender", target: "/participantPhone" },
      ],
      outbound: [
        { source: "/text", target: "/body", required: true },
        { source: "/participantPhone", target: "/recipient", required: true },
      ],
    },
    limits: { maxMappingDepth: 8, maxMappingCount: 64 },
  }),
  genericRestWebhookChat: preset({
    identity: {
      id: "generic-rest-webhook-chat",
      name: "Generic REST and Webhook Chat",
      version: "1.0.0",
    },
    channelKind: "CHAT",
    capabilities: {
      sendText: true,
      receiveText: true,
      receipts: true,
      media: true,
      groups: true,
    },
    auth: { scheme: "BEARER", token: "secret://generic-chat/api-token" },
    outbound: {
      method: "POST",
      url: "https://api.example.invalid/messages",
      headers: {},
      body: { text: "{{/text}}", recipient: "{{/participantId}}" },
      timeoutMs: 10_000,
      retries: 1,
      maxRequestBytes: 262_144,
      maxResponseBytes: 1_048_576,
      idempotencyHeader: "Idempotency-Key",
    },
    inbound: {
      path: "/generic-chat/webhook",
      methods: ["POST"],
      replayWindowSeconds: 300,
      dedupePointer: "/id",
      maxBodyBytes: 1_048_576,
    },
    mappings: {
      inbound: [
        { source: "/id", target: "/messageId", required: true },
        { source: "/text", target: "/text", required: true },
        { source: "/sender/id", target: "/participantId", required: true },
        { source: "/sender/name", target: "/participantName" },
        { source: "/createdAt", target: "/timestamp" },
      ],
      outbound: [
        { source: "/text", target: "/text", required: true },
        { source: "/participantId", target: "/recipient", required: true },
      ],
    },
    limits: { maxMappingDepth: 8, maxMappingCount: 64 },
  }),
  lineViberWebhookBridge: preset({
    identity: {
      id: "line-viber-webhook-bridge",
      name: "LINE and Viber Webhook Bridge",
      version: "1.0.0",
    },
    channelKind: "SOCIAL",
    capabilities: {
      sendText: true,
      receiveText: true,
      receipts: true,
      media: true,
      groups: false,
    },
    auth: {
      scheme: "HMAC",
      secret: "secret://social/webhook-secret",
      algorithm: "SHA256",
      signatureHeader: "X-Signature",
      timestampHeader: "X-Timestamp",
    },
    outbound: {
      method: "POST",
      url: "https://api.example.invalid/social/messages",
      headers: {},
      body: { recipient: "{{/participantId}}", message: "{{/text}}" },
      timeoutMs: 10_000,
      retries: 1,
      maxRequestBytes: 262_144,
      maxResponseBytes: 1_048_576,
      idempotencyHeader: "X-Idempotency-Key",
    },
    inbound: {
      path: "/social/webhook",
      methods: ["POST"],
      signatureHeader: "X-Signature",
      timestampHeader: "X-Timestamp",
      hmacAlgorithm: "SHA256",
      replayWindowSeconds: 300,
      dedupePointer: "/event/id",
      maxBodyBytes: 1_048_576,
    },
    mappings: {
      inbound: [
        { source: "/event/id", target: "/messageId", required: true },
        { source: "/event/message/text", target: "/text", required: true },
        {
          source: "/event/sender/id",
          target: "/participantId",
          required: true,
        },
      ],
      outbound: [
        { source: "/text", target: "/message", required: true },
        { source: "/participantId", target: "/recipient", required: true },
      ],
    },
    limits: { maxMappingDepth: 8, maxMappingCount: 64 },
  }),
} satisfies Record<string, CustomProviderDefinition>;

export type CustomHttpPresetName = keyof typeof customHttpPresets;
export function getCustomHttpPreset(
  name: CustomHttpPresetName,
): CustomProviderDefinition {
  return customHttpPresets[name];
}
export function validateCustomHttpPresets(): void {
  for (const definition of Object.values(customHttpPresets))
    parseCustomProviderDefinition(definition);
}
