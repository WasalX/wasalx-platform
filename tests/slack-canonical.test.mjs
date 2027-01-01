import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { mock } from "node:test";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { ProviderError } from "../services/connector-worker/dist/packages/connectors/src/types.js";
import {
  createSlackAdapter,
  SlackInstallationSchema,
} from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";

const scope = { tenantId: "tenant-a", connectionId: "connection-a" };
const installation = { ...scope, teamId: "T1", appId: "A1", botUserId: "U1" };
const signingSecret = "synthetic-signature-key";
const botToken = "synthetic-token";
const now = 1710000000;
const root = "1710000000.001000";
const ts = "1710000000.002000";
const event = { type: "message", channel: "D1", user: "U2", text: "Hello", ts };
const envelope = {
  type: "event_callback",
  team_id: "T1",
  api_app_id: "A1",
  event_id: "Ev1",
  event,
};
const address = (value) => ({ type: "EXTERNAL_ID", value });
const outbound = {
  provider: "slack",
  direction: "OUTBOUND",
  id: "local",
  externalId: "pending",
  conversationId: "C1",
  sender: address("U1"),
  recipients: [address("C1")],
  type: "TEXT",
  text: "أهلاً",
  sentAt: "2024-03-09T16:00:00.000Z",
  threadExternalId: root,
  replyToExternalId: ts,
};

const config = {
  installation,
  now: () => now,
  credentialsFor: (ctx) => ({ ...ctx, signingSecret, botToken }),
  resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
  fetchImpl: async () => assert.fail("Unexpected HTTP call"),
};
function adapter(overrides = {}) {
  const registry = new MessagingAdapterRegistry();
  registry.registerSlack({ ...config, ...overrides });
  return registry.getCanonical("slack");
}

function signed(body, time = now) {
  const raw = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  const hmac = createHmac("sha256", signingSecret)
    .update(`v0:${time}:${raw}`)
    .digest("hex");
  return [
    raw,
    new Headers({
      "x-slack-request-timestamp": String(time),
      "x-slack-signature": `v0=${hmac}`,
    }),
  ];
}
function normalize(event, outer = {}) {
  return adapter().normalizeWebhookEvents(
    ...signed({ ...envelope, event, ...outer }),
  );
}

test("provider factory preserves signed bytes and external dedupe IDs", async () => {
  const registry = new MessagingAdapterRegistry();
  const slack = registry.registerCanonicalAdapter(createSlackAdapter(config));
  const [raw, headers] = signed(envelope);
  const bytes = Buffer.from(raw);
  const [{ message }] = await slack.normalizeWebhookEvents(bytes, headers);
  assert.equal(message.conversationId, event.channel);
  assert.equal(message.externalId, ts);
  assert.equal(message.id, envelope.event_id);
  bytes[0] ^= 1;
  assert.equal(await slack.verifyWebhook(bytes, headers), false);
  const bad = { ...installation, teamId: "" };
  assert.equal(SlackInstallationSchema.safeParse(bad).success, false);
  assert.throws(() => createSlackAdapter({ ...config, installation: bad }));
});

test("registry verifies exact raw bytes independently, with a five-minute window and signed challenge", async () => {
  const slack = adapter();
  const type = "url_verification";
  const challenge = { type, challenge: "proof", token: "discard" };
  const [raw, headers] = signed(challenge);
  assert.equal(await slack.verifyWebhook(raw, headers), true);
  const wrapper = { rawBody: raw, payload: envelope };
  const [verified] = await slack.normalizeWebhookEvents(wrapper, headers);
  assert.equal(verified.eventType, type);
  assert.deepEqual(verified.metadata, { challenge: "proof" });
  for (const args of [
    [JSON.stringify(challenge), headers],
    [challenge, signed(JSON.stringify(challenge))[1]],
    signed("{"),
    signed(envelope, now - 301),
    signed(envelope, now + 301),
    signed({ ...envelope, team_id: "T2" }),
    signed({ ...envelope, api_app_id: "A2" }),
    signed({ ...envelope, context_team_id: "T2" }),
  ]) {
    assert.equal(await slack.verifyWebhook(...args), false);
    await assert.rejects(slack.normalizeWebhookEvents(...args), {
      code: "SLACK_INVALID_WEBHOOK",
    });
  }
  assert.equal(await slack.verifyWebhook(...signed(envelope, now - 300)), true);
});

test("installed connection is immutable and never selected from a request", async () => {
  const config = { ...installation };
  const credentialsFor = mock.fn(() => ({ signingSecret, botToken }));
  const slack = adapter({ installation: config, credentialsFor });
  config.tenantId = "tenant-b";
  const [dm] = await slack.normalizeWebhookEvents(
    ...signed({ ...envelope, tenantId: "tenant-b", connectionId: "other" }),
  );
  assert.deepEqual(credentialsFor.mock.calls[0].arguments, [scope]);
  assert.equal(dm.message.metadata.chatType, "DIRECT");
  assert.equal(dm.message.text, "Hello");
  assert.equal(dm.message.sender.value, "U2");
  await assert.rejects(slack.getState("other"), /mismatch/);
  const mismatch = { ...scope, connectionId: "other", signingSecret, botToken };
  for (const overrides of [
    { installation: undefined, connectionContextFor: () => scope },
    { connectionContextFor: () => ({ ...scope, tenantId: "tenant-b" }) },
    { credentialsFor: () => mismatch },
    { credentialsFor: () => ({ teamId: "T2", signingSecret, botToken }) },
    { credentialsFor: () => Promise.reject(Error(botToken)) },
  ]) {
    await assert.rejects(
      adapter(overrides).verifyWebhook(...signed(envelope)),
      (e) =>
        e.code === "SLACK_CREDENTIAL_CONTEXT_INVALID" &&
        !e.message.includes(botToken),
    );
  }
});

test("Connect threads keep safe file IDs and ignore bot echoes", async () => {
  const shared = {
    ...event,
    channel: "C1",
    team: "T2",
    thread_ts: root,
    text: "مرفق",
    files: [
      { id: "F1", mimetype: "image/png", url_private: "secret" },
      { id: "F2", file_access: "check_file_info" },
    ],
  };
  const outer = { is_ext_shared_channel: true };
  const [{ message }] = await normalize(shared, outer);
  assert.equal(message.metadata.chatType, "CHANNEL");
  assert.equal(message.metadata.isExternalShared, true);
  assert.equal(message.threadExternalId, root);
  assert.equal(message.replyToExternalId, root);
  assert.equal(message.text, shared.text);
  assert.deepEqual(message.mediaAttachments, [
    { type: "IMAGE", mimeType: "image/png", providerMediaId: "F1" },
    { type: "FILE", providerMediaId: "F2" },
  ]);
  for (const patch of [
    { bot_id: "B1" },
    { user: "U1" },
    { subtype: "bot_message" },
    { subtype: "message_changed", message: { ...event, user: "U1" } },
  ])
    assert.deepEqual(await normalize({ ...event, ...patch }), []);
  await assert.rejects(
    normalize({ ...event, files: [{ id: "https://example.test" }] }),
    /file ID/,
  );
});

test("edits, authorless deletions, and reactions preserve original targets", async () => {
  const [{ message }] = await normalize({
    ...event,
    subtype: "message_changed",
    message: { ...event, ts: root, text: "تعديل" },
  });
  assert.equal(message.metadata.eventKind, "EDITED");
  assert.equal(message.externalId, root);
  assert.equal(message.text, "تعديل");
  const target = { type: "message", channel: "C1", ts };
  const deletion = { ...target, subtype: "message_deleted", deleted_ts: root };
  const [deleted] = await normalize(deletion);
  assert.equal(deleted.eventType, "message_deleted");
  assert.equal(deleted.metadata.externalId, root);
  for (const removed of [false, true]) {
    const [{ message: r }] = await normalize({
      type: removed ? "reaction_removed" : "reaction_added",
      user: "U2",
      item: { type: "message", channel: "C1", ts: root },
      reaction: "heart",
      event_ts: ts,
    });
    assert.equal(r.type, "REACTION");
    assert.equal(r.metadata.removed, removed);
    assert.equal(r.replyToExternalId, root);
  }
});

test("text and reactions use the correct target and endpoint", async () => {
  const requests = [];
  const slack = adapter({
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.authorization, `Bearer ${botToken}`);
      requests.push([url.pathname, JSON.parse(init.body)]);
      return Response.json(
        requests.length === 1 ? { ok: true, ts, channel: "C1" } : { ok: true },
      );
    },
  });
  assert.equal(slack.capabilities.threads, true);
  assert.equal(slack.capabilities.choices, "NONE");
  assert.deepEqual(slack.capabilities.authModes, ["OAUTH2"]);
  const sent = await slack.sendCanonicalMessage(outbound);
  assert.equal(sent.externalId, ts);
  assert.equal(sent.sentAt, "2024-03-09T16:00:00.002Z");
  const action = { ...outbound, type: "REACTION", text: "heart" };
  for (const removed of [false, true])
    await slack.sendCanonicalMessage({ ...action, metadata: { removed } });
  const reaction = { channel: "C1", name: "heart", timestamp: ts };
  const reply = { channel: "C1", text: "أهلاً", thread_ts: root };
  assert.deepEqual(requests, [
    ["/api/chat.postMessage", reply],
    ["/api/reactions.add", reaction],
    ["/api/reactions.remove", reaction],
  ]);
});

test("prepared upload is only confirmed with a matching share, never a text-only success", async () => {
  const media = {
    ...outbound,
    type: "MEDIA",
    mediaAttachments: [{ type: "FILE", providerMediaId: "F1" }],
  };
  for (const thread_ts of [root, ts]) {
    const calls = [];
    const slack = adapter({
      fetchImpl: async (url, init) => {
        calls.push(url.pathname);
        if (url.pathname === "/api/files.info") {
          assert.equal(init.body.get("file"), "F1");
          const shares = { private: { C1: [{ ts, thread_ts }] } };
          return Response.json({ ok: true, file: { id: "F1", shares } });
        }
        assert.deepEqual(JSON.parse(init.body), {
          files: [{ id: "F1" }],
          channel_id: "C1",
          thread_ts: root,
          initial_comment: outbound.text,
        });
        return Response.json({ ok: true, files: [{ id: "F1" }] });
      },
    });
    const send = slack.sendCanonicalMessage(media);
    if (thread_ts === root) assert.equal((await send).externalId, ts);
    else await assert.rejects(send, { retryable: false, outcomeKnown: false });
    assert.deepEqual(calls, [
      "/api/files.completeUploadExternal",
      "/api/files.info",
    ]);
  }
});

test("cross-tenant, ambiguous and unsupported messages fail before HTTP or secrets", async () => {
  const credentialsFor = mock.fn();
  const slack = adapter({ credentialsFor });
  const remote = { type: "FILE", url: "https://example.test" };
  for (const patch of [
    { provider: "other" },
    { direction: "INBOUND" },
    { sender: address("U2") },
    { recipients: [address("C2")] },
    { metadata: { tenantId: "other" } },
    { metadata: { connectionId: "other" } },
    { metadata: { teamId: "T2" } },
    { type: "CHOICE" },
    { type: "MEDIA", mediaAttachments: [remote] },
    { threadExternalId: "bad" },
  ]) {
    const send = slack.sendCanonicalMessage({ ...outbound, ...patch });
    await assert.rejects(send, { code: "SLACK_INVALID_REQUEST" });
  }
  assert.equal(credentialsFor.mock.callCount(), 0);
  const resolveSecret = mock.fn();
  const refs = { botToken: "secret://test/token", signingSecret };
  const privateDns = async () => [{ address: "127.0.0.1", family: 4 }];
  const secrets = { credentialsFor: () => refs, resolveSecret };
  const blocked = adapter({ ...secrets, resolveDns: privateDns });
  const send = blocked.sendCanonicalMessage(outbound);
  await assert.rejects(send, /endpoint is not allowed/);
  assert.equal(resolveSecret.mock.callCount(), 0);
});

for (const status of [200, 421]) {
  test(`native fetch dispatches a Slack message once on HTTP ${status}`, async (t) => {
    const { calls, reply } = mockPoolDispatcher(
      t,
      "slack-api",
      "https://slack.com",
    );
    const path = "/api/chat.postMessage";
    reply(path, status, { ok: true, ts });
    const sent = adapter({ fetchImpl: fetch }).sendCanonicalMessage(outbound);
    if (status === 421)
      await assert.rejects(sent, { retryable: false, outcomeKnown: false });
    else assert.equal((await sent).externalId, ts);
    assert.deepEqual(calls, [["POST", path]]);
  });
}

test("Slack still retries a rate-limited identity read", async () => {
  const fetchImpl = mock.fn(async () =>
    Response.json({ ok: true, user_id: "U1" }),
  );
  fetchImpl.mock.mockImplementationOnce(
    async () => new Response(null, { status: 429 }),
  );
  const identity = await adapter({ fetchImpl }).getIdentity(scope.connectionId);
  assert.equal(identity.phone, "U1");
  assert.equal(fetchImpl.mock.callCount(), 2);
});

test("Slack reads and posts distinguish transport failures from local response errors", async () => {
  const reason = new ProviderError(botToken, true, "SLACK_API_REJECTED", 503);
  const fetchImpl = mock.fn(async () => {
    throw reason;
  });
  const slack = adapter({ fetchImpl });
  for (const [operation, retryable] of [
    [() => slack.getIdentity(scope.connectionId), true],
    [() => slack.sendCanonicalMessage(outbound), false],
  ]) {
    await assert.rejects(operation(), {
      code: "SLACK_NETWORK",
      message: "Slack API request timed out or the network was unavailable",
      status: undefined,
      retryable,
      outcomeKnown: retryable,
    });
  }
  assert.equal(fetchImpl.mock.callCount(), 2);

  for (const [response, expected] of [
    [
      Response.json({ ok: false }, { status: 503 }),
      { code: "SLACK_API_REJECTED", status: 503, retryable: true },
    ],
    [
      new Response(botToken),
      {
        code: "SLACK_INVALID_RESPONSE",
        message: "Slack response was invalid",
        retryable: false,
      },
    ],
    [
      new Response(null, { headers: { "content-length": "2000001" } }),
      {
        code: "SLACK_INVALID_RESPONSE",
        message: "Slack response was oversized",
        retryable: false,
      },
    ],
  ]) {
    const reader = adapter({ fetchImpl: async () => response });
    await assert.rejects(reader.getIdentity(scope.connectionId), {
      ...expected,
      outcomeKnown: true,
    });
  }
});

test("failures are redacted and ambiguous mutations cannot retry", async () => {
  for (const response of [
    () => Promise.reject(Error(botToken)),
    () => new Response(botToken),
    () => Response.json({ ts }),
    () => Response.json({ ok: true }),
    () => Response.json({ ok: false, error: botToken }),
    () => Response.json({ ok: false }, { status: 429 }),
    () => Response.json({ ok: true, ts }, { status: 503 }),
  ]) {
    const fetchImpl = mock.fn(response);
    const slack = adapter({ fetchImpl });
    await assert.rejects(
      slack.sendCanonicalMessage(outbound),
      (e) => !e.message.includes(botToken) && !e.retryable && !e.outcomeKnown,
    );
    assert.equal(fetchImpl.mock.callCount(), 1);
  }
});
