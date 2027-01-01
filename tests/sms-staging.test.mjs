import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import { stageSmsConnection } from "../services/connector-worker/dist/packages/connectors/src/sms/staging.js";
import { twilioSmsBinding } from "../services/connector-worker/dist/packages/connectors/src/sms/twilio.js";
import { vonageSmsBinding } from "../services/connector-worker/dist/packages/connectors/src/sms/vonage-adapter.js";
import { unifonicSmsBinding } from "../services/connector-worker/dist/packages/connectors/src/sms/unifonic-adapter.js";

const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const actor = { tenantId: uuid(1), actorId: uuid(2) };
const connectionId = uuid(3);
const stageId = uuid(4);
const sender = "+12025550123";
const token = "synthetic-send-token";
const hmacKey = "synthetic-callback-key";
const apiKey = "test0001";
const routeToken = "r".repeat(43);
const routeTokenHash = createHash("sha256").update(routeToken).digest("hex");
const prefix = `secret://${actor.tenantId}/connections/${connectionId}/`;
const accountSid = "AC" + "1".repeat(32);
const signing = {
  keyId: "webhooks_sharedkey_" + "a".repeat(26),
  algorithm: "HMAC_SHA256",
};
const keywords = ["أوقف", "NO MORE"];
const twilio = {
  provider: "twilio-sms",
  configuration: { sender, accountSid, additionalOptOutKeywords: keywords },
  credentials: { token },
};
const signed = {
  ...twilio,
  configuration: { ...twilio.configuration, signing },
  credentials: { token, hmacKey },
};
const vonage = {
  provider: "vonage-sms",
  configuration: { sender, signedWebhooks: "HMAC_SHA256" },
  credentials: { token, apiKey, hmacKey },
};
const unifonic = {
  provider: "unifonic-sms",
  configuration: { sender, accountId: "example", senderId: "Example" },
  credentials: { token, hmacKey },
};

function fixture(input = twilio) {
  const request = structuredClone({
    connectionId,
    expectedVersion: 1,
    ...input,
  });
  const selection = {
    connectionId,
    expectedVersion: 1,
    provider: input.provider,
  };
  const reserved = {
    ...actor,
    connectionId,
    provider: input.provider,
    channelType: "SMS",
    state: "PROVISIONING",
    version: 2,
  };
  const calls = [];
  const evidence = { ...reserved, ...input.configuration };
  delete evidence.additionalOptOutKeywords;
  if (input === vonage) evidence.apiKey = apiKey;
  if (input === unifonic) evidence.deliveryReportsOnly = true;
  const deps = {
    async reserve(value) {
      calls.push(["reserve", value]);
      return { ...reserved };
    },
    async verifySender(scope, settings, material) {
      calls.push(["verify", scope, settings, material]);
      return { ...evidence };
    },
    async preissueRoute(scope) {
      calls.push(["route", scope]);
      return Object.defineProperty(
        { ...reserved, routeTokenHash },
        "routeToken",
        { value: routeToken },
      );
    },
    async stageCredentials(value, material) {
      calls.push(["stage", value, material]);
      return { stageId, version: 2 };
    },
  };
  return {
    calls,
    request,
    selection,
    reserved,
    evidence,
    deps,
    run: () => stageSmsConnection(deps, actor, request),
  };
}

for (const [name, input] of Object.entries({
  twilio,
  signed,
  vonage,
  unifonic,
})) {
  test(
    name + " hands off one exact primary and adapter-compatible settings",
    async () => {
      const { calls, selection, reserved, run } = fixture(input);
      const result = await run();
      const isTwilio = input.provider === twilio.provider;
      assert.deepEqual(
        calls.map(([op]) => op),
        ["reserve", "verify", ...(isTwilio ? ["route"] : []), "stage"],
      );
      assert.deepEqual(calls[0][1], selection);
      assert.deepEqual(calls[1][1], reserved);
      assert.deepEqual(calls[1][2], input.configuration);
      if (isTwilio) assert.deepEqual(calls[2][1], reserved);
      const [, reservation, material] = calls.at(-1);
      assert.deepEqual(reservation, { ...selection, expectedVersion: 2 });
      assert.deepEqual(Reflect.ownKeys(material), ["primary"]);
      for (const [value, expected] of [
        [calls[1][3], input.credentials],
        [
          material.primary,
          { ...input.credentials, ...(isTwilio ? { routeToken } : {}) },
        ],
      ]) {
        assert.deepEqual(
          Object.fromEntries(
            Reflect.ownKeys(value).map((key) => [key, value[key]]),
          ),
          expected,
        );
        assert.equal(Object.isFrozen(value), true);
        assert.equal(JSON.stringify(value), "{}");
        assert.deepEqual({ ...value }, {});
        assert.equal(inspect(value), "{}");
      }
      const receipt = {
        connectionId,
        provider: input.provider,
        channelType: "SMS",
        state: "PROVISIONING",
        version: 2,
      };
      assert.deepEqual({ ...result }, receipt);
      assert.deepEqual(JSON.parse(JSON.stringify(result)), receipt);
      assert.equal(result.stageId, stageId);
      const config = result.configuration;
      const scope = { tenantId: actor.tenantId, connectionId };
      if (isTwilio) {
        assert.deepEqual(config, input.configuration);
        const inboundUrl =
          "https://example.org/webhooks/channels/twilio-sms/" + routeToken;
        twilioSmsBinding.parse({
          ...scope,
          ...config,
          inboundUrl,
          statusCallbackUrl: inboundUrl + "?event=status",
        });
        assert.equal(result.routeTokenHash, routeTokenHash);
      } else if (input === vonage) {
        assert.deepEqual(config, {
          ...input.configuration,
          apiKeyRef: prefix + "vonage/key",
          apiSecretRef: prefix + "vonage/send",
          signatureSecretRef: prefix + "vonage/sign",
        });
        vonageSmsBinding.parse({
          ...scope,
          ...config,
          webhookPath: "/webhooks/channels/vonage-sms/" + routeToken,
        });
      } else {
        assert.deepEqual(config, {
          ...input.configuration,
          appSidRef: prefix + "unifonic/app",
          webhookSecretRef: prefix + "unifonic/report",
        });
        unifonicSmsBinding.parse({ ...scope, ...config });
      }
      for (const secret of [token, hmacKey, apiKey, routeToken]) {
        assert.ok(!JSON.stringify(config).includes(secret));
        assert.ok(!inspect(result).includes(secret));
      }
    },
  );
}

test("rejects unsupported modes, injected settings and unsafe credentials before reservation", async () => {
  for (const [input, patch] of [
    [twilio, { tenantId: uuid(7) }],
    [twilio, { verified: true }],
    [twilio, { expectedVersion: 0 }],
    [twilio, { expectedVersion: Number.MAX_SAFE_INTEGER - 1 }],
    [twilio, { provider: "custom_http" }],
    [twilio, { credentials: { token, routeToken } }],
    [twilio, { credentials: { token, hmacKey } }],
    [signed, { credentials: { token } }],
    [signed, { credentials: { token, hmacKey: token } }],
    [vonage, { credentials: { token, apiKey } }],
    [vonage, { credentials: { token, apiKey: "wrong", hmacKey } }],
    [unifonic, { credentials: { token, hmacKey: "short" } }],
    [unifonic, { credentials: { token, hmacKey: "invalid+key/with:colon" } }],
    [twilio, { credentials: { token: prefix + "twilio/token" } }],
    [twilio, { credentials: { token: "\n" + token } }],
    ...[
      [twilio, { sender: "12025550123" }],
      [twilio, { accountSid: "AC" }],
      [twilio, { stageId }],
      [twilio, { signing: { ...signing, algorithm: "NONE" } }],
      [twilio, { statusCallbackUrl: "https://example.org" }],
      [twilio, { inboundUrl: "https://example.org" }],
      [twilio, { additionalOptOutKeywords: [token] }],
      [twilio, { additionalOptOutKeywords: [prefix] }],
      [twilio, { additionalOptOutKeywords: [" "] }],
      [vonage, { webhookPath: "/custom" }],
      [vonage, { signedWebhooks: "MD5" }],
      [vonage, { apiKeyRef: prefix + "vonage/key" }],
      [unifonic, { senderId: "bad!" }],
      [unifonic, { accountId: token }],
      [unifonic, { inbound: true }],
      [unifonic, { appSidRef: prefix + "unifonic/app" }],
    ].map(([input, config]) => [
      input,
      { configuration: { ...input.configuration, ...config } },
    ]),
  ]) {
    const { request, calls, run } = fixture(input);
    Object.assign(request, patch);
    await assert.rejects(run, { code: "SMS_SETUP_INVALID" });
    assert.deepEqual(calls, []);
  }
});

test("reservation must match the authenticated actor and the consumed stage exactly", async () => {
  for (const patch of [
    { tenantId: uuid(6) },
    { actorId: uuid(7) },
    { connectionId: uuid(9) },
    { version: 1 },
    { provider: vonage.provider },
    { state: "WORKING" },
    { channelType: "EMAIL" },
  ]) {
    const { reserved, run, calls } = fixture();
    Object.assign(reserved, patch);
    await assert.rejects(run, { code: "SMS_RESERVATION_UNAVAILABLE" });
    assert.equal(calls.length, 1);
  }
});

test("no stage on missing, stale or cross-account sender and callback verification", async () => {
  for (const [input, patch] of [
    [twilio, { version: 3 }],
    [twilio, { tenantId: uuid(7) }],
    [twilio, { sender: "+12025550124" }],
    [twilio, { accountSid: "AC" + "9".repeat(32) }],
    [twilio, { signing }],
    [signed, { signing: undefined }],
    [signed, { signing: { ...signing, algorithm: "HMAC_SHA1" } }],
    [vonage, { apiKey: "other000" }],
    [vonage, { signedWebhooks: "NONE" }],
    [unifonic, { senderId: "Other" }],
    [unifonic, { deliveryReportsOnly: false }],
    [unifonic, { accountId: "other" }],
  ]) {
    const { evidence, run, calls } = fixture(input);
    Object.assign(evidence, patch);
    await assert.rejects(run, { code: "SMS_SENDER_UNVERIFIED" });
    assert.equal(calls.length, 2);
  }
});

test("Twilio requires server preissuance for this exact reservation and matching token digest", async () => {
  for (const patch of [
    null,
    { tenantId: uuid(9) },
    { connectionId: uuid(8) },
    { version: 1 },
    { provider: vonage.provider },
    { routeToken: "X".repeat(43) },
    { routeTokenHash: "0".repeat(64) },
    {
      routeToken: "short",
      routeTokenHash: createHash("sha256").update("short").digest("hex"),
    },
  ]) {
    const { deps, reserved, run, calls } = fixture();
    deps.preissueRoute = async () =>
      patch && { ...reserved, routeToken, routeTokenHash, ...patch };
    await assert.rejects(run, { code: "SMS_ROUTE_UNAVAILABLE" });
    assert.equal(calls.length, 2);
  }
});

test("no leaked exceptions, fallback, or repeated writes after an uncertain result", async () => {
  for (const [op, code] of [
    ["reserve", "SMS_RESERVATION_UNAVAILABLE"],
    ["verifySender", "SMS_SENDER_UNVERIFIED"],
    ["preissueRoute", "SMS_ROUTE_UNAVAILABLE"],
    ["stageCredentials", "SMS_STAGE_UNCONFIRMED"],
  ]) {
    const { deps, run, calls } = fixture();
    let attempts = 0;
    deps[op] = async () => {
      attempts++;
      throw new Error(token);
    };
    await assert.rejects(
      run,
      (error) =>
        error.code === code &&
        !inspect(error).includes(token) &&
        !error.retryable,
    );
    assert.equal(attempts, 1);
    assert.ok(!calls.some(([key]) => key === "stage"));
  }
  for (const receipt of [
    null,
    { stageId, version: 1 },
    { stageId, version: 2, token },
    { stageId: token, version: 2 },
  ]) {
    const { deps, run } = fixture(vonage);
    let writes = 0;
    deps.stageCredentials = async () => {
      writes++;
      return receipt;
    };
    await assert.rejects(run, {
      code: "SMS_STAGE_UNCONFIRMED",
      retryable: false,
      outcomeKnown: false,
    });
    assert.equal(writes, 1);
  }
});

test("snapshot request and nested settings before asynchronous reservation", async () => {
  const { request, run, calls } = fixture(signed);
  const pending = run();
  request.provider = unifonic.provider;
  request.configuration.signing.algorithm = "HMAC_SHA1";
  request.configuration.additionalOptOutKeywords[0] = token;
  request.credentials.token = hmacKey;
  const result = await pending;
  assert.deepEqual(result.configuration, signed.configuration);
  assert.ok(Object.isFrozen(result.configuration.signing));
  assert.ok(Object.isFrozen(result.configuration.additionalOptOutKeywords));
  assert.equal(calls.at(-1)[2].primary.token, token);
});

test("a credential matching part of a field name never appears in a configuration value", async () => {
  const { request, evidence, run } = fixture(vonage);
  request.credentials.apiKey = evidence.apiKey = "signedWe";
  assert.equal((await run()).configuration.signedWebhooks, "HMAC_SHA256");
});

test("even a preissued token cannot be embedded in a revision setting", async () => {
  const { request, run, calls } = fixture();
  request.configuration.additionalOptOutKeywords = [routeToken];
  await assert.rejects(run, { code: "SMS_ROUTE_UNAVAILABLE" });
  assert.equal(calls.length, 3);
});

test("unavailable server dependencies cannot consume a one-time reservation", async () => {
  for (const key of ["verifySender", "stageCredentials", "preissueRoute"]) {
    const { deps, run, calls } = fixture();
    delete deps[key];
    await assert.rejects(run, { code: "SMS_SETUP_INVALID" });
    assert.deepEqual(calls, []);
  }
});
