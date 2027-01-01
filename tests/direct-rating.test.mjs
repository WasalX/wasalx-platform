import assert from "node:assert/strict";
import test from "node:test";
import {
  parseRating,
  ratingExpiry,
} from "../packages/core/dist/direct-rating.js";
import { directHumanDeliveryAllowed } from "../packages/core/dist/direct-delivery-guards.js";
import { ZammadInternalController } from "../services/control-api/dist/zammad-internal.controller.js";
import { OutboxRepository } from "../services/connector-worker/dist/services/connector-worker/src/repository.js";
import { DeliveryProcessor } from "../services/connector-worker/dist/services/connector-worker/src/processor.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const instanceId = "20000000-0000-4000-8000-000000000002";
const connectionId = "30000000-0000-4000-8000-000000000003";
const conversationId = "40000000-0000-4000-8000-000000000004";
const chatId = "12025550102@c.us",
  ticketId = "42";
const target = {
  tenantId,
  instanceId,
  connectionId,
  conversationId,
  ticketId,
  chatId,
};
const closed_at = "2027-01-02T11:30:00.123456Z",
  expires_at = "2027-01-02T12:00:00.000Z";
const deadline = Date.parse(expires_at);
const preview = { version: 1, closed_at },
  rating = { ...preview, expires_at };
const content = { type: "rating", instanceId, rating };
const body = {
  tenant_id: tenantId,
  connection_id: connectionId,
  group_id: chatId,
  ticket_id: ticketId,
  article_id: "99",
  body: "How did we do?",
  agent: { id: "7" },
  idempotency_key: "rating-99",
  has_attachments: false,
};
const clock = (t) =>
  t.mock.timers.enable({ apis: ["Date"], now: deadline - 1 });

test("only v1 close keys and exact preview deadlines are accepted", () => {
  assert.deepEqual(parseRating(preview, true), preview);
  assert.deepEqual(parseRating(rating), rating);
  for (const value of [
    null,
    [],
    {},
    preview,
    { ...rating, version: 2 },
    { ...rating, expires_at: null },
    { ...rating, extra: true },
    { ...rating, closed_at: "2027-02-30T00:00:00Z" },
    { ...rating, closed_at: "2027-01-02T11:30:00+00:00" },
    { ...rating, closed_at: "2027-01-02T11:30:00.1234567Z" },
  ])
    assert.equal(parseRating(value), null);
  assert.equal(parseRating(rating, true), null);
});

function fixture() {
  const state = {
    expires: expires_at,
    direct: true,
    reads: 0,
    deliveries: [],
    wake: 0,
  };
  const query = async (sql, values) => {
    if (sql.includes("latest_rating_inbound")) {
      state.reads++;
      assert.deepEqual(values, [
        tenantId,
        connectionId,
        ticketId,
        conversationId,
        chatId,
        instanceId,
        closed_at,
      ]);
      return {
        rows: state.expires ? [{ expires_at: new Date(state.expires) }] : [],
      };
    }
    if (sql.includes("SELECT c.id AS connection_id"))
      return {
        rows: [
          {
            connection_id: connectionId,
            provider: "WAHA",
            bot_conversation_id: state.direct ? conversationId : null,
            external_chat_id: chatId,
            binding_id: null,
            agent_prefix: null,
            agent_identity_placement: "OFF",
            media_enabled: true,
          },
        ],
      };
    if (sql.includes("version.definition->'keepOpenPolicy'"))
      return { rows: [{ enabled: false }] };
    if (
      sql.includes("FROM delivery_outbox delivery LEFT JOIN delivery_media")
    ) {
      const match = state.deliveries.find((row) => row.key === values[1]);
      return {
        rows: match
          ? [{ id: match.id, state: match.state, request_sha256: match.digest }]
          : [],
      };
    }
    if (sql.includes("SELECT 1 FROM delivery_outbox"))
      return { rowCount: state.deliveries.length, rows: [] };
    if (sql.includes("pg_advisory_xact_lock"))
      return { rowCount: 1, rows: [{}] };
    if (sql.includes("SELECT execution.id FROM ticket_event_executions"))
      return { rows: [] };
    if (sql.includes("INSERT INTO delivery_outbox")) {
      const row = { id: "delivery", state: "QUEUED" };
      state.deliveries.push({
        ...row,
        key: values[11],
        digest: values[12],
        content: values[25],
      });
      return { rows: [row] };
    }
    throw new Error("Unexpected query " + sql);
  };
  const database = {
    rows: async () => [{ id: instanceId }],
    withTenant: async (scope, fn) => {
      assert.equal(scope, tenantId);
      return fn({ query });
    },
  };
  const api = new ZammadInternalController(
    database,
    { verify: async () => ({ tenantId, instanceId, userId: "7" }) },
    { wake: async () => state.wake++ },
  );
  return { state, api, query };
}

test("preview returns only an open verified window and rejects invalid or non-direct requests", async (t) => {
  clock(t);
  const { api, state } = fixture();
  const ordinary = await api.replyPreview("signed", body);
  assert.equal("rating" in ordinary, false);
  assert.equal(state.reads, 0);
  const request = () =>
    api.replyPreview("signed", { ...body, rating: preview });
  assert.deepEqual(await request(), {
    ...ordinary,
    rating: { version: 1, expires_at },
  });
  t.mock.timers.tick(1);
  assert.deepEqual((await request()).rating, { version: 1, expires_at: null });
  state.expires = null;
  assert.equal((await request()).rating.expires_at, null);
  await assert.rejects(
    api.replyPreview("signed", { ...body, rating }),
    /Invalid rating/,
  );
  await assert.rejects(
    api.replyPreview("signed", {
      ...body,
      rating: preview,
      has_attachments: true,
    }),
    /Invalid rating/,
  );
  await assert.rejects(
    api.outbound("signed", { ...body, rating: null }),
    /Invalid rating/,
  );
  await assert.rejects(
    api.outbound("signed", { ...body, rating, tenant_id: instanceId }),
    /Tenant mismatch/,
  );
  state.direct = false;
  await assert.rejects(request(), /direct conversation/);
  await assert.rejects(
    api.outbound("signed", { ...body, rating }),
    /direct conversation/,
  );
  assert.equal(state.deliveries.length, 0);
});

test("the queue persists the original proof, and an exact replay after expiry returns its receipt only", async (t) => {
  clock(t);
  const { api, state } = fixture();
  const submit = (changes) =>
    api.outbound("signed", { ...body, rating, ...changes });
  await assert.rejects(
    submit({
      rating: { ...rating, expires_at: new Date(deadline + 1).toISOString() },
    }),
    /window/,
  );
  const receipt = await submit();
  assert.deepEqual(receipt, { id: "delivery", state: "QUEUED" });
  assert.deepEqual(state.deliveries[0].content, content);
  await assert.rejects(
    submit({ idempotency_key: "different" }),
    /already exists/,
  );
  const reads = state.reads;
  t.mock.timers.tick(1);
  state.expires = null;
  assert.deepEqual(await submit(), receipt);
  await assert.rejects(submit({ rating: undefined }), /Idempotency key/);
  await assert.rejects(
    submit({
      rating: { ...rating, expires_at: new Date(deadline + 1).toISOString() },
    }),
    /Idempotency key/,
  );
  assert.equal(state.reads, reads);
  assert.equal(state.deliveries.length, 1);
});

test("only reserved outbound ratings accept an explicit invalidation", async (t) => {
  clock(t);
  const { api, state } = fixture();
  const invalid = {
    ...body,
    rating,
    native_reply_intent_id: conversationId,
    rating_invalidated: true,
  };
  for (const change of [
    { rating: undefined },
    { rating: preview },
    { native_reply_intent_id: undefined },
    { native_reply_intent_id: [conversationId] },
    ...[false, null, 1, "true"].map((rating_invalidated) => ({
      rating_invalidated,
    })),
  ])
    await assert.rejects(
      api.outbound("signed", { ...invalid, ...change }),
      /Invalid rating/,
    );
  await assert.rejects(
    api.replyPreview("signed", { ...invalid, rating: preview }),
    /Invalid rating/,
  );
  await assert.rejects(
    api.nativeReplyIntent("signed", invalid),
    /Invalid rating/,
  );
  assert.equal(state.deliveries.length, 0);
  assert.equal(state.wake, 0);
});

test("stale or unknown proof cannot enqueue and cannot narrow ordinary WAHA replies", async (t) => {
  clock(t);
  const { api, state } = fixture();
  t.mock.timers.tick(1);
  await assert.rejects(api.outbound("signed", { ...body, rating }), /window/);
  state.expires = null;
  await assert.rejects(api.outbound("signed", { ...body, rating }), /window/);
  assert.equal(state.wake, 0);
  assert.equal(state.deliveries.length, 0);
  assert.equal((await api.outbound("signed", body)).state, "QUEUED");
  assert.equal(state.deliveries[0].content, null);
});

test("shared retry guard rejects changed evidence in either direction, damaged content and the exact deadline", async (t) => {
  clock(t);
  const { query, state } = fixture();
  const row = {
    state: "HUMAN",
    policy: {},
    delivery_epoch: 2,
    epoch: 2,
    bot_content: content,
    connection_id: connectionId,
    external_chat_id: chatId,
    zammad_ticket_id: ticketId,
  };
  const client = {
    query: (sql, values) =>
      sql.includes("AS delivery_epoch") ? { rows: [row] } : query(sql, values),
  };
  const allowed = () =>
    directHumanDeliveryAllowed(client, {
      tenantId,
      conversationId,
      deliveryId: "delivery",
    });
  assert.equal(await allowed(), true);
  for (const expires of [deadline + 5000, deadline - 5000, null]) {
    state.expires = expires;
    assert.equal(await allowed(), false);
  }
  state.expires = expires_at;
  row.bot_content = { ...content, rating: { version: 2 } };
  assert.equal(await allowed(), false);
  row.bot_content = content;
  t.mock.timers.tick(1);
  assert.equal(await allowed(), false);
  assert.equal(await ratingExpiry(client, target, closed_at), null);
  row.bot_content = null;
  assert.equal(await allowed(), true);
});

for (const provider of ["meta", "waha"])
  test(
    provider + " checks after asynchronous preflights on every send attempt",
    async (t) => {
      clock(t);
      const job = {
        id: "delivery",
        tenantId,
        connectionId,
        botConversationId: conversationId,
        directOrigin: "HUMAN",
        recipientType: "DIRECT",
        groupId: provider === "meta" ? "12025550102" : chatId,
        ticketId,
        articleId: "99",
        text: body.body,
        contentType: "text/plain",
        idempotencyKey: body.idempotency_key,
        attempts: 2,
        provider,
        sessionId: "123456789",
        connectionSecretReference: "secret://fixture",
        providerBaseUrl: "https://transport.invalid",
        wahaWorkerId: "worker",
        wahaAssignmentFencingToken: 1,
        ratingExpiresAt: expires_at,
        metaDirectRecipientSnapshot: {
          schemaVersion: 1,
          claim: "LEGACY_PHONE_CONTEXT",
          recipient: { kind: "PHONE", value: "12025550102" },
          asset: {
            providerSessionId: instanceId,
            phoneNumberId: "123456789",
            wabaId: "987654321",
          },
        },
        metaCredentialContext: {
          providerSessionId: instanceId,
          phoneNumberId: "123456789",
          wabaId: "987654321",
          proof: null,
        },
      };
      const calls = [];
      let allowed = true,
        delay = false;
      const repository = {
        claimBotActions: async () => [],
        claimStatuses: async () => [],
        claimDeliveries: async () => [job],
        beginSend: async () => true,
        assertMetaDeliveryContextCurrent: async () => {},
        metaInheritedTemplateContext: async () => null,
        admitMetaMessageRequest: async () => calls.push("meta"),
        ratingDispatchAllowed: async () => {
          calls.push("verify");
          if (delay) t.mock.timers.tick(1);
          return allowed;
        },
        complete: async () => calls.push("complete"),
        outcomeUnknown: async () => assert.fail("request was never attempted"),
        fail: async (_job, _lease, retryable, _detail, _at, manual, code) =>
          calls.push([retryable, manual, code]),
      };
      t.mock.method(globalThis, "fetch", async (_url, init) => {
        calls.push("send");
        assert.doesNotMatch(init.body, /rating|expires_at|closed_at/);
        return Response.json(
          provider === "meta"
            ? { messages: [{ id: "wamid.synthetic" }] }
            : { id: "synthetic" },
        );
      });
      const processor = new DeliveryProcessor(
        repository,
        {
          resolve: async () => ({
            apiKey: "fixture",
            accessToken: "synthetic-meta-token-for-test",
          }),
        },
        { metaGraphVersion: "v24.0" },
      );
      const steps = provider === "meta" ? ["meta", "verify"] : ["verify"];
      await processor.drainTenant(tenantId);
      assert.deepEqual(calls.splice(0), [...steps, "send", "complete"]);
      allowed = false;
      await processor.drainTenant(tenantId);
      assert.deepEqual(calls.splice(0), [
        ...steps,
        [false, false, "RATING_NOT_ATTEMPTED"],
      ]);
      allowed = true;
      delay = true;
      await processor.drainTenant(tenantId);
      assert.deepEqual(calls, [
        ...steps,
        [false, false, "RATING_NOT_ATTEMPTED"],
      ]);
    },
  );

test("claim retains the deadline and refuses a retry scheduled on its boundary", async (t) => {
  clock(t);
  const writes = [];
  const claimed = {
    tenant_id: tenantId,
    id: "delivery",
    connection_id: connectionId,
    bot_conversation_id: conversationId,
    zammad_ticket_id: ticketId,
    zammad_article_id: "99",
    direct_origin: "HUMAN",
    external_group_id: chatId,
    provider: "WAHA",
    created_at: closed_at,
    mentions: [],
    attempts: 1,
    bot_content: content,
  };
  const client = {
    release() {},
    query: async (sql, values) => {
      if (sql.includes("FROM retention_policies WHERE"))
        return { rows: [{ media_days: 30 }] };
      if (sql.includes("app.claim_delivery_jobs"))
        return {
          rows: [
            claimed,
            { ...claimed, id: "damaged", bot_content: { type: "rating" } },
            { ...claimed, id: "ordinary", bot_content: null },
          ],
        };
      if (sql.startsWith("UPDATE delivery_outbox SET state=$1"))
        writes.push([values[0], values[6]]);
      return { rowCount: 1, rows: [] };
    },
  };
  const repository = new OutboxRepository({ connect: async () => client });
  const [job, damaged, ordinary] = await repository.claimDeliveries(
    tenantId,
    "lease",
  );
  assert.equal(job.ratingExpiresAt, expires_at);
  assert.equal(damaged.ratingExpiresAt, "");
  assert.equal(ordinary.ratingExpiresAt, undefined);
  assert.equal(await repository.ratingDispatchAllowed(damaged, "lease"), false);
  await repository.fail(job, "lease", true, "retry", expires_at, true);
  await repository.fail(ordinary, "lease", true, "retry", expires_at, true);
  assert.deepEqual(writes, [
    ["FAILED_TERMINAL", false],
    ["FAILED_RETRYABLE", true],
  ]);
});
