import { deepEqual, equal, fail, rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  admitVisitorMessage,
  admitZammadMessage,
} from "../services/control-api/dist/messaging-intake.js";
import { admitVerifiedWebhookMessage as admit } from "../services/connector-worker/dist/services/connector-worker/src/canonical-inbound.js";

const scope = {
  tenantId: "tenant",
  connectionId: "connection",
  revisionId: "revision",
};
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
      deepEqual(binding, {
        tenantId: scope.tenantId,
        connectionId: scope.connectionId,
      });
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

function fixture({ stale = false, replay = false } = {}) {
  const events = [];
  const binding = {
    ...scope,
    provider: route.provider,
    channelType: "SMS",
    configuration: {
      sender: sms.recipients[0].value,
      additionalOptOutKeywords: ["remove"],
    },
  };
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, args) {
      if (sql.includes("FROM messaging_webhook_routes")) {
        deepEqual(args, [
          "tenant",
          "route",
          "7",
          "connection",
          "3",
          "revision",
          "SMS",
          "synthetic",
        ]);
        return { rows: [binding] };
      }
      if (sql.includes("pg_try_advisory_xact_lock_shared"))
        return { rows: [{ admitted: true }] };
      if (sql.includes("FROM messaging_connections c"))
        return { rows: stale ? [] : [{ channel_type_id: "channel" }] };
      if (sql.includes("AS matches"))
        return {
          rows: replay
            ? [{ matches: true, id: "id", conversation_id: "thread" }]
            : [],
        };
      if (sql.includes("INSERT INTO messaging_conversations"))
        return { rows: [{ id: "thread" }] };
      if (sql.includes("INSERT INTO messaging_messages")) {
        events.push("insert");
        return { rows: [{ id: "id" }] };
      }
      fail("unexpected query");
    },
  };
  const hooks = {
    async recordSmsOptOut(tx, decision) {
      equal(tx, client);
      events.push(decision);
    },
    async enqueueAutomation(tx, ids) {
      equal(tx, client);
      events.push(ids);
    },
  };
  return { client, hooks, events };
}

test("STOP uses the authenticated sender in the insert transaction and suppresses automation", async () => {
  for (const text of [
    " stop ",
    "إلغاء الاشتراك",
    "REMOVE",
    "carrier keyword",
  ]) {
    const { client, hooks, events } = fixture();
    const result = await admit(
      client,
      route,
      { ...sms, text, metadata: { smsOptOut: text === "carrier keyword" } },
      hooks,
    );
    equal(result.suppressed, true);
    deepEqual(events, [
      "insert",
      {
        tenantId: "tenant",
        connectionId: "connection",
        verifiedOptOut: true,
        recipient: phone.value,
        observedAt: new Date(message.sentAt),
        requestId: route.requestId,
      },
    ]);
  }
  const { client, hooks, events } = fixture();
  hooks.recordSmsOptOut = async () => {
    throw new Error("suppression unavailable");
  };
  await rejects(
    admit(client, route, { ...sms, text: "STOP" }, hooks),
    /suppression unavailable/u,
  );
  deepEqual(events, ["insert"]);
});

test("only a newly inserted ordinary message enqueues work", async () => {
  const fresh = fixture();
  await admit(fresh.client, route, sms, fresh.hooks);
  deepEqual(fresh.events, [
    "insert",
    { conversationId: "thread", messageId: "id" },
  ]);
  for (const text of ["Hello", "STOP"]) {
    const { client, hooks, events } = fixture({ replay: true });
    equal(
      (await admit(client, route, { ...sms, text }, hooks)).inserted,
      false,
    );
    deepEqual(events, []);
  }
});

test("stale persistence binding, unverified sender, wrong line and missing transaction fail closed", async () => {
  const { client, hooks, events } = fixture({ stale: true });
  await rejects(admit(client, route, sms, hooks), /binding unavailable/u);
  for (const change of [
    { sender: message.sender },
    { recipients: [phone] },
    { provider: "other" },
    { direction: "OUTBOUND" },
  ])
    await rejects(
      admit(client, route, { ...sms, ...change }, hooks),
      /route unavailable/u,
    );
  client.getTransactionStatus = () => "I";
  await rejects(admit(client, route, sms, hooks), /route unavailable/u);
  deepEqual(events, []);
});
