import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { verifyWorkspacePolicy } from "./workspace-policy-postgres.mjs";
import { BotFlowsService } from "../services/control-api/dist/bot-flows.service.js";
import { PolicyResolverService } from "../services/control-api/dist/policy-resolver.service.js";
import { RoutingConnectorsConfig } from "../services/control-api/dist/routing-connectors.config.js";

// Reuse the routing scenario's synthetic owners. Roll back the billing, feature
// and policy fixtures together, running every consumer query as the app role.
export async function verifyRoutingPolicy(client, tenant, other) {
  const withTenant = async (tenantId, operation) => {
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      tenantId,
    ]);
    await client.query("SET LOCAL ROLE wasalx_app");
    const result = await operation(client);
    await client.query("RESET ROLE");
    return result;
  };
  const database = {
    withTenant,
    rows: (tenantId, sql, values) =>
      withTenant(tenantId, async (db) => (await db.query(sql, values)).rows),
  };
  const config = new RoutingConnectorsConfig(
    database,
    new PolicyResolverService(database),
  );
  const service = new BotFlowsService(database, null, null, undefined, config);
  const enabled = async (principal) =>
    (await service.routingCapabilities(principal)).externalConnectorsEnabled;
  const { tenantId, userId } = tenant;
  const planId = randomUUID();
  const teamId = randomUUID();
  const mailboxId = randomUUID();
  const save = (scope, id, value, version = 0) =>
    database.rows(
      tenantId,
      `SELECT * FROM app.save_policy_configuration('routing.policy',$1,$2,$3,$4,$5,$6,$7)`,
      [
        scope,
        id,
        tenantId,
        { externalConnectorsEnabled: value },
        version,
        userId,
        randomUUID(),
      ],
    );
  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO tenant_feature_overrides(tenant_id,feature_key,enabled)
       VALUES ($1,'routing.external-connectors',true), ($2,'routing.external-connectors',true)`,
      [tenantId, other.tenantId],
    );
    await client.query(
      `SELECT * FROM app.save_policy_configuration('routing.policy','PLAN',$1,NULL,
        '{"externalConnectorsEnabled":false}',0,'routing-fixture',$2)`,
      [planId, randomUUID()],
    );
    await save("TEAM", teamId, false);
    await save("MAILBOX", mailboxId, false);
    assert.equal(
      await enabled({ ...tenant, planId, teamId, mailboxId }),
      true,
      "no subscription or selected team or mailbox, even with supplied IDs",
    );
    await client.query(
      `WITH plan AS (
         INSERT INTO billing_plans(id,plan_key,state,self_service)
         VALUES ($1,$2,'ACTIVE',false) RETURNING id
       ), version AS (
         INSERT INTO billing_plan_versions(plan_id,version,name_en,name_ar,currency,price_minor,billing_interval,created_by)
         SELECT id,1,'Routing','التوجيه','SAR',0,'MONTH','routing-fixture' FROM plan RETURNING id
       )
       INSERT INTO tenant_subscriptions(tenant_id,plan_version_id,state,anchor_at,current_period_start,current_period_end)
       SELECT $3,id,'ACTIVE',now(),now(),now()+interval '1 month' FROM version`,
      [planId, `routing-${planId.slice(0, 12)}`, tenantId],
    );
    assert.equal(
      await enabled(tenant),
      false,
      "current plan ID, independent of the version ID",
    );
    assert.equal(
      await enabled({ ...other, planId }),
      true,
      "foreign plan ignored",
    );
    assert.equal(
      await config.externalConnectorsEnabled(tenantId),
      true,
      "system route is tenant-only",
    );
    await verifyWorkspacePolicy(client, database, tenant, other, planId);
    await save("TENANT", tenantId, true);
    assert.equal(await enabled(tenant), true, "tenant overrides plan");
    await save("USER", userId, false);
    assert.equal(await enabled(tenant), false, "member overrides tenant");
    assert.equal(
      await config.externalConnectorsEnabled(tenantId),
      true,
      "no member on a system route",
    );
    await assert.rejects(
      service.syncRoutingSource(tenant, "directory", "fixture", "fixture", {
        userId: other.userId,
      }),
      (error) => error.getStatus() === 503,
    );
    for (const principal of [
      { ...other, tenantId },
      { ...tenant, subject: other.subject },
    ])
      await assert.rejects(
        enabled(principal),
        (error) => error.getStatus() === 403,
      );
    await save("USER", userId, true, 1);
    assert.equal(
      await enabled(tenant),
      true,
      "updated member policy applies immediately",
    );
    await client.query(
      `UPDATE tenant_feature_overrides SET enabled=false
       WHERE tenant_id=$1 AND feature_key='routing.external-connectors'`,
      [tenantId],
    );
    assert.equal(
      await enabled(tenant),
      false,
      "policy cannot bypass the feature gate",
    );
    await client.query(
      "UPDATE tenant_subscriptions SET state='CANCELLED' WHERE tenant_id=$1",
      [tenantId],
    );
    assert.deepEqual(
      await database.rows(
        tenantId,
        "SELECT app.current_policy_plan_id() AS id",
      ),
      [{ id: null }],
    );
  } finally {
    await client.query("ROLLBACK");
  }
}
