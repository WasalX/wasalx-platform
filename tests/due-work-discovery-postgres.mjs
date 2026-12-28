import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Client } from "pg";

const CURRENT = "app.list_due_worker_tenants";
// The definition that this change replaced, created only inside this test's transaction.
const BEFORE = "app.list_due_worker_tenants_before";
const BACKLOG = 3_000;
const WRITTEN_TABLES = [
  "tenants",
  "retention_policies",
  "zammad_instances",
  "connections",
  "provider_sessions",
  "group_bindings",
  "group_workspace_settings",
  "bot_conversations",
  "event_inbox",
  "delivery_outbox",
  "zammad_status_outbox",
  "zammad_conversation_state_outbox",
  "bot_action_jobs",
  "bot_handoff_jobs",
  "connection_operations",
  "privacy_jobs",
  "client_routing_sync_jobs",
];
const id = (kind, tenant, row = 1) =>
  `d0e${kind}-${String(tenant).padStart(4, "0")}-4000-8000-${String(row).padStart(12, "0")}`;
const tenantId = (tenant) => id("00001", tenant);

const lease = { expired: -1, live: 60 };
const event = (minutes, status = "ACCEPTED", held) => ({
  table: "event_inbox",
  minutes,
  state: status,
  held,
});
const message = (minutes, state = "QUEUED", held, route = "binding") => ({
  table: "delivery_outbox",
  minutes,
  state,
  held,
  route,
});
const job = (table, minutes, state = "QUEUED", held) => ({
  table,
  minutes,
  state,
  held,
});

/** Each workspace, its work (due that many minutes ago; negative is in the future) and what must be listed. */
const WORKSPACES = [
  ["idle", {}, [], {}],
  // Every job type alone.
  ["inbound", {}, [event(900)], { inbound: 900 }],
  ["delivery", {}, [message(890)], { delivery: 890 }],
  ["ticket status", {}, [job("zammad_status_outbox", 880)], { delivery: 880 }],
  [
    "conversation state",
    {},
    [job("zammad_conversation_state_outbox", 870)],
    { delivery: 870 },
  ],
  ["bot action", {}, [job("bot_action_jobs", 860)], { delivery: 860 }],
  ["bot handoff", {}, [job("bot_handoff_jobs", 850)], { delivery: 850 }],
  ["connection", {}, [job("connection_operations", 840)], { connection: 840 }],
  ["privacy job", {}, [job("privacy_jobs", 830)], { privacy: 830 }],
  ["retention sweep", { sweep: 820 }, [], { privacy: 820 }],
  ["routing", {}, [job("client_routing_sync_jobs", 810)], { routing: 810 }],
  // Retries alone.
  ["retried event", {}, [event(808, "FAILED_RETRYABLE")], { inbound: 808 }],
  [
    "retried delivery",
    {},
    [message(807, "FAILED_RETRYABLE")],
    { delivery: 807 },
  ],
  [
    "retried connection work",
    {},
    [job("connection_operations", 806, "FAILED_RETRYABLE")],
    { connection: 806 },
  ],
  // All together: one row for each type, at its oldest due time.
  [
    "everything",
    { sweep: 700 },
    [
      event(790),
      event(795, "FAILED_RETRYABLE"),
      message(780),
      message(770, "FAILED_RETRYABLE"),
      job("zammad_status_outbox", 785),
      job("bot_action_jobs", 760),
      job("bot_handoff_jobs", 750),
      job("connection_operations", 740),
      job("privacy_jobs", 730),
      job("client_routing_sync_jobs", 720),
    ],
    {
      inbound: 795,
      delivery: 785,
      connection: 740,
      privacy: 730,
      routing: 720,
    },
  ],
  // Leases.
  [
    "expired leases",
    {},
    [
      event(690, "PROCESSING", lease.expired),
      message(680, "SENDING", lease.expired),
      job("connection_operations", 670, "RUNNING", lease.expired),
      job("privacy_jobs", 660, "RUNNING", lease.expired),
      job("client_routing_sync_jobs", 650, "RUNNING", lease.expired),
    ],
    {
      inbound: 690,
      delivery: 680,
      connection: 670,
      privacy: 660,
      routing: 650,
    },
  ],
  [
    "expired claim",
    {},
    [message(640, "CLAIMED", lease.expired)],
    { delivery: 640 },
  ],
  [
    "expired leases with a later due time",
    {},
    [
      event(-30, "PROCESSING", lease.expired),
      message(-20, "SENDING", lease.expired),
    ],
    { inbound: -30, delivery: -20 },
  ],
  // A lease without an end never expires.
  [
    "leases without an end",
    {},
    [
      event(690, "PROCESSING", null),
      message(690, "CLAIMED", null),
      message(690, "SENDING", null),
    ],
    {},
  ],
  // Due times at the ends of time: minutes of Infinity is '-infinity', and the reverse.
  [
    "always due",
    {},
    [event(Infinity), message(Infinity)],
    { inbound: Infinity, delivery: Infinity },
  ],
  [
    "never due",
    { sweep: -Infinity },
    [
      event(-Infinity),
      message(-Infinity),
      message(-Infinity, "FAILED_RETRYABLE"),
      job("connection_operations", -Infinity),
    ],
    {},
  ],
  [
    "never due but the lease expired",
    {},
    [
      event(-Infinity, "PROCESSING", lease.expired),
      message(-Infinity, "SENDING", lease.expired),
      message(-Infinity, "CLAIMED", lease.expired),
    ],
    { inbound: -Infinity, delivery: -Infinity },
  ],
  [
    "live leases",
    {},
    [
      event(690, "PROCESSING", lease.live),
      message(690, "SENDING", lease.live),
      message(690, "CLAIMED", lease.live),
      job("zammad_status_outbox", 690, "QUEUED", lease.live),
      job("bot_action_jobs", 690, "RUNNING", lease.live),
      job("bot_handoff_jobs", 690, "RUNNING", lease.live),
      job("connection_operations", 690, "RUNNING", lease.live),
    ],
    {},
  ],
  [
    "future work",
    { sweep: -10 },
    [
      event(-10),
      message(-10),
      message(-10, "FAILED_RETRYABLE"),
      job("connection_operations", -10),
      job("privacy_jobs", -10),
    ],
    {},
  ],
  // Finished or blocked work.
  [
    "terminal work",
    {},
    [
      event(600, "PROCESSED"),
      event(600, "QUARANTINED"),
      message(600, "SENT"),
      message(600, "READ"),
      message(600, "FAILED_TERMINAL"),
      message(600, "OUTCOME_UNKNOWN"),
      message(600, "PRIVACY_CANCELLED"),
      job("privacy_jobs", 600, "BLOCKED_LEGAL_HOLD"),
    ],
    {},
  ],
  // Workspace states.
  [
    "provisioning",
    { state: "PROVISIONING", sweep: 590 },
    [
      event(589),
      message(588),
      job("privacy_jobs", 590),
      job("client_routing_sync_jobs", 590),
      job("connection_operations", 587),
    ],
    { inbound: 589, delivery: 588, connection: 587 },
  ],
  ...["SUSPENDED", "DELETING"].map((state) => [
    state.toLowerCase(),
    { state, sweep: 580 },
    [
      event(580),
      message(580),
      message(580, "SENDING", lease.expired),
      job("zammad_status_outbox", 580),
      job("connection_operations", 580),
      job("privacy_jobs", 580),
      job("client_routing_sync_jobs", 580),
    ],
    {},
  ]),
  // Everything a queued or claimed message needs before it can go out. A send that never reported
  // back must still be settled, whatever the settings are.
  ...[
    ["paused connection", { connection: "PAUSED" }],
    ["revoked connection", { connection: "REVOKED" }],
    ["session not working", { session: "FAILED" }],
    ["retired session", { ownership: "RETIRED" }],
    ["help desk down", { zammad: "FAILED" }],
    ["no help desk", { zammad: null }],
    ["no retention policy", { policy: false }],
  ].flatMap(([name, settings], index) => {
    const blocked = [message(570), message(569, "CLAIMED", lease.expired)];
    const unsettled = message(560 - index, "SENDING", lease.expired);
    return [
      [name, settings, blocked, {}],
      [
        `${name}, unsettled send`,
        settings,
        [...blocked, unsettled],
        { delivery: unsettled.minutes },
      ],
    ];
  }),
  // Routes. A blocked route must not hide a newer message on a usable one.
  [
    "inactive group",
    {},
    [message(550, "QUEUED", undefined, "inactiveBinding")],
    {},
  ],
  [
    "inactive group first",
    {},
    [
      message(549, "QUEUED", undefined, "inactiveBinding"),
      message(540, "QUEUED", undefined, "missingBinding"),
      message(530),
    ],
    { delivery: 530 },
  ],
  [
    "captured group",
    {},
    [message(520, "QUEUED", undefined, "workspace")],
    { delivery: 520 },
  ],
  [
    "group no longer captured",
    {},
    [message(515, "QUEUED", undefined, "uncaptured")],
    {},
  ],
  [
    "direct chat",
    {},
    [message(510, "QUEUED", undefined, "conversation")],
    { delivery: 510 },
  ],
  [
    "missing direct chat",
    {},
    [message(505, "QUEUED", undefined, "missingConversation")],
    {},
  ],
  [
    "second connection works",
    { connection: "PAUSED", spare: true },
    [message(500), { ...message(490), spare: true }],
    { delivery: 490 },
  ],
  // Equal due times are ordered by workspace, then by type.
  ["tie one", {}, [event(480), message(480)], { inbound: 480, delivery: 480 }],
  ["tie two", {}, [event(480)], { inbound: 480 }],
].map(([name, settings, work, listed], index) => ({
  tenant: index + 1,
  name,
  settings,
  work,
  listed,
}));

/**
 * Which workspaces have due work decides who gets served, so this compares the function with fixed
 * expected rows and with the version it replaced. Everything runs in one transaction that is rolled back.
 */
export async function verifyDueWorkDiscovery({ adminUrl, workerConfig }) {
  const admin = new Client({ connectionString: adminUrl });
  const worker = new Client(workerConfig);
  await Promise.all([admin.connect(), worker.connect()]);
  try {
    const {
      rows: [{ role }],
    } = await worker.query("SELECT current_user AS role");
    assert.equal(role, "wasalx_connector_worker");
    await verifyFunctionSecurity(admin);
    await admin.query("BEGIN");
    try {
      await createPrevious(
        admin,
        role,
        "0123_zammad_direct_conversation_projection.sql",
        CURRENT,
        BEFORE,
      );
      await admin.query(`ALTER FUNCTION ${BEFORE}(integer) SET jit=off`);
      const run = async (name, limit) => {
        await admin.query(`SET LOCAL ROLE ${role}`);
        const { rows } = await admin.query(
          `SELECT tenant_id,work_type FROM ${name}($1)`,
          [limit],
        );
        await admin.query("RESET ROLE");
        return rows;
      };
      const compare = async (label) => {
        for (const limit of [1, 2, 7, 200, 1_000])
          assert.deepEqual(
            await run(CURRENT, limit),
            await run(BEFORE, limit),
            `${label}: the first ${limit} rows match the previous version`,
          );
      };
      await admin.query("SET LOCAL session_replication_role=replica");
      await compare("before any fixture");

      for (const workspace of WORKSPACES) await seedWorkspace(admin, workspace);
      await analyze(admin);
      const own = new Map(
        WORKSPACES.map(({ tenant, name }) => [tenantId(tenant), name]),
      );
      const listed = async (name) =>
        (await run(name, 1_000))
          .filter((row) => own.has(row.tenant_id))
          .map((row) => `${own.get(row.tenant_id)}: ${row.work_type}`);
      const expected = WORKSPACES.flatMap(({ tenant, name, listed: types }) =>
        Object.entries(types).map(([type, minutes]) => ({
          minutes,
          tenant,
          type,
          row: `${name}: ${type}`,
        })),
      )
        .sort(
          (a, b) =>
            // Not a subtraction: two infinite due times are equal.
            Number(b.minutes > a.minutes) - Number(b.minutes < a.minutes) ||
            a.tenant - b.tenant ||
            (a.type < b.type ? -1 : 1),
        )
        .map(({ row }) => row);
      assert.deepEqual(await listed(CURRENT), expected);
      assert.deepEqual(await listed(BEFORE), expected);
      await compare("every kind of work");

      const reads = await verifyBacklogReads(admin, run);
      await compare("one long backlog");
      const crowd = await verifyCrowd(admin, run);
      await compare("more workspaces than one page");
      const syncs = await verifyGroupSyncs(admin, role);
      return {
        workspaces: WORKSPACES.length,
        expected: expected.length,
        reads,
        crowd,
        syncs,
      };
    } finally {
      await admin.query("ROLLBACK");
      // A rollback keeps the dead rows, larger indexes and table sizes, which later plans would see.
      for (const table of WRITTEN_TABLES)
        await admin.query(`VACUUM (FULL) ${table}`);
    }
  } finally {
    await Promise.all([admin.end(), worker.end()]);
  }
}

async function verifyFunctionSecurity(admin) {
  for (const [name, config, result] of [
    [CURRENT, ["jit=off"], "TABLE(tenant_id uuid, work_type text)"],
    [SYNC, [], "integer"],
  ]) {
    const {
      rows: [settings],
    } = await admin.query(
      `SELECT pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS definer,p.provolatile AS volatility,p.proconfig AS config,
            pg_get_function_arguments(p.oid) AS arguments,pg_get_function_result(p.oid) AS result,
            ARRAY(SELECT grantee.rolname::text FROM aclexplode(p.proacl) acl JOIN pg_roles grantee ON grantee.oid=acl.grantee
                   WHERE acl.privilege_type='EXECUTE' ORDER BY 1) AS callers,
            EXISTS(SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee=0) AS public
       FROM pg_proc p WHERE p.oid='${name}(integer)'::regprocedure`,
    );
    assert.deepEqual(
      settings,
      {
        owner: "wasalx_scheduler_reader",
        definer: true,
        volatility: "v",
        config: [
          "search_path=pg_catalog, public, app",
          "row_security=off",
          ...config,
        ],
        arguments: "scan_limit integer DEFAULT 200",
        result,
        callers: [
          "wasalx_app",
          "wasalx_connector_worker",
          "wasalx_scheduler_reader",
        ],
        public: false,
      },
      name,
    );
  }
}

/** Creates the version of a function that `file` defined, under another name. */
async function createPrevious(admin, role, file, name, previous) {
  const sql = await readFile(
    new URL(`../services/control-api/migrations/${file}`, import.meta.url),
    "utf8",
  );
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  const end = sql.indexOf("\n$$;", start);
  assert.ok(start >= 0 && end > start, `${file} defines ${name}`);
  await admin.query(sql.slice(start, end + 4).replace(name, previous));
  await admin.query(
    `ALTER FUNCTION ${previous}(integer) OWNER TO wasalx_scheduler_reader`,
  );
  await admin.query(
    `GRANT EXECUTE ON FUNCTION ${previous}(integer) TO ${role}`,
  );
}

const analyze = (admin) =>
  admin.query(
    "ANALYZE tenants,event_inbox,delivery_outbox,connections,provider_sessions,group_bindings,zammad_instances,retention_policies",
  );

/** The scan stops at a workspace's first due row, and skips messages that no connection can send. */
async function verifyBacklogReads(admin, run) {
  for (const queue of ["delivery", "paused connection"])
    await seedBacklog(
      admin,
      WORKSPACES.find(({ name }) => name === queue).tenant,
    );
  await analyze(admin);
  const queueRows = async () =>
    Number(
      (
        await admin.query(
          `SELECT sum(seq_tup_read+COALESCE(idx_tup_fetch,0)) AS rows FROM pg_stat_xact_user_tables
            WHERE schemaname='public' AND relname IN ('event_inbox','delivery_outbox')`,
        )
      ).rows[0].rows,
    );
  const rowsRead = async (name) => {
    const before = await queueRows();
    await run(name, 200);
    return (await queueRows()) - before;
  };
  const [current, previous] = [await rowsRead(CURRENT), await rowsRead(BEFORE)];
  const bounded = (rows) => rows < BACKLOG / 5;
  assert.ok(
    bounded(current),
    `the scan read ${current} queue rows with ${BACKLOG} events and messages waiting in each of two workspaces`,
  );
  assert.equal(
    bounded(previous),
    false,
    `this limit must reject the previous version, which read ${previous} rows`,
  );
  return { current, previous };
}

/** With more due workspaces than a page holds, the ones that waited longest come first. */
async function verifyCrowd(admin, run) {
  const [first, count] = [1_001, 250];
  for (let tenant = first; tenant < first + count; tenant += 1)
    await seedWorkspace(admin, {
      tenant,
      name: `crowd ${tenant}`,
      settings: {},
      // Older than every other fixture with a time, and the highest number has waited longest.
      work: [message(1_000_000 + tenant)],
    });
  await analyze(admin);
  const { tenant: always } = WORKSPACES.find(
    ({ name }) => name === "always due",
  );
  assert.deepEqual(await run(CURRENT, 200), [
    ...["delivery", "inbound"].map((type) => ({
      tenant_id: tenantId(always),
      work_type: type,
    })),
    ...Array.from({ length: 198 }, (_, index) => ({
      tenant_id: tenantId(first + count - 1 - index),
      work_type: "delivery",
    })),
  ]);
  return count;
}

const SYNC = "app.queue_due_group_syncs";
const SYNC_BEFORE = "app.queue_due_group_syncs_before";
/** Connections, their latest work and whether the scan must queue a sync. The first ones sort first. */
const SYNCS = [
  ["failed in this window", { failed: true }, false],
  ["also failed in this window", { failed: true }, false],
  ["never synced", {}, true],
  ["degraded", { connection: "DEGRADED" }, true],
  ["synced an hour ago", { synced: 60 }, true],
  ["synced two hours ago", { synced: 120 }, true],
  ["synced recently", { synced: 5 }, false],
  ["already queued", { pending: "QUEUED" }, false],
  ["waiting to retry", { pending: "FAILED_RETRYABLE" }, false],
  ["paused", { connection: "PAUSED" }, false],
  ["revoked", { connection: "REVOKED" }, false],
  ["session not working", { session: "FAILED" }, false],
  ["retired session", { ownership: "RETIRED" }, false],
  ["suspended", { state: "SUSPENDED" }, false],
  ["provisioning", { state: "PROVISIONING" }, false],
  ["not WAHA", { provider: "META" }, false],
];

/** Connections that failed in this window may not use up the page. Otherwise the same ones are queued as before. */
async function verifyGroupSyncs(admin, role) {
  await createPrevious(
    admin,
    role,
    "0140_gows_group_lifecycle_safety.sql",
    SYNC,
    SYNC_BEFORE,
  );
  // Leave only this list's connections eligible. The transaction is rolled back.
  await admin.query("UPDATE connections SET state='PAUSED'");
  const names = new Map();
  for (const [index, [name, settings]] of SYNCS.entries()) {
    const tenant = 2_001 + index;
    names.set(id("00002", tenant), name);
    await seedWorkspace(admin, { tenant, name, settings, work: [] });
    if (settings.provider !== "META")
      await admin.query(
        "UPDATE connections SET provider='WAHA',engine='GOWS' WHERE id=$1",
        [id("00002", tenant)],
      );
    const add = (state, key, finished) =>
      admin.query(
        `INSERT INTO connection_operations(tenant_id,connection_id,state,operation_type,idempotency_key,payload,requested_by_type,requested_by_id,request_id,completed_at)
         VALUES($1,$2::uuid,$3,'SYNC_GROUPS',${key},'{}','SYSTEM','fixture','fixture',now()-$4::integer*interval '1 minute')`,
        [tenantId(tenant), id("00002", tenant), state, finished],
      );
    if (settings.synced) await add("SUCCEEDED", "'synced'", settings.synced);
    if (settings.pending) await add(settings.pending, "'pending'", null);
    // The next window too, in case one starts while this test runs.
    for (const window of settings.failed ? [0, 1] : [])
      await add(
        "FAILED_TERMINAL",
        `'automatic-group-sync:'||$2::uuid||':'||(floor(extract(epoch FROM statement_timestamp())/900)::bigint+${window})`,
        1,
      );
  }
  // Two scans in a row, with the connections that each one queued.
  const queue = async (name, limit) => {
    await admin.query("SAVEPOINT queue");
    const seen = new Set();
    const scans = [];
    for (let scan = 0; scan < 2; scan += 1) {
      await admin.query(`SET LOCAL ROLE ${role}`);
      const {
        rows: [{ queued }],
      } = await admin.query(`SELECT ${name}($1) AS queued`, [limit]);
      await admin.query("RESET ROLE");
      const added = (
        await admin.query(
          `SELECT connection_id FROM connection_operations
            WHERE idempotency_key LIKE 'automatic-group-sync:%' AND state='QUEUED' ORDER BY connection_id`,
        )
      ).rows
        .map((row) => names.get(row.connection_id))
        .filter((connection) => !seen.has(connection));
      added.forEach((connection) => seen.add(connection));
      assert.equal(queued, added.length);
      scans.push(added);
    }
    await admin.query("ROLLBACK TO SAVEPOINT queue");
    return scans;
  };
  const due = SYNCS.filter(([, , expected]) => expected).map(([name]) => name);
  assert.deepEqual(await queue(SYNC, 200), [due, []]);
  assert.deepEqual(await queue(SYNC_BEFORE, 200), [due, []]);
  assert.deepEqual(
    await queue(SYNC, 2),
    [
      ["never synced", "degraded"],
      ["synced an hour ago", "synced two hours ago"],
    ],
    "connections that were never synced go first, past the failed ones",
  );
  assert.deepEqual(
    await queue(SYNC_BEFORE, 2),
    [[], []],
    "the previous version stopped at the failed connections",
  );
  return due.length;
}

const due = "now()-$1::float8*interval '1 minute'";

async function seedWorkspace(admin, { tenant, name, settings, work }) {
  const at = tenantId(tenant);
  const connections = [
    [id("00002", tenant, 1), settings.connection ?? "WORKING"],
    ...(settings.spare ? [[id("00002", tenant, 2), "WORKING"]] : []),
  ];
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES($1::uuid,$2,'due-work-'||$1::text,$3)",
    [at, name, settings.state ?? "ACTIVE"],
  );
  if (settings.policy !== false)
    await admin.query(
      `INSERT INTO retention_policies(tenant_id,resolved_case_days,media_days,next_sweep_at) VALUES($2,90,30,${due})`,
      [settings.sweep ?? -1_440, at],
    );
  if (settings.zammad !== null)
    await admin.query(
      `INSERT INTO zammad_instances(tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES($1::uuid,'https://zammad.example.invalid','fixture',$2,'db-'||$1,'search-'||$1,'storage-'||$1,
         'secret://tenants/'||$1||'/zammad/service','secret://tenants/'||$1||'/zammad/privacy')`,
      [at, settings.zammad ?? "WORKING"],
    );
  for (const [connection, state] of connections) {
    await admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
       VALUES($1::uuid,$2::uuid,'Due work '||$1,'META','CLOUD_API',$3,'secret://'||$2||'/connections/'||$1||'/meta')`,
      [connection, at, state],
    );
    await admin.query(
      `INSERT INTO provider_sessions(tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state,retired_at)
       VALUES($1,$2::uuid,'due-work-'||$2::text,$3,'storage://'||$2::text,$4::text,CASE WHEN $4::text='RETIRED' THEN now() END)`,
      [
        at,
        connection,
        settings.session ?? "WORKING",
        settings.ownership ?? "ACTIVE",
      ],
    );
  }
  for (const [row, state] of [
    [1, "ACTIVE"],
    [2, "PAUSED"],
  ])
    await admin.query(
      `INSERT INTO group_bindings(id,tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,state,default_priority,assignment_mode,acknowledgement_template,agent_prefix,retention_days,routing_provider,routing_group_id)
       VALUES($1,$2,$3,$4,'2',$5,'normal','zammad_auto','Ticket #{ticket_number}','Agent:',90,'META',$3::uuid::text)`,
      [
        id("00003", tenant, row),
        at,
        id("00004", tenant, row),
        id("00005", tenant),
        state,
      ],
    );
  for (const [row, captured] of [
    [1, true],
    [2, false],
  ])
    await admin.query(
      `INSERT INTO group_workspace_settings(tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
       VALUES($1,$2,$3,CASE WHEN $3::boolean THEN now() END,90,'ALL_AGENTS',$4)`,
      [at, id("00004", tenant, row), captured, id("00006", tenant)],
    );
  if (work.some((item) => item.route === "conversation"))
    await admin.query(
      `INSERT INTO bot_conversations(id,tenant_id,assignment_id,connection_id,flow_version_id,external_chat_id,state,current_node_id,last_activity_at,normalized_reference)
       VALUES($1,$2,$3,$4,$5,'due-work@example.invalid','BOT','start',now(),'BOT-00000000D0E0')`,
      [
        id("00007", tenant),
        at,
        id("00008", tenant),
        connections[0][0],
        id("00009", tenant),
      ],
    );
  for (const [index, item] of work.entries())
    await INSERT[item.table](admin, tenant, index + 1, item);
}

async function seedBacklog(admin, tenant) {
  const values = [tenantId(tenant), id("00002", tenant), BACKLOG];
  await admin.query(
    `INSERT INTO event_inbox(tenant_id,connection_id,provider,provider_event_id,provider_event_id_sha256,event_type,payload,payload_sha256,status,available_at)
     SELECT $1::uuid,$2::uuid,'META','backlog-'||n,encode(sha256(convert_to('backlog-'||n,'UTF8')),'hex'),'messages','{}',repeat('a',64),'ACCEPTED',now()-n*interval '1 second'
       FROM generate_series(1,$3::integer) n`,
    values,
  );
  await admin.query(
    `INSERT INTO delivery_outbox(tenant_id,connection_id,group_binding_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,delivery_origin,available_at)
     SELECT $1::uuid,$2::uuid,$4::uuid,n::text,n::text,'Synthetic','text/plain','backlog-'||n,'QUEUED','TICKET',now()-n*interval '1 second'
       FROM generate_series(1,$3::integer) n`,
    [...values, id("00003", tenant)],
  );
}

/** Lease columns for a row that is being worked on. */
const held = (item) =>
  item.held === undefined
    ? [null, null]
    : ["d0e0000a-0000-4000-8000-000000000001", item.held];
const HELD = "$2::uuid,now()+$3::integer*interval '1 minute'";
const FINISHED = [
  "SUCCEEDED",
  "FAILED_TERMINAL",
  "OUTCOME_UNKNOWN",
  "BLOCKED_LEGAL_HOLD",
];

const INSERT = {
  event_inbox: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO event_inbox(available_at,lease_id,lease_expires_at,tenant_id,connection_id,status,provider_event_id,provider_event_id_sha256,provider,event_type,payload,payload_sha256)
       VALUES(${due},${HELD},$4,$5,$6,$7::text,encode(sha256(convert_to($7::text,'UTF8')),'hex'),'META','messages','{}',repeat('a',64))`,
      [
        item.minutes,
        ...held(item),
        tenantId(tenant),
        id("00002", tenant),
        item.state,
        `due-work-${row}`,
      ],
    ),
  delivery_outbox: (admin, tenant, row, item) => {
    const route = {
      binding: { binding: id("00003", tenant, 1) },
      inactiveBinding: { binding: id("00003", tenant, 2) },
      missingBinding: { binding: id("00003", tenant, 9) },
      workspace: { group: id("00004", tenant, 1) },
      uncaptured: { group: id("00004", tenant, 2) },
      conversation: { conversation: id("00007", tenant, 1) },
      missingConversation: { conversation: id("00007", tenant, 9) },
    }[item.route];
    return admin.query(
      `INSERT INTO delivery_outbox(available_at,lease_id,lease_expires_at,tenant_id,connection_id,state,idempotency_key,
         group_binding_id,group_workspace_group_id,bot_conversation_id,external_chat_id,direct_origin,delivery_origin,
         zammad_ticket_id,zammad_article_id,message_body,content_type)
       VALUES(${due},${HELD},$4,$5,$6,$7,$8::uuid,$9::uuid,$10::uuid,
         CASE WHEN $10::uuid IS NOT NULL THEN 'due-work@example.invalid' END,CASE WHEN $10::uuid IS NOT NULL THEN 'BOT' END,
         CASE WHEN $9::uuid IS NOT NULL THEN 'GROUP_WORKSPACE' ELSE 'TICKET' END,
         CASE WHEN $9::uuid IS NULL THEN '1' END,CASE WHEN $8::uuid IS NOT NULL THEN '1' END,'Synthetic','text/plain')`,
      [
        item.minutes,
        ...held(item),
        tenantId(tenant),
        id("00002", tenant, item.spare ? 2 : 1),
        item.state,
        `due-work-${row}`,
        route.binding ?? null,
        route.group ?? null,
        route.conversation ?? null,
      ],
    );
  },
  zammad_status_outbox: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO zammad_status_outbox(available_at,lease_id,lease_expires_at,tenant_id,delivery_id,zammad_ticket_id,delivery_state)
       VALUES(${due},${HELD},$4,$5,'1','SENT')`,
      [item.minutes, ...held(item), tenantId(tenant), id("0000b", tenant, row)],
    ),
  zammad_conversation_state_outbox: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO zammad_conversation_state_outbox(available_at,lease_id,lease_expires_at,tenant_id,conversation_id,zammad_ticket_id,conversation_state,conversation_fencing_token)
       VALUES(${due},${HELD},$4,$5,'1','BOT',1)`,
      [item.minutes, ...held(item), tenantId(tenant), id("0000b", tenant, row)],
    ),
  bot_action_jobs: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO bot_action_jobs(available_at,lease_id,lease_expires_at,tenant_id,state,conversation_id,source_event_id,
         action_definition_id,action_revision_id,action_node_id,request_input,on_success_node_id,on_failure_node_id)
       VALUES(${due},${HELD},$4,$5,$6::uuid,$6::uuid,$6::uuid,$6::uuid,'action','{}','done','failed')`,
      [
        item.minutes,
        ...held(item),
        tenantId(tenant),
        item.state,
        id("0000b", tenant, row),
      ],
    ),
  bot_handoff_jobs: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO bot_handoff_jobs(available_at,lease_id,lease_expires_at,tenant_id,state,conversation_id,source_event_id,handoff_node_id,zammad_group_id,priority)
       VALUES(${due},${HELD},$4,$5,$6::uuid,$6::uuid,'handoff','2','2 normal')`,
      [
        item.minutes,
        ...held(item),
        tenantId(tenant),
        item.state,
        id("0000b", tenant, row),
      ],
    ),
  connection_operations: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO connection_operations(available_at,lease_id,lease_expires_at,tenant_id,connection_id,state,operation_type,idempotency_key,payload,requested_by_type,requested_by_id,request_id)
       VALUES(${due},${HELD},$4,$5,$6,'START',$7,'{}','SYSTEM','fixture',$7)`,
      [
        item.minutes,
        ...held(item),
        tenantId(tenant),
        id("00002", tenant),
        item.state,
        `due-work-${row}`,
      ],
    ),
  privacy_jobs: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO privacy_jobs(available_at,lease_id,lease_expires_at,tenant_id,state,idempotency_key,completed_at,job_type,scope_type,scope_value,disposition)
       VALUES(${due},${HELD},$4,$5,$6,CASE WHEN $7::boolean THEN now() END,'EXPORT','TENANT','fixture','EXPORT_ONLY')`,
      [
        item.minutes,
        ...held(item),
        tenantId(tenant),
        item.state,
        `due-work-${row}`,
        FINISHED.includes(item.state),
      ],
    ),
  client_routing_sync_jobs: (admin, tenant, row, item) =>
    admin.query(
      `INSERT INTO client_routing_sync_jobs(available_at,lease_id,lease_expires_at,tenant_id,state,source_state_id,trigger_key,config_sha256,trigger_kind,expected_snapshot_revision)
       VALUES(${due},${HELD},$4,$5,$6,$7,repeat('a',64),'SCHEDULED',0)`,
      [
        item.minutes,
        ...held(item),
        tenantId(tenant),
        item.state,
        id("0000b", tenant, row),
        `due-work-${row}`,
      ],
    ),
};
