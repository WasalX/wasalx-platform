import assert from "node:assert/strict";
import { Client } from "pg";

const metaSecret = "secret://discovery/meta";
const fixture = (kind, number) => `md5('discovery-${kind}'||${number})::uuid`;

/** 150 workspaces: 1 is suspended, 2 is closing, 3 is the busy one, the rest are idle. */
const seed = `
INSERT INTO tenants(id,name,slug,state)
  SELECT ${fixture("tenant", "i")},'Discovery '||i,'discovery-'||i,CASE i WHEN 1 THEN 'SUSPENDED' WHEN 2 THEN 'DELETING' ELSE 'ACTIVE' END
    FROM generate_series(1,150) i;
INSERT INTO users(id,oidc_subject,email,display_name)
  SELECT ${fixture("user", "i")},'discovery-'||i,'discovery-'||i||'@example.invalid','Person' FROM generate_series(1,6000) i;
INSERT INTO tenant_memberships(tenant_id,user_id,role)
  SELECT ${fixture("tenant", "1+i%150")},${fixture("user", "i")},'agent' FROM generate_series(1,6000) i;
INSERT INTO tenant_memberships(tenant_id,user_id,role)
  SELECT ${fixture("tenant", "t")},${fixture("user", "10")},'agent' FROM unnest(ARRAY[1,2,3]) t;
INSERT INTO native_membership_projections(tenant_id,user_id,oidc_subject,email,display_name,role,member_state,native_user_id,applied_revision,sync_state)
  SELECT ${fixture("tenant", "1+i%150")},${fixture("user", "i")},'discovery-'||i,'discovery-'||i||'@example.invalid','Person','agent','ACTIVE',(100+i)::text,
         CASE WHEN i IN (150,151,152,302) THEN 0 ELSE 1 END,CASE WHEN i IN (150,151,152,302) THEN 'PENDING' ELSE 'READY' END
    FROM generate_series(1,6000) i;
-- Half of the accepted invitations name no team, so the planner expects many to be waiting.
INSERT INTO tenant_invitations(id,tenant_id,email,role,token_hash,state,expires_at,accepted_by,accepted_at,create_idempotency_key,create_request_sha256,teams,teams_applied_at)
  SELECT ${fixture("invitation", "i")},${fixture("tenant", "1+i%150")},'discovery-'||i||'@example.invalid','agent',md5('d'||i)||md5('e'||i),'ACCEPTED',now()+interval '7 days',
         ${fixture("user", "i")},now()-interval '1 day','discovery-'||i,md5('f'||i)||md5('g'||i),
         CASE WHEN i%2=0 THEN '[{"id":"1"}]' ELSE '[]' END::jsonb,CASE WHEN i%2=0 AND i NOT IN (300,302,304,306) THEN now() END
    FROM generate_series(1,6000) i;
-- 302 is not ready yet, 304 was replaced by a later invitation and 306 was tried a moment ago.
INSERT INTO tenant_invitations(tenant_id,email,role,token_hash,state,expires_at,accepted_by,accepted_at,create_idempotency_key,create_request_sha256)
  SELECT ${fixture("tenant", "1+304%150")},'discovery-later@example.invalid','agent',md5('later')||md5('later'),'ACCEPTED',now()+interval '7 days',
         ${fixture("user", "304")},now(),'discovery-later',md5('later')||md5('later');
UPDATE tenant_invitations SET teams_attempted_at=now() WHERE id=${fixture("invitation", "306")};
INSERT INTO meta_signup_attempts(id,tenant_id,name,idempotency_key,challenge_sha256,config,status,secret_reference,expires_at,created_at)
  SELECT id,tenant_id,CASE WHEN i=6 THEN 'Synthetic' ELSE '[removed]' END,'discovery-'||i,md5('c'||i)||md5('c'||i),'{"payerMode":"CUSTOMER"}',
         CASE WHEN i IN (3,4) THEN 'AWAITING_AUTHORIZATION' ELSE 'CANCELLED' END,'secret://'||tenant_id||'/meta-signup/'||id,
         CASE WHEN i=4 THEN now()+interval '1 hour' ELSE now()-interval '1 hour' END,now()-interval '400 days'
    FROM (SELECT i,${fixture("signup", "i")} AS id,${fixture("tenant", "1+i%150")} AS tenant_id FROM generate_series(1,4000) i) attempt;
INSERT INTO retention_policies(tenant_id,resolved_case_days,media_days)
  SELECT ${fixture("tenant", "i")},90,30 FROM generate_series(1,150) i ON CONFLICT DO NOTHING;
-- Two numbers in each account; number 7 does not name its account yet.
INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
  SELECT id,tenant_id,'Number','META','CLOUD_API','WORKING','secret://'||tenant_id||'/connections/'||id||'/meta'
    FROM (SELECT ${fixture("connection", "i")} AS id,${fixture("tenant", "1+i%150")} AS tenant_id FROM generate_series(1,9000) i) number;
INSERT INTO webhook_routes(tenant_id,connection_id,provider,external_key,hmac_secret_reference)
  SELECT ${fixture("tenant", "1+i%150")},${fixture("connection", "i")},'META',(7100000000+i)::text,'${metaSecret}' FROM generate_series(1,9000) i;
INSERT INTO provider_sessions(id,tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state,retired_at,created_at,provider_state_data)
  SELECT id,tenant_id,connection_id,phone,'WORKING','synthetic',CASE WHEN retired THEN 'RETIRED' ELSE 'ACTIVE' END,CASE WHEN retired THEN now() END,
         now()-CASE WHEN retired THEN interval '1 day' ELSE interval '0' END,
         CASE WHEN i=7 THEN '{}' ELSE jsonb_build_object('wabaId',account,'metaAccountProof',jsonb_build_object(
           'claim','PHONE_ACCOUNT_RELATION_VERIFIED','tenantId',tenant_id,'connectionId',connection_id,'providerSessionId',id,
           'phoneNumberId',phone,'wabaId',account,'displayPhoneNumber','synthetic')) END
    FROM (SELECT i,retired,${fixture("session", "i||'-'||retired")} AS id,${fixture("tenant", "1+i%150")} AS tenant_id,
                 ${fixture("connection", "i")} AS connection_id,(7100000000+i)::text AS phone,
                 -- Number 20 moved here from account 7200000005.
                 CASE WHEN retired THEN '7200000005' ELSE (7200000000+i/2)::text END AS account
            FROM generate_series(1,9000) i CROSS JOIN (VALUES(false),(true)) generation(retired) WHERE NOT retired OR i=20) session;
INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at,processed_at,provider_event_id_sha256)
  SELECT ${fixture("event", "i")},${fixture("tenant", "CASE WHEN i<=5000 THEN 3 ELSE 4 END")},${fixture("connection", "1")},'WAHA','discovery-'||i,'message','{}',md5('h'||i)||md5('h'||i),
         CASE WHEN i%10=0 THEN 'IGNORED' ELSE 'PROCESSED' END,
         now()-CASE WHEN i IN (10,20,30,5010) THEN interval '3 days' ELSE interval '1 hour' END,
         CASE WHEN i=10 THEN NULL WHEN i IN (20,30,5010) THEN now()-interval '2 days' ELSE now()-interval '1 hour' END,md5('i'||i)||md5('i'||i)
    FROM generate_series(1,5100) i;
INSERT INTO normalized_messages(tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,external_participant_id,message_text,provider_timestamp)
  SELECT tenant_id,id,connection_id,provider_event_id,'group','person','synthetic',received_at FROM event_inbox
   WHERE tenant_id=${fixture("tenant", "3")} AND (status='PROCESSED' OR id=${fixture("event", "30")});
`;

function planNodes(plan, found = []) {
  found.push(plan);
  for (const child of plan.Plans ?? []) planNodes(child, found);
  return found;
}

/** Runs each function as its real caller and reads the plans PostgreSQL used inside it. */
export async function verifyTenantDiscovery({ adminUrl, appUrl }) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  await Promise.all([admin.connect(), app.connect()]);
  const plans = [];
  admin.on("notice", ({ message }) => {
    const start = message?.indexOf("{") ?? -1;
    if (message?.startsWith("duration:") && start > 0)
      plans.push(JSON.parse(message.slice(start)));
  });
  const tables = [
    "tenant_memberships",
    "native_membership_projections",
    "tenant_invitations",
    "meta_signup_attempts",
    "provider_sessions",
    "event_inbox",
    "normalized_messages",
  ];
  try {
    // Before the transaction below, which locks these tables until it is rolled back.
    for (const table of tables)
      await assert.rejects(
        app.query(`SELECT 1 FROM ${table} LIMIT 1`),
        (error) => error.code === "42501",
        `${table} must refuse a query without a workspace`,
      );
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role=replica");
    // Rows from earlier scenarios would compete for the bounded pages; all of this is rolled back.
    await admin.query(
      "UPDATE native_membership_projections SET sync_state='READY',applied_revision=revision WHERE sync_state='PENDING'",
    );
    await admin.query(
      "UPDATE tenant_invitations SET teams_applied_at=now() WHERE teams_applied_at IS NULL",
    );
    await admin.query(seed);
    await admin.query("SET LOCAL session_replication_role=origin");
    for (const table of [
      "tenants",
      "users",
      "tenant_memberships",
      "native_membership_projections",
      "tenant_invitations",
      "meta_signup_attempts",
      "connections",
      "webhook_routes",
      "provider_sessions",
      "event_inbox",
      "normalized_messages",
    ]) {
      // Rolled back like the rest, so rows left by earlier runs cannot make an index look costly.
      await admin.query(`REINDEX TABLE ${table}`);
      await admin.query(`ANALYZE ${table}`);
    }
    const id = async (kind, number) =>
      (await admin.query(`SELECT ${fixture(kind, "$1::text")} AS id`, [number]))
        .rows[0].id;
    const tenant = {
      suspended: await id("tenant", 1),
      closing: await id("tenant", 2),
      busy: await id("tenant", 3),
      other: await id("tenant", 4),
    };
    await admin.query("LOAD 'auto_explain'");
    await admin.query(`SET LOCAL auto_explain.log_nested_statements=on;
      SET LOCAL auto_explain.log_format='json'; SET LOCAL auto_explain.log_level='notice';
      SET LOCAL client_min_messages='notice'; SET LOCAL jit=off`);

    const call = async (role, sql, values = [], tenantId = "") => {
      await admin.query("SAVEPOINT call");
      try {
        await admin.query("SELECT set_config('app.tenant_id',$1,true)", [
          tenantId,
        ]);
        plans.length = 0;
        await admin.query("SET LOCAL auto_explain.log_min_duration=0");
        await admin.query(`SET LOCAL ROLE ${role}`);
        const { rows } = await admin.query(sql, values);
        const nodes = plans.flatMap(({ Plan: plan }) => planNodes(plan));
        return { rows, nodes };
      } finally {
        await admin.query("ROLLBACK TO call");
      }
    };
    /** Every named index is used, and none of the tables is read in full. */
    const assertIndexed = ({ nodes }, indexes, tables) => {
      const used = new Set(nodes.map((node) => node["Index Name"]));
      for (const index of indexes)
        assert.ok(used.has(index), `${index} is not used`);
      for (const node of nodes)
        assert.ok(
          !(
            node["Node Type"].endsWith("Seq Scan") &&
            tables.includes(node["Relation Name"])
          ),
          `${node["Relation Name"]} is read in full`,
        );
    };

    const members = await call(
      "wasalx_app",
      "SELECT app.pending_native_membership_tenants() AS id",
    );
    // A workspace is listed once, whatever its state: 150 and 300 share one, 152 and 302 another.
    assert.deepEqual(
      members.rows.map((row) => row.id),
      [tenant.suspended, tenant.closing, tenant.busy].sort(),
    );
    assertIndexed(
      members,
      ["native_membership_projections_pending_idx"],
      ["native_membership_projections"],
    );

    const teams = await call(
      "wasalx_app",
      "SELECT app.pending_invitation_team_tenants() AS id",
    );
    assert.deepEqual(teams.rows, [{ id: tenant.suspended }]);
    assertIndexed(
      teams,
      [
        "tenant_invitations_waiting_teams",
        "tenant_invitations_accepted_person_idx",
        "native_membership_projections_pkey",
      ],
      ["tenant_invitations", "native_membership_projections"],
    );
    const waiting = await call(
      "wasalx_app",
      "SELECT invitation_id FROM app.waiting_invitation_teams()",
      [],
      tenant.busy,
    );
    assert.deepEqual(waiting.rows, []);

    // Workspaces served first get new work at once, and one always fails. The rest still get a turn.
    const assertEveryoneServed = async (discovery, waiting, serve, rounds) => {
      const unserved = new Set(waiting);
      await admin.query("SAVEPOINT fairness");
      for (let round = 0; round < rounds; round += 1) {
        const page = (await admin.query(`SELECT ${discovery} AS id`)).rows.map(
          (row) => row.id,
        );
        assert.equal(new Set(page).size, page.length);
        const served = page.filter((tenantId) => tenantId !== waiting[0]);
        await admin.query(serve, [served]);
        for (const tenantId of page) unserved.delete(tenantId);
      }
      await admin.query("ROLLBACK TO fairness");
      assert.deepEqual([...unserved], [], `${discovery} passed over tenants`);
    };
    const waitingTenants = (
      await admin.query(
        `SELECT ${fixture("tenant", "i")} AS id FROM generate_series(1,130) i ORDER BY 1`,
      )
    ).rows.map((row) => row.id);
    await admin.query("DELETE FROM notification_events");
    await admin.query(
      "DELETE FROM notifications WHERE raised_at<now()-interval '90 days'",
    );
    await admin.query(
      `INSERT INTO notification_events(tenant_id,action,kind,dedupe_key,created_at)
       SELECT tenant_id,'RAISE','connection.attention','discovery-'||event,now()-interval '1 hour'
         FROM unnest($1::uuid[]) tenant_id,generate_series(1,20) event ORDER BY event,tenant_id`,
      [waitingTenants],
    );
    await admin.query("ANALYZE notification_events");
    const alerts = await call(
      "wasalx_app",
      "SELECT app.pending_notification_tenants() AS id",
    );
    assert.deepEqual(
      alerts.rows.map((row) => row.id),
      waitingTenants.slice(0, 100),
    );
    assertIndexed(
      alerts,
      ["notification_events_tenant_idx"],
      ["notification_events"],
    );
    await assertEveryoneServed(
      "app.pending_notification_tenants()",
      waitingTenants,
      `WITH served AS (DELETE FROM notification_events WHERE tenant_id=ANY($1::uuid[]))
       INSERT INTO notification_events(tenant_id,action,kind,dedupe_key,created_at)
       SELECT tenant_id,'RAISE','connection.attention','refill',clock_timestamp() FROM unnest($1::uuid[]) tenant_id`,
      2,
    );
    // An alert that has reached its age limit also waits its turn.
    await admin.query("SAVEPOINT aged");
    await admin.query(
      `INSERT INTO notifications(tenant_id,user_id,kind,dedupe_key,raised_at)
       VALUES(${fixture("tenant", 140)},${fixture("user", 139)},'connection.attention','aged',now()-interval '91 days')`,
    );
    assert.equal(
      (await admin.query("SELECT app.pending_notification_tenants() AS id"))
        .rows[0].id,
      await id("tenant", 140),
    );
    await admin.query("ROLLBACK TO aged");
    await admin.query("SAVEPOINT pending");
    await admin.query("SET LOCAL session_replication_role=replica");
    await admin.query(
      "UPDATE native_membership_projections SET sync_state='PENDING',applied_revision=0,updated_at=now()-interval '1 hour' WHERE tenant_id=ANY($1::uuid[])",
      [waitingTenants],
    );
    await assertEveryoneServed(
      "app.pending_native_membership_tenants()",
      waitingTenants,
      "UPDATE native_membership_projections SET updated_at=clock_timestamp() WHERE tenant_id=ANY($1::uuid[])",
      6,
    );
    await admin.query("ROLLBACK TO pending");

    const memberships = await call(
      "wasalx_app",
      "SELECT tenant_id,tenant_state FROM app.resolve_oidc_memberships('discovery-10',NULL,NULL,NULL,NULL)",
    );
    assert.deepEqual(
      memberships.rows.map((row) => row.tenant_id).sort(),
      [tenant.busy, await id("tenant", 11)].sort(),
      "Suspended and closing workspaces stay hidden",
    );
    assertIndexed(
      memberships,
      ["tenant_memberships_user_idx"],
      ["tenant_memberships"],
    );

    const lifecycle = (account) =>
      call(
        "wasalx_app",
        "SELECT tenant_id,phone_number_id FROM app.resolve_meta_lifecycle_routes($1,'99999')",
        [account],
      );
    const account = await lifecycle("7200000075");
    assert.deepEqual(
      account.rows.map((row) => row.phone_number_id).sort(),
      ["7100000150", "7100000151"],
      "A suspended and a closing workspace still receive account changes",
    );
    assert.deepEqual(
      account.rows.map((row) => row.tenant_id).sort(),
      [tenant.suspended, tenant.closing].sort(),
    );
    assertIndexed(
      account,
      ["provider_sessions_meta_account_idx"],
      ["provider_sessions", "webhook_routes", "connections"],
    );
    assert.deepEqual(
      (await lifecycle("7200000005")).rows
        .map((row) => row.phone_number_id)
        .sort(),
      ["7100000010", "7100000011"],
      "A number's earlier account no longer routes to it",
    );
    assert.deepEqual((await lifecycle("7299999999")).rows, []);

    const routing = (accountId, phone) =>
      call(
        "wasalx_app",
        "SELECT phone_number_id,account_id FROM app.resolve_meta_routing_routes($1,$2,'99999',$3) ORDER BY 1",
        [accountId, phone, metaSecret],
      );
    const number = (phone, accountId) => ({
      phone_number_id: phone,
      account_id: accountId,
    });
    const whole = await routing("7200000010", null);
    assert.deepEqual(whole.rows, [
      number("7100000020", "7200000010"),
      number("7100000021", "7200000010"),
    ]);
    assertIndexed(
      whole,
      ["provider_sessions_meta_account_idx"],
      ["provider_sessions", "webhook_routes", "connections"],
    );
    for (const [accountId, phone, expected] of [
      ["7200000010", "7100000021", [number("7100000021", "7200000010")]],
      // Only the phone's own webhook reaches a number that does not name its account yet.
      ["7200000003", "7100000007", [number("7100000007", null)]],
      ["7200000003", null, [number("7100000006", "7200000003")]],
      ["7200000010", "7100000022", []],
      // Suspended and closing workspaces receive no routing changes.
      ["7200000075", null, []],
    ])
      assert.deepEqual((await routing(accountId, phone)).rows, expected);

    const cleanup = await call(
      "wasalx_secret_cleanup_client",
      "SELECT task_id FROM app.claim_secret_cleanup_tasks(gen_random_uuid(),1)",
    );
    assertIndexed(
      cleanup,
      [
        "meta_signup_attempts_open_expiry_idx",
        "meta_signup_attempts_retained_idx",
      ],
      ["meta_signup_attempts"],
    );
    await admin.query("SAVEPOINT expiry");
    await admin.query("SELECT app.expire_meta_signup_attempts()");
    const attempts = await admin.query(
      "SELECT idempotency_key,status,name FROM meta_signup_attempts WHERE idempotency_key IN ('discovery-3','discovery-4','discovery-6') ORDER BY 1",
    );
    assert.deepEqual(
      attempts.rows.map((row) => [row.idempotency_key, row.status, row.name]),
      [
        ["discovery-3", "EXPIRED", "[removed]"],
        ["discovery-4", "AWAITING_AUTHORIZATION", "[removed]"],
        ["discovery-6", "CANCELLED", "[removed]"],
      ],
    );
    await admin.query("ROLLBACK TO expiry");

    const purgeSql =
      "SELECT app.purge_expired_unmatched_events(interval '24 hours',now())::integer AS count";
    const purge = await call(
      "wasalx_connector_worker",
      purgeSql,
      [],
      tenant.busy,
    );
    // 10 was never processed, 20 is old and 30 still has a message.
    assert.deepEqual(purge.rows, [{ count: 2 }]);
    assertIndexed(
      purge,
      ["event_inbox_unmatched_retention_idx"],
      ["event_inbox", "normalized_messages"],
    );
    assert.ok(
      purge.nodes.some((node) =>
        /\bevent_inbox_id = /u.test(node["Index Cond"] ?? ""),
      ),
      "An event's messages must be found by index, whatever its name",
    );
    const retention = purge.nodes.find(
      (node) => node["Index Name"] === "event_inbox_unmatched_retention_idx",
    );
    assert.match(
      retention["Index Cond"],
      /CASE/u,
      "The age limit must be searched in the index, also under row-level security",
    );
    await assert.rejects(
      call("wasalx_connector_worker", purgeSql),
      (error) => error.code === "42501",
    );
    const unindexed =
      await admin.query(`SELECT c.conrelid::regclass::text AS name FROM pg_constraint c
      WHERE c.contype='f' AND c.confrelid='event_inbox'::regclass
        AND c.conrelid=ANY(ARRAY['normalized_messages','delivery_receipts','delivery_outbox','bot_action_jobs']::regclass[])
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid=c.conrelid AND i.indisvalid
          AND ((i.indkey::int2[])[0:cardinality(c.conkey)-1] @> c.conkey
            -- The event alone is selective enough; the workspace alone is not.
            OR i.indkey[0]=ANY(ARRAY(SELECT a.attnum FROM pg_attribute a
              WHERE a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey) AND a.attname<>'tenant_id'))))`);
    assert.deepEqual(
      unindexed.rows,
      [],
      "Deleting an event must not read a workspace's whole history",
    );

    // The definitions that moved keep their owner's authority and their callers.
    const definitions =
      await admin.query(`SELECT p.proname AS name,p.prosecdef AS definer,
        has_function_privilege('wasalx_app',p.oid,'EXECUTE') AS app,
        EXISTS(SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) grant_row WHERE grant_row.grantee=0) AS everyone
      FROM pg_proc p WHERE p.oid=ANY(ARRAY['app.pending_native_membership_tenants()','app.pending_notification_tenants()','app.waiting_invitation_teams()','app.resolve_meta_lifecycle_routes(text,text)',
        'app.resolve_meta_routing_routes(text,text,text,text)','app.purge_expired_unmatched_events(interval,timestamptz)']::regprocedure[])
      ORDER BY 1`);
    assert.deepEqual(
      definitions.rows.map((row) => [
        row.name,
        row.definer,
        row.app,
        row.everyone,
      ]),
      [
        ["pending_native_membership_tenants", true, true, false],
        ["pending_notification_tenants", true, true, false],
        ["purge_expired_unmatched_events", true, true, false],
        ["resolve_meta_lifecycle_routes", true, true, false],
        ["resolve_meta_routing_routes", true, true, false],
        ["waiting_invitation_teams", false, true, false],
      ],
    );

    // Inside one workspace, the application role sees no other workspace's rows.
    for (const table of tables) {
      const seen = await call(
        "wasalx_app",
        `SELECT count(*) FILTER (WHERE tenant_id=$1)::integer AS own,count(*) FILTER (WHERE tenant_id<>$1)::integer AS foreign FROM ${table}`,
        [tenant.busy],
        tenant.busy,
      );
      assert.ok(seen.rows[0].own > 0, `${table} has no row to protect`);
      assert.equal(seen.rows[0].foreign, 0, `${table} exposed another tenant`);
    }
    return { functions: 8, workspaces: 150 };
  } finally {
    await admin.query("ROLLBACK").catch(() => undefined);
    await Promise.all([admin.end(), app.end()]);
  }
}
