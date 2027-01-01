import assert from "node:assert/strict";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { ProviderError } from "../services/connector-worker/dist/packages/connectors/src/types.js";
import { ChannelCapabilitiesSchema } from "../services/connector-worker/dist/packages/core/src/messaging-contract.js";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";

const tenantId = "00000000-0000-4000-8000-000000000001";
const connectionId = "00000000-0000-4000-8000-000000000002";
const peer = { type: "PHONE", value: "+12025550120" };
const self = { type: "PHONE", value: "+12025550121" };
const capabilities = ChannelCapabilitiesSchema.parse({
  text: true,
  direct: true,
  groups: false,
  choices: "NONE",
  location: false,
  templates: false,
  flows: false,
  reactions: false,
  media: false,
  customerServiceWindowSeconds: null,
  authModes: ["API_KEY"],
});
const when = "2026-02-01T12:00:00+00:00";
function fixture({
  route = {},
  caps = {},
  snapshot,
  adapter = {},
  send,
  allowed = true,
  stale = false,
} = {}) {
  const source = {
    tenantId,
    connectionId,
    connectionVersion: "1",
    revisionId: "00000000-0000-4000-8000-000000000003",
    provider: "custom",
    channelType: "SMS",
    configuration: {},
    secretReference: "secret://test/only",
    providerConnectionId: null,
    conversationId: "chat",
    direction: "INBOUND",
    sender: peer,
    recipients: [self],
    messageType: "TEXT",
    commentId: null,
    threadExternalId: null,
    sourceId: "original",
    sourceTime: when,
    ...route,
  };
  const current = { ...capabilities, ...caps };
  const events = [],
    sent = [];
  let state = "QUEUED",
    attempts = 0;
  const client = {
    release() {},
    getTransactionStatus: () => "T",
    async query(sql, args) {
      if (sql.startsWith("BEGIN") || sql === "COMMIT" || sql === "ROLLBACK") {
        events.push(sql);
        return;
      }
      if (sql.includes("set_config")) {
        assert.equal(args[0], tenantId);
        return;
      }
      if (sql.includes("INSERT INTO delivery_attempts")) {
        assert.equal(args[0], tenantId);
        if (!["QUEUED", "FAILED_RETRYABLE"].includes(state)) return { rows: [] };
        state = "SENDING";
        return { rows: [{ id: "delivery", attempts: ++attempts }] };
      }
      if (sql.includes("lock_current_active_tenant")) return { rowCount: 1 };
      if (sql.includes("lock_canonical_delivery_route")) {
        assert.deepEqual(args, [tenantId, "delivery", 15]);
        return {
          rows: stale
            ? []
            : [
                {
                  route: source,
                  snapshot: snapshot ?? current,
                  message_body: "<p>OK</p>",
                  content_type: "text/html",
                  reply_to_message_id: null,
                  created_at: new Date(when),
                  now: new Date(when),
                },
              ],
        };
      }
      if (sql.includes("sms_sending_allowed")) {
        events.push("guard");
        assert.deepEqual(args, [tenantId, peer.value]);
        return {
          rows: [
            {
              allowed: typeof allowed === "function" ? allowed(attempts) : allowed,
            },
          ],
        };
      }
      if (sql.includes("WITH finished")) {
        state = args[4];
        events.push(state);
        assert.equal(args[3], attempts);
        assert.doesNotMatch(args[6] ?? "", /sensitive/u);
        return { rowCount: 1 };
      }
      if (sql.includes("project_delivery_status")) return;
      assert.fail(sql);
    },
  };
  const factory = async (scope) => {
    events.push("factory");
    assert.equal(scope.connectionId, connectionId);
    assert.equal(scope.revisionId, source.revisionId);
    assert.equal(scope.tenantId, tenantId);
    const registry = new MessagingAdapterRegistry();
    registry.registerCanonicalAdapter({
      provider: source.provider,
      channelType: source.channelType,
      capabilities: current,
      verifyWebhook: async () => false,
      normalizeWebhookEvents: async () => [],
      ...adapter,
      async sendCanonicalMessage(message) {
        sent.push(message);
        events.push("send");
        if (send) return send(message, scope);
        return { ...message, externalId: "accepted" };
      },
    });
    return registry;
  };
  const repository = new OutboxRepository({ connect: async () => client }, factory);
  return {
    drain: () => repository.drainCanonical(tenantId),
    sent,
    events,
    state: () => state,
  };
}

test("SMS checks the original peer in both directions, once per bounded send, before commit", async () => {
  for (const provider of ["twilio-sms", "vonage-sms", "unifonic-sms", "custom"]) {
    const direction =
      provider === "custom" ? { direction: "OUTBOUND", sender: self, recipients: [peer] } : {};
    const f = fixture({
      route: { provider, ...direction },
      async send(message, scope) {
        assert.equal(scope.signal.aborted, false);
        const request = { tenantId, connectionId, recipient: peer.value };
        assert.equal(await scope.authorizeSend(request), true);
        assert.equal(await scope.authorizeSend(request), false);
        return { ...message, externalId: "accepted" };
      },
    });
    assert.equal(await f.drain(), 1);
    const begin = "BEGIN ISOLATION LEVEL READ COMMITTED";
    assert.deepEqual(f.events, [begin, "COMMIT", begin, "factory", "guard", "send", "SENT", "COMMIT"]);
    assert.deepEqual(f.sent[0].recipients, [peer]);
    assert.deepEqual(f.sent[0].sender, self);
    assert.equal(f.sent[0].text.trim(), "OK");
    assert.equal(await f.drain(), 0);
    assert.equal(f.sent.length, 1);
  }
});

test("only explicit permission authorizes even custom gateways, and storage errors propagate", async () => {
  for (const allowed of [false, null, 1, "true", {}]) {
    const f = fixture({ allowed });
    await f.drain();
    assert.equal(f.state(), "FAILED_TERMINAL");
    assert.equal(f.sent.length, 0);
  }
  const f = fixture({
    allowed() {
      throw new Error("Unavailable");
    },
  });
  await assert.rejects(f.drain, /Unavailable/u);
  assert.equal(f.events.at(-1), "ROLLBACK");
  assert.equal(f.sent.length, 0);
});

test("a known retry uses the same message identity and rechecks STOP before sending", async () => {
  for (const stopped of [true, false]) {
    const f = fixture({
      allowed: (attempt) => attempt === 1 || !stopped,
      async send() {
        throw new ProviderError("sensitive", true, "REJECTED");
      },
    });
    await f.drain();
    assert.equal(f.state(), "FAILED_RETRYABLE");
    await f.drain();
    assert.equal(f.events.filter((x) => x === "guard").length, 2);
    assert.deepEqual(
      f.sent.map((m) => m.id),
      stopped ? ["delivery"] : ["delivery", "delivery"],
    );
    assert.equal(f.state(), stopped ? "FAILED_TERMINAL" : "FAILED_RETRYABLE");
  }
});

test("uncertain attempts or unrelated acknowledgements are never retried", async () => {
  for (const send of [
    () => {
      throw new Error("sensitive");
    },
    () => {
      throw new ProviderError("sensitive", true, "UNKNOWN", undefined, false);
    },
    (message) => message,
    (message) => ({ ...message, externalId: "accepted", recipients: [self] }),
  ]) {
    const f = fixture({ send });
    await f.drain();
    assert.equal(f.state(), "OUTCOME_UNKNOWN");
    assert.equal(await f.drain(), 0);
    assert.equal(f.sent.length, 1);
  }
});

test("stale, partial, cross-tenant, misdirected and non-canonical routes cannot send", async () => {
  const incomplete = { ...capabilities };
  delete incomplete.threads;
  for (const input of [
    { stale: true },
    { snapshot: incomplete },
    { route: { tenantId: connectionId } },
    { route: { provider: "meta" } },
    { route: { provider: "waha" } },
    { route: { sender: { ...peer, type: "EXTERNAL_ID" } } },
    { route: { sender: { ...peer, value: "12025550120" } } },
    { route: { recipients: [self, peer] } },
    { adapter: { provider: "different" } },
    { adapter: { channelType: "OTHER" } },
    {
      adapter: {
        capabilities: { ...capabilities, authModes: ["CUSTOM_HTTP"] },
      },
    },
    {
      adapter: {
        capabilities: { ...capabilities, publicCommentReplies: true },
      },
    },
  ]) {
    const f = fixture(input);
    await f.drain();
    assert.equal(f.state(), "FAILED_TERMINAL");
    assert.equal(f.sent.length, 0);
  }
});

test("a group reply stays in its thread and a public comment cannot degrade to a DM", async () => {
  const chat = { type: "EXTERNAL_ID", value: "chat" };
  const author = { type: "EXTERNAL_ID", value: "author" };
  const group = fixture({
    route: {
      channelType: "GROUP",
      sender: author,
      recipients: [chat],
      threadExternalId: "thread",
      providerConnectionId: "bot",
    },
    caps: { groups: true, threads: true },
  });
  await group.drain();
  assert.deepEqual(group.sent[0].recipients, [chat]);
  assert.equal(group.sent[0].threadExternalId, "thread");
  const route = {
    channelType: "SOCIAL",
    messageType: "COMMENT",
    commentId: "comment",
    sender: author,
    recipients: [chat],
  };
  const comment = fixture({
    route,
    caps: { publicComments: true, publicCommentReplies: true },
  });
  await comment.drain();
  assert.equal(comment.sent[0].type, "COMMENT");
  assert.equal(comment.sent[0].commentId, "comment");
  assert.equal(comment.events.includes("guard"), false);
  const privateReply = fixture({
    route: { ...route, messageType: "TEXT" },
    caps: { publicComments: true, publicCommentReplies: true },
  });
  await privateReply.drain();
  assert.equal(privateReply.sent.length, 0);
  const blocked = fixture({ route });
  await blocked.drain();
  assert.equal(blocked.sent.length, 0);
});

test("without the factory legacy workers do no canonical work", async () => {
  assert.equal(await new OutboxRepository({}).drainCanonical(tenantId), 0);
});
