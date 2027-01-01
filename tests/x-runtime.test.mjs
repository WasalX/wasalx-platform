import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { xChannelCapabilities } from "../services/connector-worker/dist/packages/connectors/src/x/index.js";
import { createXInboundRuntime } from "../services/connector-worker/dist/packages/connectors/src/x/runtime.js";

const dm = "dm.received";
const mention = "post.mention.create";
const expected = {
  provider: "x",
  channelType: "X",
  grant: {
    tenantId: "tenant-private",
    connectionId: "connection-private",
    revision: "grant-private",
    clientId: "client-private",
    mode: "confidential",
    accountId: "10",
    scopes: ["users.read", "tweet.read", "dm.read", "dm.write", "tweet.write"],
  },
  revisionId: "10000000-0000-4000-8000-000000000001",
  connectionVersion: "9007199254740993",
  routeId: "10000000-0000-4000-8000-000000000002",
  routeVersion: "7",
  appId: "345",
  signingKind: "oauth2",
  subscription: { model: "XAA", events: [dm, mention] },
};
const key = "fixture-only-private";
function fixture(binding = expected) {
  const controller = new AbortController();
  const state = {
    controller,
    time: 100,
    proof: {
      binding: structuredClone(binding),
      mode: "approved",
      appEntitled: true,
      meteredApproved: true,
      consentVerified: true,
      subscriptionVerified: true,
      routeVerified: true,
      expiresAt: 200,
      signing: { kind: binding.signingKind, secret: key },
    },
    options: {
      binding: structuredClone(binding),
      signal: controller.signal,
      now: () => state.time,
      resolveEvidence: async () => state.proof,
    },
  };
  return state;
}

const payload = {
  direct_message_events: [
    {
      id: "65",
      type: "message_create",
      created_timestamp: "1704067200000",
      message_create: {
        sender_id: "22",
        target: { recipient_id: "10" },
        message_data: { text: "مرحبا" },
      },
    },
  ],
};
const aaa = { for_user_id: "10", ...payload };
const data = {
  filter: { user_id: "10" },
  event_uuid: "-123",
  created_at: "2026-10-07T19:17:36Z",
  event_type: dm,
  payload,
};
const xaa = { data };
const token = "T".repeat(48);
const query = new URLSearchParams({ crc_token: token, nonce: "challenge" });
function sign(bytes, secret = key) {
  return (
    "sha256=" + createHmac("sha256", secret).update(bytes).digest("base64")
  );
}
function signed(bytes, kind = "oauth2", secret = key) {
  const name =
    kind === "oauth2"
      ? "X-Twitter-Webhooks-Signature-OAuth2"
      : "X-Twitter-Webhooks-Signature";
  return new Headers({ [name]: sign(bytes, secret) });
}
function delivery(envelope, kind, secret) {
  const bytes = Buffer.from(JSON.stringify(envelope, null, 2));
  return [bytes, signed(bytes, kind, secret)];
}
async function ready(state) {
  const result = await createXInboundRuntime(state.options);
  assert.equal(result.status, "READY");
  assert.ok(result.registry instanceof MessagingAdapterRegistry);
  const adapter = result.registry.getCanonical("x");
  assert.equal(result.registry.require("x", "X"), adapter);
  assert.deepEqual(result.registry.list(), [adapter]);
  return { ...result, adapter };
}
const denied = { code: "X_ACCESS_DENIED", retryable: false };

test("one fresh registry per binding authenticates CRC and exact AAA or XAA bytes with the selected key", async () => {
  const legacy = await ready(
    fixture({
      ...expected,
      signingKind: "oauth1",
      subscription: { model: "AAA" },
    }),
  );
  const modern = await ready(fixture());
  assert.notEqual(legacy.registry, modern.registry);
  for (const [runtime, kind, valid, wrong] of [
    [legacy, "oauth1", aaa, xaa],
    [modern, "oauth2", xaa, aaa],
  ]) {
    const headers = signed(query.toString(), kind);
    assert.deepEqual(await runtime.crcResponse(query, headers), {
      response_token: sign(token),
    });
    assert.equal(await runtime.crcResponse(query, new Headers()), null);
    const duplicate = new URLSearchParams(query);
    duplicate.append("crc_token", token);
    assert.equal(await runtime.crcResponse(duplicate, headers), null);
    const { adapter } = runtime;
    const args = delivery(valid, kind);
    assert.equal(await adapter.verifyWebhook(...args), true);
    const [{ message }] = await adapter.normalizeWebhookEvents(...args);
    assert.equal(message.id, "x:10:dm:65");
    assert.equal(message.conversationId, "x:10:dm:22");
    assert.equal(message.text, "مرحبا");
    assert.equal(message.metadata, undefined);
    for (const bad of [
      delivery(wrong, kind),
      delivery(valid, kind === "oauth1" ? "oauth2" : "oauth1"),
      [Buffer.from(JSON.stringify(valid)), args[1]],
      [valid, args[1]],
    ]) {
      assert.equal(await adapter.verifyWebhook(...bad), false);
      await assert.rejects(adapter.normalizeWebhookEvents(...bad), {
        code: "X_INVALID_ACTIVITY",
      });
    }
  }
});

test("health projects only grant capabilities and public activity cannot open a private dispatch", async () => {
  const state = fixture({
    ...expected,
    subscription: { model: "XAA", events: [mention] },
  });
  const { adapter, health } = await ready(state);
  const { accountId, tenantId, connectionId, scopes } = expected.grant;
  const capabilities = xChannelCapabilities({
    accountId,
    tenantId,
    connectionId,
    signing: state.proof.signing,
    access: {
      mode: "approved",
      meteredApproved: true,
      subscriptionVerified: true,
      scopes,
      subscribedEventTypes: [mention],
    },
  });
  assert.deepEqual(await health(), {
    status: "READY",
    model: "XAA",
    capabilities,
  });
  assert.deepEqual(adapter.capabilities, capabilities);
  assert.doesNotMatch(
    JSON.stringify(adapter),
    /-private|secret|tenantId|connectionId|appId|accountId|routeId/u,
  );
  assert.equal(capabilities.direct, false);
  assert.equal(capabilities.privateReplyFromCommentWindowSeconds, null);
  assert.equal(await adapter.verifyWebhook(...delivery(xaa)), false);
  const [{ message }] = await adapter.normalizeWebhookEvents(
    ...delivery({
      data: {
        ...data,
        event_type: mention,
        payload: {
          id: "45",
          author_id: "22",
          text: "question",
          created_at: data.created_at,
          entities: { mentions: [{ id: "10" }] },
        },
        includes: { users: [{ id: "22", protected: false }] },
      },
    }),
  );
  assert.equal(message.type, "COMMENT");
  assert.equal(message.conversationId, "x:10:mention:22:45");
  assert.equal(message.metadata, undefined);
  await assert.rejects(
    adapter.sendCanonicalMessage({
      ...message,
      type: "TEXT",
      direction: "OUTBOUND",
      conversationId: "x:10:dm:22",
      sender: message.recipients[0],
      recipients: [message.sender],
      commentId: undefined,
      replyToExternalId: "45",
    }),
    denied,
  );
});

test("no fallback, unknown scopes, delegated credentials or simulation at either boundary", async () => {
  for (const subscription of [
    undefined,
    {},
    { model: "XAA" },
    { model: "XAA", events: [] },
    { model: "XAA", events: [dm, dm] },
    { model: "XAA", events: ["unknown"] },
    { model: "AAA", events: [mention] },
  ]) {
    const { options } = fixture({ ...expected, subscription });
    assert.deepEqual(await createXInboundRuntime(options), {
      status: "BLOCKED",
      reason: "INVALID_BINDING",
    });
  }
  for (const change of [
    { scopes: [...expected.grant.scopes, "unknown"] },
    { scopes: ["users.read", "tweet.read", "dm.write"] },
    { accessToken: "private" },
    { refreshToken: "private" },
  ]) {
    const { options } = fixture({
      ...expected,
      grant: { ...expected.grant, ...change },
    });
    assert.deepEqual(await createXInboundRuntime(options), {
      status: "BLOCKED",
      reason: "INVALID_BINDING",
    });
  }
  for (const change of [
    { mode: "simulation" },
    { meteredApproved: false },
    { appEntitled: false },
    { subscriptionVerified: false },
    { routeVerified: false },
    { consentVerified: undefined },
    { accessToken: "private" },
    { refreshToken: "private" },
    { signing: { kind: "oauth2", secret: "secret://tenant-private/key" } },
  ]) {
    const { options, proof } = fixture();
    Object.assign(proof, change);
    assert.deepEqual(await createXInboundRuntime(options), {
      status: "BLOCKED",
      reason: "UNVERIFIED",
    });
  }
  const missing = fixture({
    ...expected,
    grant: { ...expected.grant, scopes: ["users.read", "tweet.read"] },
  });
  assert.equal(
    (await createXInboundRuntime(missing.options)).status,
    "BLOCKED",
  );
});

test("fresh proof must match every pinned route, subscription, app and account grant field", async () => {
  for (const change of [
    { revisionId: expected.routeId },
    { routeId: expected.revisionId },
    { connectionVersion: "9007199254740992" },
    { routeVersion: "8" },
    { appId: "346" },
    { signingKind: "oauth1" },
    { subscription: { model: "AAA" } },
    { subscription: { model: "XAA", events: [dm] } },
    ...Object.entries({
      tenantId: "other",
      connectionId: "other",
      clientId: "other",
      accountId: "11",
      revision: "other",
      mode: "public",
      scopes: ["users.read", "tweet.read", "dm.read"],
    }).map(([field, value]) => ({
      grant: { ...expected.grant, [field]: value },
    })),
  ]) {
    const { proof, options } = fixture();
    Object.assign(proof.binding, change);
    assert.deepEqual(await createXInboundRuntime(options), {
      status: "BLOCKED",
      reason: "MISMATCH",
    });
  }
  for (const signing of [
    { kind: "oauth1", secret: key },
    { kind: "oauth2", secret: expected.grant.clientId },
  ]) {
    const { options, proof } = fixture();
    proof.signing = signing;
    assert.deepEqual(await createXInboundRuntime(options), {
      status: "BLOCKED",
      reason: "MISMATCH",
    });
  }
  const state = fixture();
  state.proof.binding.grant.scopes.reverse();
  state.proof.binding.subscription.events.reverse();
  state.options.resolveEvidence = async (lookup) => {
    lookup.grant.accountId = "11";
    return state.proof;
  };
  const { adapter } = await ready(state);
  state.options.binding.grant.accountId = "11";
  assert.equal(await adapter.verifyWebhook(...delivery(xaa)), true);
  state.proof.binding.grant.accountId = "11";
  assert.equal(await adapter.verifyWebhook(...delivery(xaa)), false);
});

test("re-read approval between verify and normalize and redact all late failures", async () => {
  for (const [reason, revoke] of [
    [
      "UNVERIFIED",
      (s) => {
        s.proof.consentVerified = false;
      },
    ],
    [
      "MISMATCH",
      (s) => {
        s.proof.binding.routeVersion = "8";
      },
    ],
    [
      "EXPIRED",
      (s) => {
        s.time = s.proof.expiresAt;
      },
    ],
    [
      "UNAVAILABLE",
      (s) => {
        s.proof = null;
      },
    ],
    [
      "UNAVAILABLE",
      (s) => {
        s.failure = new Error("private database details");
      },
    ],
    [
      "CANCELLED",
      (s) => {
        s.controller.abort(new Error("private reason"));
      },
    ],
  ]) {
    const state = fixture();
    state.options.resolveEvidence = async () => {
      if (state.failure) throw state.failure;
      return state.proof;
    };
    const { adapter, crcResponse, health } = await ready(state);
    const args = delivery(xaa);
    assert.equal(await adapter.verifyWebhook(...args), true);
    revoke(state);
    await assert.rejects(adapter.normalizeWebhookEvents(...args), {
      ...denied,
      message: "X access denied",
    });
    assert.equal(await adapter.verifyWebhook(...args), false);
    assert.equal(await crcResponse(query, signed(query.toString())), null);
    assert.deepEqual(await health(), { status: "BLOCKED", reason });
  }
});

test("rotation discards cached keys and cancellation interrupts a resolver that ignores the signal", async () => {
  const state = fixture();
  let stall = false;
  state.options.resolveEvidence = async (_, signal) => {
    assert.equal(signal, state.controller.signal);
    return stall ? new Promise(() => {}) : state.proof;
  };
  const { adapter, crcResponse } = await ready(state);
  const rotated = "different-fixture";
  state.proof.signing.secret = rotated;
  assert.equal(await adapter.verifyWebhook(...delivery(xaa)), false);
  assert.equal(
    await adapter.verifyWebhook(...delivery(xaa, "oauth2", rotated)),
    true,
  );
  assert.equal(await crcResponse(query, signed(query.toString())), null);
  assert.deepEqual(
    await crcResponse(query, signed(query.toString(), "oauth2", rotated)),
    { response_token: sign(token, rotated) },
  );
  stall = true;
  const pending = adapter.normalizeWebhookEvents(
    ...delivery(xaa, "oauth2", rotated),
  );
  state.controller.abort(new Error("private reason"));
  await assert.rejects(pending, denied);
});

test("expiry or cancellation during signature verification suppresses even a valid result", async () => {
  for (const terminate of [
    (s) => {
      s.time = s.proof.expiresAt;
    },
    (s) => s.controller.abort(),
  ]) {
    for (const operation of ["verify", "normalize", "crc"]) {
      const state = fixture();
      const { adapter, crcResponse } = await ready(state);
      const [bytes, headers] = delivery(xaa);
      const source = operation === "crc" ? signed(query.toString()) : headers;
      const duringVerification = new Headers(source);
      duringVerification.get = (name) => {
        terminate(state);
        return source.get(name);
      };
      if (operation === "verify")
        assert.equal(
          await adapter.verifyWebhook(bytes, duringVerification),
          false,
        );
      else if (operation === "normalize")
        await assert.rejects(
          adapter.normalizeWebhookEvents(bytes, duringVerification),
          denied,
        );
      else assert.equal(await crcResponse(query, duringVerification), null);
    }
  }
});
