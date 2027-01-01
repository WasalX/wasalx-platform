import assert from "node:assert/strict";
import test from "node:test";
import { capabilities, registry } from "./support/canonical-dispatch.mjs";
import { ProviderError } from "../services/connector-worker/dist/packages/connectors/src/types.js";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";

const tenantId = "00000000-0000-4000-8000-000000000001";
const connectionId = "00000000-0000-4000-8000-000000000002";
const peer = { type: "PHONE", value: "+12025550120" };
const self = { type: "PHONE", value: "+12025550121" };
const when = "2026-02-01T12:00:00+00:00";
const accepted = (m) => ({ ...m, externalId: "accepted" });
function fixture(options = {}) {
  const { send = accepted, allowed = true } = options;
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
    ...options.route,
  };
  const current = { ...capabilities, ...options.caps };
  const events = [],
    sent = [];
  let state = "QUEUED",
    attempts = 0;
  const delivery = {
    route: source,
    snapshot: options.snapshot ?? current,
    message_body: "<p>OK</p>",
    content_type: "text/html",
    reply_to_message_id: options.reply ?? null,
    created_at: new Date(when),
  };
  let lockedClient;
  const client = {
    release() {},
    getTransactionStatus: () => "T",
    async query(sql, args) {
      if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED")
        return events.push("tx");
      if (sql === "COMMIT" || sql === "ROLLBACK") return events.push(sql);
      if (sql.includes("set_config")) {
        assert.equal(args[0], tenantId);
        return;
      }
      if (sql.includes("INSERT INTO delivery_attempts")) {
        assert.equal(args[0], tenantId);
        if (!["QUEUED", "FAILED_RETRYABLE"].includes(state))
          return { rows: [] };
        state = "SENDING";
        return { rows: [{ id: "delivery", attempts: ++attempts }] };
      }
      if (sql.includes("lock_current_active_tenant")) return { rowCount: 1 };
      if (sql.includes("lock_canonical_delivery_route")) {
        lockedClient = this;
        assert.deepEqual(args, [tenantId, "delivery", 15]);
        return { rows: options.stale ? [] : [delivery] };
      }
      if (sql.includes("tstzrange")) {
        events.push("window");
        assert.deepEqual(args, [when, 60]);
        return { rows: [{ valid: options.inWindow() }] };
      }
      if (sql.includes("sms_sending_allowed")) {
        events.push("guard");
        assert.deepEqual(args, [tenantId, peer.value]);
        const value =
          typeof allowed === "function" ? allowed(attempts) : allowed;
        return { rows: [{ allowed: value }] };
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
  const factory = async (scope, transaction) => {
    assert.equal(transaction, lockedClient);
    assert.ok(!Object.values(scope).includes(transaction));
    events.push("factory");
    assert.equal(scope.connectionId, connectionId);
    assert.equal(scope.revisionId, source.revisionId);
    assert.equal(scope.tenantId, tenantId);
    const { provider, channelType } = source;
    const adapter = {
      provider,
      channelType,
      capabilities: current,
      ...options.adapter,
    };
    return registry(async (message) => {
      sent.push(message);
      events.push("send");
      return send(message, scope);
    }, adapter);
  };
  const pool = { connect: async () => Object.create(client) };
  const repository = new OutboxRepository(pool, factory);
  return {
    drain: () => repository.drainCanonical(tenantId),
    sent,
    events,
    state: () => state,
  };
}

test("SMS checks the original peer in both directions, once per bounded send, before commit", async () => {
  const providers = ["twilio-sms", "vonage-sms", "unifonic-sms", "custom"];
  for (const provider of providers) {
    const direction =
      provider === "custom"
        ? { direction: "OUTBOUND", sender: self, recipients: [peer] }
        : {};
    const f = fixture({
      route: { provider, ...direction },
      async send(message, scope) {
        assert.equal(scope.signal.aborted, false);
        const request = { tenantId, connectionId, recipient: peer.value };
        assert.equal(await scope.authorizeSend(request), true);
        assert.equal(await scope.authorizeSend(request), false);
        return accepted(message);
      },
    });
    assert.equal(await f.drain(), 1);
    assert.equal(
      f.events.join(" "),
      "tx COMMIT tx factory guard send SENT COMMIT",
    );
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
  const f = fixture({ allowed: () => assert.fail("Unavailable") });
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
  const ack = (changes) => (m) => ({ ...accepted(m), ...changes });
  for (const send of [
    () => {
      throw new Error("sensitive");
    },
    () => {
      throw new ProviderError("sensitive", true, "UNKNOWN", undefined, false);
    },
    (message) => message,
    ...["", " padded ", "x".repeat(513)].map((externalId) =>
      ack({ externalId }),
    ),
    ack({ replyToExternalId: "wrong" }),
    ack({ recipients: [self] }),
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
    { route: { provider: "custom_http" } },
    { route: { provider: "waha" } },
    { route: { sender: { ...peer, type: "EXTERNAL_ID" } } },
    { route: { sender: { ...peer, value: "12025550120" } } },
    { route: { recipients: [self, peer] } },
    { adapter: { provider: "different" } },
    { adapter: { channelType: "OTHER" } },
    ...[{ authModes: ["CUSTOM_HTTP"] }, { publicCommentReplies: true }].map(
      (change) => ({
        adapter: { capabilities: { ...capabilities, ...change } },
      }),
    ),
  ]) {
    const f = fixture(input);
    await f.drain();
    assert.equal(f.state(), "FAILED_TERMINAL");
    assert.equal(f.sent.length, 0);
  }
});

test("a group reply stays in its thread and a public comment cannot degrade to a DM", async () => {
  const chat = { type: "EXTERNAL_ID", value: "chat" };
  const participants = {
    sender: { type: "EXTERNAL_ID", value: "author" },
    recipients: [chat],
  };
  const group = fixture({
    reply: "original",
    route: {
      channelType: "GROUP",
      ...participants,
      threadExternalId: "thread",
      providerConnectionId: "bot",
    },
    caps: { groups: true, threads: true },
  });
  await group.drain();
  assert.deepEqual(group.sent[0].recipients, [chat]);
  assert.equal(group.sent[0].threadExternalId, "thread");
  assert.equal(group.sent[0].replyToExternalId, "original");
  assert.equal(group.state(), "SENT");
  for (const [messageType, commentId] of [
    ["COMMENT", "comment"],
    ["COMMENT", null],
    ["TEXT", "comment"],
  ]) {
    const comment = fixture({
      route: {
        channelType: "SOCIAL",
        messageType,
        commentId,
        ...participants,
      },
      caps: { publicComments: true, publicCommentReplies: true },
    });
    await comment.drain();
    assert.equal(comment.sent.length, 0);
    assert.equal(comment.events.includes("factory"), false);
  }
});

test("the service window is checked after setup and suppression waits", async () => {
  for (const expired of [true, false]) {
    let open = true;
    const f = fixture({
      caps: { customerServiceWindowSeconds: 60 },
      allowed() {
        open = !expired;
        return true;
      },
      inWindow: () => open,
    });
    await f.drain();
    assert.deepEqual(f.events.slice(3, 6), ["factory", "guard", "window"]);
    assert.equal(f.sent.length, expired ? 0 : 1);
    assert.equal(f.state(), expired ? "FAILED_TERMINAL" : "SENT");
  }
});

test("without the factory legacy workers do no canonical work", async () => {
  assert.equal(await new OutboxRepository({}).drainCanonical(tenantId), 0);
});
