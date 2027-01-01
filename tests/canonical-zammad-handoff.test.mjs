import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  enqueueCanonicalZammadHandoff,
  handoffCanonicalMessage,
} from "../services/connector-worker/dist/services/connector-worker/src/canonical-zammad-handoff.js";
import { directText, syntheticZammad } from "./support/canonical-zammad.mjs";

function fixture() {
  const work = {
    tenantId: randomUUID(),
    connectionId: randomUUID(),
    revisionId: randomUUID(),
    conversationId: randomUUID(),
    messageId: randomUUID(),
  };
  const row = {
    channel_type_id: randomUUID(),
    channel_key: "CHAT",
    provider_key: "synthetic",
    version: "3",
    instance_id: randomUUID(),
    sender_address_id: randomUUID(),
    external_message_id: "msg-A",
    external_conversation_id: "conversation-A",
    text_content: "synthetic text",
    base_url: "https://zammad.example.invalid",
    service_secret_reference: `secret://tenants/${work.tenantId}/zammad/service`,
    destination: { groupId: "8" },
    capability_snapshot: directText,
    recipient_addresses: [{ type: "EXTERNAL_ID", value: "business" }],
  };
  const server = syntheticZammad(work.tenantId);
  let intent, binding, digest;
  const client = {
    getTransactionStatus: () => "T",
    release() {},
    async query(sql, params) {
      if (sql.startsWith("SELECT FROM privacy_job_targets")) return { rowCount: 0 };
      if (sql.includes(" AS acquired")) return { rows: [{ acquired: true }] };
      if (sql.includes("lock_handoff_catalog")) return { rows: [row] };
      if (sql.includes("INSERT INTO messaging_handoff_intents")) {
        digest = params[3];
        intent = {};
        return { rowCount: 1 };
      }
      if (sql.includes("SELECT attempt_id")) return { rows: digest === params[3] ? [intent] : [] };
      if (sql.includes("FROM messaging_ticket_handoffs")) return { rows: binding ? [binding] : [] };
      if (sql.includes("SET attempt_id"))
        Object.assign(intent, { attempt_id: params[2], customer_id: params[3], ticket_id: params[4] });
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
      if (sql.includes("SET handoff_id"))
        Object.assign(intent, { handoff_id: params[2], article_id: params[3], ticket_id: params[4] });
      return { rowCount: 1 };
    },
  };
  const pool = { connect: async () => client };
  return {
    server,
    work,
    row,
    enqueue: () => enqueueCanonicalZammadHandoff(client, work),
    send: () => handoffCanonicalMessage({ ...server, pool }, work),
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
  assert.equal(ticket.wasalx_connection_id, work.connectionId);
  assert.equal(ticket.wasalx_channel, "CHAT");
  assert.equal(ticket.wasalx_group_id, "conversation-A");
  assert.equal(ticket.wasalx_conversation_id, "conversation-A");
  assert.equal(ticket.wasalx_message_id, "msg-A");
  assert.equal(ticket.group_id, 8);
  assert.equal(server.articles[0].sender, "Customer");
  assert.equal(server.articles[0].content_type, "text/plain");
  assert.equal(server.articles[0].body, "synthetic text");
  assert.equal(server.articles[0].type, "wasalx group message");
  server.tickets.push({ ...ticket, id: 48 });
  await assert.rejects(send(), /ambiguous/);
  server.tickets.pop();
  for (const key of [
    "wasalx_connection_id",
    "wasalx_conversation_id",
    "wasalx_group_id",
    "wasalx_channel",
    "wasalx_message_id",
    "group_id",
    "customer_id",
    "state",
  ]) {
    const original = ticket[key];
    ticket[key] = "wrong";
    await assert.rejects(send(), /unavailable/);
    ticket[key] = original;
  }
  const article = server.articles[0];
  server.articles.push({ ...article, id: 99 });
  await assert.rejects(send(), /ambiguous/);
  server.articles.pop();
  const key = article.preferences.wasalx_handoff_key;
  article.preferences.wasalx_handoff_key = randomUUID();
  await assert.rejects(send(), /ambiguous/);
  article.preferences.wasalx_handoff_key = key;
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
  assert.equal(server.articles[1].preferences.wasalx_external_message_id, "msg-B");
  assert.deepEqual(server.writes, ["users", "tickets", "ticket_articles", "tickets/47"]);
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
    row.capability_snapshot = { ...directText, ...override };
    assert.equal(await enqueue(), false);
  }
  row.capability_snapshot = directText;
  for (const destination of [null, {}, { groupId: "Support" }, { groupId: "8", url: "https://other.invalid" }]) {
    row.destination = destination;
    assert.equal(await enqueue(), false);
  }
  row.destination = { groupId: "8" };
  await enqueue();
  work.groupId = "9";
  await assert.rejects(send(), /unavailable/);
  delete work.groupId;
  row.version = "4";
  await assert.rejects(send(), /unavailable/);
  row.version = "3";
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
    return Response.json([{ id: 47, state: "open", wasalx_correlation_key: query.split(":")[1] }]);
  };
  await assert.rejects(send(), /unavailable/);
  server.fetchImpl = async () => Response.json({});
  await assert.rejects(send(), /Invalid Zammad ticket search response/);
  assert.deepEqual(server.writes, []);
});
