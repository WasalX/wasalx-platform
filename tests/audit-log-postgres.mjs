import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AuditController } from "../services/control-api/dist/audit.controller.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

const insertEvent = `INSERT INTO audit_events
  (id,tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
  VALUES ($1,$2,$3,$4,$5,'fixture','fixture',$6,$7)`;

async function secondTenant(f) {
  const tenantId = randomUUID();
  await f.admin.query(
    "INSERT INTO tenants (id,name,slug,state) VALUES ($1,'Other audit fixture',$2,'ACTIVE')",
    [tenantId, `audit-log-${tenantId}`],
  );
  return tenantId;
}

/** Filters, people and paging of an organization's own log, through the application role. */
export async function verifyAuditFilters(f, database) {
  const audit = new AuditController(database);
  const otherTenantId = await secondTenant(f);
  const otherPerson = randomUUID();
  await f.admin.query(
    "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1::uuid,$1::text,'other@example.test','Other person')",
    [otherPerson],
  );
  await withFixtureTenant(f.admin, otherTenantId, () =>
    f.admin.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
      [otherTenantId, otherPerson],
    ),
  );
  const add = (tenantId, actorType, actorId, action, time) =>
    withFixtureTenant(f.admin, tenantId, () =>
      f.admin.query(insertEvent, [
        randomUUID(),
        tenantId,
        actorType,
        actorId,
        action,
        randomUUID(),
        time,
      ]),
    );
  const from = "2025-03-01T00:00:00.000Z";
  const to = "2025-03-02T00:00:00.000Z";
  const at = (minute) => `2025-03-01T10:${minute}:00Z`;
  await add(
    f.tenantId,
    "USER",
    f.actorId,
    "client_routing.activated",
    at("01"),
  );
  await add(f.tenantId, "USER", f.actorId, "bot_action.created", at("02"));
  await add(f.tenantId, "SYSTEM", "worker", "bot_flow.created", at("03"));
  await add(
    f.tenantId,
    "PLATFORM_OPERATOR",
    "operator",
    "support_access.requested",
    at("04"),
  );
  await add(
    f.tenantId,
    "ZAMMAD_USER",
    "7",
    "zammad_email.route_pinned",
    at("05"),
  );
  await add(f.tenantId, "SYSTEM", "worker", "unlisted.changed", at("06"));
  await add(otherTenantId, "USER", otherPerson, "bot_action.created", at("07"));

  const actions = async (filter) =>
    (
      await audit.list(f.request, undefined, undefined, undefined, undefined, {
        from,
        to,
        ...filter,
      })
    ).map(({ action }) => action);
  assert.equal(
    (await actions({})).length,
    6,
    "another organization's events stay out",
  );
  assert.deepEqual(await actions({ area: "routing" }), [
    "client_routing.activated",
  ]);
  assert.deepEqual(await actions({ area: "plugin" }), ["bot_action.created"]);
  assert.deepEqual(await actions({ area: "bot" }), ["bot_flow.created"]);
  assert.deepEqual(await actions({ area: "workspaceIntegration" }), [
    "workspace_email.route_pinned",
  ]);
  assert.deepEqual(await actions({ area: "workspace" }), ["unlisted.changed"]);
  assert.deepEqual(await actions({ actor: f.actorId }), [
    "bot_action.created",
    "client_routing.activated",
  ]);
  assert.deepEqual(await actions({ actor: f.actorId, area: "plugin" }), [
    "bot_action.created",
  ]);
  assert.deepEqual(await actions({ actor: "support" }), [
    "support_access.requested",
  ]);
  assert.deepEqual(await actions({ actor: "helpdesk" }), [
    "workspace_email.route_pinned",
  ]);
  assert.deepEqual(await actions({ actor: "automation" }), [
    "unlisted.changed",
    "bot_flow.created",
  ]);
  assert.deepEqual(await actions({ actor: otherPerson }), []);
  assert.deepEqual(
    await actions({ to: "2025-03-01T10:02:00.000Z" }),
    ["client_routing.activated"],
    "the end is exclusive",
  );

  // Someone who left keeps their name in the log and in the people filter.
  const former = randomUUID();
  await f.admin.query(
    "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1::uuid,$1::text,'former@example.test','Former person')",
    [former],
  );
  await withFixtureTenant(f.admin, f.tenantId, () =>
    f.admin.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'agent')",
      [f.tenantId, former],
    ),
  );
  await add(f.tenantId, "USER", former, "case.linked", at("08"));
  await withFixtureTenant(f.admin, f.tenantId, () =>
    f.admin.query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
      [f.tenantId, former],
    ),
  );
  const people = await audit.people(f.request);
  assert.ok(people.some(({ id }) => id === f.actorId));
  assert.ok(
    people.some(
      ({ id, display_name }) =>
        id === former && display_name === "Former person",
    ),
  );
  assert.ok(
    !people.some(({ id }) => id === otherPerson),
    "people come only from this organization's log",
  );

  // 150 events inside one millisecond: a cursor without microseconds would lose the rest.
  await withFixtureTenant(f.admin, f.tenantId, () =>
    f.admin.query(
      `INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
       SELECT $1,'SYSTEM','worker','template.fixture','fixture',n::text,n::text,'2025-04-01T00:00:00.123000Z'::timestamptz+n*interval '1 microsecond'
         FROM generate_series(1,150) n`,
      [f.tenantId],
    ),
  );
  const page = (last) =>
    audit.list(
      f.request,
      last?.created_at.toISOString(),
      last?.id,
      undefined,
      undefined,
      { area: "template" },
    );
  const first = await page();
  const second = await page(first.at(-1));
  assert.deepEqual(
    [...first, ...second].map((row) => Number(row.target_id)),
    Array.from({ length: 150 }, (_, n) => 150 - n),
  );

  // The workspace area merges every root that no other area names, page after page.
  await withFixtureTenant(f.admin, f.tenantId, () =>
    f.admin.query(
      `INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
       SELECT $1,'USER',$2,(ARRAY['aaa.first','calendar.updated','bot.updated','zzz.last'])[1+n%4],'fixture',n::text,n::text,
              '2025-04-02T00:00:00Z'::timestamptz+n*interval '1 second'
         FROM generate_series(1,200) n`,
      [f.tenantId, f.actorId],
    ),
  );
  const workspacePage = (last) =>
    audit.list(
      f.request,
      last?.created_at.toISOString(),
      last?.id,
      undefined,
      undefined,
      {
        area: "workspace",
        from: "2025-04-02T00:00:00.000Z",
        to: "2025-04-03T00:00:00.000Z",
      },
    );
  const workspaceFirst = await workspacePage();
  const workspaceRows = [
    ...workspaceFirst,
    ...(await workspacePage(workspaceFirst.at(-1))),
  ];
  assert.deepEqual(
    workspaceRows.map((row) => Number(row.target_id)),
    Array.from({ length: 200 }, (_, n) => 200 - n).filter((n) => n % 4 !== 2),
  );
  assert.equal(
    new Set(workspaceRows.map((row) => row.actor_display_name)).size,
    1,
  );
}

/** The operators' own log, through the platform operations role. */
export async function verifyPlatformAuditLog(f) {
  const tenantId = f.tenantId;
  const otherTenantId = await secondTenant(f);
  const operator = `audit-operator-${randomUUID()}`;
  const shared = randomUUID();
  const own = (action, time, metadata, request = randomUUID()) =>
    f.admin.query(
      `INSERT INTO platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id,created_at)
       VALUES ($1,$2,'fixture','fixture',$3,$4,$5)`,
      [operator, action, metadata, request, time],
    );
  const organization = (
    id,
    actorType,
    action,
    request,
    time,
    actor = operator,
  ) =>
    withFixtureTenant(f.admin, id, () =>
      f.admin.query(insertEvent, [
        randomUUID(),
        id,
        actorType,
        actor,
        action,
        request,
        time,
      ]),
    );
  await own(
    "platform.quota_changed",
    "2025-05-01T00:00:01Z",
    { tenant_id: tenantId },
    shared,
  );
  await organization(
    tenantId,
    "PLATFORM_OPERATOR",
    "metering.quota_changed",
    shared,
    "2025-05-01T00:00:01Z",
  );
  await organization(
    otherTenantId,
    "PLATFORM_OPERATOR",
    "support_access.requested",
    randomUUID(),
    "2025-05-01T00:00:02Z",
  );
  await organization(
    tenantId,
    "USER",
    "settings.workspace_updated",
    randomUUID(),
    "2025-05-01T00:00:03Z",
    f.actorId,
  );
  await own("platform.overview_inspected", "2025-05-01T00:00:04Z", {});

  await f.admin.query(
    "INSERT INTO platform_operators (subject,display_name) VALUES ($1,'Fixture operator')",
    [operator],
  );
  await f.admin.query(
    `INSERT INTO platform_operations_audit_events (operator_subject,action,target_type,target_id,request_id,created_at)
     VALUES ('system:workspace-closure','workspace.closed','workspace',$1,'closure','2025-05-02T00:00:00Z')`,
    [otherTenantId],
  );

  const worker = (
    await f.admin.query(
      `INSERT INTO waha_workers (worker_key,engine,base_url,secret_reference,capacity,version)
     VALUES ($1,'GOWS','https://waha.example.invalid','secret://fixture/audit-log',10,1) RETURNING id`,
      [`fixture-audit-${randomUUID()}`],
    )
  ).rows[0].id;
  await f.admin.query(
    `INSERT INTO waha_worker_events (waha_worker_id,action,actor_type,actor_id,reason,safe_metadata,created_at)
     VALUES ($1,'worker.mode_changed','PLATFORM_OPERATOR',$2,'Synthetic drain','{"to":"DRAINING"}','2025-05-01T00:00:05Z')`,
    [worker, operator],
  );

  const read = async ({
    tenant = null,
    reads = false,
    cursor = {},
    limit = 50,
    exporting = false,
    by = operator,
  } = {}) =>
    (
      await f.platform.query(
        "SELECT app.operator_platform_audit($1,$2,$3,$9,$4,NULL,'2025-06-01',$5,$6,$7,$8) AS result",
        [
          operator,
          randomUUID(),
          tenant,
          reads,
          cursor.time ?? null,
          cursor.id ?? null,
          limit,
          exporting,
          by,
        ],
      )
    ).rows[0].result;
  const all = [
    "platform.worker_mode_changed",
    "support_access.requested",
    "platform.quota_changed",
  ];
  const page = await read();
  assert.deepEqual(
    page.items.map(({ action }) => action),
    all,
    "one change in both logs appears once; members' activity never does",
  );
  assert.equal(page.items[0].details.reason, "Synthetic drain");
  assert.equal(page.items[1].tenant_id, otherTenantId);
  assert.ok(page.items.every(({ is_self }) => is_self));
  assert.equal(page.next_cursor, null);
  assert.ok(
    (await read({ reads: true })).items.some(
      ({ action }) => action === "platform.overview_inspected",
    ),
  );
  assert.deepEqual(
    (await read({ tenant: tenantId })).items.map(({ action }) => action),
    ["platform.quota_changed"],
  );

  assert.equal(page.items[0].operator_name, "Fixture operator");
  const closed = (await read({ by: "system:workspace-closure" })).items.find(
    ({ action }) => action === "workspace.closed",
  );
  assert.equal(
    closed.tenant_id,
    otherTenantId,
    "a closed workspace is named from its target",
  );

  const paged = [];
  for (let cursor; ;) {
    const next = await read({ limit: 1, cursor });
    paged.push(...next.items.map(({ action }) => action));
    if (!next.next_cursor) break;
    cursor = next.next_cursor;
  }
  assert.deepEqual(paged, all);
  await read({ exporting: true });
  const { rows } = await f.admin.query(
    "SELECT action,count(*)::int AS count FROM platform_operations_audit_events WHERE operator_subject=$1 AND target_type='platform_audit' GROUP BY action ORDER BY action",
    [operator],
  );
  assert.deepEqual(
    rows,
    [
      { action: "platform.audit_exported", count: 1 },
      { action: "platform.audit_inspected", count: 5 },
    ],
    "opening and exporting the log is recorded, further pages are not",
  );

  await assert.rejects(
    f.tx(f.app, tenantId, (client) =>
      client.query(
        "SELECT app.operator_platform_audit('x','x',NULL,NULL,true,NULL,NULL,NULL,NULL,50,false)",
      ),
    ),
    { code: "42501" },
    "the application role cannot read across organizations",
  );
}

/** The people list steps from person to person, so automated entries may not add to what it reads. */
export async function verifyPeopleReads(f, database) {
  const people = await new AuditController(database).people(f.request);
  assert.ok(people.length);
  const {
    rows: [{ role }],
  } = await f.app.query("SELECT current_user AS role");
  const client = f.admin;
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      f.tenantId,
    ]);
    // Half the events are automated, so the planner expects a person at once, but those actors sort
    // before every person, as "connector-worker" does before many of them.
    await client.query(
      `INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id)
       SELECT $1,CASE WHEN n%2=0 THEN 'USER' ELSE 'SYSTEM' END,CASE WHEN n%2=0 THEN $2 ELSE '00000000-worker' END,
              'fixture.bulk','fixture',n::text,n::text FROM generate_series(1,10000) n`,
      [f.tenantId, f.actorId],
    );
    await client.query("ANALYZE audit_events");
    const rowsRead = async () =>
      Number(
        (
          await client.query(
            `SELECT seq_tup_read+COALESCE(idx_tup_fetch,0) AS rows FROM pg_stat_xact_user_tables
              WHERE relid='public.audit_events'::regclass`,
          )
        ).rows[0].rows,
      );
    const audit = new AuditController({
      rows: async (_tenantId, sql, values) =>
        (await client.query(sql, values)).rows,
    });
    const before = await rowsRead();
    await client.query(`SET LOCAL ROLE ${client.escapeIdentifier(role)}`);
    assert.deepEqual(await audit.people(f.request), people);
    await client.query("RESET ROLE");
    const read = (await rowsRead()) - before;
    assert.ok(read < 500, `the people list read ${read} audit events`);
  } finally {
    await client.query("ROLLBACK");
    // A rollback keeps the dead rows, larger indexes and table size, which later plans would see.
    await client.query("VACUUM (FULL) audit_events");
  }
}
