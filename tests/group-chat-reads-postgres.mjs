import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { ZammadGroupWorkspaceController } from "../services/control-api/dist/group-workspace.controller.js";

const MESSAGES = 320;
const OTHER_DELIVERIES = 400;
const PAGE = 50;
// Each read may examine a fixed number of rows, however long the history is. Comparing every message with every
// delivery or every other message of this fixture examines far more.
const ROW_BUDGET = 1_500;
const REACTION = "application/vnd.wasalx.whatsapp-reaction";
const TABLES = [
  "group_workspace_read_cursors",
  "delivery_ticket_links",
  "delivery_outbox",
  "message_links",
  "normalized_messages",
  "event_inbox",
  "group_workspace_participants",
  "group_workspace_settings",
  "whatsapp_groups",
  "connections",
  "tenant_settings",
];
const SCANS = new Set([
  "Seq Scan",
  "Index Scan",
  "Index Only Scan",
  "Bitmap Heap Scan",
]);

/** Opening a group chat must read the shown part of it, not the whole workspace, and show the same messages. */
export async function verifyGroupChatReads({ adminUrl, appUrl }) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl, options: "-c jit=off" });
  const chats = [fixture("own"), fixture("foreign")];
  await Promise.all([admin.connect(), app.connect()]);
  try {
    // Both workspaces use the same external group, message and participant IDs.
    for (const chat of chats) await seed(admin, chat);
    await admin.query(
      `VACUUM ANALYZE ${TABLES.filter((table) => table !== "tenant_settings").join(", ")}`,
    );
    const rowsExamined = await verifyRowBudget(app, chats[0]);
    await verifyHistory(app, chats[0]);
    await verifyAccess(app, chats);
    return { messages: MESSAGES, deliveries: OTHER_DELIVERIES, rowsExamined };
  } finally {
    try {
      await cleanup(admin, chats);
    } finally {
      await Promise.all([admin.end(), app.end()]);
    }
  }
}

function fixture(label) {
  return {
    label,
    tenant: randomUUID(),
    user: randomUUID(),
    connection: randomUUID(),
    chat: randomUUID(),
    other: randomUUID(),
    restricted: randomUUID(),
    empty: randomUUID(),
  };
}

/** Runs each read as the application role in one tenant transaction, as DatabaseService does. */
function controllerFor(app, chat, { claims = {}, statements } = {}) {
  const rows = async (tenant, sql, values) => {
    statements?.push({ tenant, sql, values });
    return inTenant(
      app,
      tenant,
      async () => (await app.query(sql, values)).rows,
    );
  };
  const identity = {
    tenantId: chat.tenant,
    userId: "77",
    groupIds: [],
    groupAdmin: false,
    instanceId: "11000000-0000-4000-8000-000000000001",
    ...claims,
  };
  return new ZammadGroupWorkspaceController(
    { rows },
    { verify: async () => identity },
    {},
  );
}

async function inTenant(app, tenant, run) {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    return await run();
  } finally {
    await app.query("ROLLBACK");
  }
}

async function verifyRowBudget(app, chat) {
  const middle = messageId(chat, MESSAGES / 2);
  const reads = {
    firstPage: (api) =>
      api.messages("test", chat.chat, undefined, String(PAGE)),
    laterPage: (api) => api.messages("test", chat.chat, middle, String(PAGE)),
    context: (api) => api.context("test", chat.chat, middle),
    source: (api) => api.source("test", chat.chat, middle),
    participants: (api) => api.participants("test", chat.chat, undefined),
    tickets: (api) => api.tickets("test", chat.chat, undefined, undefined),
    ticketContext: (api) => api.ticketMessageContext("test", "7"),
    groups: (api) => api.groups("test"),
    conversations: (api) => api.conversations("test", { limit: PAGE }),
  };
  const examined = {};
  for (const [name, read] of Object.entries(reads)) {
    const statements = [];
    await read(controllerFor(app, chat, { statements }));
    examined[name] = 0;
    for (const { tenant, sql, values } of statements)
      examined[name] += await inTenant(app, tenant, async () => {
        const { rows } = await app.query(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
          values,
        );
        return rowsScanned(rows[0]["QUERY PLAN"][0].Plan);
      });
    assert(
      examined[name] <= ROW_BUDGET,
      `${name} examined ${examined[name]} rows, more than ${ROW_BUDGET}`,
    );
  }
  return examined;
}

function rowsScanned(node) {
  const own = SCANS.has(node["Node Type"])
    ? ((node["Actual Rows"] ?? 0) +
        (node["Rows Removed by Filter"] ?? 0) +
        (node["Rows Removed by Index Recheck"] ?? 0)) *
      (node["Actual Loops"] ?? 1)
    : 0;
  return (node.Plans ?? []).reduce(
    (total, child) => total + rowsScanned(child),
    own,
  );
}

async function verifyHistory(app, chat) {
  const api = controllerFor(app, chat);
  const shown = [];
  for (let before; ; before = shown.at(-1).id) {
    const page = await api.messages("test", chat.chat, before, "37");
    if (page.length === 0) break;
    shown.push(...page);
  }
  // Every third second holds three messages, so pages also break between equal times.
  const expected = Array.from({ length: MESSAGES }, (_, index) => index + 1)
    .filter((n) => !isRedacted(n))
    .sort((a, b) => second(b) - second(a) || b - a)
    .map((n) => messageId(chat, n));
  assert.deepEqual(
    shown.map((message) => message.id),
    expected,
    "paging shows each visible message once, newest first",
  );

  const byId = new Map(shown.map((message) => [message.id, message]));
  const at = (n) => byId.get(messageId(chat, n));
  assert.equal(
    at(QUOTES.bare).quoted_external_message_id,
    externalId(10),
    "a bare quote resolves to its message",
  );
  assert.equal(
    at(QUOTES.otherParticipant).quoted_external_message_id,
    externalId(20),
    "a quote that names another participant resolves to its message",
  );
  assert.equal(
    at(QUOTES.redacted).quoted_external_message_id,
    bareId(REDACTED[0]),
    "a quote never resolves to a redacted message",
  );
  assert.deepEqual(
    [at(30).reaction_requested_emoji, at(30).reaction_active_emoji],
    ["❤️", "👍"],
    "the latest reaction and the latest sent reaction are shown",
  );
  assert.equal(at(31).reaction_requested_emoji, null);

  const context = await api.context("test", chat.chat, messageId(chat, 200));
  const start = expected.indexOf(messageId(chat, 200));
  assert.deepEqual(
    context.map((message) => message.id),
    expected.slice(start - 10, start + 11).reverse(),
    "the context is the ten messages on each side",
  );
  await assert.rejects(
    api.context("test", chat.chat, messageId(chat, REDACTED[0])),
    { status: 404 },
  );
  assert.equal(
    (await api.participants("test", chat.chat, undefined)).length,
    7,
    "each sender is listed once",
  );
}

async function verifyAccess(app, [own, foreign]) {
  const api = controllerFor(app, own);
  assert.deepEqual(await api.messages("test", own.empty), []);
  for (const group of [own.restricted, foreign.chat])
    await assert.rejects(api.messages("test", group), { status: 404 });
  assert.deepEqual(
    await api.messages("test", own.chat, messageId(foreign, 200)),
    [],
    "a cursor of another workspace finds nothing",
  );
  const text = JSON.stringify([
    await api.messages("test", own.chat),
    await api.conversations("test", { limit: PAGE }),
  ]);
  assert(text.includes("own message") && !text.includes("foreign message"));
}

const REDACTED = [100, 101, 319];
const QUOTES = { bare: 311, otherParticipant: 312, redacted: 313 };
const GROUP = "120363000000000077@g.us";
const isRedacted = (n) => REDACTED.includes(n);
const second = (n) => Math.floor(n / 3);
const bareId = (n) => `SYNTHETIC${String(n).padStart(6, "0")}`;
const externalId = (n) => `false_${GROUP}_${bareId(n)}_${participant(n)}`;
const participant = (n) => `1202555010${n % 7}@c.us`;
const messageId = (chat, n) =>
  `${chat.tenant.slice(0, 24)}${n.toString(16).padStart(12, "0")}`;

async function seed(admin, chat) {
  const { tenant, connection } = chat;
  await admin.query("BEGIN");
  try {
    // Bulk rows only: the triggers of these tables are covered by their own scenarios.
    await admin.query("SET LOCAL session_replication_role='replica'");
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Group reads',$2,'ACTIVE')",
      [tenant, `group-reads-${tenant}`],
    );
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1::uuid,$1::text,$1::text||'@example.invalid','Group reads')",
      [chat.user],
    );
    await admin.query(
      "INSERT INTO tenant_settings(tenant_id,group_workspace_enabled) VALUES($1,true)",
      [tenant],
    );
    await admin.query(
      "INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference) VALUES($1,$2,'Group reads','WAHA','GOWS','WORKING',$3)",
      [
        connection,
        tenant,
        `secret://${tenant}/connections/${connection}/group-reads`,
      ],
    );
    for (const [group, external] of [
      [chat.chat, GROUP],
      [chat.other, "120363000000000078@g.us"],
      [chat.restricted, "120363000000000079@g.us"],
      [chat.empty, "120363000000000080@g.us"],
    ]) {
      await admin.query(
        "INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name) VALUES($1,$2,$3,$4,'Group reads')",
        [group, tenant, connection, external],
      );
      await admin.query(
        `INSERT INTO group_workspace_settings(tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
          VALUES($1,$2,true,'2026-01-01T00:00:00Z',90,$3,$4)`,
        [
          tenant,
          group,
          group === chat.restricted ? "RESTRICTED" : "ALL_AGENTS",
          chat.user,
        ],
      );
    }
    await seedMessages(admin, chat);
    await seedDeliveries(admin, chat);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

async function seedMessages(admin, { label, tenant, connection }) {
  const numbers = Array.from({ length: MESSAGES }, (_, index) => index + 1);
  const ids = numbers.map((n) => messageId({ tenant }, n));
  const quotes = numbers.map((n) => {
    if (n === QUOTES.bare) return bareId(10);
    if (n === QUOTES.otherParticipant)
      return `false_${GROUP}_${bareId(20)}_999999999@lid`;
    if (n === QUOTES.redacted) return bareId(REDACTED[0]);
    return n % 5 === 0 && n > 5 ? bareId(n - 5) : null;
  });
  await admin.query(
    `INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,provider_event_id_sha256,event_type,payload,payload_sha256,status)
      SELECT id,$1,$2,'WAHA',id::text,app.webhook_event_id_sha256($1,$2,'WAHA',id::text),'message','{}',id::text,'PROCESSED' FROM unnest($3::uuid[]) id`,
    [tenant, connection, ids],
  );
  await admin.query(
    `INSERT INTO normalized_messages(id,tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,external_participant_id,
        participant_name,message_text,quoted_external_message_id,provider_timestamp,provider_metadata,processing_status,history_captured_at)
      SELECT row.id,$1,row.id,$2,row.external_id,$3,row.participant,'Synthetic sender',$4||' message',row.quote,
        timestamptz '2026-02-01T00:00:00Z'+row.at*interval '1 second','{}','COMPLETE',timestamptz '2026-02-01T00:00:00Z'
      FROM unnest($5::uuid[],$6::text[],$7::text[],$8::text[],$9::integer[]) AS row(id,external_id,participant,quote,at)`,
    [
      tenant,
      connection,
      GROUP,
      label,
      ids,
      numbers.map(externalId),
      numbers.map(participant),
      quotes,
      numbers.map(second),
    ],
  );
  await admin.query(
    `INSERT INTO message_links(tenant_id,connection_id,external_message_id,zammad_ticket_id,zammad_article_id,direction)
      SELECT $1,$2,external_id,'7',(1000+n)::text,'INBOUND' FROM unnest($3::text[]) WITH ORDINALITY AS row(external_id,n)`,
    [tenant, connection, [40, 41, 42].map(externalId)],
  );
}

async function seedDeliveries(admin, chat) {
  const { tenant, connection } = chat;
  await admin.query(
    `INSERT INTO delivery_outbox(tenant_id,connection_id,group_workspace_group_id,delivery_origin,message_body,content_type,idempotency_key,
        state,external_message_id,external_message_id_sha256,created_at)
      SELECT $1,$2,$3,'GROUP_WORKSPACE','Other group','text/plain','other-'||n,'SENT','true_120363000000000078@g.us_OTHER'||n,
        app.delivery_external_message_sha256($1,$2,'true_120363000000000078@g.us_OTHER'||n),timestamptz '2026-02-01T00:00:00Z'+n*interval '1 second'
      FROM generate_series(1,$4::integer) n`,
    [tenant, connection, chat.other, OTHER_DELIVERIES],
  );
  // A privacy deletion keeps only the digest of the message it removed.
  await admin.query(
    `INSERT INTO delivery_outbox(tenant_id,connection_id,delivery_origin,message_body,content_type,idempotency_key,state,
        external_message_id_sha256,content_redacted_at)
      SELECT $1,$2,'TICKET','','text/plain','redacted-'||id,'SENT',app.delivery_external_message_sha256($1,$2,id),now() FROM unnest($3::text[]) id`,
    [tenant, connection, REDACTED.map(externalId)],
  );
  for (const [emoji, state, minute] of [
    ["😂", "SENT", 1],
    ["👍", "SENT", 2],
    ["❤️", "QUEUED", 3],
  ])
    await admin.query(
      `INSERT INTO delivery_outbox(tenant_id,connection_id,group_workspace_group_id,delivery_origin,message_body,content_type,
          reply_to_message_id,idempotency_key,state,created_at)
        VALUES($1,$2,$3,'GROUP_WORKSPACE',$4,$5,$6,$7,$8,timestamptz '2026-02-02T00:00:00Z'+$9*interval '1 minute')`,
      [
        tenant,
        connection,
        chat.chat,
        emoji,
        REACTION,
        externalId(30),
        `reaction-${minute}`,
        state,
        minute,
      ],
    );
}

async function cleanup(admin, chats) {
  const tenants = chats.map((chat) => chat.tenant);
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role='replica'");
    for (const table of TABLES)
      await admin.query(
        `DELETE FROM ${table} WHERE tenant_id=ANY($1::uuid[])`,
        [tenants],
      );
    await admin.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [
      chats.map((chat) => chat.user),
    ]);
    await admin.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      tenants,
    ]);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}
