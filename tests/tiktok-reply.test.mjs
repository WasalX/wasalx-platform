import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createTikTokRuntime } from "../services/connector-worker/dist/packages/connectors/src/tiktok/runtime.js";
import { createTikTokReplyReservation } from "../services/connector-worker/dist/services/connector-worker/src/tiktok-reply.js";
import { tikTokFixture } from "./tiktok-fixture.mjs";

const now = 1701090882000;
const account = {
  tenantId: randomUUID(),
  connectionId: randomUUID(),
  revisionId: randomUUID(),
  version: 2,
  appId: "app",
  businessId: "shop",
  routeId: randomUUID(),
  routeVersion: "3",
};
const binding = { ...account, provider: "tiktok" };
const { event, sign, evidence, verified } = tikTokFixture(binding, now);
const personal = { scene_type: 0, message_tag: { source: "APP" } };

function reader(options = {}) {
  const runtime = createTikTokRuntime(binding, evidence(), {
    now: () => now,
    reserveReply: assert.fail,
    fetchImpl: assert.fail,
    ...options,
  });
  assert.equal(runtime.status, "TIKTOK_READY");
  return runtime.verifyInbound;
}

test("only authenticated personal APP and WEB actions carry event-time evidence, separate from inbox data", () => {
  const read = reader();
  for (const source of ["APP", "WEB"]) {
    const bytes = Buffer.from(event({ ...personal, message_tag: { source } }));
    const { replyEvent, message } = read(bytes, sign(bytes));
    bytes.fill(0);
    assert.equal(message.metadata, undefined);
    message.sender.value = "changed";
    assert.deepEqual(replyEvent, {
      binding,
      event: "im_receive_msg",
      source,
      peerId: "peer",
      conversationId: "room+1=",
      sourceId: "m1",
      sentAtMs: now - 1000,
      verifiedAtMs: now,
      expiresAtMs: now + 30000,
      textSha256: createHash("sha256").update("مرحبا").digest("hex"),
    });
    assert.ok(Object.isFrozen(replyEvent));
    assert.ok(Object.isFrozen(replyEvent.binding));
  }
});

test("ambiguous or generated content remains inbox-only, even with eligibility hints", () => {
  const read = reader();
  for (const change of [
    ...[
      undefined,
      null,
      {},
      "APP",
      { source: null },
      { source: ["APP"] },
      { source: "WEB", bot: true },
      ...[
        "API",
        "OTHERS",
        "UNKNOWN_SOURCE",
        "BOT",
        "app",
        " APP",
        "APP,WEB",
      ].map((source) => ({ source })),
    ].map((message_tag) => ({ message_tag })),
    { scene_type: undefined },
    { from_user: { role: "business_account", id: "peer" } },
    { referenced_message_info: { referenced_message_id: "previous" } },
    { reply_source_payload: { reply_source_msg_id: "card" } },
    { referral: { source: "ad" } },
    { is_echo: true },
    { bot: true },
    { text: { body: "  " } },
    { text: undefined, type: "image", image: { media_id: "file" } },
    { timestamp: now + 1 },
    { timestamp: now - 48 * 3600_000 },
    {
      message_tag: undefined,
      userInitiated: true,
      peerRegionAllowed: true,
      metadata: personal,
    },
  ]) {
    const raw = Buffer.from(event({ ...personal, ...change }));
    const result = read(raw, sign(raw));
    assert.equal(result.message.externalId, "m1");
    assert.equal(result.replyEvent, null);
  }
  const raw = event(personal);
  assert.equal(read(raw, sign(raw)).replyEvent, null);
  for (const create_time of [
    now / 1000 - 301,
    now / 1000 + 1,
    now / 1000 - 2,
  ]) {
    const bytes = Buffer.from(event(personal, { create_time }));
    assert.equal(read(bytes, sign(bytes)).replyEvent, null);
  }
});

test("forged, conflicting, stale and restricted events fail closed at the byte boundary", () => {
  const read = reader();
  const raw = event(personal),
    headers = sign(raw);
  const inner = JSON.parse(raw).content;
  for (const value of [
    event(personal, { event: "im_receive_msg_eu" }),
    event(personal, { event: "im_send_msg" }),
    event(personal, { event: "im_referral_msg" }),
    event(personal, { client_key: "another" }),
    event(personal, { user_openid: "another" }),
    event({
      ...personal,
      to_user: { role: "business_account", id: "another" },
    }),
    event({
      ...personal,
      from_user: { role: "personal_account", id: "shop" },
      unique_identifier: "shop",
    }),
    event({ ...personal, unique_identifier: "other" }),
    event({ ...personal, auto_message_type: "AUTO_REPLY" }),
    event({ ...personal, scene_type: 1 }),
    raw.replace('"event":', '"event":"im_receive_msg_eu","event":'),
    event(
      {},
      {
        content: inner.replace(
          '"source":',
          '"s\\u006furce":"OTHERS","source":',
        ),
      },
    ),
    Buffer.from([255]),
  ]) {
    const bytes = Buffer.from(value);
    assert.equal(read(bytes, sign(bytes)), null);
  }
  assert.equal(read(Buffer.from(raw + " "), headers), null);
  assert.equal(read(JSON.parse(raw), headers), null);
  assert.equal(read(Buffer.from(raw), sign(raw, now / 1000 - 301)), null);
  assert.equal(read(Buffer.from(raw), new Headers()), null);
});

const route = evidence().route;
const inbound = {
  binding,
  verifiedAtMs: now,
  expiresAtMs: now + 60_000,
  sourceRecordId: randomUUID(),
  sourceId: "m1",
  sentAtMs: now - 1000,
  conversationId: "chat",
  peerId: "peer",
  userInitiated: true,
  peerRegionAllowed: true,
};
const job = {
  account,
  inbound,
  route,
  replyEvent: verified(inbound),
  messageId: randomUUID(),
  leaseId: randomUUID(),
  attempt: 1,
};
function reserve(
  input,
  dispatchQuery = assert.fail,
  transaction = assert.fail,
) {
  const dispatch = { getTransactionStatus: () => "T", query: dispatchQuery };
  return createTikTokReplyReservation(
    dispatch,
    transaction,
    input,
  )(
    {
      ...input.account,
      messageId: input.messageId,
      kind: "TEXT",
      conversationId: input.inbound.conversationId,
      peerId: input.inbound.peerId,
    },
    new AbortController().signal,
  );
}

test("flags, canonical metadata, copies, revoked proofs and cross-scope replays cannot start a reservation", async () => {
  const abort = new AbortController();
  const revoked = verified(inbound, {}, { signal: abort.signal });
  abort.abort();
  for (const replyEvent of [
    undefined,
    null,
    inbound,
    { metadata: job.replyEvent },
    structuredClone(job.replyEvent),
    Object.freeze({ ...job.replyEvent }),
    revoked,
  ])
    assert.equal(await reserve({ ...job, replyEvent }), null);
  for (const change of [
    { tenantId: randomUUID() },
    { connectionId: randomUUID() },
    { revisionId: randomUUID() },
    { version: 3 },
    { routeId: randomUUID() },
    { routeVersion: "4" },
    { appId: "other" },
    { businessId: "other" },
  ]) {
    const other = { ...binding, ...change };
    assert.equal(
      await reserve({
        ...job,
        account: { ...account, ...change },
        route: { ...route, binding: other },
        inbound: { ...inbound, binding: other },
      }),
      null,
    );
  }
  for (const change of [
    { peerId: "other" },
    { conversationId: "other" },
    { sourceId: "other" },
    { sentAtMs: now - 999 },
    { userInitiated: false },
    { peerRegionAllowed: false },
  ])
    assert.equal(
      await reserve({ ...job, inbound: { ...inbound, ...change } }),
      null,
    );
});

test("the signed source is checked against the locked row before and after a separate claim", async () => {
  const calls = [];
  const dispatch = async (_, values) => {
    calls.push(values);
    return { rowCount: 1 };
  };
  const transaction = (run) =>
    run({
      getTransactionStatus: () => "T",
      query: async () => ({ rowCount: 1, rows: [{ slot: 1 }] }),
    });
  const grant = await reserve(job, dispatch, transaction);
  assert.equal(grant.lastInboundAtMs, inbound.sentAtMs);
  assert.equal(grant.slot, 1);
  assert.deepEqual(
    calls.map((row) => row[4]),
    [false, true],
  );
  for (const row of calls) {
    assert.equal(row[21].byteLength, 32);
    assert.match(row[22], /^[a-f0-9]{64}$/u);
    assert.deepEqual(row.slice(10, 21), [
      "chat",
      "peer",
      inbound.sourceRecordId,
      "m1",
      new Date(inbound.sentAtMs),
      48 * 3600,
      new Date(now),
      new Date(now + 30000),
      account.routeId,
      "3",
      job.replyEvent.textSha256,
    ]);
  }

  assert.equal(await reserve(job, async () => ({ rowCount: 0 })), null);
});

test("reverification cannot move the 48-hour deadline and expiry during a lock denies the claim", async () => {
  let clock = now;
  const read = reader({ now: () => clock });
  const sentAtMs = now - 48 * 3600_000 + 5000;
  const bytes = Buffer.from(
    event({ ...personal, timestamp: sentAtMs, conversation_id: "chat" }),
  );
  const headers = sign(bytes);
  const { replyEvent } = read(bytes, headers);
  assert.equal(replyEvent.expiresAtMs, now + 5000);
  clock += 1000;
  assert.equal(
    read(bytes, headers).replyEvent.expiresAtMs,
    replyEvent.expiresAtMs,
  );
  const input = { ...job, inbound: { ...inbound, sentAtMs }, replyEvent };
  let locks = 0;
  assert.equal(
    await reserve(input, async () => {
      locks++;
      clock = now + 5000;
      return { rowCount: 1 };
    }),
    null,
  );
  assert.equal(locks, 1);
  assert.equal(read(bytes, headers).replyEvent, null);
  assert.equal(await reserve(input), null);
});
