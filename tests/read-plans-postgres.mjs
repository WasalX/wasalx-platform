import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AuditController } from "../services/control-api/dist/audit.controller.js";
import { deliveryOrderingPredecessorSql } from "../services/control-api/dist/delivery-presentation.js";
import { QuarantineController } from "../services/control-api/dist/quarantine.controller.js";

// Enough rows that reading them all costs more than using the right index. Never committed.
const PLAN_ROWS = [
  `INSERT INTO whatsapp_groups (tenant_id,connection_id,external_group_id,display_name)
   SELECT $1,$2,'read-plan-'||n,'Read plan '||n FROM generate_series(1,2000) n`,
  `INSERT INTO delivery_outbox (tenant_id,connection_id,group_workspace_group_id,message_body,content_type,idempotency_key,state,delivery_origin)
   SELECT $1,$2,gen_random_uuid(),'Synthetic','text/plain','read-plan-workspace-'||n,'QUEUED','GROUP_WORKSPACE' FROM generate_series(1,2000) n`,
  `INSERT INTO delivery_outbox (tenant_id,connection_id,group_binding_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,delivery_origin)
   SELECT $1,$2,gen_random_uuid(),n,n,'Synthetic','text/plain','read-plan-binding-'||n,'QUEUED','TICKET' FROM generate_series(1,2000) n`,
  `INSERT INTO delivery_outbox (tenant_id,connection_id,bot_conversation_id,external_chat_id,direct_origin,zammad_ticket_id,message_body,content_type,idempotency_key,state,delivery_origin)
   SELECT $1,$2,gen_random_uuid(),'chat-'||n||'@example.test','BOT',n,'Synthetic','text/plain','read-plan-direct-'||n,'QUEUED','TICKET' FROM generate_series(1,2000) n`,
  `INSERT INTO meta_cost_assessments (tenant_id,delivery_id,connection_id,payment_mode,payer_state,purpose,evidence_mode,state,reason,
     delivered,reported_free,delivered_at,pricing_basis,receipt_set_sha256,input_sha256,created_by)
   SELECT $1,gen_random_uuid(),$2,'UNKNOWN','UNKNOWN','CUSTOMER_TARIFF','UNKNOWN','UNPRICED','NO_TARIFF',
          true,false,now()-n*interval '1 hour','{}',repeat('a',64),repeat('b',64),'fixture' FROM generate_series(1,3000) n`,
];
const PLAN_TABLES = [
  "audit_events",
  "whatsapp_groups",
  "delivery_outbox",
  "platform_operations_audit_events",
  "meta_cost_assessments",
];

/** Every node of one or more EXPLAIN (FORMAT JSON) plans. */
function planNodes(value) {
  if (Array.isArray(value)) return value.flatMap(planNodes);
  if (!value || typeof value !== "object") return [];
  return [
    ...(value["Node Type"] ? [value] : []),
    ...Object.values(value).flatMap(planNodes),
  ];
}

/** The index conditions that `index` is read with. Fails when the plan does not use that index. */
function indexConditions(nodes, index) {
  const scans = nodes.filter((node) => node["Index Name"] === index);
  assert.ok(
    scans.length,
    `${index} is not used: ${JSON.stringify(nodes.map((node) => node["Index Name"] ?? node["Node Type"]))}`,
  );
  return scans.map((node) => node["Index Cond"] ?? "").join(" ; ");
}

/** Under row-level security a list only stays fast while its conditions reach the index. */
export async function verifyReadPlans(f) {
  const {
    rows: [{ role }],
  } = await f.app.query("SELECT current_user AS role");
  const client = f.admin;
  await client.query("BEGIN");
  try {
    await client.query("LOAD 'auto_explain'");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      f.tenantId,
    ]);
    const connection = (
      await client.query(
        "SELECT id FROM connections WHERE tenant_id=$1 LIMIT 1",
        [f.tenantId],
      )
    ).rows[0].id;
    // Both audit streams need their normal insert triggers to build the chain.
    await client.query(
      `INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at)
       SELECT $1,'SYSTEM','worker-'||n%5,(ARRAY['case.linked','bot.updated','unlisted.changed'])[1+n%3],'fixture',n::text,n::text,
              now()-n*interval '1 minute' FROM generate_series(1,3000) n`,
      [f.tenantId],
    );
    await client.query(
      `INSERT INTO platform_operations_audit_events (operator_subject,action,target_type,target_id,safe_metadata,request_id,created_at)
       SELECT 'read-plan-'||n%50,'platform.quota_changed','fixture','fixture',jsonb_build_object('tenant_id',gen_random_uuid()),
              'read-plan-'||n,now()-n*interval '1 minute' FROM generate_series(1,3000) n`,
    );
    const {
      rows: [chains],
    } = await client.query(
      `SELECT app.verify_audit_chain($1) AS tenant, app.verify_platform_audit_chain() AS platform`,
      [f.tenantId],
    );
    for (const chain of [chains.tenant, chains.platform]) {
      assert.equal(chain.valid, true);
      assert.ok(chain.entries >= 3000);
    }
    // The parents of the remaining synthetic rows do not matter to a plan.
    await client.query("SET LOCAL session_replication_role=replica");
    for (const insert of PLAN_ROWS)
      await client.query(insert, [f.tenantId, connection]);
    await client.query("SET LOCAL session_replication_role=origin");
    await client.query(`ANALYZE ${PLAN_TABLES.join(",")}`);
    for (const setting of ["seqscan", "bitmapscan"])
      await client.query(`SET LOCAL enable_${setting}=off`);

    // Before the role changes: only an administrator may turn on auto_explain.
    await verifyPlatformAuditPlans(f, client);
    const asApplication = `SET LOCAL ROLE ${client.escapeIdentifier(role)}`;
    await verifyMetaUsagePlan(f, client, asApplication);
    await client.query(asApplication);
    await verifyAuditPlans(f, client);
    await verifyReviewGroupPlan(f, client);
    await verifyPredecessorPlan(f, client);
  } finally {
    await client.query("ROLLBACK");
  }
}

/** A database for a controller that also collects the plan of each query it reads with. */
function planningDatabase(client, plans) {
  const query = async (sql, values) => {
    if (/^\s*(SELECT|WITH)\b/iu.test(sql))
      plans.push(
        planNodes(
          (await client.query(`EXPLAIN (VERBOSE, FORMAT JSON) ${sql}`, values))
            .rows,
        ),
      );
    return client.query(sql, values);
  };
  return {
    rows: async (_tenantId, sql, values) => (await query(sql, values)).rows,
    withTenant: (_tenantId, operation) => operation({ query }),
  };
}

async function verifyAuditPlans(f, client) {
  const plans = [];
  const audit = new AuditController(planningDatabase(client, plans));

  await audit.list(f.request, new Date().toISOString(), randomUUID());
  assert.match(
    indexConditions(plans.pop(), "audit_events_page_idx"),
    /ROW\(a\.created_at, a\.id\) </u,
    "a later audit page starts at its cursor",
  );

  await audit.list(f.request, undefined, undefined, undefined, undefined, {
    area: "workspace",
  });
  assert.match(
    indexConditions(plans.pop(), "audit_events_area_time_idx"),
    /audit_action_root\(a[_\d]*\.action\) = roots[_\d]*\.root/u,
    "the workspace area reads only the roots that no other area names",
  );

  const reply = { header: () => reply, send: () => reply };
  plans.length = 0;
  await audit.export({ ...f.request, id: randomUUID() }, reply);
  const naming = plans
    .flat()
    .map((node) => JSON.stringify(node.Output ?? []))
    .filter((output) => output.includes("audit_actor_display_name("));
  assert.ok(naming.length);
  assert.ok(
    naming.every((output) => !output.includes("previous_value")),
    "a name is resolved once per actor, not once per event",
  );
}

async function verifyReviewGroupPlan(f, client) {
  const plans = [];
  const review = new QuarantineController(
    planningDatabase(client, plans),
    {},
    {},
  );
  const [{ id }] = await review.list(f.request);
  plans.length = 0;
  await review.detail(f.request, id);
  const groups = plans
    .flat()
    .filter((node) => node["Relation Name"] === "whatsapp_groups");
  assert.ok(groups.length);
  for (const node of groups)
    assert.match(
      node["Index Cond"] ?? "",
      /\.id = /u,
      "a review finds its group by ID",
    );
}

async function verifyPredecessorPlan(f, client) {
  const plan = await client.query(
    `EXPLAIN (FORMAT JSON) SELECT ${deliveryOrderingPredecessorSql("d")} FROM delivery_outbox d WHERE d.tenant_id=$1`,
    [f.tenantId],
  );
  const nodes = planNodes(plan.rows);
  for (const [index, column] of [
    ["delivery_outbox_direct_destination_order_idx", "external_chat_id"],
    [
      "delivery_outbox_workspace_unfinished_order_idx",
      "group_workspace_group_id",
    ],
    ["delivery_outbox_binding_unfinished_order_idx", "group_binding_id"],
  ])
    assert.match(
      indexConditions(nodes, index),
      new RegExp(`\\b${column} = `, "u"),
      "an earlier delivery is found by its destination, not by reading the connection's backlog",
    );
}

/** The plans inside a database function, as auto_explain reports them. */
async function functionPlan(client, sql, values, asRole) {
  const plans = [];
  const collect = ({ message }) => {
    if (/plan:/u.test(message))
      plans.push(JSON.parse(message.slice(message.indexOf("{"))));
  };
  client.on("notice", collect);
  await client.query("SAVEPOINT function_plan");
  try {
    for (const setting of [
      "auto_explain.log_min_duration=0",
      "auto_explain.log_nested_statements=on",
      "auto_explain.log_format='json'",
      "client_min_messages='log'",
    ])
      await client.query(`SET LOCAL ${setting}`);
    if (asRole) await client.query(asRole);
    await client.query(sql, values);
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT function_plan");
    client.off("notice", collect);
  }
  return planNodes(plans);
}

async function verifyPlatformAuditPlans(f, client) {
  const read =
    "SELECT app.operator_platform_audit('reader','read-plans',$1::uuid,$2,false,NULL,NULL,NULL,NULL,50,false)";
  assert.match(
    indexConditions(
      await functionPlan(client, read, [null, "one-operator"]),
      "platform_operations_audit_operator_changes_idx",
    ),
    /operator_subject = /u,
    "one operator's changes are found without reading the whole log",
  );
  assert.match(
    indexConditions(
      await functionPlan(client, read, [f.tenantId, null]),
      "platform_operations_audit_workspace_idx",
    ),
    /COALESCE\(/u,
    "one workspace's operator events are found without reading the whole log",
  );
}

async function verifyMetaUsagePlan(f, client, asApplication) {
  assert.match(
    indexConditions(
      await functionPlan(
        client,
        "SELECT app.meta_cost_usage_snapshot($1,NULL,now()-interval '1 day',now())",
        [f.tenantId],
        asApplication,
      ),
      "meta_cost_assessments_delivered_idx",
    ),
    /delivered_at >= .*delivered_at < /u,
    "a Meta cost period reads only its own assessments",
  );
}
