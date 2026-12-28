import assert from "node:assert/strict";
import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import { Client } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { pollFor } from "./support/poll-for.mjs";

const GROUP = 50;
const APP_ID = "123456789";
const APP_SECRET = "synthetic-meta-batch-secret";
const NOT_FOUND = 404;
const CONFLICT = 409;
// One second for the whole run, so a repeated event keeps its payload hash.
const TIMESTAMP = String(Math.floor(Date.now() / 1000));

/** Signed Meta webhooks with many events, through the real controller and the application role. */
export async function verifyMetaWebhookBatches(adminUrl, appUrl) {
  const saved = Object.fromEntries(
    [
      "DATABASE_URL",
      "META_APP_ID",
      "META_APP_SECRET_REFERENCE",
      "WASALX_TEST_RECIPIENT_ALLOWLIST",
    ].map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, {
    DATABASE_URL: appUrl,
    META_APP_ID: APP_ID,
    META_APP_SECRET_REFERENCE: "secret://synthetic/meta-batch",
    WASALX_TEST_RECIPIENT_ALLOWLIST: "*",
  });
  const admin = new Client({ connectionString: adminUrl });
  const rival = new Client({ connectionString: adminUrl });
  const database = new DatabaseService();
  const tenants = [];
  await admin.connect();
  await rival.connect();
  try {
    const statements = recordStatements(database.pool);
    const controller = new WebhookIngressController(
      database,
      { resolveHmac: async () => APP_SECRET },
      { wakeInbound: async () => undefined },
    );
    const context = { admin, rival, database, controller, statements, tenants };
    const checks = {
      transactions: verifyTransactions,
      parity: verifyParityWithSingleAdmission,
      refusedInTheMiddle: verifyRefusalInTheMiddle,
      duplicates: verifyDuplicates,
      databaseFailure: verifyDatabaseFailure,
      overlappingWebhooks: verifyOverlappingWebhooks,
      pause: verifyPause,
      tenantIsolation: verifyTwoTenants,
      lookup: verifyLookup,
      privileges: verifyPrivileges,
    };
    const failures = [];
    const result = {};
    for (const [name, check] of Object.entries(checks)) {
      try {
        await check(context);
        result[name] = "passed";
      } catch (error) {
        failures.push(
          new Error(`Meta webhook batch: ${name}`, { cause: error }),
        );
      }
    }
    if (failures.length)
      throw new AggregateError(
        failures,
        failures
          .map(({ message, cause }) => `${message}: ${cause?.message}`)
          .join("\n"),
      );
    return result;
  } finally {
    await rival.query("ROLLBACK").catch(() => undefined);
    await database.onModuleDestroy();
    await admin.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      tenants,
    ]);
    await Promise.all([admin.end(), rival.end()]);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function verifyTransactions({ statements, controller, admin, tenants }) {
  const line = await connect(admin, tenants);
  const ids = names("transactions", GROUP * 2 + 20);
  const body = webhook(line, [
    ...ids.slice(0, 100).map(message),
    ...ids.slice(100).map(status),
  ]);
  // "Last heard from" is written again after five seconds; hold it so a slow machine cannot add a statement.
  await heardFrom(admin, line, "now()+interval '1 hour'");
  statements.length = 0;
  assert.deepEqual(await send(controller, body), {
    accepted: true,
    count: ids.length,
    duplicates: 0,
    unrouted: 0,
  });
  assert.equal(
    statements.filter((sql) => sql === "BEGIN").length,
    3,
    "120 events for one connection take three transactions",
  );
  // One route lookup, then five statements per transaction.
  assert.equal(statements.length, 16, statements.join("\n"));

  const rows = await stored(admin, line);
  assert.equal(rows.length, ids.length);
  assert.deepEqual(
    rows.slice(0, 100).map((row) => row.provider_event_id),
    ids.slice(0, 100),
    "Arrival order is the order in the webhook",
  );
  assert.deepEqual(
    rows
      .slice(100)
      .map((row) => row.payload.entry[0].changes[0].value.statuses[0].id),
    ids.slice(100),
  );
  assert.equal(
    new Set(rows.map((row) => row.received)).size,
    ids.length,
    "No two events share an arrival time",
  );

  statements.length = 0;
  assert.deepEqual(await send(controller, body), {
    accepted: true,
    count: 0,
    duplicates: ids.length,
    unrouted: 0,
  });
  assert.equal(
    statements.length,
    13,
    "A repeated webhook only looks its events up",
  );

  const single = webhook(line, [message("single-" + randomUUID())]);
  statements.length = 0;
  await send(controller, single);
  assert.equal(
    statements.length,
    6,
    `One event keeps its route lookup and five statements: ${statements.join("; ")}`,
  );

  await heardFrom(admin, line, "NULL");
  statements.length = 0;
  await send(controller, webhook(line, names("heard", 2).map(message)));
  assert.equal(
    statements.filter((sql) => sql.startsWith("UPDATE connections")).length,
    1,
    "A group records once when the connection was last heard from",
  );
}

async function verifyParityWithSingleAdmission({ admin, tenants, controller }) {
  const grouped = await connect(admin, tenants);
  const single = await connect(admin, tenants, grouped);
  const ids = names("parity", 6);
  const items = [
    message(ids[0]),
    status(ids[1]),
    { ...message(ids[2]), text: { body: "نص تجريبي 🌙 \\ \" ' {}" } },
    {
      ...status(ids[3]),
      pricing: {
        billable: false,
        pricing_model: "PMP",
        category: "service",
        type: "free_customer_service",
      },
    },
    {
      ...message(ids[4]),
      type: "image",
      text: undefined,
      image: { id: "400001", mime_type: "image/png", sha256: null },
    },
    status(ids[5]),
  ];
  await send(controller, webhook(grouped, items));
  for (const item of items) await send(controller, webhook(single, [item]));
  const [together, alone] = await Promise.all(
    [grouped, single].map((line) => stored(admin, line)),
  );
  const comparable = (rows, line) =>
    rows
      .map((row) =>
        JSON.parse(
          JSON.stringify({ ...row, id: "", received: "" })
            .replaceAll(line.sessionId, "session")
            .replaceAll(line.phoneId, "phone"),
        ),
      )
      .map((row) => ({
        ...row,
        payload_sha256: "",
        meta_routing_evidence: {
          ...row.meta_routing_evidence,
          payloadSha256: "",
        },
      }))
      .sort((left, right) => itemId(left).localeCompare(itemId(right)))
      .map((row) =>
        row.event_type === "message.status"
          ? { ...row, provider_event_id: "" }
          : row,
      );
  assert.deepEqual(comparable(together, grouped), comparable(alone, single));
  assert.equal(together.length, items.length);
}

async function verifyRefusalInTheMiddle({ admin, tenants, controller }) {
  const line = await connect(admin, tenants);
  const ids = names("refused", 20);
  // The seventh event names another WhatsApp account, which this connection does not serve.
  const body = webhook(line, ids.slice(0, 6).map(message));
  body.entry.push(
    { ...webhook(line, [message(ids[6])]).entry[0], id: "999999999" },
    webhook(line, ids.slice(7).map(message)).entry[0],
  );
  await refused(send(controller, body), NOT_FOUND);
  assert.deepEqual(
    await storedIds(admin, line),
    ids.slice(0, 6),
    "Events before the refused one stay, later ones wait for the next delivery",
  );
  await refused(send(controller, body), NOT_FOUND);
  assert.deepEqual(await storedIds(admin, line), ids.slice(0, 6));

  const conflicting = names("conflicting", 20);
  await send(controller, webhook(line, [message(conflicting[6])]));
  const changed = conflicting.map(message);
  changed[6] = { ...changed[6], text: { body: "A changed payload" } };
  await refused(send(controller, webhook(line, changed)), CONFLICT);
  const kept = new Set(await storedIds(admin, line));
  assert.deepEqual(
    conflicting.filter((id) => kept.has(id)),
    conflicting.slice(0, 7),
  );
}

async function verifyDuplicates({
  admin,
  tenants,
  controller,
  database,
  statements,
}) {
  const line = await connect(admin, tenants);
  const ids = names("duplicate", 8);
  await send(controller, webhook(line, [message(ids[0])]));
  const outcome = await send(
    controller,
    webhook(line, [ids[1], ids[0], ids[2], ids[1], ids[3]].map(message)),
  );
  assert.deepEqual(outcome, {
    accepted: true,
    count: 3,
    duplicates: 2,
    unrouted: 0,
  });
  assert.deepEqual(await storedIds(admin, line), ids.slice(0, 4));

  const inputs = [ids[4], ids[0], ids[4]].map((id) => admissionInput(line, id));
  const { accepted, error } = await database.acceptWebhookEvents(
    line.route,
    inputs,
  );
  assert.equal(error, undefined);
  assert.deepEqual(
    accepted.map(({ duplicate }) => duplicate),
    [false, true, true],
  );
  assert.equal(
    accepted[2].id,
    accepted[0].id,
    "A repeat inside the group returns the event it repeats",
  );
  const rows = await stored(admin, line);
  assert.deepEqual(
    accepted.slice(0, 2).map(({ id }) => id),
    [ids[4], ids[0]].map(
      (id) => rows.find((row) => row.provider_event_id === id).id,
    ),
  );

  const items = [
    message(ids[5]),
    message(ids[6]),
    { ...message(ids[5]), text: { body: "A changed payload" } },
    message(ids[7]),
  ];
  await refused(send(controller, webhook(line, items)), CONFLICT);
  assert.deepEqual(
    await storedIds(admin, line),
    ids.slice(0, 7),
    "The first copy stays and the changed copy is refused",
  );

  // Events that are all stored never wait for the connection, as with single admission.
  await setState(admin, line, "PAUSED");
  statements.length = 0;
  const repeated = await database.acceptWebhookEvents(
    line.route,
    ids.slice(0, 2).map((id) => admissionInput(line, id)),
  );
  assert.equal(repeated.error, undefined);
  assert.deepEqual(
    repeated.accepted.map(({ duplicate }) => duplicate),
    [true, true],
  );
}

async function verifyDatabaseFailure({ admin, tenants, controller }) {
  const line = await connect(admin, tenants);
  const ids = names("failure", 12);
  const items = ids.map(message);
  // PostgreSQL cannot store this character, so the INSERT itself fails.
  items[6] = { ...items[6], text: { body: "broken \u0000 text" } };
  await assert.rejects(
    send(controller, webhook(line, items)),
    (error) => error.code === "22P05",
  );
  assert.deepEqual(
    await storedIds(admin, line),
    ids.slice(0, 6),
    "Only the event at fault stops the webhook",
  );
}

async function verifyOverlappingWebhooks({
  admin,
  tenants,
  controller,
  database,
}) {
  const line = await connect(admin, tenants);
  for (let round = 0; round < 6; round++) {
    const ids = names(`overlap-${round}`, 60);
    const forward = webhook(line, ids.slice(0, 45).map(message));
    const backward = webhook(line, ids.slice(15).reverse().map(message));
    // A replica still running single admission may receive the same events.
    const single = ids
      .slice(20, 26)
      .map((id) =>
        database.acceptWebhookEvent(line.route, admissionInput(line, id)),
      );
    const [first, second, ...singles] = await Promise.all([
      send(controller, forward),
      send(controller, backward),
      ...single,
    ]);
    const accepted =
      first.count +
      second.count +
      singles.filter(({ duplicate }) => !duplicate).length;
    assert.equal(accepted, ids.length, "Each shared event is accepted once");
    assert.equal(
      first.duplicates +
        second.duplicates +
        singles.filter(({ duplicate }) => duplicate).length,
      36,
    );
  }
  assert.equal((await stored(admin, line)).length, 360);
}

async function verifyPause({ admin, rival, tenants, controller, statements }) {
  const line = await connect(admin, tenants);
  const waiting = names("waiting", 10);
  await rival.query("BEGIN");
  await rival.query("SELECT set_config('app.tenant_id',$1,true)", [
    line.tenantId,
  ]);
  await rival.query("UPDATE connections SET state='PAUSED' WHERE id=$1", [
    line.connectionId,
  ]);
  const raced = outcome(send(controller, webhook(line, waiting.map(message))));
  try {
    await pollFor(
      () => waitsFor(admin, rival),
      "The group must wait for the pause in progress",
      5_000,
      25,
    );
  } finally {
    await rival.query("COMMIT");
  }
  assert.equal((await raced).error?.getStatus?.(), NOT_FOUND);
  assert.deepEqual(await storedIds(admin, line), []);
  await setState(admin, line, "WORKING");

  const admitted = names("admitted", 10);
  await rival.query("BEGIN");
  await rival.query("SELECT set_config('app.tenant_id',$1,true)", [
    line.tenantId,
  ]);
  await rival.query("SELECT 1 FROM provider_sessions WHERE id=$1 FOR UPDATE", [
    line.sessionId,
  ]);
  const first = outcome(send(controller, webhook(line, admitted.map(message))));
  try {
    await pollFor(
      () =>
        lockConnection(admin, line).then(
          () => false,
          (error) => error.code === "55P03",
        ),
      "The group did not hold the connection",
      5_000,
      25,
    );
  } finally {
    await rival.query("COMMIT");
  }
  assert.equal(
    (await first).value?.count,
    admitted.length,
    "A pause waits for the group being admitted",
  );
  await lockConnection(admin, line);

  // Between two groups a pause gets in; the second group is refused, the first stays.
  const split = names("split", GROUP + 10);
  statements.onCommit = async () => {
    statements.onCommit = undefined;
    await setState(admin, line, "PAUSED");
  };
  await refused(send(controller, webhook(line, split.map(message))), NOT_FOUND);
  assert.deepEqual(
    (await storedIds(admin, line)).slice(admitted.length),
    split.slice(0, GROUP),
  );
}

async function verifyTwoTenants({ admin, tenants, controller, database }) {
  const [left, right] = [
    await connect(admin, tenants),
    await connect(admin, tenants),
  ];
  const ids = names("shared", 12);
  const body = webhook(left, ids.map(message));
  body.entry.push(...webhook(right, ids.map(message)).entry);
  assert.deepEqual(await send(controller, body), {
    accepted: true,
    count: 24,
    duplicates: 0,
    unrouted: 0,
  });
  assert.deepEqual(await storedIds(admin, left), ids);
  assert.deepEqual(await storedIds(admin, right), ids);

  const foreign = await database.acceptWebhookEvents(
    { ...left.route, tenant_id: right.tenantId },
    names("foreign", 3).map((id) => admissionInput(left, id)),
  );
  assert.deepEqual(foreign.accepted, []);
  assert.equal(
    foreign.error?.getStatus?.(),
    NOT_FOUND,
    "Another workspace cannot admit events for this connection",
  );
  const probe = await database.acceptWebhookEvents(
    { ...left.route, tenant_id: right.tenantId },
    ids.slice(0, 3).map((id) => admissionInput(left, id)),
  );
  assert.equal(
    probe.error?.getStatus?.(),
    NOT_FOUND,
    "Another workspace cannot learn that an event is stored",
  );
  assert.equal(
    (await stored(admin, left)).length + (await stored(admin, right)).length,
    24,
  );
}

async function verifyLookup({ admin, tenants, controller, database }) {
  const line = await connect(admin, tenants);
  const history = names("history", 200);
  await send(controller, webhook(line, history.map(message)));
  await admin.query("ANALYZE event_inbox");
  const readCounts = async (client) =>
    (
      await client.query(
        "SELECT seq_tup_read::int AS seq, idx_tup_fetch::int AS idx FROM pg_stat_xact_all_tables WHERE relid='public.event_inbox'::regclass",
      )
    ).rows[0];
  // Measure deltas inside one transaction: in PostgreSQL 15+, seq_tup_read and
  // idx_tup_fetch in pg_stat_xact_all_tables reflect unflushed backend counters
  // until pgstat_report_stat() flushes, so earlier checks on the pooled client
  // (such as verifyOverlappingWebhooks' 30 duplicate fetches) can still be
  // pending before this call runs.
  for (const mode of ["auto", "force_generic_plan"]) {
    const delta = await database.withTenant(line.tenantId, async (client) => {
      await client.query(`SET LOCAL plan_cache_mode = ${mode}`);
      const before = await readCounts(client);
      await client.query(
        "SELECT count(*) FROM app.begin_webhook_admission_batch($1,'META',$2,$3,$4,$4,NULL)",
        [
          line.connectionId,
          names("new", GROUP),
          line.route.hmac_secret_reference,
          line.phoneId,
        ],
      );
      const after = await readCounts(client);
      return { seq: after.seq - before.seq, idx: after.idx - before.idx };
    });
    assert.deepEqual(
      delta,
      { seq: 0, idx: 0 },
      `Looking up new events must not read the connection's stored events (${mode})`,
    );
  }
  const mixed = [...history.slice(0, 30), ...names("mixed", 15)];
  const mixedDelta = await database.withTenant(
    line.tenantId,
    async (client) => {
      const before = await readCounts(client);
      await client.query(
        "SELECT count(*) FROM app.begin_webhook_admission_batch($1,'META',$2,$3,$4,$4,NULL)",
        [
          line.connectionId,
          mixed,
          line.route.hmac_secret_reference,
          line.phoneId,
        ],
      );
      const after = await readCounts(client);
      return { seq: after.seq - before.seq, idx: after.idx - before.idx };
    },
  );
  assert.deepEqual(
    mixedDelta,
    { seq: 0, idx: 30 },
    "A mixed batch must look up duplicates in a single pass without re-reading them",
  );
}

async function verifyPrivileges({ admin }) {
  const { rows } =
    await admin.query(`SELECT routine.prosecdef AS definer,routine.proconfig AS config,
      has_function_privilege('wasalx_app',routine.oid,'EXECUTE') AS application,
      EXISTS(SELECT 1 FROM aclexplode(routine.proacl) grant_row WHERE grant_row.grantee=0) AS everyone
    FROM pg_proc routine WHERE routine.oid='app.begin_webhook_admission_batch(uuid,text,text[],text,text,text,text)'::regprocedure`);
  assert.deepEqual(rows, [
    {
      definer: false,
      config: ["search_path=pg_catalog, public, app, pg_temp"],
      application: true,
      everyone: false,
    },
  ]);
}

function names(prefix, count) {
  const suffix = randomUUID().slice(0, 8);
  return Array.from(
    { length: count },
    (_, index) => `wamid.${prefix}-${suffix}-${String(index).padStart(3, "0")}`,
  );
}

function message(id) {
  return {
    id,
    from: "12025550123",
    timestamp: TIMESTAMP,
    type: "text",
    text: { body: "Synthetic" },
  };
}

function status(id) {
  return {
    id,
    recipient_id: "12025550123",
    timestamp: TIMESTAMP,
    status: "delivered",
  };
}

function webhook(line, items) {
  const messages = items.filter((item) => !item.status);
  const statuses = items.filter((item) => item.status);
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: line.wabaId,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: line.phoneId },
              ...(messages.length ? { messages } : {}),
              ...(statuses.length ? { statuses } : {}),
            },
          },
        ],
      },
    ],
  };
}

function admissionInput(line, id) {
  const payload = { entry: webhook(line, [message(id)]).entry };
  return {
    providerEventId: id,
    eventType: "messages",
    payload,
    payloadSha256: createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex"),
    routeKey: line.phoneId,
    providerSessionKey: line.phoneId,
    providerEngine: "CLOUD_API",
  };
}

function send(controller, body) {
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = createHmac("sha256", APP_SECRET)
    .update(rawBody)
    .digest("hex");
  return controller.meta(
    { rawBody, headers: { "x-hub-signature-256": `sha256=${signature}` } },
    JSON.parse(rawBody),
  );
}

async function connect(admin, tenants, account) {
  const tenantId = randomUUID(),
    connectionId = randomUUID(),
    sessionId = randomUUID();
  const phoneId = String(randomInt(1e11, 1e12)),
    wabaId = account?.wabaId ?? String(randomInt(1e11, 1e12));
  const reference = `secret://${tenantId}/connections/${connectionId}/meta`;
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Meta batch gate',$2,'ACTIVE')",
    [tenantId, `meta-batch-${tenantId}`],
  );
  tenants.push(tenantId);
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference) VALUES($1,$2,'Meta batch gate','META','CLOUD_API','WORKING',$3)",
      [connectionId, tenantId, reference],
    );
    await admin.query(
      "INSERT INTO provider_sessions(id,tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state,provider_state_data) VALUES($1,$2,$3,$4,'WORKING',$5,'ACTIVE',$6)",
      [
        sessionId,
        tenantId,
        connectionId,
        phoneId,
        `meta-cloud://${wabaId}/${phoneId}`,
        { wabaId },
      ],
    );
    await admin.query(
      "INSERT INTO webhook_routes(tenant_id,connection_id,provider,external_key,hmac_secret_reference,state) VALUES($1,$2,'META',$3,$4,'ACTIVE')",
      [tenantId, connectionId, phoneId, reference],
    );
  });
  return {
    tenantId,
    connectionId,
    sessionId,
    phoneId,
    wabaId,
    route: {
      tenant_id: tenantId,
      connection_id: connectionId,
      provider: "META",
      hmac_secret_reference: reference,
    },
  };
}

async function stored(admin, line) {
  return (
    await admin.query(
      `SELECT id,provider_event_id,event_type,payload,payload_sha256,status,meta_direct_asset,meta_direct_identity_change,
      meta_direct_identity_transition,meta_routing_evidence,meta_webhook_app_id,received_at::text AS received
    FROM event_inbox WHERE tenant_id=$1 AND connection_id=$2 ORDER BY available_at,received_at`,
      [line.tenantId, line.connectionId],
    )
  ).rows;
}

async function storedIds(admin, line) {
  return (await stored(admin, line)).map((row) => row.provider_event_id);
}

function itemId(row) {
  const value = row.payload.entry[0].changes[0].value;
  return (value.messages ?? value.statuses)[0].id;
}

function setState(admin, line, state) {
  return withFixtureTenant(admin, line.tenantId, () =>
    admin.query("UPDATE connections SET state=$1 WHERE id=$2", [
      state,
      line.connectionId,
    ]),
  );
}

function heardFrom(admin, line, at) {
  return withFixtureTenant(admin, line.tenantId, () =>
    admin.query(
      `UPDATE connections SET last_provider_event_at=${at} WHERE id=$1`,
      [line.connectionId],
    ),
  );
}

function lockConnection(client, line) {
  return withFixtureTenant(client, line.tenantId, () =>
    client.query("SELECT 1 FROM connections WHERE id=$1 FOR UPDATE NOWAIT", [
      line.connectionId,
    ]),
  );
}

async function waitsFor(admin, rival) {
  return (
    await admin.query(
      "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS waiting",
      [rival.processID],
    )
  ).rows[0].waiting;
}

function outcome(promise) {
  return promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
}

function refused(promise, code) {
  return assert.rejects(promise, (error) => error.getStatus?.() === code);
}

/** Every statement the service sends, on any connection of its pool. */
function recordStatements(pool) {
  const statements = [];
  const recorded = new WeakSet();
  pool.on("connect", (client) => {
    if (recorded.has(client)) return;
    recorded.add(client);
    const query = client.query.bind(client);
    client.query = (...args) => {
      const sql = String(args[0]?.text ?? args[0]).trim();
      statements.push(sql);
      const result = query(...args);
      const after = sql === "COMMIT" ? statements.onCommit : undefined;
      return after && typeof result?.then === "function"
        ? result.then(async (value) => {
            await after();
            return value;
          })
        : result;
    };
  });
  return statements;
}
