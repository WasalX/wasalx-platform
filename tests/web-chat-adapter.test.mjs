import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
  MessagingAdapterRegistry,
  createWebChatAdapter,
  webChatProvider,
  WebChatAdapter,
} from "../services/connector-worker/dist/packages/connectors/src/index.js";

const scope = { tenantId: "tenant-a", connectionId: "chat-a" };
const origin = "https://chat.example";
const alternate = "https://chat.example:8443";
const now = 1_800_000_000;
const key = Buffer.alloc(32, 42);
const input = { messageId: "m-1", text: "Hello\nمرحبا 👋" };
function headers(token, site = origin) {
  return new Headers({
    origin: site,
    ...(token && { authorization: "Bearer " + token }),
  });
}

function sign(overrides = {}) {
  const claims = {
    visitorId: "customer-1",
    issuedAt: now,
    expiresAt: now + 300,
    nonce: "abcdefghijklmnopqrstuv",
    ...overrides,
  };
  const signature = createHmac("sha256", key)
    .update(
      JSON.stringify([
        "web-chat:visitor:v1",
        scope.tenantId,
        scope.connectionId,
        origin,
        claims.visitorId,
        claims.issuedAt,
        claims.expiresAt,
        claims.nonce,
      ]),
    )
    .digest("hex");
  return { ...claims, signature };
}

function fixture(overrides = {}) {
  const sessions = new Map();
  const claims = new Map();
  const published = [];
  const {
    allowedOrigins = [origin, alternate],
    allowAnonymous = true,
    sessionTtlSeconds,
    ...runtime
  } = overrides;
  const config = {
    ...scope,
    configuration: { allowedOrigins, allowAnonymous, sessionTtlSeconds },
    now: () => now * 1000,
    signingKeyFor: async () => key,
    createSession: async (session, claim) => {
      if (claim && claims.has(claim.nonceHash)) return false;
      if (claim) claims.set(claim.nonceHash, claim.expiresAt);
      sessions.set(session.tokenHash, session);
      return true;
    },
    // Deliberately look up by digest alone to test adapter scope checks.
    findSession: async ({ tokenHash }) => sessions.get(tokenHash),
    resolveMedia: async (binding, ids) =>
      ids.map((id) => ({
        ...binding,
        id,
        scanState: "CLEAN",
        mimeType: "image/png",
        byteSize: 123,
        expiresAt: new Date((now + 60) * 1000).toISOString(),
      })),
    publish: async (context, message) => {
      published.push({ context, message });
      return "stored-" + message.id;
    },
    ...runtime,
  };
  const adapter = createWebChatAdapter(config);
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter(adapter);
  const registered = registry.require("web-chat", "WEB_CHAT");
  return { adapter, registered, config, sessions, claims, published };
}

test("the catalog isolates visitor proofs from service-issued session credentials", async () => {
  const catalog = webChatProvider();
  const reference =
    "secret://tenant-a/connections/chat-a/web-chat/visitor-hmac";
  assert.equal(catalog.visitorKeyReference(scope), reference);
  const f = fixture({
    signingKeyFor: async (context, ref) => {
      assert.deepEqual(context, scope);
      assert.equal(ref, reference);
      return key;
    },
  });
  assert.deepEqual(catalog.capabilities, f.registered.capabilities);
  const settings = f.config.configuration;
  assert.equal(catalog.parseConfiguration(settings).sessionTtlSeconds, 1800);
  const injected = { ...settings, secretReference: "secret://foreign" };
  assert.throws(() => catalog.parseConfiguration(injected));
  assert.throws(() =>
    createWebChatAdapter({ ...f.config, configuration: injected }),
  );
  const proof = sign();
  await exchange(f, { proof });
  for (const bearer of [key.toString("hex"), proof.signature])
    assert.equal(await f.adapter.authenticateSession(headers(bearer)), null);
});

async function exchange(f, request = {}) {
  const { token } = await f.adapter.openSession(request, headers());
  const auth = headers(token);
  const [{ message }] = await f.registered.normalizeWebhookEvents(input, auth);
  const reply = {
    ...message,
    direction: "OUTBOUND",
    id: "reply-1",
    externalId: "out-1",
    sender: message.recipients[0],
    recipients: [message.sender],
  };
  return { auth, message, reply };
}

test("the registry receives a scoped verified identity and sends only through the first-party publisher", async () => {
  const f = fixture({ allowAnonymous: false });
  const proof = sign();
  const { auth, message, reply } = await exchange(f, { proof });
  assert.equal(f.registered.capabilities.userInitiatedOnly, true);
  assert.equal(await f.registered.verifyWebhook(input, auth), true);
  assert.equal(message.provider, "web-chat");
  assert.equal(message.type, "TEXT");
  assert.equal(message.direction, "INBOUND");
  assert.equal(message.sentAt, new Date(now * 1000).toISOString());
  assert.equal(message.text, input.text);
  assert.equal(message.sender.type, "EXTERNAL_ID");
  assert.match(message.sender.value, /^verified:[0-9a-f]{64}$/u);
  assert.deepEqual(message.recipients, [
    { type: "EXTERNAL_ID", value: scope.connectionId },
  ]);
  assert.deepEqual(await f.adapter.authenticateSession(auth), {
    ...scope,
    origin,
    visitorAddress: message.sender.value,
    conversationId: message.conversationId,
    expiresAt: now + 1800,
  });
  const [row] = f.sessions.values();
  const token = auth.get("authorization").slice(7);
  assert.equal(row.tokenHash, createHash("sha256").update(token).digest("hex"));
  for (const value of [proof.visitorId, proof.signature, proof.nonce, token])
    assert.ok(!JSON.stringify([row, message, [...f.claims]]).includes(value));
  const reconnect = await exchange(f, {
    proof: sign({ nonce: "abcdefghijklmnopqrstuw" }),
  });
  assert.deepEqual(reconnect.message, message);
  assert.deepEqual(await f.registered.sendCanonicalMessage(reply), {
    ...reply,
    externalId: "stored-reply-1",
  });
  assert.deepEqual(f.published, [{ context: scope, message: reply }]);
});

test("dispatch requires a distinct persisted provider receipt even when the placeholder equals the delivery ID", async () => {
  const f = fixture();
  const { reply, message } = await exchange(f);
  const dispatch = {
    ...reply,
    externalId: reply.id,
    threadExternalId: undefined,
    commentId: undefined,
    replyToExternalId: undefined,
  };
  for (const replyToExternalId of [undefined, message.externalId]) {
    const input = { ...dispatch, replyToExternalId };
    const sent = await f.registered.sendCanonicalMessage(input);
    assert.deepEqual(sent, { ...input, externalId: "stored-reply-1" });
    assert.equal(input.externalId, reply.id);
  }
  for (const receipt of [
    undefined,
    "",
    reply.id,
    reply.externalId,
    "invalid\n",
    "a".repeat(129),
  ]) {
    const adapter = fixture({ publish: async () => receipt }).registered;
    await assert.rejects(adapter.sendCanonicalMessage(reply), /receipt/);
  }
  const rejected = fixture({
    publish: async () => {
      throw new Error("storage failed");
    },
  });
  await assert.rejects(
    rejected.registered.sendCanonicalMessage(dispatch),
    /storage failed/,
  );
});

test("an atomic nonce claim admits one concurrent session across replicas", async () => {
  const f = fixture();
  const replica = new WebChatAdapter(f.config);
  const opens = await Promise.allSettled(
    [f.adapter, replica].map((a) =>
      a.openSession({ proof: sign() }, headers()),
    ),
  );
  assert.deepEqual(opens.map(({ status }) => status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.equal(f.sessions.size, 1);
  assert.deepEqual([...f.claims.values()], [now + 300]);
  await assert.rejects(
    replica.openSession({ proof: sign({ visitorId: "other" }) }, headers()),
    /denied/,
  );
});

test("invalid or unbound proofs never downgrade to anonymous, even with a shared key", async () => {
  const f = fixture();
  const proof = sign();
  for (const invalid of [
    { ...proof, visitorId: "other" },
    { ...proof, issuedAt: now - 1 },
    { ...proof, expiresAt: now + 1 },
    { ...proof, nonce: "abcdefghijklmnopqrstuZ" },
    { ...proof, signature: "0".repeat(64) },
    { ...proof, signature: proof.signature + "00" },
    { ...proof, extra: true },
    sign({ issuedAt: now + 1 }),
    sign({ issuedAt: now - 10, expiresAt: now }),
    sign({ expiresAt: now + 301 }),
    sign({ nonce: "short" }),
    sign({ visitorId: " " }),
  ])
    await assert.rejects(
      f.adapter.openSession({ proof: invalid }, headers()),
      /denied/,
    );
  for (const change of [
    { tenantId: "tenant-b" },
    { connectionId: "chat-b" },
    { signingKeyFor: async () => null },
    { signingKeyFor: async () => Buffer.alloc(32, 7) },
    { signingKeyFor: async () => key.subarray(1) },
  ])
    await assert.rejects(
      new WebChatAdapter({ ...f.config, ...change }).openSession(
        { proof },
        headers(),
      ),
      /denied/,
    );
  await assert.rejects(
    f.adapter.openSession({ proof }, headers(null, alternate)),
    /denied/,
  );
  assert.equal(f.sessions.size, 0);
  assert.equal(f.claims.size, 0);
});

test("origin validation requires an exact canonical HTTPS origin on every call", async () => {
  const f = fixture();
  const { token } = await f.adapter.openSession({}, headers(null, alternate));
  assert.throws(() => fixture({ allowedOrigins: [] }));
  for (const site of [
    "null",
    "*",
    "https://*.example",
    "http://chat.example",
    origin + "/",
    origin + "?x",
    origin + "#x",
    "https://a@chat.example",
    origin + ":443",
    origin + "\\path",
    origin + ", " + alternate,
  ]) {
    assert.throws(() => fixture({ allowedOrigins: [site] }));
  }
  for (const site of [
    null,
    "null",
    "http://chat.example",
    origin + ".other.example",
    "https://a.chat.example",
    origin + ":8444",
    origin + "/path",
    origin + "@other.example",
    origin + ", " + alternate,
  ]) {
    const h = site
      ? headers(token, site)
      : new Headers({ authorization: "Bearer " + token });
    await assert.rejects(f.adapter.openSession({}, h), /denied/);
    assert.equal(await f.registered.verifyWebhook(input, h), false);
    await assert.rejects(
      f.registered.normalizeWebhookEvents(input, h),
      /denied/,
    );
  }
  assert.equal(
    await f.registered.verifyWebhook(input, headers(token, alternate)),
    true,
  );
  assert.equal(await f.registered.verifyWebhook(input, headers(token)), false);
});

test("anonymous callers cannot set their identity, inherit verified access, or collide on message IDs", async () => {
  const f = fixture();
  const verified = await exchange(f, { proof: sign() });
  const a = await exchange(f);
  const b = await exchange(f);
  assert.match(a.message.sender.value, /^anonymous:[a-f0-9]{64}$/u);
  assert.notEqual(a.message.sender.value, b.message.sender.value);
  assert.notEqual(a.message.conversationId, b.message.conversationId);
  assert.notEqual(a.message.id, b.message.id);
  for (const extra of [
    { visitorId: "customer-1" },
    { visitorAddress: verified.message.sender.value },
    { sender: verified.message.sender },
    { verified: true },
    { proof: null },
    { tenantId: "other" },
  ]) {
    await assert.rejects(f.adapter.openSession(extra, headers()), /denied/);
    await assert.rejects(
      f.registered.normalizeWebhookEvents({ ...input, ...extra }, a.auth),
      /Invalid/,
    );
  }
  const locked = new WebChatAdapter({
    ...f.config,
    configuration: { ...f.config.configuration, allowAnonymous: false },
  });
  await assert.rejects(locked.openSession({}, headers()), /denied/);
  assert.equal(await locked.authenticateSession(a.auth), null);
});

test("bearer verification fails closed on substitution, cross-scope reads, revocation and expiry", async () => {
  let clock = now;
  const f = fixture({ now: () => clock * 1000, sessionTtlSeconds: 60 });
  const { auth } = await exchange(f);
  assert.throws(() => fixture({ sessionTtlSeconds: 0 }));
  assert.throws(() => fixture({ sessionTtlSeconds: 86401 }));
  const [row] = f.sessions.values();
  for (const change of [
    { tenantId: "tenant-b" },
    { connectionId: "chat-b" },
    { findSession: async () => ({ ...row, tokenHash: "a".repeat(64) }) },
    { findSession: async () => ({ ...row, issuedAt: now + 1 }) },
    { findSession: async () => ({ ...row, expiresAt: now + 61 }) },
  ]) {
    const adapter = new WebChatAdapter({ ...f.config, ...change });
    assert.equal(await adapter.verifyWebhook(input, auth), false);
    await assert.rejects(adapter.normalizeWebhookEvents(input, auth), /denied/);
  }
  for (const h of [
    headers(),
    headers("a".repeat(64)),
    headers(row.tokenHash),
    headers("bogus"),
  ])
    assert.equal(await f.registered.verifyWebhook(input, h), false);
  clock += 59;
  assert.equal(await f.registered.verifyWebhook(input, auth), true);
  clock++;
  await assert.rejects(
    f.registered.normalizeWebhookEvents(input, auth),
    /denied/,
  );
  const next = await exchange(f);
  f.sessions.clear();
  await assert.rejects(
    f.registered.normalizeWebhookEvents(input, next.auth),
    /denied/,
  );
});

test("text and outbound destinations are validated before publication", async () => {
  const f = fixture();
  const { auth, reply } = await exchange(f);
  const other = await exchange(f);
  for (const text of ["", " \t", "a\0b", "\ud800", "x".repeat(65537)]) {
    assert.equal(
      await f.registered.verifyWebhook({ ...input, text }, auth),
      false,
    );
    await assert.rejects(
      f.registered.normalizeWebhookEvents({ ...input, text }, auth),
    );
    await assert.rejects(async () =>
      f.registered.sendCanonicalMessage({ ...reply, text }),
    );
  }
  for (const change of [
    { direction: "INBOUND" },
    { provider: "meta" },
    { type: "LOCATION" },
    { sender: { ...reply.sender, value: "chat-b" } },
    { conversationId: "wrong" },
    { recipients: other.reply.recipients },
    { recipients: [...reply.recipients, ...other.reply.recipients] },
    { metadata: { token: "synthetic" } },
    { commentId: "post" },
    { threadExternalId: "thread" },
    { mediaAttachments: [] },
  ])
    await assert.rejects(
      f.registered.sendCanonicalMessage({ ...reply, ...change }),
    );
  const otherTenant = new WebChatAdapter({ ...f.config, tenantId: "tenant-b" });
  await assert.rejects(otherTenant.sendCanonicalMessage(reply), /destination/);
  assert.equal(f.published.length, 0);
});

test("media uses batched, scoped clean grants in both directions, never URLs or client metadata", async () => {
  const calls = [];
  const { config } = fixture();
  let patch = {};
  const f = fixture({
    resolveMedia: async (binding, ids) => {
      calls.push({ binding, ids });
      const rows = await config.resolveMedia(binding, ids);
      return rows.map((row) => ({ ...row, ...patch }));
    },
  });
  const { auth, message, reply } = await exchange(f);
  const mediaIds = ["image-1", "image-2"];
  const payload = { messageId: "upload", mediaIds };
  const [{ message: media }] = await f.registered.normalizeWebhookEvents(
    payload,
    auth,
  );
  assert.equal(media.type, "MEDIA");
  assert.deepEqual(
    media.mediaAttachments,
    mediaIds.map((providerMediaId) => ({
      providerMediaId,
      type: "FILE",
      mimeType: "image/png",
      sizeBytes: 123,
    })),
  );
  const outbound = {
    ...reply,
    type: "MEDIA",
    mediaAttachments: media.mediaAttachments,
  };
  assert.deepEqual(await f.registered.sendCanonicalMessage(outbound), {
    ...outbound,
    externalId: "stored-reply-1",
  });
  assert.deepEqual(
    calls,
    ["INBOUND", "OUTBOUND"].map((direction) => ({
      binding: { ...scope, visitorAddress: message.sender.value, direction },
      ids: mediaIds,
    })),
  );
  const url = "https://untrusted.example/file";
  for (const invalid of [
    { mediaIds: [url] },
    { mediaIds: ["dup", "dup"] },
    { mediaIds: [] },
    { mediaIds: Array.from({ length: 17 }, (_, i) => "m" + i) },
    { mediaAttachments: [{ url }] },
  ])
    await assert.rejects(
      f.registered.normalizeWebhookEvents({ ...payload, ...invalid }, auth),
    );
  for (const extra of [
    { url },
    { metadata: { url } },
    { providerMediaId: url },
    { fileName: "../leak" },
  ])
    await assert.rejects(
      f.registered.sendCanonicalMessage({
        ...outbound,
        mediaAttachments: [{ ...media.mediaAttachments[0], ...extra }],
      }),
    );
  assert.equal(calls.length, 2);
  for (patch of [
    { tenantId: "other" },
    { connectionId: "other" },
    { id: "other" },
    { visitorAddress: "other" },
    { direction: "unknown" },
    { scanState: "STAGING" },
    { mimeType: "text/html" },
    { byteSize: 15_000_001 },
    { expiresAt: new Date(now * 1000).toISOString() },
    { expiresAt: "invalid" },
  ]) {
    await assert.rejects(
      f.registered.normalizeWebhookEvents(payload, auth),
      /unavailable/,
    );
    await assert.rejects(
      f.registered.sendCanonicalMessage(outbound),
      /unavailable/,
    );
  }
  assert.equal(f.published.length, 1);
});
