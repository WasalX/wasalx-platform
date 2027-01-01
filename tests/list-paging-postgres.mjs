import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AuthService } from "../services/control-api/dist/auth.service.js";
import { BotFlowsController } from "../services/control-api/dist/bot-flows.controller.js";
import { BotFlowsService } from "../services/control-api/dist/bot-flows.service.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { QuarantineController } from "../services/control-api/dist/quarantine.controller.js";
import { TenantSupportAccessController } from "../services/control-api/dist/support-access.controller.js";
import { SessionController } from "../services/control-api/dist/session.controller.js";
import { SupportAccessService } from "../services/control-api/dist/support-access.service.js";
import { createMetaTemplatePreparationFixture } from "./meta-template-preparation-fixture-postgres.mjs";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { verifyAuditTargetLookup, verifyAuditTargetWrites, verifyStoppedDeliveryAudit } from "./audit-targets-postgres.mjs";
import { verifyAuditFilters, verifyPeopleReads, verifyPlatformAuditLog } from "./audit-log-postgres.mjs";
import { verifyPlatformDenial } from "./platform-denial-postgres.mjs";
import { verifyReviewSummary } from "./review-summary-postgres.mjs";
import { verifyReadPlans } from "./read-plans-postgres.mjs";

const timestamp = "2026-11-25T12:00:00.123456Z";
const invalidCursor = "invalid-cursor";
const ids = (count) => Array.from({ length: count }, () => randomUUID()).sort();
const isBadRequest = (error) => error.getStatus?.() === 400;

export async function verifyListPaging(options) {
  const f = await createMetaTemplatePreparationFixture(options);
  try {
    const members = await seedLists(f);
    const database = {
      withTenant: (tenantId, run) => f.tx(f.app, tenantId, run),
      rows: (tenantId, text, values) =>
        f.tx(
          f.app,
          tenantId,
          async (client) => (await client.query(text, values)).rows,
        ),
    };
    const support = new TenantSupportAccessController(
      new SupportAccessService(database, {}),
    );
    const review = new QuarantineController(database, {}, {});
    const bots = new BotFlowsController(new BotFlowsService(database, {}, {}));
    const suites = [
      ["canonical audit target writes", () => verifyAuditTargetWrites(f)],
      ["legacy audit target lookup", () => verifyAuditTargetLookup(f, database)],
      ["legacy stopped-delivery audit target", () => verifyStoppedDeliveryAudit(f, database)],
      ["audit filters, people and paging", () => verifyAuditFilters(f, database)],
      ["platform operator audit log", () => verifyPlatformAuditLog(f)],
      ["platform operator denial and exports", () => verifyPlatformDenial(f, options.platformOperationsUrl)],
      ["indexed audit, review, delivery and cost reads", () => verifyReadPlans(f)],
      ["audit people without automated entries", () => verifyPeopleReads(f, database)],
      [
        "support access",
        () =>
          assertPages(members.support.toReversed(), 100, (reply, cursor) =>
            support.list(f.request, { cursor }, reply),
          ),
      ],
      [
        "review queue",
        () =>
          assertPages(
            members.review.toReversed(),
            100,
            (reply, cursor) =>
              review.list(f.request, undefined, cursor, undefined, reply),
            (row) => row.id,
            (id) => `review-1.${id}`,
          ),
      ],
      [
        "review queue after resolving the page boundary",
        () => assertReviewBoundary(f, review, members.review.toReversed()),
      ],
      [
        "bot assignments",
        () =>
          assertPages(members.assignments, 200, (reply, cursor) =>
            bots.listAssignments(f.request, { cursor }, reply),
          ),
      ],
      [
        "routing integrations",
        () =>
          assertPages(members.integrations, 200, (reply, cursor) =>
            bots.listRoutingIntegrations(f.request, { cursor }, reply),
          ),
      ],
      [
        "routing qualifications",
        () =>
          assertPages(
            members.qualifications.toReversed(),
            200,
            (reply, cursor) =>
              bots.listRoutingQualifications(
                f.request,
                members.routingVersion,
                { cursor },
                reply,
              ),
            (row) => row.qualification_id,
          ),
      ],
      [
        "Meta template targets",
        () => assertTemplateTargets(f, members.targets),
      ],
      ["workspace discovery bound", () => assertWorkspaceDiscoveryBound(f)],
      ["review summary across pages", () => verifyReviewSummary(f, review, database)],
    ];
    const failures = [];
    for (const [name, verify] of suites) {
      try {
        await verify();
        console.log(`PostgreSQL list paging passed: ${name}`);
      } catch (error) {
        failures.push(new Error(name, { cause: error }));
        console.error(`PostgreSQL list paging failed: ${name}`, error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "PostgreSQL list paging regressions");
    return { verified: suites.map(([name]) => name) };
  } finally {
    await f.close();
  }
}

async function assertReviewBoundary(f, review, expected) {
  const headers = new Map();
  const reply = { header: (name, value) => headers.set(name, value) };
  const first = await review.list(
    f.request,
    undefined,
    undefined,
    "100",
    reply,
  );
  const boundary = expected[99];
  assert.equal(first.at(-1).id, boundary);
  const cursor = headers.get("x-next-cursor");
  assert.ok(cursor, "the review queue has another page");

  await withFixtureTenant(f.admin, f.tenantId, () =>
    f.admin.query(
      `UPDATE quarantine_records SET state='RESOLVED',
         resolution_code='REVIEWED_NO_ACTION',resolved_at=$3
       WHERE tenant_id=$1 AND id=$2`,
      [f.tenantId, boundary, timestamp],
    ),
  );

  const next = await review.list(f.request, undefined, cursor, "1");
  assert.deepEqual(
    next.map(({ id, state }) => ({ id, state })),
    [{ id: expected[100], state: "OPEN" }],
    "resolving the boundary does not skip the remaining open review",
  );
}

async function assertWorkspaceDiscoveryBound(f) {
  const userId = randomUUID();
  const subject = "paging-membership-" + userId;
  const tenants = ids(101);
  await f.admin.query(
    "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,'membership@example.test','Membership fixture')",
    [userId, subject],
  );
  await f.admin.query(
    "INSERT INTO tenants (id,name,slug,state) SELECT id,'Paging workspace','paging-'||id,'ACTIVE' FROM unnest($1::uuid[]) AS ids(id)",
    [tenants],
  );
  for (const tenant of tenants) {
    await withFixtureTenant(f.admin, tenant, () =>
      f.admin.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
        [tenant, userId],
      ),
    );
  }
  const { rows: actual } = await f.app.query(
    "SELECT * FROM app.resolve_oidc_memberships($1)",
    [subject],
  );
  assert.deepEqual(
    actual.map((row) => row.tenant_id),
    tenants.slice(0, 100),
  );

  const database = {
    resolveOidcMemberships: (...args) =>
      DatabaseService.prototype.resolveOidcMemberships.call(
        { pool: f.app },
        ...args,
      ),
    companySignInRequired: (...args) =>
      DatabaseService.prototype.companySignInRequired.call(
        { pool: f.app },
        ...args,
      ),
    rows: (tenantId, text, values) =>
      f.tx(
        f.app,
        tenantId,
        async (client) => (await client.query(text, values)).rows,
      ),
  };
  const controller = new SessionController({
    discover: AuthService.prototype.discover.bind({
      database,
      verify: async (verifiedSubject) => ({ subject: verifiedSubject }),
    }),
  });
  const read = async (
    cursor,
    tenantId,
    sessionSubject = subject,
    currentTenantId,
  ) => {
    const headers = new Map();
    const body = await controller.session(
      "Bearer " + sessionSubject,
      cursor,
      tenantId,
      currentTenantId,
      { header: (name, value) => headers.set(name, value) },
    );
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 256 * 1024);
    assert.equal(body.subject, sessionSubject);
    return {
      ids: body.tenants.map((tenant) => tenant.id),
      next: headers.get("x-next-cursor"),
    };
  };

  const first = await read();
  assert.deepEqual(first.ids, tenants.slice(0, 100));
  assert.ok(first.next, "the 101st authorized workspace is reachable");
  assert.deepEqual(await read(first.next), {
    ids: tenants.slice(100),
    next: undefined,
  });
  assert.deepEqual(await read(undefined, tenants[100]), {
    ids: tenants.slice(100),
    next: undefined,
  });
  await assert.rejects(
    () => read(undefined, tenants[100], "unrelated-membership"),
    (error) => error.getStatus?.() === 403,
  );
  await assert.rejects(() => read(invalidCursor), isBadRequest);

  const limitedUser = randomUUID();
  const limitedSubject = "paging-revoked-" + limitedUser;
  const boundary = tenants[99];
  await f.admin.query(
    "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,'revoked@example.test','Former member')",
    [limitedUser, limitedSubject],
  );
  await withFixtureTenant(f.admin, boundary, () =>
    f.admin.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'auditor')",
      [boundary, limitedUser],
    ),
  );
  assert.deepEqual(await read(first.next, undefined, limitedSubject), {
    ids: [],
    next: undefined,
  });
  await withFixtureTenant(f.admin, boundary, () =>
    f.admin.query(
      "UPDATE tenant_memberships SET state='SUSPENDED' WHERE tenant_id=$1 AND user_id=$2",
      [boundary, limitedUser],
    ),
  );
  await assert.rejects(
    () => read(first.next, undefined, limitedSubject),
    (error) => error.getStatus?.() === 403,
    "an existing account without an eligible membership cannot page discovery",
  );

  await f.admin.query(
    "UPDATE tenants SET name='Renamed workspace' WHERE id=$1",
    [boundary],
  );
  await assert.rejects(
    () => read(first.next),
    (error) => error.getStatus?.() === 409,
    "a renamed boundary requires an explicit restart",
  );

  await f.admin.query(
    `UPDATE tenants SET name=repeat(chr(30028), 600), slug='paging-'||id||repeat(chr(30028), 300)
     WHERE id=ANY($1::uuid[])`,
    [tenants],
  );
  const bounded = await read();
  assert.ok(bounded.ids.length > 0 && bounded.ids.length < 100);
  assert.ok(
    bounded.next,
    "the byte bound does not truncate the workspace list",
  );
  const rest = await read(bounded.next);
  assert.deepEqual([...bounded.ids, ...rest.ids], tenants);
  assert.equal(rest.next, undefined);

  const current = tenants[100];
  const picker = await read(undefined, undefined, subject, current);
  assert.equal(picker.ids[0], current);
  assert.ok(picker.next);
  const pickerRest = await read(picker.next, undefined, subject, current);
  assert.deepEqual(
    [...picker.ids, ...pickerRest.ids],
    [current, ...tenants.slice(0, 100)],
  );
  assert.equal(pickerRest.next, undefined);
}

async function assertPages(
  expected,
  limit,
  read,
  key = (row) => row.id,
  cursorFor = (id) => id,
) {
  const request = async (cursor) => {
    const headers = new Map();
    const items = await read(
      { header: (name, value) => headers.set(name, value) },
      cursor,
    );
    return { items: items.map(key), next: headers.get("x-next-cursor") };
  };
  const first = await request(undefined);
  assert.equal(first.items.length, limit, "first page uses its normal limit");
  assert.ok(first.next, "a full first page must link to the remaining item");
  assert.deepEqual(first.items, expected.slice(0, limit));
  assert.equal(first.next, cursorFor(first.items.at(-1)));
  const last = await request(first.next);
  assert.deepEqual(last, { items: expected.slice(limit), next: undefined });
  assert.deepEqual(await request(last.items.at(-1)), {
    items: [],
    next: undefined,
  });
  await assert.rejects(() => request(invalidCursor), isBadRequest);
}

async function assertTemplateTargets(f, expected) {
  const read = (cursor) =>
    f.controller.templatePreparationPage(f.request, f.connectionId, cursor);
  const first = (await read()).prepare;
  assert.equal(first.targets.length, 200);
  assert.ok(
    first.nextTargetCursor,
    "a full target picker must link to the remaining target",
  );
  assert.deepEqual(
    first.targets.map((row) => row.id),
    expected.slice(0, 200),
  );
  assert.equal(first.nextTargetCursor, expected[199]);
  const second = (await read(first.nextTargetCursor)).prepare;
  assert.deepEqual(
    second.targets.map((row) => row.id),
    expected.slice(200),
  );
  assert.equal(second.nextTargetCursor, null);
  const direct = await f.tx(
    f.app,
    f.tenantId,
    async (client) =>
      (
        await client.query(
          "SELECT app.meta_template_preparation_targets($1,$2,$3,$4,$5) AS value",
          [f.connectionId, f.actorId, f.appId, first.nextTargetCursor, 200],
        )
      ).rows[0].value,
  );
  assert.deepEqual(direct.targets, second.targets);
  await assert.rejects(() => read(invalidCursor), isBadRequest);
}

async function seedLists(f) {
  const support = ids(101),
    review = ids(101),
    events = ids(101);
  const assignments = ids(201),
    assignedConnections = ids(201);
  const integrations = ids(201),
    qualifications = ids(201);
  const routingVersion = randomUUID();
  const flow = await f.createFlow("Paging fixture workflow");

  await withFixtureTenant(f.admin, f.tenantId, async () => {
    await f.admin.query(
      `INSERT INTO platform_support_access_requests
       (id,tenant_id,operator_subject,operator_email,operator_display_name,reason,requested_duration_seconds,
        state,requested_at,request_expires_at,created_at)
       SELECT id,$1,id::text,'operator@example.test','Paging operator','Synthetic paging request',600,
              'EXPIRED',$2,$2::timestamptz+interval '1 hour',$2 FROM unnest($3::uuid[]) AS ids(id)`,
      [f.tenantId, timestamp, support],
    );
    await f.admin.query(
      `INSERT INTO event_inbox (id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at)
       SELECT id,$1,$2,'META',id::text,'message.any','{}',repeat('a',64),'PROCESSED',$3 FROM unnest($4::uuid[]) AS ids(id)`,
      [f.tenantId, f.connectionId, timestamp, events],
    );
    await f.admin.query(
      `INSERT INTO quarantine_records (id,tenant_id,connection_id,source_event_inbox_id,source_kind,reason_code,safe_summary,created_at)
       SELECT id,$1,$2,event_id,'INBOUND','IDENTIFIER_LIMIT_EXCEEDED','Synthetic paging review',$3
       FROM unnest($4::uuid[],$5::uuid[]) AS rows(id,event_id)`,
      [f.tenantId, f.connectionId, timestamp, review, events],
    );
    await f.admin.query(
      `INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference,created_at)
       SELECT id,$1,'Paging connection','META','CLOUD_API','PAUSED','secret://'||$1::uuid::text||'/connections/'||id||'/meta',$2
       FROM unnest($3::uuid[]) AS ids(id)`,
      [f.tenantId, timestamp, assignedConnections],
    );
    await f.admin.query(
      `INSERT INTO bot_assignments
       (id,tenant_id,connection_id,flow_family_id,flow_version_id,zammad_group_id,state,created_by,updated_by,created_at)
       SELECT id,$1,connection_id,$2,$3,'2','PAUSED',$4,$4,$5
       FROM unnest($6::uuid[],$7::uuid[]) AS rows(id,connection_id)`,
      [
        f.tenantId,
        flow.family,
        flow.id,
        f.actorId,
        timestamp,
        assignments,
        assignedConnections,
      ],
    );
    await f.admin.query(
      `INSERT INTO client_routing_integrations
       (id,tenant_id,provider,display_name,secret_reference,state,created_by,created_at,updated_at)
       SELECT id,$1,'NOTION','Paging integration','secret://tenants/'||$1::uuid::text||'/routing/integrations/'||id,
              'CONNECTING',$2,$3,$3 FROM unnest($4::uuid[]) AS ids(id)`,
      [f.tenantId, f.actorId, timestamp, integrations],
    );
    await f.admin.query(
      `INSERT INTO client_routing_versions (id,tenant_id,version,state,definition,snapshot_sha256,created_by)
       VALUES ($1,$2,1,'DRAFT','{"schemaVersion":1,"sources":[],"clients":[]}',repeat('a',64),$3)`,
      [routingVersion, f.tenantId, f.actorId],
    );
    await f.admin.query(
      `INSERT INTO client_routing_source_qualifications
       (id,tenant_id,routing_version_id,source_id,integration_id,integration_revision,source_definition,source_sha256,created_by,created_at)
       SELECT id,$1,$2,'fixture',$3,1,'{}',repeat('a',64),$4,$5 FROM unnest($6::uuid[]) AS ids(id)`,
      [
        f.tenantId,
        routingVersion,
        integrations[0],
        f.actorId,
        timestamp,
        qualifications,
      ],
    );
    await f.admin.query(
      `INSERT INTO client_routing_sync_jobs
       (tenant_id,qualification_id,config_sha256,trigger_key,trigger_kind,expected_snapshot_revision)
       SELECT $1,id,repeat('a',64),id::text,'QUALIFICATION',0 FROM unnest($2::uuid[]) AS ids(id)`,
      [f.tenantId, qualifications],
    );
    await seedTargets(f, assignedConnections.slice(0, 200));
  });
  return {
    support,
    review,
    assignments,
    integrations,
    qualifications,
    routingVersion,
    targets: [
      ...assignedConnections.slice(0, 200),
      f.targetConnectionId,
    ].sort(),
  };
}

async function seedTargets(f, connections) {
  const binding = (
    await f.admin.query(
      `SELECT b.credential_fingerprint,b.proof_sha256,s.provider_state_data->'metaAccountProof' AS proof
       FROM meta_connection_account_bindings b JOIN provider_sessions s ON s.id=b.provider_session_id AND s.tenant_id=b.tenant_id
      WHERE b.tenant_id=$1 AND b.connection_id=$2 AND b.state='ACTIVE'`,
      [f.tenantId, f.targetConnectionId],
    )
  ).rows[0];
  const sessionIds = ids(connections.length);
  const phones = sessionIds.map((id) =>
    String((BigInt("0x" + id.replaceAll("-", "")) % 10n ** 29n) + 1n),
  );
  await f.admin.query(
    `INSERT INTO provider_sessions
     (id,tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state,provider_state_data,created_at)
     SELECT session_id,$1,connection_id,phone,'PAUSED','meta-cloud://'||$2||'/'||phone,'ACTIVE',
       jsonb_build_object('wabaId',$2::text,'metaAccountProof',$3::jsonb||jsonb_build_object(
         'connectionId',connection_id,'providerSessionId',session_id,'phoneNumberId',phone,'secretReference',c.secret_reference)),$4
     FROM unnest($5::uuid[],$6::uuid[],$7::text[]) AS fixture(connection_id,session_id,phone)
     JOIN connections c ON c.tenant_id=$1 AND c.id=connection_id`,
    [
      f.tenantId,
      f.targetProviderId,
      binding.proof,
      timestamp,
      connections,
      sessionIds,
      phones,
    ],
  );
  await f.admin.query(
    `INSERT INTO meta_connection_account_bindings
     (tenant_id,account_id,connection_id,provider_session_id,phone_number_id,app_id,secret_reference,credential_fingerprint,proof_sha256,created_at)
     SELECT s.tenant_id,$2,s.connection_id,s.id,s.opaque_session_id,$3,c.secret_reference,$4,$5,$6
     FROM provider_sessions s JOIN connections c ON c.tenant_id=s.tenant_id AND c.id=s.connection_id
     WHERE s.tenant_id=$1 AND s.id=ANY($7::uuid[])`,
    [
      f.tenantId,
      f.targetAccountId,
      f.appId,
      binding.credential_fingerprint,
      binding.proof_sha256,
      timestamp,
      sessionIds,
    ],
  );
}
