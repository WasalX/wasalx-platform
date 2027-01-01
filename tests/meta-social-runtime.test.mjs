import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { providerCapabilities } from "../services/connector-worker/dist/packages/core/src/messaging-providers.js";
import {
  createMetaSocialDispatchFactory,
  processMetaSocialWebhook,
} from "../services/connector-worker/dist/services/connector-worker/src/meta-social-runtime.js";
import { peer, signedWebhook, when } from "./meta-social-receipt-fixture.mjs";
import { delivery, inbound } from "./support/meta-social-runtime.mjs";

function fixture(provider = "instagram") {
  const tenantId = randomUUID(),
    connectionId = randomUUID();
  const accountId = "11000000001";
  const secretReference = `secret://${tenantId}/connections/${connectionId}/meta/rotations/${"a".repeat(64)}`;
  const ig = provider === "instagram";
  const configuration = {
    tenantId,
    connectionId,
    accountId,
    authMode: ig ? "INSTAGRAM_LOGIN" : "PAGE_OAUTH",
    graphVersion: "v24.0",
    secretRef: secretReference,
  };
  const binding = {
    tenantId,
    connectionId,
    provider,
    channelType: provider.toUpperCase(),
    connectionVersion: "3",
    revisionId: randomUUID(),
    secretReference,
    configuration,
    providerConnectionId: accountId,
  };
  const grant = {
    provider,
    accountId,
    appId: "12000000001",
    pageId: ig ? null : accountId,
    authMode: configuration.authMode,
    graphVersion: configuration.graphVersion,
    secretReference,
    expiresAt: ig ? 4070908800 : null,
    configuration,
    channel: binding.channelType,
    capabilities: providerCapabilities[provider],
  };
  const signal = new AbortController().signal;
  const scope = { ...binding, signal, authorizeSend: assert.fail };
  const route = { ...scope, routeId: randomUUID(), routeVersion: "1" };
  const batches = [];
  const receipts = [];
  const fields = [];
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, args) {
      if (sql.includes("FROM meta_social_grants")) return { rows: [grant] };
      if (sql.includes("AS admitted")) return { rows: [{ admitted: true }] };
      if (sql.includes("JOIN messaging_webhook_routes")) {
        return { rows: [{ channel_type_id: "channel" }] };
      }
      if (sql.includes("INSERT INTO messaging_receipts")) {
        receipts.push(JSON.parse(args[0]));
        return { rowCount: 1 };
      }
      assert.match(sql, /pg_advisory_xact_lock/u);
      return { rows: [] };
    },
  };
  const verify = {
    now: () => when + 1000,
    async resolveWebhookSecret(active, field, cancel) {
      assert.equal(cancel, signal);
      assert.equal(active.appId, grant.appId);
      assert.equal(active.tenantId, tenantId);
      fields.push(field);
      return "synthetic";
    },
  };
  const hook = (rows, key) =>
    processMetaSocialWebhook(
      client,
      route,
      ...signedWebhook({ provider, accountId }, rows, key),
      verify,
      async (tx, context, events) => {
        assert.equal(tx, client);
        assert.equal(context.routeId, route.routeId);
        assert.equal(context.connectionId, connectionId);
        assert.equal(context.accountId, accountId);
        batches.push(events);
      },
    );
  const dispatch = async () => {
    await hook([inbound]);
    return delivery(binding, batches[0][0].message);
  };
  return { hook, dispatch, verify, scope, client, batches, fields, receipts };
}

test("a signed Messenger batch reconciles only receipts and preserves Arabic and notice siblings in order", async () => {
  const f = fixture("messenger");
  const receipt = { delivery: { mids: ["m.sent"], watermark: when } };
  const notice = { message: { mid: "m.old", is_deleted: true } };
  await assert.rejects(f.hook([inbound, receipt], "foreign"), {
    code: "META_SIGNATURE",
  });
  assert.deepEqual([f.batches, f.receipts], [[], []]);
  await f.hook([inbound, receipt, notice]);
  assert.deepEqual(
    f.receipts[0].map(({ id, status }) => [id, status]),
    [
      ["m.sent", "DELIVERED"],
      [null, "DELIVERED"],
    ],
  );
  assert.equal(f.batches.length, 1);
  const [message, deleted] = f.batches[0];
  assert.equal(f.batches[0].length, 2);
  assert.equal(message.message.text, inbound.message.text);
  assert.equal(deleted.eventType, "MESSAGE_DELETED");
  await f.hook([{ read: { watermark: when } }]);
  assert.equal(f.batches.length, 1);
  assert.equal(f.receipts[1][0].status, "READ");
  assert.deepEqual(f.fields, ["appSecret", "appSecret", "appSecret"]);
});

test("dispatch refuses unbound jobs, mismatched projections, public intent and a borrowed transaction before token access", async () => {
  const f = fixture();
  const { job, route, outbound } = await f.dispatch();
  const { client, scope } = f;
  let transactions = 0;
  const factory = createMetaSocialDispatchFactory({
    ...f.verify,
    secrets: { resolve: assert.fail },
    fetchImpl: assert.fail,
    async withTenant(id, work) {
      assert.equal(id, scope.tenantId);
      transactions++;
      return work(client);
    },
  });
  const denied = { code: "META_CONFIG" };
  await assert.rejects(factory(scope), denied);
  await assert.rejects(
    factory(scope, { client, route, job: { ...job, attempts: 0 } }),
    denied,
  );
  for (const mismatch of [
    { messageId: randomUUID() },
    { sourceRecordId: undefined },
    { tenantId: randomUUID() },
    { connectionId: randomUUID() },
    { revisionId: randomUUID() },
    { connectionVersion: "4" },
    { provider: "messenger" },
    { providerConnectionId: "22000000002" },
    { channelType: "MESSENGER" },
    { configuration: {} },
    { secretReference: "secret://other" },
    { direction: "OUTBOUND" },
    { messageType: "COMMENT" },
    { commentId: "123" },
    { threadExternalId: "123" },
    { replyIntent: "PRIVATE_REPLY" },
    { humanAgentApproved: true },
    { sourceId: "" },
    { sourceTime: "yesterday" },
  ])
    await assert.rejects(
      factory(scope, { client, job, route: { ...route, ...mismatch } }),
      denied,
    );
  const registry = await factory(scope, { client, job, route });
  const adapter = registry.getCanonical("instagram");
  const send = (fields) =>
    adapter.sendCanonicalMessage({ ...outbound, ...fields });
  for (const mismatch of [
    { id: randomUUID() },
    { replyToExternalId: "other" },
    { threadExternalId: "123" },
    { conversationId: "other" },
    { recipients: [{ type: "EXTERNAL_ID", value: "789" }] },
  ])
    await assert.rejects(send(mismatch), { code: "META_POLICY" });
  assert.equal(transactions, 0);
  await assert.rejects(send({}), { code: "META_POLICY" });
  assert.equal(transactions, 1);
  assert.deepEqual(f.fields, ["appSecret"]);
});

test("only a live send can load a fresh grant, and a lost Graph response fences replay", async () => {
  const f = fixture();
  const { job, route, outbound } = await f.dispatch();
  const calls = [];
  let reserved = false;
  const factory = createMetaSocialDispatchFactory({
    ...f.verify,
    async withTenant(id, work) {
      assert.equal(id, route.tenantId);
      const result = await work({
        getTransactionStatus: () => "T",
        async query(sql) {
          if (sql.startsWith("INSERT")) return { rowCount: reserved ? 0 : 1 };
          assert.match(sql, /^SELECT graph_id/u);
          return { rows: [{ graph_id: null }] };
        },
      });
      reserved = true;
      return result;
    },
    secrets: {
      async resolve(_ref, _owner, { signal }) {
        assert.equal(signal, f.scope.signal);
        assert.ok(reserved);
        return { accessToken: "synthetic-access-token" };
      },
    },
    async fetchImpl(url, init) {
      calls.push([url, JSON.parse(init.body)]);
      throw new Error("disconnected");
    },
  });
  for (let n = 0; n < 2; n++) {
    // Track 1 exposes transaction access only inside the canonical send.
    let active = false;
    const queries = [];
    const client = Object.freeze({
      getTransactionStatus: () => (active ? "T" : null),
      query: (...args) => {
        queries.push(active);
        assert.ok(active);
        return f.client.query(...args);
      },
    });
    const registry = await factory(f.scope, { client, job, route });
    const adapter = registry.getCanonical("instagram");
    assert.deepEqual(adapter.capabilities, providerCapabilities.instagram);
    const send = () => adapter.sendCanonicalMessage(outbound);
    await assert.rejects(send(), { code: "META_CREDENTIAL" });
    assert.deepEqual(queries, []);
    active = true;
    await assert.rejects(send(), {
      code: "META_UNKNOWN_OUTCOME",
      outcomeKnown: false,
    });
    active = false;
    await assert.rejects(send(), { code: "META_CREDENTIAL" });
    assert.deepEqual(queries, [true]);
  }
  assert.deepEqual(calls, [
    [
      `https://graph.instagram.com/v24.0/${route.providerConnectionId}/messages`,
      {
        recipient: { id: peer },
        message: { text: outbound.text },
        reply_to: { mid: route.sourceId },
      },
    ],
  ]);
});
