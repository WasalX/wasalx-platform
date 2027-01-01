import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";
import { ChannelCapabilitiesSchema } from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import { OutboundRequestError } from "../services/connector-worker/dist/packages/core/src/custom-http-transport.js";
import { isOwnedSecretReference } from "../services/connector-worker/dist/packages/core/src/secret-reference.js";
import { createCustomHttpRegistryFactory } from "../services/connector-worker/dist/services/connector-worker/src/custom-http-registry.js";

const tenantId = "11111111-1111-4111-8111-111111111111";
const connectionId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const scope = { tenantId, connectionId, revisionId };
const revision = { ...scope, connectionVersion: "5" };
const provider = "custom_http";
const channelType = "SOCIAL";
const localAddress = { type: "EXTERNAL_ID", value: "local" };
const peer = { type: "EXTERNAL_ID", value: "peer" };
const reference = (id) =>
  `secret://${tenantId}/connections/${connectionId}/custom_http/${id}`;
const primary = reference("55555555-5555-4555-8555-555555555555");
const webhook = reference("66666666-6666-4666-8666-666666666666");
const secondary = reference("77777777-7777-4777-8777-777777777777");
const now = 1700000000000;
const timestamp = String(now / 1000);
const sentAt = new Date(now).toISOString();
const outbound = {
  id: "job-1",
  externalId: "job-1",
  conversationId: peer.value,
  provider,
  direction: "OUTBOUND",
  sender: localAddress,
  recipients: [peer],
  type: "TEXT",
  text: "hello مرحبا",
  sentAt,
};
const raw = Buffer.from(
  ' {"tenantId":"foreign","webhookSecretRef":"foreign","event":{"id":"m1","sender":{"id":"peer"},"message":{"text":"hello"}}}\n',
);
const sign = (key, bytes) =>
  createHmac("sha256", key)
    .update(timestamp + ".")
    .update(bytes)
    .digest("hex");
const headers = () =>
  new Headers({
    "X-Timestamp": timestamp,
    "X-Signature": sign("synthetic-webhook", raw),
  });
const denied = {
  name: "ProviderError",
  code: "CUSTOM_HTTP_UNAVAILABLE",
  message: "Custom HTTP connection is unavailable",
  outcomeKnown: true,
  retryable: false,
};
const revoked = { code: "AUTH_FAILED", outcomeKnown: true, retryable: false };
const preset = customHttpPresets.lineViberWebhookBridge;
const tokenUrl = "https://login.example.invalid/token";
const oauth = {
  scheme: "OAUTH2_CLIENT_CREDENTIALS",
  clientId: secondary,
  clientSecret: primary,
  tokenUrl,
};

function fixture(auth = { ...preset.auth, secret: primary }, extra = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  const configuration = structuredClone({
    schemaVersion: 1,
    webhookSecretRef: webhook,
    definition: { ...preset, auth },
  });
  const route = {
    ...revision,
    provider,
    channelType,
    providerConnectionId: localAddress.value,
    secretReference: primary,
    configuration,
    signal,
    authorizeSend: async () =>
      assert.fail("SMS authorization must not be used"),
  };
  const active = structuredClone({
    ...revision,
    provider,
    channelType,
    configuration,
    localAddress,
    state: "ACTIVE",
    secretReference: primary,
    capabilitySnapshot: ChannelCapabilitiesSchema.parse({
      text: true,
      media: false,
      groups: false,
      direct: true,
      readReceipts: true,
      deliveryReceipts: true,
      location: false,
      choices: "NONE",
      templates: false,
      flows: false,
      reactions: false,
      customerServiceWindowSeconds: null,
      authModes: ["CUSTOM_HTTP"],
    }),
  });
  const grant = structuredClone({
    ...revision,
    provider,
    channelType,
    localAddress,
    scheme: auth.scheme,
    url: preset.outbound.url,
    method: "POST",
    tokenUrl: auth.tokenUrl ?? null,
    refs: { primary, webhook, ...extra },
  });
  const seen = new Map();
  const calls = {
    reads: [],
    requests: [],
    dns: [],
    quarantined: [],
    admissions: [],
  };
  const check = (key, current) => {
    assert.deepEqual(key, revision);
    assert.ok(Object.isFrozen(key));
    assert.equal(current, signal);
  };
  const deps = {
    now: () => now,
    async loadActive(key, current) {
      check(key, current);
      return active;
    },
    async loadActiveGrant(key, current) {
      check(key, current);
      return grant;
    },
    secrets: {
      async resolve(ref, owner, options) {
        calls.reads.push(ref);
        assert.equal(options.signal, signal);
        assert.equal(options.bypassCache, true);
        assert.equal(owner.kind, "messaging-connection");
        assert.equal(owner.revisionId, revisionId);
        assert.ok(isOwnedSecretReference(ref, owner));
        const value = new Map([
          [primary, "synthetic-primary"],
          [webhook, "synthetic-webhook"],
          [secondary, "synthetic-secondary"],
        ]).get(ref);
        return { value };
      },
    },
    async acceptOnce(binding, key, event, current) {
      calls.admissions.push([binding, key, current]);
      if (seen.has(key)) return "duplicate";
      seen.set(key, event);
      return "accepted";
    },
    async quarantine(binding, reason, current) {
      calls.quarantined.push([binding, reason, current]);
    },
    transport: {
      async resolve(host, current) {
        calls.dns.push(host);
        assert.equal(current, signal);
        return [{ address: "93.184.216.34", family: 4 }];
      },
      async fetch(url, init) {
        calls.requests.push([url.href, init]);
        assert.ok(init.dispatcher);
        assert.equal(init.redirect, "error");
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(init.signal.aborted, false);
        return url.href === tokenUrl
          ? Response.json({ access_token: "synthetic-bearer" })
          : new Response(null, { status: 202 });
      },
    },
  };
  const factory = createCustomHttpRegistryFactory(deps);
  const adapter = async () =>
    (await factory(route)).require(provider, channelType);
  return { active, adapter, calls, controller, deps, grant, route, seen };
}

function noIO({ reads, dns, requests, admissions }) {
  assert.deepEqual(
    { reads, dns, requests, admissions },
    { reads: [], dns: [], requests: [], admissions: [] },
  );
}

test("signed original bytes are admitted atomically once across independent registries", async () => {
  const { adapter, route, seen, calls } = fixture();
  const [first, second] = await Promise.all([adapter(), adapter()]);
  assert.notEqual(first, second);
  assert.equal(await first.verifyWebhook(raw, headers()), true);
  assert.equal(calls.admissions.length, 0);
  const events = (
    await Promise.all(
      [first, second].map((a) => a.normalizeWebhookEvents(raw, headers())),
    )
  ).flat();
  const event = {
    type: "MESSAGE",
    message: {
      id: "m1",
      externalId: "m1",
      provider,
      conversationId: "peer",
      direction: "INBOUND",
      sender: peer,
      recipients: [localAddress],
      type: "TEXT",
      text: "hello",
      sentAt,
    },
  };
  const key = createHash("sha256").update("m1").digest("hex");
  assert.deepEqual(calls.admissions, [
    [scope, key, route.signal],
    [scope, key, route.signal],
  ]);
  assert.deepEqual(events, [event]);
  assert.deepEqual([...seen], [[key, event]]);
  assert.deepEqual(calls.reads, [webhook, webhook, webhook]);
  assert.deepEqual(calls.requests, []);
  assert.deepEqual(calls.quarantined, []);
});

test("missing signatures, stale timestamps and parsed payloads never read credentials", async () => {
  const { adapter, calls, route } = fixture();
  const handle = await adapter();
  const stale = headers();
  stale.set("X-Timestamp", String(now / 1000 - 301));
  for (const [body, h, reason] of [
    [raw, new Headers(), "MISSING_SIGNATURE"],
    [raw, stale, "REPLAYED"],
    [JSON.parse(raw), headers(), "INVALID_BODY"],
  ]) {
    assert.deepEqual(await handle.normalizeWebhookEvents(body, h), []);
    assert.deepEqual(calls.quarantined.pop(), [scope, reason, route.signal]);
  }
  noIO(calls);
  assert.deepEqual(
    await handle.normalizeWebhookEvents(raw.subarray(1), headers()),
    [],
  );
  assert.deepEqual(calls.quarantined, [
    [scope, "INVALID_SIGNATURE", route.signal],
  ]);
  assert.deepEqual(calls.reads, [webhook]);
  assert.deepEqual(calls.admissions, []);
});

test("foreign, stale or incomplete locked revisions and server grants fail closed", async () => {
  for (const [where, changes] of [
    ["route", { providerConnectionId: null }],
    ["route", { providerConnectionId: "foreign" }],
    ["route", { connectionVersion: "05" }],
    ["route", { provider: "telegram" }],
    ["route", { channelType: "CHAT" }],
    ["route", { secretReference: secondary }],
    ["active", { state: "PAUSED" }],
    ["active", { secretReference: secondary }],
    ["active", { localAddress: { ...localAddress, type: "OTHER" } }],
    ["active", { localAddress: { ...localAddress, value: " local " } }],
    ["active", { configuration: {} }],
    ["active", { capabilitySnapshot: {} }],
    ["grant", { scheme: "BEARER" }],
    ["grant", { method: "PUT" }],
    ["grant", { url: preset.outbound.url + "/other" }],
    ["grant", { tokenUrl }],
    ["grant", { localAddress: { ...localAddress, type: "USERNAME" } }],
    ["grant", { refs: { primary, webhook: secondary } }],
    ["grant", { refs: { primary, webhook, username: secondary } }],
    ...["active", "grant"].flatMap((where) =>
      [
        { tenantId: other },
        { connectionId: other },
        { connectionVersion: "6" },
        { revisionId: other },
        { channelType: "CHAT" },
        { provider: "other" },
      ].map((change) => [where, change]),
    ),
  ]) {
    const f = fixture();
    Object.assign(f[where], changes);
    await assert.rejects(f.adapter(), denied);
    noIO(f.calls);
  }
  for (const change of [
    (caps) => delete caps.threads,
    (caps) => (caps.media = true),
    (caps) => (caps.extra = true),
  ]) {
    const f = fixture();
    change(f.active.capabilitySnapshot);
    await assert.rejects(f.adapter(), denied);
    noIO(f.calls);
  }
});

test("matching job and stored data cannot substitute credentials, runtime hooks or destinations", async () => {
  for (const mutate of [
    (c) => (c.schemaVersion = 2),
    (c) => (c.fetch = "override"),
    (c) => (c.resolveSecret = "override"),
    (c) => (c.definition.transport = {}),
    (c) => (c.definition.channelKind = "CHAT"),
    (c) => delete c.definition.inbound.signatureHeader,
    (c) => (c.definition.auth.token = secondary),
    (c) => (c.definition.auth.secret = secondary),
    (c) => (c.webhookSecretRef = secondary),
    (c) => (c.webhookSecretRef = primary),
    (c) => (c.definition.outbound.url += "?redirected=1"),
    (c) => (c.definition.outbound.headers.Authorization = "synthetic"),
  ]) {
    const f = fixture();
    mutate(f.route.configuration);
    f.active.configuration = structuredClone(f.route.configuration);
    await assert.rejects(f.adapter(), denied);
    noIO(f.calls);
  }
  for (const forged of [
    webhook.replace(tenantId, other),
    webhook.replace(connectionId, other),
    webhook.replace(provider, "telegram"),
    webhook + "/extra",
    webhook.replace("-4666", "-3666"),
    webhook.replace("66666666-6666-4666-8666-666666666666", "webhook"),
  ]) {
    const f = fixture();
    f.active.configuration.webhookSecretRef =
      f.route.configuration.webhookSecretRef =
      f.grant.refs.webhook =
        forged;
    await assert.rejects(f.adapter(), denied);
    noIO(f.calls);
  }
  for (const property of [
    "acceptOnce",
    "quarantine",
    "secrets",
    "transport",
    "loadActive",
    "loadActiveGrant",
  ]) {
    const f = fixture();
    delete f.deps[property];
    await assert.rejects(f.adapter(), denied);
    noIO(f.calls);
  }
});

test("bound sender, signed form bytes and delivery key survive fresh registry creation", async () => {
  const f = fixture();
  for (const config of [f.active.configuration, f.route.configuration]) {
    config.definition.outbound.headers = {
      "Content-Type": "application/x-www-form-urlencoded",
    };
  }
  const handle = await f.adapter();
  await assert.rejects(
    handle.sendCanonicalMessage({ ...outbound, sender: peer }),
    { code: "CUSTOM_HTTP_INVALID_MESSAGE" },
  );
  noIO(f.calls);
  const body = "recipient=peer&message=hello+%D9%85%D8%B1%D8%AD%D8%A8%D8%A7";
  const id = createHash("sha256")
    .update(JSON.stringify([tenantId, connectionId, outbound.id]))
    .digest("hex");
  for (const a of [handle, await f.adapter()]) {
    const result = await a.sendCanonicalMessage(outbound);
    assert.deepEqual(result.sender, localAddress);
    assert.equal(f.calls.requests.length, 1);
    const [url, init] = f.calls.requests.pop();
    assert.equal(url, preset.outbound.url);
    assert.equal(init.method, "POST");
    assert.equal(init.body, body);
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
      "content-type": "application/x-www-form-urlencoded",
      "x-idempotency-key": id,
      "x-timestamp": timestamp,
      "x-signature": sign("synthetic-primary", body),
    });
  }
  assert.deepEqual(f.calls.reads, [primary, primary]);
  assert.deepEqual(f.calls.dns, ["api.example.invalid", "api.example.invalid"]);
});

test("each scheme uses only its reserved fields and approved endpoints", async () => {
  const basic =
    "Basic " +
    Buffer.from("synthetic-secondary:synthetic-primary").toString("base64");
  for (const [auth, extra, header, expected] of [
    [
      { scheme: "BEARER", token: primary },
      {},
      "Authorization",
      "Bearer synthetic-primary",
    ],
    [
      { scheme: "API_KEY_HEADER", key: primary, header: "X-Key" },
      {},
      "X-Key",
      "synthetic-primary",
    ],
    [
      { scheme: "BASIC", username: secondary, password: primary },
      { username: secondary },
      "Authorization",
      basic,
    ],
    [
      oauth,
      { clientId: secondary },
      "Authorization",
      "Bearer synthetic-bearer",
    ],
  ]) {
    const f = fixture(auth, extra);
    const handle = await f.adapter();
    await handle.sendCanonicalMessage(outbound);
    assert.deepEqual(
      f.calls.reads,
      Object.keys(extra).length ? [secondary, primary] : [primary],
    );
    if (auth.tokenUrl) {
      const [url, init] = f.calls.requests.shift();
      assert.equal(url, tokenUrl);
      assert.equal(init.headers.Authorization, basic);
      assert.equal(String(init.body), "grant_type=client_credentials");
      f.grant.tokenUrl += "?other=1";
      await assert.rejects(f.adapter(), denied);
    }
    assert.equal(f.calls.requests.length, 1);
    const [url, init] = f.calls.requests[0];
    assert.equal(url, preset.outbound.url);
    assert.equal(init.headers[header], expected);
    if (Object.keys(extra).length) {
      f.grant.tokenUrl = auth.tokenUrl ?? null;
      f.grant.refs[Object.keys(extra)[0]] = reference(other);
      await assert.rejects(f.adapter(), denied);
    }
  }
});

test("revocation blocks later DNS, reads, admission and dispatch even with a retained registry", async () => {
  const f = fixture();
  const handle = await f.adapter();
  f.deps.loadActiveGrant = async () => null;
  await assert.rejects(handle.normalizeWebhookEvents(raw, headers()), denied);
  await assert.rejects(handle.sendCanonicalMessage(outbound), revoked);
  noIO(f.calls);
  for (const inbound of [true, false]) {
    const g = fixture();
    const a = await g.adapter();
    g.deps.secrets.resolve = async () => {
      g.grant.connectionVersion = "6";
      return { value: inbound ? "synthetic-webhook" : "synthetic-primary" };
    };
    await assert.rejects(
      inbound
        ? a.normalizeWebhookEvents(raw, headers())
        : a.sendCanonicalMessage(outbound),
      inbound ? denied : revoked,
    );
    assert.deepEqual(g.calls.requests, []);
    assert.deepEqual(g.calls.admissions, []);
  }
});

test("cancellation and dependency errors never expose raw reasons or allow a late send", async () => {
  const marker = "private failure detail";
  const f = fixture();
  f.controller.abort(new Error(marker));
  await assert.rejects(f.adapter(), denied);
  noIO(f.calls);
  for (const operation of [
    "loadActive",
    "loadActiveGrant",
    "acceptOnce",
    "quarantine",
    "secret",
    "cancel",
    "ambiguous",
  ]) {
    const g = fixture();
    const fail = async () => {
      throw new Error(marker);
    };
    if (operation === "secret") g.deps.secrets.resolve = fail;
    else if (operation === "cancel")
      g.deps.secrets.resolve = async () => {
        g.controller.abort(new Error(marker));
        return { value: "synthetic-webhook" };
      };
    else if (operation === "ambiguous")
      g.deps.secrets.resolve = async () => ({
        value: "synthetic-webhook",
        token: marker,
      });
    else g.deps[operation] = fail;
    await assert.rejects(async () => {
      const a = await g.adapter();
      return a.normalizeWebhookEvents(
        raw,
        operation === "quarantine" ? new Headers() : headers(),
      );
    }, denied);
    assert.equal(g.seen.size, 0);
    assert.deepEqual(g.calls.requests, []);
  }
  for (const status of [202, 421, 0]) {
    const g = fixture();
    let signal;
    g.deps.transport.fetch = async (_, init) => {
      signal = init.signal;
      if (!status) throw new OutboundRequestError("AUTH_FAILED", marker);
      if (status === 202) g.controller.abort(new Error(marker));
      return new Response(null, { status });
    };
    const a = await g.adapter();
    await assert.rejects(a.sendCanonicalMessage(outbound), {
      code: "OUTCOME_UNKNOWN",
      outcomeKnown: false,
      retryable: false,
      message: "Custom HTTP delivery outcome is unknown",
    });
    assert.equal(signal.aborted, status === 202);
  }
});

test("revocation before token DNS stops OAuth without reading credentials", async () => {
  const f = fixture(oauth, { clientId: secondary });
  const handle = await f.adapter();
  const resolve = f.deps.transport.resolve;
  f.deps.transport.resolve = async (...args) => {
    f.grant.refs.primary = reference(other);
    return resolve(...args);
  };
  await assert.rejects(handle.sendCanonicalMessage(outbound), revoked);
  assert.deepEqual(f.calls.dns, ["api.example.invalid"]);
  assert.deepEqual(f.calls.reads, []);
  assert.deepEqual(f.calls.requests, []);
});

test("a token exchange cannot authorize subsequent delivery after revocation", async () => {
  const f = fixture(oauth, { clientId: secondary });
  const fetchToken = f.deps.transport.fetch;
  f.deps.transport.fetch = async (...args) => {
    const response = await fetchToken(...args);
    f.grant.refs.primary = reference(other);
    return response;
  };
  const handle = await f.adapter();
  await assert.rejects(handle.sendCanonicalMessage(outbound), revoked);
  assert.deepEqual(
    f.calls.requests.map(([url]) => url),
    [tokenUrl],
  );
});

test("only fixed approved destinations and public DNS answers reach the transport", async () => {
  for (const url of [
    "https://api.example.invalid/{{/participantId}}",
    "https://api.example.invalid/send?access_token=synthetic",
    "https://api.example.invalid:8080/send",
  ]) {
    const f = fixture();
    f.active.configuration.definition.outbound.url = url;
    f.route.configuration.definition.outbound.url = url;
    f.grant.url = url;
    await assert.rejects(f.adapter(), denied);
    noIO(f.calls);
  }
  const f = fixture();
  f.deps.transport.resolve = async () => [{ address: "127.0.0.1", family: 4 }];
  const handle = await f.adapter();
  await assert.rejects(handle.sendCanonicalMessage(outbound), {
    code: "PRIVATE_ADDRESS",
  });
  f.deps.transport.resolve = async () => {
    throw new Error("synthetic DNS failure");
  };
  await assert.rejects(handle.sendCanonicalMessage(outbound), {
    code: "DNS_FAILED",
    retryable: true,
    outcomeKnown: true,
  });
  noIO(f.calls);
});

test("standalone webhook verification loses authority if the grant rotates during a sidecar read", async () => {
  const f = fixture();
  const handle = await f.adapter();
  const resolve = f.deps.secrets.resolve;
  f.deps.secrets.resolve = async (...args) => {
    const record = await resolve(...args);
    f.grant.refs.webhook = reference(other);
    return record;
  };
  await assert.rejects(handle.verifyWebhook(raw, headers()), denied);
  assert.deepEqual(f.calls.reads, [webhook]);
  assert.deepEqual(f.calls.admissions, []);
  assert.deepEqual(f.calls.quarantined, []);
});

test("a valid grant cannot turn a foreign primary credential into a connection secret", async () => {
  const f = fixture();
  const foreign = primary.replace(connectionId, other);
  f.grant.refs.primary = foreign;
  for (const binding of [f.active, f.route]) {
    binding.secretReference = foreign;
    binding.configuration.definition.auth.secret = foreign;
  }
  await assert.rejects(f.adapter(), denied);
  noIO(f.calls);
});
