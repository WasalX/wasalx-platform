import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";

const SECRET = "synthetic-batch-secret";
const WABA = "77700123456";
const PHONE = "12025550123";
const TIMESTAMP = String(Math.floor(Date.now() / 1000));
const routes = Object.fromEntries(
  ["55500000001", "55500000002"].map((phone, index) => [
    phone,
    {
      tenant_id: `tenant-${index}`,
      connection_id: `connection-${index}`,
      provider: "META",
      hmac_secret_reference: "secret://synthetic/route",
    },
  ]),
);
const [firstPhone, secondPhone] = Object.keys(routes);
const message = (id) => ({
  id,
  from: PHONE,
  timestamp: TIMESTAMP,
  type: "text",
  text: { body: "Synthetic" },
});
const status = (id) => ({
  id,
  recipient_id: PHONE,
  timestamp: TIMESTAMP,
  status: "delivered",
});
const change = (phone, value) => ({
  field: "messages",
  value: {
    messaging_product: "whatsapp",
    metadata: { phone_number_id: phone },
    ...value,
  },
});

function setEnvironment(t, values) {
  const saved = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function ingress(t, { allowlist = "*", acceptWebhookEvents } = {}) {
  setEnvironment(t, {
    META_APP_ID: "123456789",
    META_APP_SECRET_REFERENCE: "secret://synthetic/meta",
    WASALX_TEST_RECIPIENT_ALLOWLIST: allowlist,
  });
  const calls = [];
  const wakes = [];
  const controller = new WebhookIngressController(
    {
      resolveMetaWebhookRoute: async (phone) => routes[phone] ?? null,
      acceptWebhookEvent: async (route, input) => {
        calls.push([route.connection_id, input.eventType]);
        return { id: "single", duplicate: false };
      },
      acceptWebhookEvents: async (route, inputs) => {
        calls.push([
          route.connection_id,
          inputs.map((input) => input.eventType),
        ]);
        return (
          acceptWebhookEvents?.(inputs) ?? {
            accepted: inputs.map(() => ({ id: "grouped", duplicate: false })),
            error: undefined,
          }
        );
      },
    },
    { resolveHmac: async () => SECRET },
    { wakeInbound: async (tenant) => wakes.push(tenant) },
  );
  const send = (changes) => {
    const body = {
      object: "whatsapp_business_account",
      entry: [{ id: WABA, changes }],
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = createHmac("sha256", SECRET)
      .update(rawBody)
      .digest("hex");
    return controller.meta(
      { rawBody, headers: { "x-hub-signature-256": `sha256=${signature}` } },
      body,
    );
  };
  return { calls, wakes, send };
}

test("only consecutive ordinary messages and statuses of one connection are admitted together", async (t) => {
  const { calls, wakes, send } = ingress(t);
  const numberChange = {
    id: "wamid.system",
    from: PHONE,
    timestamp: TIMESTAMP,
    type: "system",
    system: { type: "user_changed_number", wa_id: "12025550124" },
  };
  const preference = {
    field: "user_preferences",
    value: {
      messaging_product: "whatsapp",
      metadata: { phone_number_id: firstPhone },
      user_preferences: [
        {
          category: "marketing_messages",
          value: "resume",
          timestamp: Number(TIMESTAMP),
          wa_id: PHONE,
        },
      ],
    },
  };
  const result = await send([
    change(firstPhone, {
      messages: [message("a"), message("b"), numberChange, message("c")],
      statuses: [status("d")],
    }),
    preference,
    change(firstPhone, { messages: [message("e")] }),
    change(secondPhone, { messages: [message("f"), message("g")] }),
  ]);
  assert.deepEqual(calls, [
    ["connection-0", ["messages", "messages"]],
    ["connection-0", "messages"],
    ["connection-0", ["messages", "message.status"]],
    ["connection-0", "user_preferences"],
    ["connection-0", "messages"],
    ["connection-1", ["messages", "messages"]],
  ]);
  assert.equal(result.count, 9);
  assert.deepEqual(wakes, ["tenant-0", "tenant-1"]);
});

test("a group holds at most fifty events and a leftover event is admitted alone", async (t) => {
  const { calls, send } = ingress(t);
  await send([
    change(firstPhone, {
      messages: Array.from({ length: 101 }, (_, index) => message(`m${index}`)),
    }),
  ]);
  assert.deepEqual(
    calls.map(([, events]) => (Array.isArray(events) ? events.length : 1)),
    [50, 50, 1],
  );
});

test("statuses in test-recipient mode keep their own recipient check", async (t) => {
  const { calls, send } = ingress(t, { allowlist: JSON.stringify([PHONE]) });
  await send([
    change(firstPhone, {
      messages: [message("a"), message("b")],
      statuses: [status("c"), status("d")],
    }),
  ]);
  assert.deepEqual(
    calls.map(([, events]) => events),
    [["messages", "messages"], "message.status", "message.status"],
  );
});

test("a refusal inside a group fails the webhook and stops the groups after it", async (t) => {
  const refusal = new Error("refused");
  const { calls, wakes, send } = ingress(t, {
    acceptWebhookEvents: () => ({
      accepted: [{ id: "first", duplicate: false }],
      error: refusal,
    }),
  });
  await assert.rejects(
    send([
      change(firstPhone, { messages: [message("a"), message("b")] }),
      change(secondPhone, { messages: [message("c"), message("d")] }),
    ]),
    (error) => error === refusal,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(wakes, []);
});

function service(fail) {
  const statements = [];
  const database = Object.create(DatabaseService.prototype);
  const session = {
    tenant_active: true,
    duplicate_id: null,
    connection_provider: "META",
    connection_engine: "CLOUD_API",
    connection_state: "WORKING",
    heartbeat_due: false,
    route_count: 1,
    route_state: "ACTIVE",
    session_count: 1,
    session_id: "10000000-0000-4000-8000-000000000001",
    session_state: "WORKING",
    opaque_session_id: firstPhone,
    waba_id: WABA,
  };
  const query = async (sql, values = []) => {
    const name = sql.includes("begin_webhook_admission_batch")
      ? "begin group"
      : sql.includes("begin_webhook_admission(")
        ? "begin one"
        : sql.startsWith("WITH started")
          ? "store group"
          : sql.startsWith("INSERT INTO event_inbox")
            ? "store one"
            : sql;
    if (!name.startsWith("SELECT set_config")) statements.push(name);
    if (name === fail)
      throw Object.assign(new Error(`${fail} failed`), { code: "57014" });
    if (name.startsWith("begin"))
      return { rows: [{ event_position: null, ...session }] };
    if (name === "store group")
      return {
        rows: JSON.parse(values[3]).map(({ provider_event_id }) => ({
          id: `id-${provider_event_id}`,
          provider_event_id,
        })),
      };
    if (name === "store one") return { rows: [{ id: `id-${values[3]}` }] };
    return { rows: [] };
  };
  database.pool = {
    connect: async () => ({ query, release: () => undefined }),
  };
  const inputs = ["a", "b"].map((id) => ({
    providerEventId: id,
    eventType: "messages",
    payloadSha256: "0".repeat(64),
    payload: {
      entry: [
        {
          id: WABA,
          changes: [change(firstPhone, { messages: [message(id)] })],
        },
      ],
    },
    routeKey: firstPhone,
    providerSessionKey: firstPhone,
    providerEngine: "CLOUD_API",
  }));
  return {
    statements,
    inputs,
    accept: (override = inputs) =>
      database.acceptWebhookEvents(routes[firstPhone], override),
  };
}

const STORED = {
  accepted: [
    { id: "id-a", duplicate: false },
    { id: "id-b", duplicate: false },
  ],
  error: undefined,
};

test("a group is stored in one transaction", async () => {
  const { statements, accept } = service();
  assert.deepEqual(await accept(), STORED);
  assert.deepEqual(statements, [
    "BEGIN",
    "begin group",
    "store group",
    "COMMIT",
  ]);
});

test("events with a different route or session key fall back to single admission", async () => {
  for (const field of ["routeKey", "providerSessionKey"]) {
    const { statements, inputs, accept } = service();
    const mismatched = [inputs[0], { ...inputs[1], [field]: secondPhone }];
    assert.deepEqual(await accept(mismatched), STORED);
    const single = ["BEGIN", "begin one", "store one", "COMMIT"];
    assert.deepEqual(statements, [...single, ...single]);
  }
});

test("a group that cannot be stored is rolled back and admitted one by one", async () => {
  const { statements, accept } = service("store group");
  assert.deepEqual(await accept(), STORED);
  const single = ["BEGIN", "begin one", "store one", "COMMIT"];
  assert.deepEqual(statements, [
    "BEGIN",
    "begin group",
    "store group",
    "ROLLBACK",
    ...single,
    ...single,
  ]);
});

test("a failed lock or commit is reported without admitting the events again", async () => {
  for (const step of ["begin group", "COMMIT"]) {
    const { statements, accept } = service(step);
    await assert.rejects(accept(), { message: `${step} failed` });
    assert.equal(statements.filter((name) => name === "BEGIN").length, 1);
    assert.equal(statements.includes("begin one"), false);
  }
});
