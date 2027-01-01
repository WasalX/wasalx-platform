import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AuditController } from "../services/control-api/dist/audit.controller.js";
import { CasesController } from "../services/control-api/dist/cases.controller.js";
import { DeliveriesController } from "../services/control-api/dist/deliveries.controller.js";
import {
  GroupWorkspaceController,
  ZammadGroupWorkspaceController,
} from "../services/control-api/dist/group-workspace.controller.js";
import { GroupsController } from "../services/control-api/dist/groups.controller.js";
import { PrivacyController } from "../services/control-api/dist/privacy.controller.js";
import { WahaOutboundSafetyService } from "../services/control-api/dist/waha-outbound-safety.service.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

const mixedId = "aBcdEF12-abCD-4321-bcDE-aBCD01234567";
const canonicalId = mixedId.toLowerCase();
const revision = "2026-11-24 12:00:00+00";
const paused = { id: canonicalId, state: "PAUSED", revision: 2 };
const exportRequest = {
  request_type: "EXPORT",
  scope_type: "TENANT",
  scope_value: "",
};

export async function verifyAuditTargetWrites(f) {
  const drains = { wake: async () => {}, wakePrivacy: async () => {} };
  const id = randomUUID();
  const key = randomUUID();
  const request = { ...f.request, id };
  const { tenantId } = f;
  const actor = request.principal;

  // Exercise each public method's real audit INSERT under the app role.
  // Other statements supply synthetic domain state for the successful mutation.
  const database = (statements) => ({
    withTenant: (scope, run) => {
      assert.equal(scope, tenantId);
      return f.tx(f.app, scope, (client) =>
        run({
          query: async (sql, values) => {
            if (sql.includes("INSERT INTO audit_events"))
              return client.query(sql, values);
            const response = [...statements, ...commonStatements].find(
              ([fragment]) => sql.includes(fragment),
            );
            assert.ok(response, `Unexpected audit fixture statement: ${sql}`);
            const rows = response[1];
            return { rows, rowCount: rows.length };
          },
        }),
      );
    },
    rows: async (scope, sql) => {
      assert.equal(scope, tenantId);
      assert.match(sql, /AS allowed/u);
      return [{ allowed: true }];
    },
  });

  const commonStatements = [
    ["pg_advisory_xact_lock", []],
    ["FROM bot_flow_operations", []],
    ["INSERT INTO bot_flow_operations", []],
    ["SELECT privileged_reauth_minutes", [{ privileged_reauth_minutes: 5 }]],
  ];
  const capture = new GroupWorkspaceController(
    database([
      ["SELECT group_workspace_enabled", [{ group_workspace_enabled: true }]],
      ["SELECT * FROM group_workspace_settings", []],
      ["INSERT INTO group_workspace_settings", [{ version: 1 }]],
      ["INSERT INTO group_workspace_grants", [{ id }]],
      [
        "DELETE FROM group_workspace_grants",
        [{ subject_type: "USER", subject_external_id: "42" }],
      ],
    ]),
  );
  const groups = new GroupsController(
    database([
      ["SELECT g.id FROM connections", [{ id: canonicalId }]],
      ["SELECT b.id, b.state, b.revision", [{ ...paused, revision: 1 }]],
      ["UPDATE group_bindings", [paused]],
      ["app.record_group_binding_version", []],
    ]),
  );
  const link = new ZammadGroupWorkspaceController(
    database([
      ["FROM group_workspace_ticket_receipts", []],
      [
        "SELECT message.connection_id",
        [
          {
            connection_id: f.connectionId,
            external_message_id: id,
            from_me: false,
            quoted_external_message_id: null,
          },
        ],
      ],
      ["INSERT INTO message_links", [{ id }]],
      ["INSERT INTO group_workspace_ticket_receipts", []],
    ]),
    {
      verify: async () => ({
        tenantId,
        userId: "42",
        groupIds: [],
        groupAdmin: true,
      }),
    },
    {},
  );
  const deliveries = new DeliveriesController(
    database([
      [
        "SELECT state,manual_retry_allowed",
        [{ state: "FAILED_TERMINAL", manual_retry_allowed: true, revision }],
      ],
      [
        "SELECT state, attempts, safe_error",
        [{ state: "FAILED_RETRYABLE", attempts: 1 }],
      ],
      ["FROM group_disclosure_deliveries", []],
      ["UPDATE delivery_outbox", [{ id: canonicalId, state: "QUEUED" }]],
      ["UPDATE group_disclosure_deliveries", []],
    ]),
    drains,
  );
  const cases = new CasesController(
    database([
      ["FROM case_detach_operations", []],
      [
        "FROM case_correlations",
        [
          {
            id: canonicalId,
            normalized_reference: "AUDIT-01",
            state: "RESOLVED",
            version: 1,
            generation: 1,
          },
        ],
      ],
      [
        "UPDATE case_correlations",
        [
          {
            id: canonicalId,
            state: "DETACHED",
            version: 2,
            detached_at: revision,
          },
        ],
      ],
      ["INSERT INTO case_detach_operations", []],
    ]),
  );
  const waha = new WahaOutboundSafetyService(
    database([
      [
        "SELECT * FROM waha_outbound_connection_policies",
        [{ enabled: false, version: 1 }],
      ],
      [
        "UPDATE waha_outbound_connection_policies",
        [{ enabled: false, version: 2 }],
      ],
    ]),
    drains,
  );
  const privacy = new PrivacyController(
    database([
      ["SELECT request_type,scope_type,scope_value", [exportRequest]],
      ["app.lock_current_operator_principal", [{ current_role: actor.role }]],
      [
        "FROM privacy_requests r JOIN privacy_jobs",
        [{ ...exportRequest, state: "FAILED_RETRYABLE", attempts: 1 }],
      ],
      ["UPDATE privacy_requests", []],
      ["UPDATE privacy_jobs", []],
    ]),
    drains,
    {},
    {},
  );

  const mutations = [
    [
      "group_workspace.group_updated",
      () =>
        capture.updateGroup(request, mixedId, key, {
          captureEnabled: true,
          retentionDays: 30,
          visibility: "RESTRICTED",
          agentPrefix: "Support",
          agentIdentityPlacement: "HEADER",
          expectedVersion: 0,
        }),
    ],
    [
      "group_workspace.access_granted",
      () =>
        capture.grant(request, mixedId, key, {
          subjectType: "USER",
          subjectExternalId: "42",
        }),
    ],
    [
      "group_workspace.access_revoked",
      () => capture.revoke(request, mixedId, id, key),
    ],
    [
      "group_workspace.ticket_linked",
      () =>
        link.linkTicket("fixture", key, mixedId, id, {
          ticketId: "100",
          articleId: "200",
        }),
    ],
    [
      "group.paused",
      () =>
        groups.toggle(request, mixedId, key, {
          enabled: false,
          expectedRevision: 1,
        }),
    ],
    [
      "delivery.retry_stopped",
      () =>
        deliveries.stopRetrying(request, mixedId, key, {
          confirmation: "STOP",
          expectedRevision: revision,
        }),
    ],
    ["delivery.retry_requested", () => deliveries.retry(request, mixedId, key)],
    [
      "case.correlation_detached",
      () =>
        cases.detach(request, mixedId, key, {
          confirmation: "START_NEW_CASE",
          expectedVersion: 1,
        }),
    ],
    [
      "waha.outbound.connection_policy_changed",
      () =>
        waha.changeConnectionPolicy(
          actor,
          mixedId,
          {
            enabled: false,
            expectedVersion: 1,
          },
          key,
          id,
        ),
    ],
    [
      "privacy.request_retry_requested",
      () => privacy.retryRequest(request, mixedId, key, {}),
    ],
  ];

  const failures = [];
  try {
    for (const [action, mutate] of mutations) {
      try {
        await mutate();
        const correlation =
          action === "group_workspace.ticket_linked"
            ? `zammad-group-link:${key}`
            : id;
        const rows = await f.tx(
          f.app,
          tenantId,
          async (client) =>
            (
              await client.query(
                "SELECT target_id FROM audit_events WHERE request_id=$1 AND action=$2",
                [correlation, action],
              )
            ).rows,
        );
        assert.deepEqual(rows, [{ target_id: canonicalId }], action);
      } catch (error) {
        failures.push(error);
      }
    }
  } finally {
    await waha.onModuleDestroy();
  }
  if (failures.length)
    throw new AggregateError(failures, "Canonical audit target writes");
}

async function withLegacyAuditTargets(f, seed) {
  await withFixtureTenant(f.admin, f.tenantId, async () => {
    const trigger = "audit_event_target_id_canonicalize";
    const { rows } = await f.admin.query(
      "SELECT 1 FROM pg_trigger WHERE tgrelid='audit_events'::regclass AND tgname=$1",
      [trigger],
    );
    // Seed the pre-upgrade spelling while leaving the append-only guard active.
    if (rows.length)
      await f.admin.query(
        "ALTER TABLE audit_events DISABLE TRIGGER audit_event_target_id_canonicalize",
      );
    await seed();
    if (rows.length)
      await f.admin.query(
        "ALTER TABLE audit_events ENABLE TRIGGER audit_event_target_id_canonicalize",
      );
  });
}

export async function verifyStoppedDeliveryAudit(f, database) {
  const mixedDeliveryId = "aBcdEF12-abCD-4321-bcDE-aBCD01234568";
  const deliveryId = mixedDeliveryId.toLowerCase();
  const { tenantId, connectionId } = f;
  const delivery = new DeliveriesController(database, {});
  await withFixtureTenant(f.admin, tenantId, async () => {
    const inserted = await f.admin.query(
      `INSERT INTO delivery_outbox
        (id,tenant_id,connection_id,group_workspace_group_id,delivery_origin,message_body,content_type,idempotency_key,state)
       SELECT $1::uuid,tenant_id,connection_id,id,'GROUP_WORKSPACE','Synthetic stopped delivery','text/plain',$1::uuid::text,'FAILED_TERMINAL'
       FROM whatsapp_groups WHERE tenant_id=$2 AND connection_id=$3 ORDER BY id LIMIT 1`,
      [deliveryId, tenantId, connectionId],
    );
    assert.equal(inserted.rowCount, 1, "fixture delivery was seeded");
  });
  assert.equal(
    (await delivery.detail(f.request, deliveryId)).retry_stopped,
    false,
  );
  await withLegacyAuditTargets(f, () =>
    f.admin.query(
      `INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id)
       VALUES ($1,'SYSTEM','fixture','delivery.retry_stopped','delivery',$2,$3)`,
      [tenantId, mixedDeliveryId, randomUUID()],
    ),
  );
  assert.equal(
    (await delivery.detail(f.request, deliveryId)).retry_stopped,
    true,
    "a legacy mixed-case audit target marks the delivery as stopped",
  );
}

export async function verifyAuditTargetLookup(f, database) {
  const otherTenantId = randomUUID();
  const legacyId = "dEadBeEF-deAD-4Ead-bEef-0aBCDEF12345";
  const opaqueId = "Ticket:AbC-123";
  const oversizedAsciiId = randomBytes(2_400)
    .toString("base64")
    .slice(0, 3_200);
  const oversizedCjkId = Array.from({ length: 2_048 }, (_, index) =>
    String.fromCodePoint(0x4e00 + ((index * 7_919) % 20_992)),
  ).join("");
  const filteredTargetId = "Ticket:Filtered-123";
  const filteredActorId = f.actorId;
  assert.equal(Buffer.byteLength(oversizedAsciiId, "utf8"), 3_200);
  assert.equal(Buffer.byteLength(oversizedCjkId, "utf8"), 6_144);
  const insert = `INSERT INTO audit_events
    (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
    VALUES ($1,'SYSTEM','fixture',$2,'fixture',$3,$2,$4)`;
  const from = "2026-11-23T00:00:00.000Z";
  const to = "2026-11-26T00:00:00.000Z";
  await f.admin.query(
    "INSERT INTO tenants (id,name,slug,state) VALUES ($1,'Audit fixture',$2,'ACTIVE')",
    [otherTenantId, `audit-${otherTenantId}`],
  );
  // Rebuild 0278 against oversized historical rows. This is the upgrade path
  // that must remain safe after an installation has accepted opaque IDs.
  await f.admin.query(
    "DROP INDEX CONCURRENTLY IF EXISTS audit_events_tenant_target_key_time_idx",
  );
  await f.admin.query(insert, [
    f.tenantId,
    "oversized-ascii-own",
    oversizedAsciiId,
    revision,
  ]);
  await f.admin.query(insert, [
    otherTenantId,
    "oversized-ascii-foreign",
    oversizedAsciiId,
    revision,
  ]);
  await f.admin.query(insert, [
    f.tenantId,
    "oversized-cjk-own",
    oversizedCjkId,
    revision,
  ]);
  await f.admin.query(insert, [
    otherTenantId,
    "oversized-cjk-foreign",
    oversizedCjkId,
    revision,
  ]);
  await f.admin.query(
    await readFile(
      new URL(
        "../services/control-api/migrations/0278_audit_target_key_lookup_index.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await withLegacyAuditTargets(f, async () => {
    await f.admin.query(insert, [f.tenantId, "legacy-own", legacyId, from]);
    await f.admin.query("SELECT set_config('app.tenant_id',$1,true)", [
      otherTenantId,
    ]);
    await f.admin.query(insert, [
      otherTenantId,
      "legacy-foreign",
      legacyId,
      revision,
    ]);
  });
  await f.tx(f.app, f.tenantId, async (client) => {
    await client.query(insert, [f.tenantId, "opaque-own", opaqueId, revision]);
    await client.query(
      `INSERT INTO audit_events
        (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
       VALUES ($1,'USER',$2,'opaque-filtered','fixture',$3,$4,$5)`,
      [f.tenantId, filteredActorId, filteredTargetId, randomUUID(), revision],
    );
    await client.query(
      `INSERT INTO audit_events
      (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
      SELECT $1,'SYSTEM','fixture','unrelated','fixture',gen_random_uuid()::text,'unrelated',$2
      FROM generate_series(1, 101)`,
      [f.tenantId, revision],
    );
  });
  const audit = new AuditController(database);
  const exportMatching = async (target) => {
    let body;
    const reply = {
      header: () => reply,
      send: (value) => {
        body = value;
      },
    };
    await audit.export(f.request, reply, from, to, "1", target);
    return body;
  };
  for (const target of [legacyId.toLowerCase(), legacyId]) {
    const found = await audit.list(
      f.request,
      undefined,
      undefined,
      "include",
      target,
    );
    assert.deepEqual(
      found.map(({ action, target_id }) => [action, target_id]),
      [["legacy-own", legacyId]],
    );
    const csv = await exportMatching(target);
    assert.ok(csv.includes('"legacy-own"'));
    assert.ok(csv.includes(`"${legacyId}"`));
    assert.doesNotMatch(csv, /legacy-foreign|unrelated/u);
  }
  for (const target of [oversizedAsciiId, oversizedCjkId]) {
    const found = await audit.list(
      f.request,
      undefined,
      undefined,
      "include",
      target,
    );
    assert.deepEqual(
      found.map(({ target_id }) => target_id),
      [target],
      "long target lookup remains tenant-scoped and exact",
    );
  }
  await verifyTargetPages(f, audit);
  const indexedAudit = new AuditController({
    rows: (tenantId, sql, values) =>
      f.tx(f.app, tenantId, async (client) => {
        await client.query("SET LOCAL enable_seqscan=off");
        const plan = await client.query(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
          values,
        );
        const root = plan.rows[0]["QUERY PLAN"][0].Plan;
        const nodes = [];
        const visit = (node) => {
          nodes.push(node);
          for (const child of node.Plans ?? []) visit(child);
        };
        visit(root);
        const bounded = Buffer.byteLength(values[4], "utf8") <= 2_048;
        const indexName = bounded
          ? "audit_target_events_key_time_idx"
          : "audit_events_tenant_target_time_idx";
        const index = nodes.find((node) => node["Index Name"] === indexName);
        assert.ok(
          index,
          `target lookup index missing from plan: ${JSON.stringify(root)}`,
        );
        assert.equal(index["Node Type"], "Index Scan");
        assert.match(
          index["Index Cond"],
          bounded ? /audit_target_lookup_key\(/u : /audit_target_hash\(/u,
        );
        assert.equal(index["Actual Rows"], values.length > 5 ? 0 : 1);
        assert.equal(index["Plan Rows"], 1);
        assert.equal(
          nodes.some(
            (node) =>
              ["audit_events", "audit_target_events"].includes(
                node["Relation Name"],
              ) &&
              ["Seq Scan", "Bitmap Heap Scan", "Bitmap Index Scan"].includes(
                node["Node Type"],
              ),
          ),
          false,
        );
        return (await client.query(sql, values)).rows;
      }),
  });
  await indexedAudit.list(f.request, undefined, undefined, "include", legacyId);
  await indexedAudit.list(
    f.request,
    undefined,
    undefined,
    "include",
    filteredTargetId,
    {
      from,
      to,
      area: "workspace",
      actor: filteredActorId,
    },
  );
  await indexedAudit.list(
    f.request,
    undefined,
    undefined,
    "include",
    oversizedAsciiId,
  );
  await indexedAudit.list(
    f.request,
    undefined,
    undefined,
    "include",
    oversizedCjkId,
  );

  const exact = await indexedAudit.list(
    f.request,
    undefined,
    undefined,
    "include",
    opaqueId,
  );
  assert.deepEqual(
    exact.map(({ target_id }) => target_id),
    [opaqueId],
  );
  assert.deepEqual(
    await audit.list(
      f.request,
      undefined,
      undefined,
      "include",
      opaqueId.toLowerCase(),
    ),
    [],
  );
}

async function verifyTargetPages(f, audit) {
  const target = "a".repeat(2_048);
  const expected = await f.tx(f.app, f.tenantId, async (client) => {
    await client.query(
      `INSERT INTO audit_events
        (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id,created_at,outcome)
       SELECT $1,'USER',$2,'fixture.changed','fixture',$3,jsonb_build_object('version',n-1),
              jsonb_build_object('version',n),n::text,$4::timestamptz+(n/3)*interval '1 microsecond','DENIED'
         FROM generate_series(1,103) n`,
      [f.tenantId, f.actorId, target, revision],
    );
    const { rows } = await client.query(
      `SELECT id,actor_type,actor_id,app.audit_actor_display_name(actor_id) AS actor_display_name,
              action,target_type,target_id,previous_value,new_value,request_id,created_at,outcome
         FROM audit_events WHERE tenant_id=$1 AND target_id=$2 ORDER BY created_at DESC,id DESC`,
      [f.tenantId, target],
    );
    const {
      rows: [access],
    } = await client.query(
      `SELECT has_table_privilege(current_user,'audit_target_events','INSERT,UPDATE,DELETE,TRUNCATE') AS writable,
              app.verify_audit_chain($1) AS chain`,
      [f.tenantId],
    );
    assert.equal(access.writable, false);
    assert.equal(access.chain.valid, true);
    return rows;
  });
  const first = await audit.list(
    f.request,
    undefined,
    undefined,
    "include",
    target,
  );
  assert.equal(first.length, 100);
  const last = first.at(-1);
  const second = await audit.list(
    f.request,
    last.created_at.toISOString(),
    last.id,
    "include",
    target,
  );
  assert.equal(second.length, 3);
  assert.deepEqual([...first, ...second], expected);
}
