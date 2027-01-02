import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import { createSlackTelegramRegistryFactory } from "../services/connector-worker/dist/services/connector-worker/src/slack-telegram-registry.js";
import { isOwnedSecretReference } from "../services/connector-worker/dist/packages/core/src/secret-reference.js";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = 1710000000;
const signingRef = "secret://platform/slack/A1/signing-secret";
const otherSigningRef = "secret://platform/slack/A2/signing-secret";
const signingKey = "synthetic-signing-key";
const text = "أهلاً وسهلاً";
const slack = {
  provider: "slack",
  channelType: "SLACK",
  configuration: {
    installation: { teamId: "T1", appId: "A1", botUserId: "U1" },
    stageId: uuid(51),
    zammadHandoff: { groupId: "8" },
  },
  providerConnectionId: "U1",
};
const telegram = {
  provider: "telegram",
  channelType: "TELEGRAM",
  configuration: {
    installation: { botId: "123" },
    stageId: uuid(52),
    zammadHandoff: { groupId: "8" },
  },
  providerConnectionId: "123",
};
function route(provider, n = 1, controller = new AbortController()) {
  const tenantId = uuid(n);
  const connectionId = uuid(n + 10);
  return {
    ...provider,
    tenantId,
    connectionId,
    revisionId: uuid(n + 20),
    connectionVersion: "2",
    secretReference: `secret://${tenantId}/connections/${connectionId}/${provider.provider}/${uuid(n + 30)}`,
    signal: controller.signal,
  };
}

const slackToken = "xoxb-synthetic-slack-token";
const telegramToken = "123:synthetic-telegram-token";
const webhookKey = "s".repeat(43);
const credential = (provider) =>
  provider === "slack"
    ? { accessToken: slackToken }
    : { accessToken: telegramToken, hmacKey: webhookKey };

function fixture() {
  const reads = [],
    signingReads = [],
    requests = [],
    dns = [];
  const deps = {
    now: () => now * 1000,
    secrets: {
      async resolve(ref, owner, options) {
        reads.push({ ref, owner, signal: options.signal });
        return credential(owner.provider);
      },
    },
    slackSigning: {
      references: new Map([
        ["A1", signingRef],
        ["A2", otherSigningRef],
      ]),
      async resolve(ref, signal) {
        signingReads.push({ ref, signal });
        return signingKey;
      },
    },
    async resolveDns(host) {
      dns.push(host);
      return [{ address: "1.1.1.1", family: 4 }];
    },
    async fetchImpl(url, init) {
      requests.push({ url: url.href, body: JSON.parse(init.body), init });
      return Response.json(
        url.hostname === "slack.com"
          ? { ok: true, ts: "1710000000.003000", channel: "C1" }
          : { ok: true, result: { message_id: 13 } },
      );
    },
  };
  const factory = createSlackTelegramRegistryFactory(deps);
  return { deps, factory, reads, signingReads, requests, dns };
}

function signed(team = "T1", key = signingKey, appId = "A1") {
  const raw = JSON.stringify({
    type: "event_callback",
    team_id: team,
    api_app_id: appId,
    event_id: "Ev1",
    event: {
      type: "message",
      user: "U2",
      channel: "C1",
      text,
      ts: "1710000000.002000",
      thread_ts: "1710000000.001000",
    },
  });
  const mac = createHmac("sha256", key)
    .update(`v0:${now}:${raw}`)
    .digest("hex");
  return [
    raw,
    new Headers({
      "x-slack-request-timestamp": String(now),
      "x-slack-signature": `v0=${mac}`,
    }),
  ];
}

function update(key = webhookKey) {
  return [
    {
      update_id: 91,
      message: {
        message_id: 12,
        date: now,
        text,
        from: { id: 45 },
        chat: { id: -100123, type: "supergroup" },
        is_topic_message: true,
        message_thread_id: 42,
      },
    },
    new Headers({ "X-Telegram-Bot-Api-Secret-Token": key }),
  ];
}

const address = (value) => ({ type: "EXTERNAL_ID", value });
function outbound(target) {
  const isSlack = target.provider === "slack";
  const conversationId = isSlack ? "C1" : "-100123";
  return {
    id: "local",
    externalId: "pending",
    direction: "OUTBOUND",
    type: "TEXT",
    provider: target.provider,
    conversationId,
    text,
    sender: address(target.providerConnectionId),
    recipients: [address(conversationId)],
    sentAt: new Date(now * 1000).toISOString(),
    threadExternalId: isSlack ? "1710000000.001000" : "42",
  };
}

function assertBound({ ref, owner, signal }, scope) {
  assert.equal(ref, scope.secretReference);
  assert.equal(signal, scope.signal);
  assert.equal(owner.kind, "messaging-connection");
  assert.equal(isOwnedSecretReference(ref, owner), true);
  for (const key of [
    "tenantId",
    "connectionId",
    "provider",
    "revisionId",
    "secretReference",
  ])
    assert.equal(owner[key], scope[key]);
}

for (const target of [slack, telegram]) {
  const { provider, channelType } = target;
  const isSlack = provider === "slack";
  test(`${provider} authenticates and normalizes a thread and sends one Arabic reply`, async () => {
    const scope = route(target);
    const { factory, reads, signingReads, requests } = fixture();
    const registry = await factory(scope);
    const adapter = registry.getCanonical(provider);
    assert.equal(registry.require(provider, channelType), adapter);
    assert.deepEqual(registry.list(), [adapter]);
    assert.deepEqual(reads, []);
    const hook = isSlack ? signed() : update();
    assert.equal(await adapter.verifyWebhook(...hook), true);
    const [{ message }] = await adapter.normalizeWebhookEvents(...hook);
    const reply = outbound(target);
    assert.equal(message.text, text);
    assert.equal(message.threadExternalId, reply.threadExternalId);
    assert.equal(message.conversationId, reply.conversationId);
    assert.doesNotMatch(
      JSON.stringify(message),
      /installation|stageId|zammadHandoff|groupId|secret:\/\//u,
    );
    assert.ok(!JSON.stringify(message).includes(scope.configuration.stageId));
    const wrong = isSlack ? signed("T2") : update("other");
    assert.equal(await adapter.verifyWebhook(...wrong), false);
    await assert.rejects(adapter.normalizeWebhookEvents(...wrong));
    if (isSlack) {
      assert.equal(
        await adapter.verifyWebhook(...signed("T1", slackToken)),
        false,
      );
      assert.deepEqual(reads, []);
    }
    const result = await adapter.sendCanonicalMessage(reply);
    assert.equal(result.externalId, isSlack ? "1710000000.003000" : "13");
    assert.equal(requests.length, 1);
    const [{ url, init, body }] = requests;
    assert.equal(init.redirect, "error");
    assert.ok(init.dispatcher);
    assert.equal(init.signal.aborted, false);
    assert.equal(reads.length, isSlack ? 1 : 5);
    for (const read of reads) assertBound(read, scope);
    if (isSlack) {
      assert.deepEqual(
        signingReads,
        Array(5).fill({ ref: signingRef, signal: scope.signal }),
      );
      assert.equal(url, "https://slack.com/api/chat.postMessage");
      assert.equal(init.headers.authorization, `Bearer ${slackToken}`);
      assert.deepEqual(body, {
        channel: "C1",
        thread_ts: reply.threadExternalId,
        text,
      });
    } else {
      assert.deepEqual(signingReads, []);
      assert.equal(
        url,
        `https://api.telegram.org/bot${telegramToken}/sendMessage`,
      );
      assert.deepEqual(body, {
        chat_id: "-100123",
        message_thread_id: 42,
        text,
      });
    }
  });

  test(`${provider} keeps the single-dispatch guard on HTTP 421`, async (t) => {
    const { factory, deps } = fixture();
    delete deps.fetchImpl;
    const origin = isSlack ? "https://slack.com" : "https://api.telegram.org";
    const path = isSlack
      ? "/api/chat.postMessage"
      : `/bot${telegramToken}/sendMessage`;
    const { calls, reply } = mockPoolDispatcher(t, `${provider}-api`, origin);
    reply(path, 421, {});
    const adapter = (await factory(route(target))).getCanonical(provider);
    await assert.rejects(adapter.sendCanonicalMessage(outbound(target)), {
      retryable: false,
      outcomeKnown: false,
    });
    assert.deepEqual(calls, [["POST", path]]);
  });

  test(`${provider} rejects untrusted installation fields and mismatched locks before I/O`, async () => {
    const scope = route(target);
    const { factory, reads, signingReads, dns } = fixture();
    const { installation, zammadHandoff } = target.configuration;
    const changedBot = isSlack ? { botUserId: "U3" } : { botId: "456" };
    for (const change of [
      { channelType: isSlack ? "TELEGRAM" : "SLACK" },
      { provider: "waha" },
      { providerConnectionId: null },
      { providerConnectionId: "999" },
      { tenantId: uuid(41) },
      { connectionId: uuid(42) },
      { revisionId: "unlocked" },
      { connectionVersion: "0" },
      { connectionVersion: 2 },
      { connectionVersion: "1".repeat(20) },
      { secretReference: route(isSlack ? telegram : slack).secretReference },
      { secretReference: slackToken },
      { secretReference: scope.secretReference + "/extra" },
      { configuration: {} },
      { configuration: installation },
      { configuration: { ...installation, zammadHandoff } },
      { configuration: { zammadHandoff } },
      ...[null, 1, "invalid", uuid(51).replace("-4000-", "-1000-")].map(
        (stageId) => ({ configuration: { ...target.configuration, stageId } }),
      ),
      { configuration: { ...target.configuration, arbitrary: true } },
      {
        configuration: {
          installation: { ...installation, ...changedBot },
          zammadHandoff,
        },
      },
      {
        configuration: {
          installation: (isSlack ? telegram : slack).configuration.installation,
          zammadHandoff,
        },
      },
      ...[
        { groupId: "0" },
        { groupId: 8 },
        { groupId: "8", secretReference: scope.secretReference },
      ].map((handoff) => ({
        configuration: { installation, zammadHandoff: handoff },
      })),
      ...[
        "tenantId",
        "connectionId",
        "secretReference",
        "botToken",
        "signingSecret",
        "fetchImpl",
      ].flatMap((key) => {
        const extra = { [key]: scope[key] ?? slackToken };
        return [
          { configuration: { installation, zammadHandoff, ...extra } },
          {
            configuration: {
              installation: { ...installation, ...extra },
              zammadHandoff,
            },
          },
        ];
      }),
    ]) {
      await assert.rejects(
        factory({ ...scope, ...change }),
        /^Error: Messaging installation unavailable$/,
      );
    }
    const withoutHandoff = await factory({
      ...scope,
      configuration: { installation },
    });
    const adapter = withoutHandoff.getCanonical(provider);
    await assert.rejects(
      adapter.sendCanonicalMessage({
        ...outbound(target),
        metadata: { tenantId: uuid(2) },
      }),
    );
    assert.deepEqual([reads, signingReads, dns], [[], [], []]);
  });

  test(`${provider} cancels before setup, before send and during a secret read`, async () => {
    const { factory, deps, requests, dns } = fixture();
    const controller = new AbortController();
    const scope = route(target, 1, controller);
    const adapter = (await factory(scope)).getCanonical(provider);
    let observed;
    deps.secrets.resolve = async (_ref, _owner, { signal }) => {
      observed = signal;
      controller.abort(new Error(slackToken));
      return credential(provider);
    };
    await assert.rejects(
      adapter.sendCanonicalMessage(outbound(target)),
      redacted,
    );
    assert.equal(observed, controller.signal);
    await assert.rejects(factory(scope), redacted);
    await assert.rejects(
      adapter.sendCanonicalMessage(outbound(target)),
      redacted,
    );
    assert.equal(dns.length, 1);
    assert.deepEqual(requests, []);
  });

  test(`${provider} releases the send while DNS is still pending`, async () => {
    const { factory, deps, reads, signingReads, requests } = fixture();
    const started = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    const controller = new AbortController();
    deps.resolveDns = () => {
      started.resolve();
      return lookup.promise;
    };
    const adapter = (await factory(route(target, 1, controller))).getCanonical(
      provider,
    );
    const pending = adapter.sendCanonicalMessage(outbound(target));
    await started.promise;
    controller.abort(new Error(slackToken));
    // Cancellation must settle before DNS, even if lookup never cooperates.
    const rejected = assert.rejects(pending, redacted);
    const settled = await Promise.race([
      rejected.then(() => true),
      new Promise((resolve) => setImmediate(() => resolve(false))),
    ]);
    lookup.resolve([{ address: "1.1.1.1", family: 4 }]);
    await rejected;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, true);
    assert.deepEqual([reads, signingReads, requests], [[], [], []]);
  });

  test(`${provider} propagates cancellation through the in-flight HTTP request`, async () => {
    const { factory, deps } = fixture();
    const controller = new AbortController();
    let combined;
    deps.fetchImpl = async (_url, init) => {
      combined = init.signal;
      controller.abort(new Error(telegramToken));
      combined.throwIfAborted();
    };
    const adapter = (await factory(route(target, 1, controller))).getCanonical(
      provider,
    );
    await assert.rejects(
      adapter.sendCanonicalMessage(outbound(target)),
      redacted,
    );
    assert.notEqual(combined, controller.signal);
    assert.equal(combined.aborted, true);
  });

  test(`${provider} rejects wrong credentials and redacts resolver errors`, async () => {
    const { factory, deps, requests } = fixture();
    const adapter = (await factory(route(target))).getCanonical(provider);
    deps.secrets.resolve = async () => {
      throw new Error(slackToken);
    };
    await assert.rejects(
      adapter.sendCanonicalMessage(outbound(target)),
      redacted,
    );
    deps.secrets.resolve = async () =>
      isSlack
        ? { accessToken: telegramToken }
        : { accessToken: "124:synthetic-other-token", hmacKey: webhookKey };
    await assert.rejects(
      adapter.sendCanonicalMessage(outbound(target)),
      redacted,
    );
    assert.deepEqual(requests, []);
  });
}

function redacted(error) {
  const description = String(error) + JSON.stringify(error);
  for (const value of [
    signingKey,
    slackToken,
    telegramToken,
    webhookKey,
    "secret://",
  ])
    assert.ok(!description.includes(value));
  return true;
}

test("Slack accepts only the locked app's exact signing reference before I/O", async () => {
  const { factory, deps, reads, signingReads, dns, requests } = fixture();
  const scope = route(slack);
  const clientRef = "secret://platform/slack/A1/client-secret";
  for (const ref of [
    undefined,
    slackToken,
    scope.secretReference,
    clientRef,
    otherSigningRef,
    "secret://apps/slack/signing",
    "secret://apps/../bot",
    signingRef + "/extra",
    { signingSecretReference: signingRef, clientSecretReference: clientRef },
  ]) {
    deps.slackSigning.references = new Map([["A1", ref]]);
    await assert.rejects(
      factory(scope),
      /^Error: Messaging installation unavailable$/,
    );
  }
  assert.deepEqual([reads, signingReads, dns, requests], [[], [], [], []]);
});

test("Slack selects the signing slot by the nested installation's app ID", async () => {
  const { factory, reads, signingReads } = fixture();
  const scope = route(slack);
  scope.configuration = {
    ...scope.configuration,
    installation: { ...scope.configuration.installation, appId: "A2" },
  };
  const adapter = (await factory(scope)).getCanonical("slack");
  assert.equal(
    await adapter.verifyWebhook(...signed("T1", signingKey, "A2")),
    true,
  );
  assert.deepEqual(signingReads, [
    { ref: otherSigningRef, signal: scope.signal },
  ]);
  assert.deepEqual(reads, []);
});

test("Slack requires a separately registered signing credential and aborts a late signer", async () => {
  const { factory, deps, reads } = fixture();
  const controller = new AbortController();
  const scope = route(slack, 1, controller);
  const adapter = (await factory(scope)).getCanonical("slack");
  deps.slackSigning.resolve = async () => {
    throw new Error(signingKey);
  };
  await assert.rejects(adapter.verifyWebhook(...signed()), redacted);
  deps.slackSigning.resolve = async () => slackToken;
  await assert.rejects(
    adapter.verifyWebhook(...signed("T1", slackToken)),
    redacted,
  );
  deps.slackSigning.resolve = async () => {
    controller.abort();
    return signingKey;
  };
  await assert.rejects(adapter.normalizeWebhookEvents(...signed()), redacted);
  assert.deepEqual(reads, []);
});

test("concurrent tenant and revision registries retain only their own locked credentials", async () => {
  const { factory, deps, reads, requests } = fixture();
  const first = route(telegram);
  const second = route(telegram, 2);
  const rotated = {
    ...first,
    revisionId: uuid(77),
    connectionVersion: "3",
    secretReference: first.secretReference.replace(uuid(31), uuid(88)),
  };
  const scopes = [first, second, rotated];
  const resolve = deps.secrets.resolve;
  deps.secrets.resolve = async (...args) => {
    const secret = await resolve(...args);
    return { ...secret, accessToken: telegramToken + args[1].revisionId };
  };
  const registries = await Promise.all(scopes.map(factory));
  await Promise.all(
    registries.map((r) =>
      r.getCanonical("telegram").sendCanonicalMessage(outbound(telegram)),
    ),
  );
  assert.equal(reads.length, 3);
  for (const scope of scopes)
    assertBound(
      reads.find((r) => r.ref === scope.secretReference),
      scope,
    );
  assert.deepEqual(
    requests.map((r) => r.url).sort(),
    scopes
      .map(
        (s) =>
          `https://api.telegram.org/bot${telegramToken}${s.revisionId}/sendMessage`,
      )
      .sort(),
  );
});
