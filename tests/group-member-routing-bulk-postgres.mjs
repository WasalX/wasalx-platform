import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { pollFor } from "./support/poll-for.mjs";
import { synchronizeGroups } from "../services/connector-worker/dist/services/connector-worker/src/connection-operation-repository.js";
import { BotFlowsService } from "../services/control-api/dist/bot-flows.service.js";
import { RuleGovernanceService } from "../services/control-api/dist/rule-governance.service.js";
import { RuleTestService } from "../services/control-api/dist/rule-test.service.js";

function countingProxy(client) {
  const statements = [];
  return {
    statements,
    client: {
      query: (sql, values) => {
        statements.push(String(sql));
        return client.query(sql, values);
      },
    },
  };
}

export async function verifyGroupMemberRoutingBulk(
  adminUrl,
  appUrl,
  connectorWorkerConfig,
) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const worker = new Client(connectorWorkerConfig);
  await Promise.all([admin.connect(), app.connect(), worker.connect()]);

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const connA = randomUUID();
  const connB = randomUUID();
  const previousAllowlist = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";
  let result = null;
  let primaryError = null;
  let cleanupError = null;

  try {
    await admin.query(
      `INSERT INTO tenants (id, name, slug, state) VALUES
         ($1, 'Bulk Sync Tenant A', $2, 'ACTIVE'),
         ($3, 'Bulk Sync Tenant B', $4, 'ACTIVE')`,
      [
        tenantA,
        `bulk-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `bulk-b-${tenantB.slice(0, 8)}`,
      ],
    );
    await admin.query(
      `INSERT INTO users (id, oidc_subject, email, display_name) VALUES
         ($1, $2, $3, 'Bulk Owner A'),
         ($4, $5, $6, 'Bulk Owner B')`,
      [
        ownerA,
        `bulk-sub-a-${ownerA}`,
        `owner-a-${ownerA}@example.invalid`,
        ownerB,
        `bulk-sub-b-${ownerB}`,
        `owner-b-${ownerB}@example.invalid`,
      ],
    );
    await admin.query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES
         ($1, $2, 'tenant_owner'),
         ($3, $4, 'tenant_owner')`,
      [tenantA, ownerA, tenantB, ownerB],
    );
    await admin.query(
      "UPDATE tenant_settings SET group_workspace_enabled = true WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      `INSERT INTO connections (id, tenant_id, name, provider, engine, state, secret_reference) VALUES
         ($1, $2, 'Bulk Conn A', 'WAHA', 'GOWS', 'WORKING', $3),
         ($4, $5, 'Bulk Conn B', 'WAHA', 'GOWS', 'WORKING', $6)`,
      [
        connA,
        tenantA,
        `secret://${tenantA}/connections/${connA}/waha`,
        connB,
        tenantB,
        `secret://${tenantB}/connections/${connB}/waha`,
      ],
    );

    const overlapGroup1 = "120363990000001@g.us";
    const overlapGroup2 = "120363990000002@g.us";
    const overlapParticipant1 = "12025550901@c.us";
    const overlapParticipant2 = "12025550902@c.us";

    // 1. Two tenants syncing overlapping external_group_ids and duplicate items within one batch
    const syncAsWorker = async (tenantId, connectionId, groups) => {
      await worker.query("BEGIN");
      try {
        await worker.query("SELECT set_config('app.tenant_id', $1, true)", [
          tenantId,
        ]);
        const tracker = countingProxy(worker);
        await synchronizeGroups(
          tracker.client,
          {
            tenantId,
            connectionId,
            provider: "WAHA",
            operationType: "SYNC_GROUPS",
            payload: {},
          },
          groups,
        );
        await worker.query("COMMIT");
        return tracker.statements;
      } catch (error) {
        await worker.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    };

    // Initial sync with duplicate external_group_id in a single batch (fails with 21000 without dedupe)
    await syncAsWorker(tenantA, connA, [
      {
        id: overlapGroup1,
        name: "Tenant A Draft Name",
        participants: 1,
        pictureUrl: "https://media.example.invalid/draft.jpg",
      },
      {
        id: overlapGroup1,
        name: "Tenant A Final Name",
        participants: 3,
        pictureUrl: "https://media.example.invalid/final.jpg?tag=a&q=1",
      },
      { id: overlapGroup2, name: "Tenant A Second Group", participants: 2 },
    ]);
    await syncAsWorker(tenantB, connB, [
      { id: overlapGroup1, name: "Tenant B Group One", participants: 7 },
      { id: overlapGroup2, name: "Tenant B Group Two", participants: 4 },
    ]);

    // Enable capture on both tenants' overlapping group 1
    for (const [tenantId, ownerId] of [
      [tenantA, ownerA],
      [tenantB, ownerB],
    ]) {
      const groupRow = (
        await admin.query(
          "SELECT id FROM whatsapp_groups WHERE tenant_id = $1 AND external_group_id = $2",
          [tenantId, overlapGroup1],
        )
      ).rows[0];
      await admin.query(
        `INSERT INTO group_workspace_settings
           (tenant_id, whatsapp_group_id, capture_enabled, enabled_at, retention_days, visibility, updated_by)
         VALUES ($1, $2, true, now() - interval '1 hour', 30, 'ALL_AGENTS', $3)`,
        [tenantId, groupRow.id, ownerId],
      );
    }

    // Sync rosters with duplicate participant IDs in one batch on Tenant A and overlapping IDs on Tenant B
    await syncAsWorker(tenantA, connA, [
      {
        id: overlapGroup1,
        name: "Tenant A Final Name",
        participants: 3,
        participantRoster: [
          {
            id: overlapParticipant1,
            normalizedPhone: "+12025550901",
            displayName: "A-Original",
          },
          {
            id: overlapParticipant1,
            normalizedPhone: "+12025550999",
            displayName: null,
          },
          {
            id: overlapParticipant2,
            normalizedPhone: "+12025550902",
            displayName: "A-Second",
          },
        ],
      },
      { id: overlapGroup2, name: "Tenant A Second Group", participants: 2 },
    ]);
    await syncAsWorker(tenantB, connB, [
      {
        id: overlapGroup1,
        name: "Tenant B Group One",
        participants: 7,
        participantRoster: [
          {
            id: overlapParticipant1,
            normalizedPhone: "+12025550901",
            displayName: "B-Original",
          },
          {
            id: overlapParticipant2,
            normalizedPhone: "+12025550902",
            displayName: "B-Second",
          },
        ],
      },
      { id: overlapGroup2, name: "Tenant B Group Two", participants: 4 },
    ]);

    // Tenant A drops overlapGroup2 and overlapParticipant2; Tenant B must remain completely unaffected
    await syncAsWorker(tenantA, connA, [
      {
        id: overlapGroup1,
        name: "Tenant A Final Name",
        participants: 1,
        participantRoster: [
          {
            id: overlapParticipant1,
            normalizedPhone: "+12025550999",
            displayName: null,
          },
        ],
      },
    ]);

    const groupsA = (
      await admin.query(
        "SELECT external_group_id, display_name, sync_state, provider_metadata FROM whatsapp_groups WHERE tenant_id = $1 ORDER BY external_group_id",
        [tenantA],
      )
    ).rows;
    const groupsB = (
      await admin.query(
        "SELECT external_group_id, display_name, sync_state FROM whatsapp_groups WHERE tenant_id = $1 ORDER BY external_group_id",
        [tenantB],
      )
    ).rows;
    assert.deepEqual(groupsA, [
      {
        external_group_id: overlapGroup1,
        display_name: "Tenant A Final Name",
        sync_state: "ACTIVE",
        provider_metadata: {},
      },
      {
        external_group_id: overlapGroup2,
        display_name: "Tenant A Second Group",
        sync_state: "STALE",
        provider_metadata: {},
      },
    ]);
    assert.deepEqual(groupsB, [
      {
        external_group_id: overlapGroup1,
        display_name: "Tenant B Group One",
        sync_state: "ACTIVE",
      },
      {
        external_group_id: overlapGroup2,
        display_name: "Tenant B Group Two",
        sync_state: "ACTIVE",
      },
    ]);

    // Verify pictureUrl JSONB[] serialization persists cleanly through unnest($7::jsonb[])
    await syncAsWorker(tenantA, connA, [
      {
        id: overlapGroup1,
        name: "Tenant A Final Name",
        participants: 1,
        pictureUrl: "https://media.example.invalid/final.jpg?tag=a&q=1",
      },
    ]);
    const pictureMeta = (
      await admin.query(
        "SELECT provider_metadata FROM whatsapp_groups WHERE tenant_id = $1 AND external_group_id = $2",
        [tenantA, overlapGroup1],
      )
    ).rows[0].provider_metadata;
    assert.deepEqual(pictureMeta, {
      pictureUrl: "https://media.example.invalid/final.jpg?tag=a&q=1",
    });

    const participantsA = (
      await admin.query(
        `SELECT external_participant_id, normalized_phone, display_name
         FROM group_workspace_participants WHERE tenant_id = $1 ORDER BY external_participant_id`,
        [tenantA],
      )
    ).rows;
    const participantsB = (
      await admin.query(
        `SELECT external_participant_id, normalized_phone, display_name
         FROM group_workspace_participants WHERE tenant_id = $1 ORDER BY external_participant_id`,
        [tenantB],
      )
    ).rows;
    assert.deepEqual(participantsA, [
      {
        external_participant_id: overlapParticipant1,
        normalized_phone: "+12025550999",
        display_name: "A-Original",
      },
    ]);
    assert.deepEqual(participantsB, [
      {
        external_participant_id: overlapParticipant1,
        normalized_phone: "+12025550901",
        display_name: "B-Original",
      },
      {
        external_participant_id: overlapParticipant2,
        normalized_phone: "+12025550902",
        display_name: "B-Second",
      },
    ]);

    // 2. Bulk statement-count regression tests for RuleGovernanceService & BotFlowsService (real PG + RLS)
    const actionCount = 40;
    const actionIds = Array.from({ length: actionCount }, () => randomUUID());
    const revisionIds = Array.from({ length: actionCount }, () => randomUUID());
    const actionKeys = Array.from(
      { length: actionCount },
      (_, i) => `bulk.action_${String(i + 1).padStart(3, "0")}`,
    );
    await admin.query("SET session_replication_role = 'replica'");
    try {
      await admin.query(
        `INSERT INTO bot_action_definitions
           (id, tenant_id, action_key, name, kind, endpoint_url, http_method, auth_scheme,
            headers, response_mapping, timeout_ms, max_response_bytes, state, revision, active_revision_id, created_by, updated_by)
         SELECT a_id, $1, a_key, 'Bulk Action ' || a_key, 'HTTP_JSON', 'https://bulk.example.invalid/' || a_key,
                'GET', 'NONE', '{}'::jsonb, '{"action.status":"/status"}'::jsonb, 5000, 65536,
                'ACTIVE', 1, r_id, $2, $2
           FROM unnest($3::uuid[], $4::text[], $5::uuid[]) AS rows(a_id, a_key, r_id)`,
        [tenantA, ownerA, actionIds, actionKeys, revisionIds],
      );
      await admin.query(
        `INSERT INTO bot_action_revisions
           (id, tenant_id, action_definition_id, revision, state, name, kind, endpoint_url, http_method,
            auth_scheme, headers, response_mapping, timeout_ms, max_response_bytes, snapshot_sha256, created_by)
         SELECT r_id, $1, a_id, 1, 'ACTIVE', 'Bulk Action ' || a_key, 'HTTP_JSON', 'https://bulk.example.invalid/' || a_key,
                'GET', 'NONE', '{}'::jsonb, '{"action.status":"/status"}'::jsonb, 5000, 65536,
                encode(digest(a_key, 'sha256'), 'hex'), $2
           FROM unnest($3::uuid[], $4::text[], $5::uuid[]) AS rows(a_id, a_key, r_id)`,
        [tenantA, ownerA, actionIds, actionKeys, revisionIds],
      );
    } finally {
      await admin.query("SET session_replication_role = 'origin'");
    }

    const principalA = {
      subject: `bulk-sub-a-${ownerA}`,
      userId: ownerA,
      tenantId: tenantA,
      email: `owner-a-${ownerA}@example.invalid`,
      displayName: "Bulk Owner A",
      role: "tenant_owner",
    };

    const withAppTx = async (work) => {
      await app.query("BEGIN");
      try {
        await app.query("SELECT set_config('app.tenant_id', $1, true)", [
          tenantA,
        ]);
        await app.query("SET LOCAL ROLE wasalx_app");
        const tracker = countingProxy(app);
        const result = await work(tracker);
        await app.query("COMMIT");
        return { result, statements: tracker.statements };
      } catch (error) {
        await app.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    };

    // 2a. RuleGovernanceService: create & activate v1 with 40 actions, bind 60 groups, clone & activate v2
    const rules = actionKeys.map((actionKey, index) => ({
      name: `Bulk Cmd ${index + 1}`,
      matcherType: "starts_with",
      pattern: `/bulk${index + 1}`,
      matcherOptions: {
        groupCommand: {
          actionId: actionKey,
          input: {},
          successReply: "{{action.status}}",
          failureReply: "{{action.error}}",
        },
      },
      priority: index + 1,
      enabled: true,
      savedExamples: [],
    }));

    const { result: createdSet } = await withAppTx(async (tracker) => {
      const svc = new RuleGovernanceService(
        { withTenant: async (_t, fn) => fn(tracker.client) },
        new RuleTestService(),
      );
      return svc.create(
        principalA,
        `bulk-create-${tenantA}`,
        "req-bulk-create",
        { name: "Bulk Rule Family", rules },
      );
    });

    const { result: activatedV1, statements: v1Statements } = await withAppTx(
      async (tracker) => {
        const svc = new RuleGovernanceService(
          { withTenant: async (_t, fn) => fn(tracker.client) },
          new RuleTestService(),
        );
        return svc.activate(
          principalA,
          createdSet.id,
          `bulk-act-v1-${tenantA}`,
          "req-bulk-v1",
          {
            expectedRevision: createdSet.revision,
            expectedActiveRuleSetId: null,
            expectedActiveRevision: null,
          },
        );
      },
    );
    const rulePinInserts = v1Statements.filter((sql) =>
      sql.includes("INSERT INTO automation_action_revision_pins"),
    );
    assert.equal(
      rulePinInserts.length,
      1,
      "40 rule action pins must insert in 1 statement",
    );

    // Seed 60 groups + bindings pointing at v1
    const bulkGroupIds = Array.from({ length: 60 }, () => randomUUID());
    const bulkExternalIds = Array.from(
      { length: 60 },
      (_, i) => `12036388000${String(i).padStart(4, "0")}@g.us`,
    );
    await admin.query(
      `INSERT INTO whatsapp_groups (id, tenant_id, connection_id, external_group_id, display_name, sync_state)
       SELECT g_id, $1, $2, ext_id, 'Bound Group ' || ext_id, 'ACTIVE'
         FROM unnest($3::uuid[], $4::text[]) AS rows(g_id, ext_id)`,
      [tenantA, connA, bulkGroupIds, bulkExternalIds],
    );
    await admin.query(
      `INSERT INTO group_bindings
         (tenant_id, whatsapp_group_id, rule_set_id, zammad_group_id, default_priority, assignment_mode,
          acknowledgement_template, agent_prefix, retention_days, state)
       SELECT $1, g_id, $2, '5', 'normal', 'zammad_auto', 'Ack', 'Agent:', 30, 'DRAFT'
         FROM unnest($3::uuid[]) AS rows(g_id)`,
      [tenantA, activatedV1.id, bulkGroupIds],
    );

    const { result: clonedV2 } = await withAppTx(async (tracker) => {
      const svc = new RuleGovernanceService(
        { withTenant: async (_t, fn) => fn(tracker.client) },
        new RuleTestService(),
      );
      return svc.clone(
        principalA,
        activatedV1.id,
        `bulk-clone-v2-${tenantA}`,
        "req-bulk-clone",
        {},
      );
    });
    const { result: activatedV2, statements: v2Statements } = await withAppTx(
      async (tracker) => {
        const svc = new RuleGovernanceService(
          { withTenant: async (_t, fn) => fn(tracker.client) },
          new RuleTestService(),
        );
        return svc.activate(
          principalA,
          clonedV2.id,
          `bulk-act-v2-${tenantA}`,
          "req-bulk-v2",
          {
            expectedRevision: clonedV2.revision,
            expectedActiveRuleSetId: activatedV1.id,
            expectedActiveRevision: activatedV1.revision,
          },
        );
      },
    );
    assert.equal(activatedV2.bindingsMigrated, 60);
    const bindingVersionCalls = v2Statements.filter((sql) =>
      sql.includes("app.record_group_binding_version"),
    );
    assert.equal(
      bindingVersionCalls.length,
      1,
      "60 binding version captures must execute in 1 statement",
    );
    const recordedVersions = Number(
      (
        await admin.query(
          "SELECT count(*) FROM group_binding_versions WHERE tenant_id = $1 AND revision = 2",
          [tenantA],
        )
      ).rows[0].count,
    );
    assert.equal(recordedVersions, 60);

    // 2b. BotFlowsService: activate flow with 40 action nodes in 1 pin insert statement
    const nodes = actionKeys.map((actionKey, index) => ({
      id: `node_${index + 1}`,
      type: "action",
      actionId: actionKey,
      input: {},
      onSuccess: index + 1 < actionKeys.length ? `node_${index + 2}` : "done",
      onFailure: "done",
    }));
    nodes.push({ id: "done", type: "end" });
    const flowDef = {
      schemaVersion: 1,
      name: "Bulk Pin Flow",
      start: "node_1",
      maxSteps: 20,
      nodes,
    };

    const { result: createdFlow } = await withAppTx(async (tracker) => {
      const db = {
        withTenant: async (_t, fn) => fn(tracker.client),
        rows: async (_t, sql, values) =>
          (await tracker.client.query(sql, values)).rows,
      };
      const svc = new BotFlowsService(db);
      return svc.create(
        principalA,
        `bulk-flow-create-${tenantA}`,
        "req-flow-create",
        flowDef,
      );
    });
    const { statements: flowActStatements } = await withAppTx(
      async (tracker) => {
        const db = {
          withTenant: async (_t, fn) => fn(tracker.client),
          rows: async (_t, sql, values) =>
            (await tracker.client.query(sql, values)).rows,
        };
        const svc = new BotFlowsService(db);
        return svc.activate(
          principalA,
          createdFlow.id,
          `bulk-flow-act-${tenantA}`,
          "req-flow-act",
          {
            expectedRevision: createdFlow.revision,
            expectedActiveFlowVersionId: null,
          },
        );
      },
    );
    const flowPinInserts = flowActStatements.filter((sql) =>
      sql.includes("INSERT INTO automation_action_revision_pins"),
    );
    assert.equal(
      flowPinInserts.length,
      1,
      "40 bot flow action pins must insert in 1 statement",
    );
    const persistedFlowPins = Number(
      (
        await admin.query(
          "SELECT count(*) FROM automation_action_revision_pins WHERE tenant_id = $1 AND bot_flow_version_id = $2",
          [tenantA, createdFlow.id],
        )
      ).rows[0].count,
    );
    assert.equal(persistedFlowPins, actionCount);

    // 3. Plan-shape regression checks for 0269 sync & list indexes as wasalx_app with RLS active
    const expectedIndexes = [
      "tenant_invitation_email_outbox_latest_idx",
      "group_bindings_tenant_rule_set_idx",
    ];
    const indexState = (
      await admin.query(
        `SELECT index_class.relname AS name, idx.indisvalid, idx.indisready
         FROM pg_class index_class
         JOIN pg_namespace ns ON ns.oid = index_class.relnamespace AND ns.nspname = 'public'
         JOIN pg_index idx ON idx.indexrelid = index_class.oid
        WHERE index_class.relname = ANY($1::text[])
        ORDER BY index_class.relname`,
        [expectedIndexes],
      )
    ).rows;
    assert.deepEqual(
      indexState,
      [...expectedIndexes]
        .sort()
        .map((name) => ({ name, indisvalid: true, indisready: true })),
    );

    const explainPlanText = async (sql, params) => {
      const { result } = await withAppTx(async (tracker) => {
        await tracker.client.query("SET LOCAL enable_seqscan = off");
        const res = await tracker.client.query(
          `EXPLAIN (FORMAT JSON) ${sql}`,
          params,
        );
        return JSON.stringify(res.rows[0]["QUERY PLAN"]);
      });
      return result;
    };
    const outboxPlan = await explainPlanText(
      `SELECT state, attempts, error_code, safe_error, updated_at
         FROM tenant_invitation_email_outbox
        WHERE tenant_id = $1 AND invitation_id = $2
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [tenantA, randomUUID()],
    );
    assert.match(outboxPlan, /tenant_invitation_email_outbox_latest_idx/u);
    const bindingPlan = await explainPlanText(
      `SELECT id, revision FROM group_bindings
        WHERE tenant_id = $1 AND rule_set_id = $2`,
      [tenantA, activatedV2.id],
    );
    assert.match(bindingPlan, /group_bindings_tenant_rule_set_idx/u);

    // 4. Deadlock regression: external IDs (1, 2, 3) mapped to reverse internal UUIDs (8, 7, 6)
    //    while a concurrent transaction locks group 7 then group 8 in id order (activation order).
    //    Without pre-locking touched groups in ORDER BY id, the upsert locks 8 then waits on 7 -> 40P01.
    const connLock = randomUUID();
    await admin.query(
      `INSERT INTO connections (id, tenant_id, name, provider, engine, state, secret_reference)
       VALUES ($1, $2, 'Lock Order Conn', 'WAHA', 'GOWS', 'WORKING', $3)`,
      [connLock, tenantA, `secret://${tenantA}/connections/${connLock}/waha`],
    );
    const idPrefix = randomUUID().slice(0, 24);
    const lockId6 = `${idPrefix}000000000006`;
    const lockId7 = `${idPrefix}000000000007`;
    const lockId8 = `${idPrefix}000000000008`;
    const lockExt1 = "120363990000101@g.us";
    const lockExt2 = "120363990000102@g.us";
    const lockExt3 = "120363990000103@g.us";
    await admin.query(
      `INSERT INTO whatsapp_groups
         (id, tenant_id, connection_id, external_group_id, display_name, participant_count, sync_state)
       VALUES
         ($1, $4, $5, $6, 'Initial 1', 1, 'ACTIVE'),
         ($2, $4, $5, $7, 'Initial 2', 2, 'ACTIVE'),
         ($3, $4, $5, $8, 'Initial 3', 3, 'ACTIVE')`,
      [
        lockId8,
        lockId7,
        lockId6,
        tenantA,
        connLock,
        lockExt1,
        lockExt2,
        lockExt3,
      ],
    );

    const appPid = (await app.query("SELECT pg_backend_pid() AS pid")).rows[0]
      .pid;
    const workerPid = (await worker.query("SELECT pg_backend_pid() AS pid"))
      .rows[0].pid;
    await app.query("BEGIN");
    let syncPromise = null;
    try {
      await app.query("SELECT set_config('app.tenant_id', $1, true)", [
        tenantA,
      ]);
      await app.query(
        `SELECT id FROM whatsapp_groups
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [tenantA, lockId7],
      );
      syncPromise = syncAsWorker(tenantA, connLock, [
        { id: lockExt1, name: "Updated 1", participants: 11 },
        { id: lockExt2, name: "Updated 2", participants: 12 },
        { id: lockExt3, name: "Updated 3", participants: 13 },
      ]);
      syncPromise.catch(() => undefined);
      await pollFor(
        async () =>
          (
            await admin.query(
              "SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked",
              [appPid, workerPid],
            )
          ).rows[0].blocked === true,
        "Group sync did not wait on group 7 lock held by activation-order transaction",
        5_000,
        10,
      );
      await app.query(
        `SELECT id FROM whatsapp_groups
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [tenantA, lockId8],
      );
      await app.query("COMMIT");
    } catch (error) {
      await app.query("ROLLBACK").catch(() => undefined);
      if (syncPromise) await syncPromise.catch(() => undefined);
      throw error;
    }
    await syncPromise;
    const syncedLockGroups = (
      await admin.query(
        `SELECT external_group_id, display_name, participant_count
           FROM whatsapp_groups
          WHERE tenant_id = $1 AND connection_id = $2
          ORDER BY external_group_id`,
        [tenantA, connLock],
      )
    ).rows;
    assert.deepEqual(syncedLockGroups, [
      {
        external_group_id: lockExt1,
        display_name: "Updated 1",
        participant_count: 11,
      },
      {
        external_group_id: lockExt2,
        display_name: "Updated 2",
        participant_count: 12,
      },
      {
        external_group_id: lockExt3,
        display_name: "Updated 3",
        participant_count: 13,
      },
    ]);

    result = {
      duplicate_batch_sync: "passed",
      overlapping_tenant_sync: "passed",
      rule_pin_and_binding_batching: "passed",
      bot_flow_pin_batching: "passed",
      index_plan_shapes: "passed",
      deadlock_lock_order: "passed",
    };
  } catch (error) {
    primaryError = error;
  }

  if (previousAllowlist === undefined)
    delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = previousAllowlist;

  try {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = 'replica'");
    await admin.query(
      "DELETE FROM audit_target_events WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      "DELETE FROM audit_events WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      "DELETE FROM group_binding_versions WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      "DELETE FROM automation_action_revision_pins WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      "DELETE FROM bot_action_revisions WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      "DELETE FROM bot_action_definitions WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      "DELETE FROM bot_flow_versions WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query(
      "DELETE FROM rule_sets WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    await admin.query("SET LOCAL session_replication_role = 'origin'");
    const deletedTenants = await admin.query(
      "DELETE FROM tenants WHERE id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    const deletedUsers = await admin.query(
      "DELETE FROM users WHERE id = ANY($1::uuid[])",
      [[ownerA, ownerB]],
    );
    await admin.query("COMMIT");
    assert.equal(
      deletedTenants.rowCount,
      2,
      "cleanup must delete both test tenants",
    );
    assert.equal(
      deletedUsers.rowCount,
      2,
      "cleanup must delete both test users",
    );
    const leftoverGroups = Number(
      (
        await admin.query(
          "SELECT count(*) FROM whatsapp_groups WHERE tenant_id = ANY($1::uuid[])",
          [[tenantA, tenantB]],
        )
      ).rows[0].count,
    );
    assert.equal(leftoverGroups, 0, "cleanup must leave zero test groups");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    cleanupError = error;
  } finally {
    await Promise.all([admin.end(), app.end(), worker.end()]);
  }

  if (primaryError) {
    if (cleanupError) {
      console.error(
        "groupMemberRoutingBulk cleanup failed after primary error",
        cleanupError,
      );
    }
    throw primaryError;
  }
  if (cleanupError) throw cleanupError;
  return result;
}
