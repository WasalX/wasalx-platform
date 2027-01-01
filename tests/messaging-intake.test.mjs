import { deepEqual, equal, fail, rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  admitVisitorMessage,
  admitZammadMessage,
} from "../services/control-api/dist/messaging-intake.js";
import { admitVerifiedWebhookMessage as admit } from "../services/connector-worker/dist/services/connector-worker/src/canonical-inbound.js";

const line = { tenantId: "tenant", connectionId: "connection" };
const scope = { ...line, revisionId: "revision" };
const widget = {
  routeId: "route",
  routeVersion: "7",
  connectionVersion: "3",
  routeHash: "a".repeat(64),
};
const live = { ...widget, revisionId: scope.revisionId };
const visitor = {
  ...scope,
  route: widget,
  visitorAddress: "anonymous:" + "a".repeat(64),
  conversationId: "conversation",
  origin: "https://example.invalid",
  tokenHash: "f".repeat(64),
};
const message = {
  id: "message",
  externalId: "message",
  conversationId: visitor.conversationId,
  provider: "web-chat",
  direction: "INBOUND",
  sender: { type: "EXTERNAL_ID", value: visitor.visitorAddress },
  recipients: [{ type: "EXTERNAL_ID", value: scope.connectionId }],
  type: "TEXT",
  text: "Hello",
  sentAt: "2026-12-01T00:00:00Z",
};
const route = {
  ...scope,
  channelType: "SMS",
  provider: "synthetic",
  ...widget,
  requestId: "a3a6478c-60d1-4ac8-b750-6d97891fb291",
};
const phone = { type: "PHONE", value: "+15550101001" };
const sms = {
  ...message,
  provider: route.provider,
  sender: phone,
  recipients: [{ ...phone, value: "+15550101002" }],
};

test("visitor and Zammad identities reject unbound messages before opening a transaction", async () => {
  const db = { withTenant: () => fail("unexpected transaction") };
  const call = (input) =>
    admitVisitorMessage(db, visitor, input, async () => live);
  for (const change of [
    { sender: phone },
    { recipients: [phone] },
    { conversationId: "other" },
    { text: " " },
    { type: "MEDIA" },
    { mediaAttachments: [{ type: "FILE", providerMediaId: "unverified" }] },
    { direction: "OUTBOUND" },
    { provider: "other" },
    { tenantId: "other" },
  ])
    await rejects(call({ ...message, ...change }), /intake unavailable/u);
  await rejects(email(db, "other"), /intake unavailable/u);
});

function email(db, subject = "instance") {
  return admitZammadMessage(
    db,
    { tenantId: scope.tenantId, instanceId: "instance", subject, expiresAt: 1 },
    "12",
    { ...message, sender: { type: "EMAIL", value: "test@example.invalid" } },
  );
}

test("stale widget routes, missing sessions and unbound tickets cannot reach persistence", async () => {
  const calls = [];
  const db = {
    withTenant: async (tenant, run) => {
      equal(tenant, scope.tenantId);
      return run({
        query: async (_, values) => {
          calls.push(values);
          return { rows: [] };
        },
      });
    },
  };
  const pins = ["routeId", "routeVersion", "connectionVersion", "revisionId"];
  const stale = pins.map((key) => ({ ...live, [key]: "other" }));
  for (const value of [null, ...stale, live]) {
    const lock = async (_, binding, origin, hash) => {
      deepEqual(binding, line);
      equal(origin, visitor.origin);
      equal(hash, widget.routeHash);
      return value;
    };
    await rejects(
      admitVisitorMessage(db, visitor, message, lock),
      /intake unavailable/u,
    );
  }
  await rejects(email(db), /intake unavailable/u);
  deepEqual(calls, [
    [
      "tenant",
      "connection",
      "revision",
      createHash("sha256").update(visitor.origin).digest("hex"),
      visitor.tokenHash,
      visitor.visitorAddress,
      widget.connectionVersion,
    ],
    ["tenant", "instance", "12", "conversation", 1],
  ]);
});

function fixture({ stale = false, replay = false, failStop = false } = {}) {
  const events = [];
  const binding = {
    ...route,
    configuration: {
      sender: sms.recipients[0].value,
      additionalOptOutKeywords: ["remove"],
    },
  };
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, args) {
      if (sql.includes("FROM messaging_webhook_routes")) {
        const routeKey = ["tenant", "route", "7"];
        const bindingKey = ["connection", "3", "revision", "SMS", "synthetic"];
        deepEqual(args, [...routeKey, ...bindingKey]);
        return { rows: [binding] };
      }
      if (sql.includes("pg_try_advisory_xact_lock_shared"))
        return { rows: [{ admitted: true }] };
      if (sql.includes("FROM messaging_connections c"))
        return { rows: stale ? [] : [{ channel_type_id: "channel" }] };
      if (sql.includes("AS matches")) {
        const existing = { matches: true, id: "id", conversation_id: "thread" };
        return { rows: replay ? [existing] : [] };
      }
      if (sql.includes("INSERT INTO messaging_conversations"))
        return { rows: [{ id: "thread" }] };
      if (sql.includes("INSERT INTO messaging_messages")) {
        events.push("insert");
        return { rows: [{ id: "id" }] };
      }
      if (sql.includes("app.record_sms_opt_out(")) {
        equal(this, client);
        events.push(args);
        if (failStop) throw new Error("suppression unavailable");
        return { rows: [] };
      }
      fail("unexpected query");
    },
  };
  const enqueueAutomation = async (tx, ids) => {
    equal(tx, client);
    events.push(ids);
  };
  const submit = (change = {}) =>
    admit(client, route, { ...sms, ...change }, { enqueueAutomation });
  return { client, submit, events };
}

test("STOP uses the authenticated sender in the insert transaction and suppresses automation", async () => {
  const stopArgs = [
    scope.tenantId,
    scope.connectionId,
    phone.value,
    true,
    new Date(message.sentAt),
    route.requestId,
  ];
  const stops = [" stop ", "إلغاء الاشتراك", "REMOVE", "carrier keyword"];
  for (const text of stops) {
    const { submit, events } = fixture();
    const result = await submit({
      text,
      metadata: { smsOptOut: text === "carrier keyword" },
    });
    equal(result.suppressed, true);
    deepEqual(events, ["insert", stopArgs]);
  }
  const { submit, events } = fixture({ failStop: true });
  await rejects(submit({ text: "STOP" }), /suppression unavailable/u);
  deepEqual(events, ["insert", stopArgs]);
});

test("only a newly inserted ordinary message enqueues work", async () => {
  const fresh = fixture();
  await fresh.submit();
  deepEqual(fresh.events, [
    "insert",
    { conversationId: "thread", messageId: "id" },
  ]);
  for (const text of ["Hello", "STOP"]) {
    const { submit, events } = fixture({ replay: true });
    equal((await submit({ text })).inserted, false);
    deepEqual(events, []);
  }
});

test("stale persistence binding, unverified sender, wrong line and missing transaction fail closed", async () => {
  const { client, submit, events } = fixture({ stale: true });
  await rejects(submit(), /binding unavailable/u);
  for (const change of [
    { sender: message.sender },
    { recipients: [phone] },
    { provider: "other" },
    { direction: "OUTBOUND" },
  ])
    await rejects(submit(change), /route unavailable/u);
  client.getTransactionStatus = () => "I";
  await rejects(submit(), /route unavailable/u);
  deepEqual(events, []);
});
