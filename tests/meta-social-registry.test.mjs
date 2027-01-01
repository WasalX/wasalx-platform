import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  createMetaSocialRegistryFactory,
  createMetaSocialVerifier,
} from "../services/connector-worker/dist/services/connector-worker/src/meta-social-registry.js";
import { SidecarSecretResolver } from "../services/connector-worker/dist/services/connector-worker/src/secrets.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";

const { equal, deepEqual, rejects, ok } = assert;
const tenantId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const revision = { tenantId, connectionId, revisionId, connectionVersion: "3" };
const secretReference = `secret://${tenantId}/connections/${connectionId}/meta/rotations/${"a".repeat(64)}`;
const accountId = "123456",
  peer = "654321",
  page = "999999";
const now = 1780000000000,
  graphVersion = "v27.0";
const accessToken = "synthetic-oauth-credential";
const policy = { lastInboundAtMs: now - 1 };
const address = (value) => ({ type: "EXTERNAL_ID", value });
const denied = { code: "META_CANCELLED", outcomeKnown: true };
const unknown = { code: "META_UNKNOWN_OUTCOME", outcomeKnown: false };

function fixture(provider = "instagram", pageId) {
  const controller = new AbortController(),
    { signal } = controller;
  const authMode = pageId ? "PAGE_OAUTH" : "INSTAGRAM_LOGIN";
  const grant = {
    ...revision,
    state: "ACTIVE",
    provider,
    authMode,
    accountId,
    appId: "543210",
    pageId,
    graphVersion,
    secretReference,
    expiresAt: now / 1000 + 10,
  };
  const route = {
    ...revision,
    provider,
    channelType: provider.toUpperCase(),
    providerConnectionId: accountId,
    secretReference,
    signal,
    configuration: {
      tenantId,
      connectionId,
      accountId,
      graphVersion,
      authMode,
      secretRef: secretReference,
      ...(provider === "instagram" && pageId ? { pageId } : {}),
    },
    authorizeSend: assert.fail,
  };
  const message = {
    id: "delivery",
    externalId: "delivery",
    conversationId: "thread",
    provider,
    direction: "OUTBOUND",
    type: "TEXT",
    text: "hello",
    sentAt: new Date(now).toISOString(),
    sender: address(accountId),
    recipients: [address(peer)],
  };
  const calls = [],
    reads = [],
    authorizations = [],
    fields = [];
  const deps = {
    now: () => now,
    async loadActive(key, cancel) {
      deepEqual(key, revision);
      equal(cancel, signal);
      return grant;
    },
    async resolveWebhookSecret(active, field, cancel) {
      fields.push(field);
      deepEqual(active, grant);
      equal(cancel, signal);
      return { appSecret: "synthetic-key", verifyToken: "synthetic-challenge" }[
        field
      ];
    },
    secrets: {
      async resolve(...args) {
        reads.push(args);
        return { accessToken };
      },
    },
    async authorizeAndSend(active, scope, dispatch, cancel) {
      authorizations.push(scope);
      deepEqual(active, grant);
      ok(Object.isFrozen(active) && Object.isFrozen(scope));
      equal(cancel, signal);
      if (
        scope.conversationId !== "thread" ||
        scope.recipientId !== peer ||
        scope.commentId
      )
        throw new Error("unowned");
      return dispatch(policy);
    },
    async fetchImpl(url, init) {
      calls.push({ url, ...init });
      return Response.json({ recipient_id: peer, message_id: "sent" });
    },
  };
  const registry = () => createMetaSocialRegistryFactory(deps)(route);
  const adapter = async () => (await registry()).getCanonical(provider);
  return {
    grant,
    route,
    deps,
    controller,
    message,
    registry,
    adapter,
    calls,
    reads,
    authorizations,
    fields,
  };
}

for (const [provider, pageId, host] of [
  ["instagram", undefined, "instagram"],
  ["instagram", page, "facebook"],
  ["messenger", accountId, "facebook"],
]) {
  test(`${provider} on ${host} builds one fresh scoped registry per delivery`, async () => {
    const f = fixture(provider, pageId);
    const registry = await f.registry();
    ok(registry instanceof MessagingAdapterRegistry);
    const adapter = registry.getCanonical(provider);
    deepEqual(registry.list(), [adapter]);
    equal(adapter.channelType, f.route.channelType);
    deepEqual(adapter.capabilities, adapter.canonicalDelegate.capabilities);
    assert.notEqual(adapter, await f.adapter());
    const result = await adapter.sendCanonicalMessage(f.message);
    equal(result.externalId, "sent");
    const [scope] = f.authorizations;
    assert.match(scope.requestHash, /^[a-f0-9]{64}$/u);
    deepEqual(scope, {
      tenantId,
      connectionId,
      accountId,
      provider,
      conversationId: "thread",
      messageId: "delivery",
      recipientId: peer,
      operation: "DM",
      humanAgentRequested: false,
      commentId: undefined,
      requestHash: scope.requestHash,
    });
    deepEqual(f.reads, [
      [
        secretReference,
        { kind: "meta-connection", tenantId, connectionId },
        { bypassCache: true, signal: f.route.signal },
      ],
    ]);
    deepEqual(f.fields, []);
    equal(f.calls.length, 1);
    const [call] = f.calls;
    equal(
      call.url,
      `https://graph.${host}.com/${graphVersion}/${pageId ?? accountId}/messages`,
    );
    equal(call.headers.Authorization, "Bearer " + accessToken);
    equal(call.method, "POST");
    equal(call.redirect, "error");
    deepEqual(JSON.parse(call.body).recipient, { id: peer });
  });
}

test("reject injected settings and wrong routes before active grant or secret lookup", async () => {
  for (const override of [
    { tenantId: other },
    { connectionId: other },
    { providerConnectionId: null },
    { providerConnectionId: peer },
    { provider: "messenger" },
    { channelType: "MESSENGER" },
    { revisionId: "invalid" },
    { connectionVersion: "0" },
    { secretReference: secretReference.replace(tenantId, other) },
    ...[
      { tenantId: other },
      { connectionId: other },
      { accountId: peer },
      { pageId: page },
      { accessToken },
      { appSecret: "raw" },
      { verifyToken: "raw" },
      { signal: {} },
      { authorizeAndSend: true },
      { resolveSecret: "raw" },
      { fetchImpl: true },
      { now: 123 },
      { secretRef: secretReference.replace(connectionId, other) },
    ].map((settings) => ({ settings })),
  ]) {
    const f = fixture();
    if (override.settings)
      Object.assign(f.route.configuration, override.settings);
    else Object.assign(f.route, override);
    let lookedUp = false;
    f.deps.loadActive = async () => {
      lookedUp = true;
      return f.grant;
    };
    await rejects(f.registry(), { code: "META_CONFIG" });
    equal(lookedUp, false);
    deepEqual(f.reads, []);
  }
});

test("only an independent, active, unexpired grant may bind the exact route", async () => {
  for (const change of [
    { state: "PROVISIONING" },
    { tenantId: other },
    { connectionId: other },
    { revisionId: other },
    { connectionVersion: "4" },
    { provider: "messenger" },
    { accountId: peer },
    { authMode: "INSTAGRAM_LOGIN" },
    { pageId: peer },
    { graphVersion: "v28.0" },
    { secretReference: secretReference.replace(/a$/u, "b") },
    { expiresAt: now / 1000 },
    { expiresAt: undefined },
    { appId: "0" },
  ]) {
    const f = fixture("instagram", page);
    Object.assign(f.grant, change);
    await rejects(f.registry(), { code: "META_CREDENTIAL" });
    deepEqual(f.reads, []);
    deepEqual(f.fields, []);
  }
  const f = fixture();
  f.grant.secretReference =
    f.route.secretReference =
    f.route.configuration.secretRef =
      secretReference.replace(tenantId, other);
  await rejects(f.registry(), { code: "META_CONFIG" });
  f.grant.secretReference =
    f.route.secretReference =
    f.route.configuration.secretRef =
      secretReference.split("/rotations/")[0];
  await rejects(f.registry(), { code: "META_CREDENTIAL" });
});

test("no fallback to unscoped policy, message metadata or alias credentials", async () => {
  const f = fixture();
  const adapter = await f.adapter();
  for (const change of [
    { sender: address(peer) },
    { provider: "messenger" },
    { conversationId: "foreign" },
    { recipients: [address(page)] },
    { commentId: page },
  ]) {
    await rejects(
      adapter.sendCanonicalMessage({
        ...f.message,
        ...change,
        metadata: { lastInboundAtMs: now, privateReplyAvailable: true },
      }),
    );
  }
  equal(f.authorizations.length, 3);
  deepEqual(f.reads, []);
  f.deps.secrets.resolve = async () => ({ token: accessToken });
  await rejects(adapter.sendCanonicalMessage(f.message), {
    code: "META_CREDENTIAL",
  });
  deepEqual(f.calls, []);
  delete f.deps.authorizeAndSend;
  await rejects(f.registry(), { code: "META_CONFIG" });
});

test("trusted ownership and hash-bound replay span fresh registries", async () => {
  const f = fixture();
  let saved, hash;
  f.deps.authorizeAndSend = async (grant, scope, dispatch) => {
    equal(grant.revisionId, revisionId);
    equal(scope.messageId, f.message.id);
    if (saved) {
      if (scope.requestHash !== hash) throw new Error("changed request");
      return saved;
    }
    hash = scope.requestHash;
    saved = await dispatch(policy);
    return saved;
  };
  for (let i = 0; i < 2; i++)
    equal(
      (await (await f.adapter()).sendCanonicalMessage(f.message)).externalId,
      "sent",
    );
  await rejects(
    (await f.adapter()).sendCanonicalMessage({ ...f.message, text: "changed" }),
  );
  equal(f.reads.length, 1);
  equal(f.calls.length, 1);
});

test("challenge and signed normalization have no send or token authority", async () => {
  const f = fixture();
  const { loadActive, resolveWebhookSecret, now } = f.deps;
  const verifier = await createMetaSocialVerifier(f.route, {
    loadActive,
    resolveWebhookSecret,
    now,
  });
  equal(verifier.sendCanonicalMessage, undefined);
  const query = new URLSearchParams({
    "hub.mode": "subscribe",
    "hub.verify_token": "synthetic-challenge",
    "hub.challenge": "123",
  });
  equal(await verifier.verifyChallenge(query), "123");
  const body = (id) =>
    JSON.stringify({
      object: "instagram",
      entry: [
        {
          id,
          messaging: [
            {
              sender: { id: peer },
              recipient: { id },
              timestamp: now(),
              message: { mid: "received", text: "hello" },
            },
          ],
        },
      ],
    });
  const signed = (raw) =>
    new Headers({
      "x-hub-signature-256":
        "sha256=" +
        createHmac("sha256", "synthetic-key").update(raw).digest("hex"),
    });
  const raw = body(accountId),
    foreign = body(page);
  equal(await verifier.verifyWebhook(raw, signed(raw)), true);
  equal(await verifier.verifyWebhook(foreign, signed(raw)), false);
  const [event] = await verifier.normalizeWebhookEvents(raw, signed(raw));
  equal(event.message.externalId, "received");
  await rejects(verifier.normalizeWebhookEvents(foreign, signed(foreign)));
  deepEqual(f.fields, [
    "verifyToken",
    "appSecret",
    "appSecret",
    "appSecret",
    "appSecret",
  ]);
  deepEqual(f.reads, []);
});

test("aborting before or during activation yields no adapter or sidecar traffic", async () => {
  const f = fixture();
  const gate = Promise.withResolvers();
  f.deps.loadActive = async (_, signal) => {
    equal(signal, f.route.signal);
    return gate.promise;
  };
  const pending = f.registry();
  f.controller.abort();
  gate.resolve(f.grant);
  await rejects(pending, { code: "META_CREDENTIAL" });
  await rejects(f.registry(), { code: "META_CONFIG" });
  deepEqual(f.reads, []);
});

test("late policy or credential resolution after cancellation cannot POST", async () => {
  for (const stage of ["before", "policy", "credential"]) {
    const f = fixture();
    const started = Promise.withResolvers(),
      resume = Promise.withResolvers();
    if (stage === "policy")
      f.deps.authorizeAndSend = async (_grant, _scope, dispatch, signal) => {
        started.resolve(signal);
        await resume.promise;
        return dispatch(policy);
      };
    if (stage === "credential")
      f.deps.secrets.resolve = async (_ref, _owner, { signal }) => {
        started.resolve(signal);
        await resume.promise;
        return { accessToken };
      };
    const adapter = await f.adapter();
    if (stage === "before") f.controller.abort();
    const pending = adapter.sendCanonicalMessage(f.message);
    if (stage !== "before") {
      equal(await started.promise, f.route.signal);
      f.controller.abort();
      resume.resolve();
    }
    await rejects(pending, denied);
    deepEqual(f.reads, []);
    deepEqual(f.calls, []);
  }
});

test("sidecar cancellation stops the live credential read without exposing the abort reason", async (t) => {
  const f = fixture();
  f.deps.secrets = new SidecarSecretResolver(
    "https://sidecar.example",
    "synthetic",
  );
  const started = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    started.resolve(signal);
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
  });
  const pending = (await f.adapter()).sendCanonicalMessage(f.message);
  const signal = await started.promise;
  f.controller.abort(new Error(accessToken));
  equal(signal.aborted, true);
  await rejects(pending, denied);
  deepEqual(f.calls, []);
});

test("in-flight abort stays uncertain even when Graph returns a late success", async () => {
  for (const response of ["aborted", "late"]) {
    const f = fixture();
    const started = Promise.withResolvers();
    let posts = 0;
    f.deps.fetchImpl = async (_url, { signal }) => {
      posts++;
      started.resolve(signal);
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
      if (response === "aborted") throw signal.reason;
      return Response.json({ recipient_id: peer, message_id: "late" });
    };
    const adapter = await f.adapter();
    const pending = adapter.sendCanonicalMessage(f.message);
    const signal = await started.promise;
    ok(signal !== f.route.signal);
    f.controller.abort(new Error(accessToken));
    equal(signal.aborted, true);
    await rejects(pending, unknown);
    await rejects(adapter.sendCanonicalMessage(f.message), denied);
    equal(posts, 1);
  }
});

test("a declined authorization cannot dispatch later", async () => {
  const f = fixture();
  let late;
  f.deps.authorizeAndSend = async (_grant, _scope, dispatch) => {
    late = dispatch;
    throw new Error("denied");
  };
  await rejects((await f.adapter()).sendCanonicalMessage(f.message));
  await rejects(late(policy), { code: "META_POLICY" });
  deepEqual(f.reads, []);
  deepEqual(f.calls, []);
});

test("route mutation while loading cannot change the bound token or Page", async () => {
  const f = fixture("instagram", page);
  const pending = f.adapter();
  f.route.configuration.pageId = peer;
  f.route.configuration.secretRef = f.route.secretReference =
    secretReference.replace(/a$/u, "b");
  f.route.tenantId = other;
  const adapter = await pending;
  await adapter.sendCanonicalMessage(f.message);
  equal(f.reads[0][0], secretReference);
  equal(f.reads[0][1].tenantId, tenantId);
  equal(
    f.calls[0].url,
    `https://graph.facebook.com/${graphVersion}/${page}/messages`,
  );
});

test("grant expiry during secret lookup blocks dispatch", async () => {
  const f = fixture();
  let instant = now;
  f.deps.now = () => instant;
  f.deps.secrets.resolve = async () => {
    instant = f.grant.expiresAt * 1000;
    return { accessToken };
  };
  await rejects((await f.adapter()).sendCanonicalMessage(f.message), {
    code: "META_CREDENTIAL",
  });
  deepEqual(f.calls, []);
});

test("Instagram Login without expiry cannot bind a sender or verifier", async () => {
  const f = fixture();
  f.grant.expiresAt = null;
  const results = await Promise.allSettled([
    f.registry(),
    createMetaSocialVerifier(f.route, f.deps),
  ]);
  for (const result of results) {
    equal(result.status, "rejected");
    equal(result.reason.code, "META_CREDENTIAL");
  }
  deepEqual(f.authorizations, []);
  deepEqual(f.fields, []);
  deepEqual(f.reads, []);
  deepEqual(f.calls, []);
});

test("grant expiry at the final policy clock prevents Graph dispatch", async () => {
  const f = fixture();
  const expires = f.grant.expiresAt * 1000;
  let instant = expires - 1;
  f.deps.now = () => {
    const current = instant;
    // The post-read credential check still passes. The next instant is
    // the policy decision immediately before dispatch.
    if (f.reads.length) instant = expires;
    return current;
  };
  const adapter = await f.adapter();
  await rejects(adapter.sendCanonicalMessage(f.message), {
    code: "META_CREDENTIAL",
    outcomeKnown: true,
  });
  equal(f.reads.length, 1);
  deepEqual(f.calls, []);
});

test("Page grants without expiry and unexpired Instagram Login can still send and verify", async () => {
  for (const f of [
    fixture(),
    fixture("instagram", page),
    fixture("messenger", accountId),
  ]) {
    f.grant.expiresAt =
      f.grant.authMode === "PAGE_OAUTH" ? null : now / 1000 + 1;
    const adapter = await f.adapter();
    equal((await adapter.sendCanonicalMessage(f.message)).externalId, "sent");
    equal(f.calls.length, 1);
    const verifier = await createMetaSocialVerifier(f.route, f.deps);
    const query = new URLSearchParams({
      "hub.mode": "subscribe",
      "hub.verify_token": "synthetic-challenge",
      "hub.challenge": "123",
    });
    equal(await verifier.verifyChallenge(query), "123");
    deepEqual(f.fields, ["verifyToken"]);
  }
});
