import { createHash } from "node:crypto";
import { stageSmsConnection } from "../services/connector-worker/dist/packages/connectors/src/sms/staging.js";
import { smsSenderVerifier } from "../services/connector-worker/dist/packages/connectors/src/sms/sender-verification.js";

const sender = "+12025550123";
const token = "synthetic-send-token";
const hmacKey = "synthetic-signature-key";
const profiles = {
  "twilio-sms": {
    binding: { sender, accountSid: "AC" + "1".repeat(32) },
    credentials: { token },
    policy: { signing: null },
  },
  "vonage-sms": {
    binding: { sender, signedWebhooks: "HMAC_SHA256" },
    credentials: { token, hmacKey, apiKey: "test0001" },
    local: { additionalOptOutKeywords: ["أوقف"] },
  },
  "unifonic-sms": {
    binding: { sender, accountId: "example", senderId: "Example" },
    credentials: { token, hmacKey },
    policy: { deliveryReportsOnly: true },
  },
};

export function smsFixture(tenantId, { connectionId, version, provider }) {
  const { binding, credentials, policy, local } = structuredClone(
    profiles[provider],
  );
  const body = {
    connectionId,
    expectedVersion: version,
    provider,
    configuration: { ...binding, ...local },
    credentials,
  };
  const reservedVersion = version + 1;
  const approval = {
    version: reservedVersion,
    schema: 1,
    revision: "00000000-0000-4000-8000-000000000101",
    tenantId,
    connectionId,
    provider,
    ...binding,
    ...policy,
    credentialSha256: createHash("sha256")
      .update(
        JSON.stringify([
          tenantId,
          connectionId,
          reservedVersion,
          provider,
          credentials.token,
          credentials.apiKey,
          credentials.hmacKey,
        ]),
      )
      .digest("hex"),
  };
  const writes = [],
    reads = [],
    callbacks = [];
  return {
    body,
    approval,
    writes,
    reads,
    callbacks,
    writer: {
      async storeMessagingCredential(reference, value, deadline, claim) {
        writes.push({ reference, value, deadline, claim });
      },
    },
    secrets: {
      async resolveSmsSenderApproval(owner) {
        reads.push(owner);
        return JSON.stringify(approval);
      },
    },
    runtime: {
      stageSmsConnection,
      smsSenderVerifier,
      async ready(_tenant, key) {
        return key === provider;
      },
      async bindCallback(client, registration) {
        callbacks.push(registration);
        return client.getTransactionStatus() === "T";
      },
    },
  };
}
