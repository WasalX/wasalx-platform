import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { day, socialFixture } from "./support/meta-social-policy.mjs";

const privateReply = { replyIntent: "PRIVATE_REPLY" };
const denied = { code: "META_POLICY", outcomeKnown: true };
const unknown = { code: "META_UNKNOWN_OUTCOME", outcomeKnown: false };
const publicMessage = { type: "COMMENT" };

// A single delivery. The PostgreSQL scenario exercises actual unique indexes,
// tenant isolation, commit boundaries and conflicts across deliveries.
function store({ loseAck = false } = {}) {
  let row;
  return async (run) =>
    run({
      async query(sql, [, , fingerprint, value]) {
        if (sql.startsWith("INSERT")) {
          if (row) return { rowCount: 0 };
          row = { fingerprint, graph_id: null };
          return { rowCount: 1 };
        }
        if (sql.startsWith("SELECT")) {
          return { rows: row?.fingerprint === fingerprint ? [row] : [] };
        }
        assert.match(sql, /^UPDATE/u);
        assert.equal(row.fingerprint, fingerprint);
        row.graph_id = value;
        if (loseAck) throw new Error("simulated lost commit acknowledgement");
        return { rowCount: 1 };
      },
    });
}

test("public is default even after seven days, never opens direct or private delivery", async () => {
  const { send, calls } = await socialFixture({ age: 8 * day });
  const metadata = {
    replyIntent: "PRIVATE_REPLY",
    lastInboundAtMs: 1780000000000,
    privateReplyAvailable: true,
  };
  await assert.rejects(send(store(), {}, { metadata }), denied);
  await assert.rejects(
    send(store(), {}, { commentId: undefined, metadata }),
    denied,
  );
  await assert.rejects(
    send(
      store(),
      { messageType: "TEXT", commentId: null },
      { commentId: undefined },
    ),
    denied,
  );
  await assert.rejects(
    send(store(), { replyIntent: "DM" }, publicMessage),
    denied,
  );
  assert.equal((await send(store(), {}, publicMessage)).externalId, "101");
  assert.deepEqual(calls, [
    {
      path: "https://graph.instagram.com/v27.0/789/replies",
      body: { message: "Answer" },
      method: "POST",
    },
  ]);
});

test("day two private reply requires explicit intent, exact source and visibility", async () => {
  const { send, calls } = await socialFixture();
  await assert.rejects(send(store()), denied);
  await assert.rejects(send(store(), { replyIntent: "PUBLIC_REPLY" }), denied);
  await assert.rejects(send(store(), privateReply, publicMessage), denied);
  await assert.rejects(
    send(store(), privateReply, { commentId: "901" }),
    denied,
  );
  for (const mismatch of [
    { tenantId: randomUUID() },
    { connectionId: randomUUID() },
    { providerConnectionId: "888" },
    { provider: "messenger" },
    { sender: { type: "EXTERNAL_ID", value: "999" } },
    { recipients: [{ type: "EXTERNAL_ID", value: "999" }] },
    { conversationId: "unrelated" },
    { sourceId: "999" },
    { direction: "OUTBOUND" },
    { revisionId: undefined },
    { connectionVersion: "0" },
  ])
    await assert.rejects(
      send(store(), { ...privateReply, ...mismatch }),
      denied,
    );
  await assert.rejects(
    send(store(), privateReply, { id: randomUUID() }),
    denied,
  );
  const db = store();
  assert.equal((await send(db, privateReply)).externalId, "graph-sent");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, {
    recipient: { comment_id: "789" },
    message: { text: "Answer" },
  });
});

test("private and direct windows exclude their upper boundary and future events", async () => {
  for (const comment of [true, false]) {
    const max = (comment ? 7 : 1) * day;
    const route = comment ? privateReply : {};
    for (const age of [-1, max]) {
      const { send, calls } = await socialFixture({ age, comment });
      await assert.rejects(send(store(), route), denied);
      assert.equal(calls.length, 0);
    }
    const { send, calls } = await socialFixture({ age: max - 1, comment });
    assert.equal((await send(store(), route)).externalId, "graph-sent");
    assert.equal(calls.length, 1);
  }
});

test("only trusted human support approval extends Messenger, never a metadata flag", async () => {
  const { send, calls } = await socialFixture({
    comment: false,
    provider: "messenger",
  });
  const tagged = {
    metadata: { messageTag: "HUMAN_AGENT", humanAgentApproved: true },
  };
  const approved = { humanAgentApproved: true };
  await assert.rejects(send(store(), {}, tagged), denied);
  await assert.rejects(send(store(), approved), denied);
  await assert.rejects(
    send(store(), { ...approved, messageType: "REACTION" }, tagged),
    denied,
  );
  await assert.rejects(
    send(store(), { ...approved, direction: "OUTBOUND" }, tagged),
    denied,
  );
  assert.equal(
    (await send(store(), approved, tagged)).externalId,
    "graph-sent",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.tag, "HUMAN_AGENT");
});

test("known success survives lost acknowledgement and expiry, but never changed request or route", async () => {
  const { send, calls, advance } = await socialFixture();
  const db = store({ loseAck: true });
  await assert.rejects(send(db, privateReply), unknown);
  advance(8 * day);
  assert.equal((await send(db, privateReply)).externalId, "graph-sent");
  await assert.rejects(send(db, privateReply, { text: "Changed" }), denied);
  await assert.rejects(
    send(db, { ...privateReply, revisionId: randomUUID() }),
    denied,
  );
  await assert.rejects(
    send(db, { ...privateReply, connectionVersion: "3" }),
    denied,
  );
  assert.equal(calls.length, 1);
});

test("unknown Graph outcome never issues another POST", async () => {
  const { send, calls } = await socialFixture({
    respond: () => {
      throw new Error("disconnected");
    },
  });
  const db = store();
  await assert.rejects(send(db, privateReply), unknown);
  await assert.rejects(send(db, privateReply), unknown);
  assert.equal(calls.length, 1);
});

test("registry grant must match the route and remain active through commit", async () => {
  const { send, calls, advance } = await socialFixture();
  const expiresAt = 1780000000;
  const credential = { code: "META_CREDENTIAL" };
  for (const grant of [
    { tenantId: randomUUID() },
    { connectionId: randomUUID() },
    { accountId: "999" },
    { revisionId: randomUUID() },
    { connectionVersion: "4" },
    { state: "REVOKED" },
    { provider: "messenger" },
    { expiresAt },
  ])
    await assert.rejects(send(store(), privateReply, {}, grant), credential);
  const db = store();
  const expire = async (run) => {
    const result = await db(run);
    advance(1000);
    return result;
  };
  await assert.rejects(
    send(expire, privateReply, {}, { expiresAt: expiresAt + 1 }),
    credential,
  );
  const controller = new AbortController();
  const cancel = async (run) => {
    const result = await store()(run);
    controller.abort();
    return result;
  };
  await assert.rejects(send(cancel, privateReply, {}, {}, controller.signal), {
    code: "META_CANCELLED",
  });
  assert.equal(calls.length, 0);
});

test("a lost reservation acknowledgement prevents the first POST and every replay", async () => {
  const { send, calls } = await socialFixture();
  const db = store();
  const interrupted = async (run) => {
    await db(run);
    throw new Error("worker lost reservation acknowledgement");
  };
  await assert.rejects(send(interrupted, privateReply), {
    code: "META_INVALID_REQUEST",
  });
  await assert.rejects(send(db, privateReply), unknown);
  assert.equal(calls.length, 0);
});

test("story replies target the peer, human support stops at seven days", async () => {
  const ig = await socialFixture({ comment: false, age: 1 });
  const story = { messageType: "STORY_REPLY" };
  assert.equal((await ig.send(store(), story)).externalId, "graph-sent");
  assert.deepEqual(ig.calls[0].body.recipient, { id: ig.context.sender.value });
  const page = await socialFixture({
    provider: "messenger",
    comment: false,
    age: 7 * day,
  });
  await assert.rejects(
    page.send(
      store(),
      { humanAgentApproved: true },
      { metadata: { messageTag: "HUMAN_AGENT" } },
    ),
    denied,
  );
  assert.equal(page.calls.length, 0);
});
