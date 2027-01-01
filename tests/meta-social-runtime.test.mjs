import { equal, deepEqual, rejects, fail, ok, match } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { providerCapabilities } from "../services/connector-worker/dist/packages/core/src/messaging-providers.js";
import {
  createMetaSocialDispatchFactory,
  processMetaSocialWebhook,
} from "../services/connector-worker/dist/services/connector-worker/src/meta-social-runtime.js";
import { peer, signedWebhook, when } from "./meta-social-receipt-fixture.mjs";
import { delivery, inbound } from "./support/meta-social-runtime.mjs";

function fixture(provider = "instagram", signal = AbortSignal.any([])) {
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
  const scope = { ...binding, signal, authorizeSend: fail };
  const route = { ...scope, routeId: randomUUID(), routeVersion: "1" };
  const batches = [],
    receipts = [],
    fields = [];
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, args) {
      if (sql.includes("FROM meta_social_grants")) return { rows: [grant] };
      if (/AS admitted|JOIN messaging_webhook_routes/u.test(sql))
        return { rows: [{ admitted: true, channel_type_id: "channel" }] };
      if (sql.includes("INSERT INTO messaging_receipts")) {
        receipts.push(JSON.parse(args[0]));
        return { rowCount: 1 };
      }
      match(sql, /pg_advisory_xact_lock/u);
      return { rows: [] };
    },
  };
  const verify = {
    now: () => when + 1000,
    async resolveWebhookSecret(active, field, cancel) {
      equal(cancel, signal);
      equal(active.appId, grant.appId);
      equal(active.tenantId, tenantId);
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
        equal(tx, client);
        equal(context.routeId, route.routeId);
        equal(context.connectionId, connectionId);
        equal(context.accountId, accountId);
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
  await rejects(f.hook([inbound, receipt], "foreign"), {
    code: "META_SIGNATURE",
  });
  deepEqual([f.batches, f.receipts], [[], []]);
  await f.hook([inbound, receipt, notice]);
  deepEqual(
    f.receipts[0].map(({ id, status }) => [id, status]),
    [
      ["m.sent", "DELIVERED"],
      [null, "DELIVERED"],
    ],
  );
  equal(f.batches.length, 1);
  const [message, deleted] = f.batches[0];
  equal(f.batches[0].length, 2);
  equal(message.message.text, inbound.message.text);
  equal(deleted.eventType, "MESSAGE_DELETED");
  await f.hook([{ read: { watermark: when } }]);
  equal(f.batches.length, 1);
  equal(f.receipts[1][0].status, "READ");
  deepEqual(f.fields, ["appSecret", "appSecret", "appSecret"]);
});

test("dispatch refuses unbound jobs, mismatched projections, public intent and a borrowed transaction before token access", async () => {
  const f = fixture();
  const { job, route, outbound } = await f.dispatch();
  const { client, scope } = f;
  let transactions = 0;
  const factory = createMetaSocialDispatchFactory({
    ...f.verify,
    secrets: { resolve: fail },
    fetchImpl: fail,
    async withTenant(id, work) {
      equal(id, scope.tenantId);
      transactions++;
      return work(client);
    },
  });
  const denied = { code: "META_CONFIG" };
  await rejects(factory(scope), denied);
  const invalidJobs = [{ attempts: 0 }, { lease: null }, { intent: "DM" }];
  for (const invalid of invalidJobs) {
    const bad = { ...job, ...invalid };
    await rejects(factory(scope, { client, route, job: bad }), denied);
  }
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
    await rejects(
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
    await rejects(send(mismatch), { code: "META_POLICY" });
  equal(transactions, 0);
  await rejects(send({}), { code: "META_POLICY" });
  equal(transactions, 1);
  deepEqual(f.fields, ["appSecret"]);
});

for (const failure of ["disconnect", "421"])
  test(`grant access is scoped to send and Graph ${failure} fences replay`, async () => {
    const controller = new AbortController();
    const f = fixture("instagram", controller.signal);
    const { job, route, outbound } = await f.dispatch();
    const calls = [];
    let reserved = false;
    const factory = createMetaSocialDispatchFactory({
      ...f.verify,
      async withTenant(id, work) {
        equal(id, route.tenantId);
        const result = await work({
          getTransactionStatus: () => "T",
          async query(sql) {
            if (sql.startsWith("INSERT")) return { rowCount: reserved ? 0 : 1 };
            match(sql, /^SELECT graph_id/u);
            return { rows: [{ graph_id: null }] };
          },
        });
        reserved = true;
        return result;
      },
      secrets: {
        async resolve(_ref, _owner, { signal }) {
          equal(signal, f.scope.signal);
          ok(reserved);
          return { accessToken: "synthetic-access-token" };
        },
      },
      async fetchImpl(url, init) {
        calls.push([url, JSON.parse(init.body)]);
        if (failure === "421") return new Response(null, { status: 421 });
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
          ok(active);
          return f.client.query(...args);
        },
      });
      const registry = await factory(f.scope, { client, job, route });
      const adapter = registry.getCanonical("instagram");
      deepEqual(adapter.capabilities, providerCapabilities.instagram);
      const send = () => adapter.sendCanonicalMessage(outbound);
      await rejects(send(), { code: "META_CREDENTIAL" });
      deepEqual(queries, []);
      active = true;
      await rejects(send(), {
        code: "META_UNKNOWN_OUTCOME",
        outcomeKnown: false,
        retryable: false,
      });
      active = false;
      await rejects(send(), { code: "META_CREDENTIAL" });
      if (n === 1) {
        controller.abort();
        await rejects(send(), { code: "META_CANCELLED" });
      }
      deepEqual(queries, [true]);
    }
    const url = `https://graph.instagram.com/v24.0/${route.providerConnectionId}/messages`;
    const body = {
      recipient: { id: peer },
      message: { text: outbound.text },
      reply_to: { mid: route.sourceId },
    };
    deepEqual(calls, [[url, body]]);
  });
