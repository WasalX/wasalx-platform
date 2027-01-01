import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { scopedId } from "../services/connector-worker/dist/packages/connectors/src/web-chat/session.js";
import * as handoff from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import * as mock from "./support/canonical-zammad.mjs";

function fixture() {
  const work = mock.newWork();
  const row = {
    channel_type_id: randomUUID(),
    channel_key: "CHAT",
    provider_key: "synthetic",
    instance_id: randomUUID(),
    digest: "a".repeat(64),
    external_message_id: "msg-A",
    external_conversation_id: "conversation-A",
    text_content: "synthetic text",
    base_url: "https://zammad.example.invalid",
    service_secret_reference: `secret://tenants/${work.tenantId}/zammad/service`,
    destination: { groupId: "8" },
    capability_snapshot: mock.directText,
    recipient_addresses: [{ type: "EXTERNAL_ID", value: "business" }],
  };
  const server = mock.syntheticZammad(work.tenantId);
  let intent, binding, digest;
  const session = {
    id: randomUUID(),
    visitor: "verified:" + "1".repeat(64),
    expires: "2030-01-01T00:00:00Z",
    live: true,
    locks: 0,
    expired: false,
  };
  const client = {
    getTransactionStatus: () => "T",
    release() {},
    async query(sql, params) {
      if (sql.startsWith("SELECT FROM (SELECT p.tenant_id"))
        return { rowCount: 0 };
      if (sql.includes(" AS acquired")) return { rows: [{ acquired: true }] };
      if (sql.includes("lock_handoff_catalog")) return { rows: [row] };
      if (sql.includes("lock_web_chat_handoff")) {
        assert.deepEqual(params, [work.messageId, session.id, row.expires]);
        session.locks++;
        return { rows: session.live ? [session] : [] };
      }
      if (sql.includes("clock_timestamp()<$1")) {
        assert.deepEqual(params, [session.expires]);
        return { rowCount: session.expired ? 0 : 1 };
      }
      if (sql.includes("INSERT INTO messaging_handoff_intents")) {
        digest = params[3];
        intent = {};
        return { rowCount: 1 };
      }
      if (sql.includes("SELECT attempt_id"))
        return { rows: digest === params[3] ? [intent] : [] };
      if (sql.includes("FROM messaging_ticket_handoffs"))
        return { rows: binding ? [binding] : [] };
      if (sql.includes("SET attempt_id")) {
        const [, , attempt_id, customer_id, ticket_id] = params;
        Object.assign(intent, { attempt_id, customer_id, ticket_id });
      }
      if (sql.includes("INSERT INTO messaging_ticket_handoffs")) {
        binding = {
          customer_id: intent.customer_id,
          id: randomUUID(),
          zammad_ticket_id: params[5],
          valid: true,
          previous: row.external_message_id,
        };
        return { rows: [binding] };
      }
      if (sql.includes("SET handoff_id")) {
        const [, , handoff_id, article_id, ticket_id] = params;
        Object.assign(intent, { handoff_id, article_id, ticket_id });
      }
      return { rowCount: 1 };
    },
  };
  const pool = { connect: async () => client };
  return {
    server,
    session,
    work,
    row,
    enqueue: () => handoff.enqueueCanonicalZammadHandoff(client, work),
    send: () => handoff.handoffCanonicalMessage({ ...server, pool }, work),
  };
}

test("a lost create response and stale search cannot repeat the POST or bind an unproven ticket", async () => {
  const { server, work, enqueue, send } = fixture();
  await assert.rejects(send(), /unavailable/);
  assert.equal(await enqueue(), true);
  server.lose = "tickets";
  await assert.rejects(send(), /network/);
  server.hidden = true;
  await assert.rejects(send(), /awaits confirmation/);
  server.hidden = false;
  const ticket = server.tickets[0];
  const expected = {
    wasalx_connection_id: work.connectionId,
    wasalx_channel: "CHAT",
    wasalx_group_id: "conversation-A",
    wasalx_conversation_id: "conversation-A",
    wasalx_message_id: "msg-A",
    group_id: 8,
    customer_id: 22,
    state: "open",
  };
  server.tickets.push({ ...ticket, id: 48 });
  await assert.rejects(send(), /ambiguous/);
  server.tickets.pop();
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(ticket[key], value);
    ticket[key] = "wrong";
    await assert.rejects(send(), /unavailable/);
    ticket[key] = value;
  }
  const article = server.articles[0];
  assert.equal(article.sender, "Customer");
  assert.equal(article.content_type, "text/plain");
  assert.equal(article.body, "synthetic text");
  assert.equal(article.type, "wasalx group message");
  server.articles.push({ ...article, id: 99 });
  await assert.rejects(send(), /ambiguous/);
  server.articles.pop();
  for (const change of [
    { sender: "Agent" },
    { origin_by_id: 99 },
    { type: "note" },
    {
      preferences: { ...article.preferences, wasalx_handoff_key: randomUUID() },
    },
  ]) {
    server.articles[0] = { ...article, ...change };
    await assert.rejects(send(), /ambiguous/);
  }
  server.articles[0] = article;

  assert.deepEqual(await send(), { ticketId: "47", articleId: "61" });
  assert.deepEqual(await send(), { ticketId: "47", articleId: "61" });
  assert.deepEqual(server.writes, ["users", "tickets"]);
});

test("append recovery advances the reply anchor without posting the article again", async () => {
  const { server, work, row, enqueue, send } = fixture();
  await enqueue();
  await send();
  work.messageId = randomUUID();
  row.external_message_id = "msg-B";
  await enqueue();
  server.lose = "ticket_articles";
  await assert.rejects(send(), /network/);
  server.hidden = true;
  await assert.rejects(send(), /awaits confirmation/);
  server.hidden = false;
  assert.deepEqual(await send(), { ticketId: "47", articleId: "62" });
  assert.equal(server.tickets[0].wasalx_message_id, "msg-B");
  assert.equal(
    server.articles[1].preferences.wasalx_external_message_id,
    "msg-B",
  );
  assert.deepEqual(server.writes, mock.expectedWrites);
});

test("unsupported scope, untrusted route overrides, stale revisions and wrong secret owner fail closed", async () => {
  const { server, row, work, enqueue, send } = fixture();
  for (const override of [
    { publicComments: true },
    { threads: true },
    { groups: true },
    { direct: false },
    { text: false },
    { privateReplyFromCommentWindowSeconds: 60 },
  ]) {
    row.capability_snapshot = { ...mock.directText, ...override };
    assert.equal(await enqueue(), false);
  }
  row.capability_snapshot = mock.directText;
  for (const destination of [
    null,
    {},
    { groupId: "Support" },
    { groupId: "8", url: "https://other.invalid" },
  ]) {
    row.destination = destination;
    assert.equal(await enqueue(), false);
  }
  row.destination = { groupId: "8" };
  await enqueue();
  work.groupId = "9";
  await assert.rejects(send(), /unavailable/);
  delete work.groupId;
  row.digest = "b".repeat(64);
  await assert.rejects(send(), /unavailable/);
  row.digest = "a".repeat(64);
  row.service_secret_reference = `secret://tenants/${work.tenantId}/zammad/privacy`;
  await assert.rejects(send(), /unavailable/);
  assert.deepEqual(server.writes, []);
});

test("an unbound search hit or malformed search response never authorizes a create", async () => {
  const { server, enqueue, send } = fixture();
  await enqueue();
  server.fetchImpl = async (url) => {
    const query = url.searchParams.get("query");
    assert.match(query, /^wasalx_correlation_key:/u);
    return Response.json([
      { id: 47, state: "open", wasalx_correlation_key: query.split(":")[1] },
    ]);
  };
  await assert.rejects(send(), /unavailable/);
  server.fetchImpl = async () => Response.json({});
  await assert.rejects(send(), /Invalid Zammad ticket search response/);
  assert.deepEqual(server.writes, []);
});

test("web chat requires a locked visitor session on admission, dispatch and replay", async () => {
  const { row, work, session, server, enqueue, send } = fixture();
  Object.assign(row, {
    channel_key: "WEB_CHAT",
    provider_key: "web-chat",
    external_conversation_id: scopedId(work, "conversation", session.visitor),
    external_message_id: scopedId(work, "message", session.visitor, "one"),
    recipient_addresses: [{ type: "EXTERNAL_ID", value: work.connectionId }],
    expires: null,
  });
  for (const marker of [null, "invalid"]) {
    row.web_chat_session_id = marker;
    assert.equal(await enqueue(), false);
  }
  row.web_chat_session_id = session.id;
  row.provider_key = "synthetic";
  assert.equal(await enqueue(), false);
  row.provider_key = "web-chat";
  session.live = false;
  assert.equal(await enqueue(), false);
  session.live = true;
  const visitor = session.visitor;
  session.visitor = "verified:" + "2".repeat(64);
  assert.equal(await enqueue(), false);
  session.visitor = visitor;
  assert.equal(await enqueue(), true);
  assert.equal(session.locks, 3);
  session.expired = true;
  await assert.rejects(send(), /unavailable/);
  assert.equal(server.requests, 0);
  session.expired = false;
  assert.deepEqual(await send(), { ticketId: "47", articleId: "61" });
  assert.equal(session.locks, 6);
  session.live = false;
  await assert.rejects(send(), /unavailable/);
  assert.deepEqual(server.writes, ["users", "tickets"]);
  assert.ok(!JSON.stringify(server.tickets).includes(session.id));
});
