import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

/** The caller has one committed overdue subscription. Keep it locked while
 * another reconciler processes 51 more, all at the same transaction time. */
export async function verifyDunningBatches({
  admin,
  adminUrl,
  tenant,
  version,
}) {
  const locker = new Client({ connectionString: adminUrl });
  const accounts = Array.from({ length: 51 }, () => randomUUID()).sort();
  const target = accounts[50];
  const controls = accounts.slice(0, 50);
  const scope = (id) =>
    admin.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
  const advance = async (limit) => {
    await admin.query("SET LOCAL ROLE wasalx_metering_ingest_client");
    const result = await admin.query(
      limit === undefined
        ? "SELECT app.advance_billing_periods() AS changed"
        : "SELECT app.advance_billing_periods($1) AS changed",
      limit === undefined ? [] : [limit],
    );
    await admin.query("RESET ROLE");
    return result.rows[0].changed;
  };
  const lifecycle = async (id) =>
    (
      await admin.query(
        `SELECT state,lifecycle_state,grace_deadline-now() AS grace
         FROM tenant_subscriptions WHERE tenant_id=$1`,
        [id],
      )
    ).rows[0];
  const alerts = async () =>
    (
      await admin.query(
        `SELECT tenant_id,action,params->>'state' AS state,dedupe_key
         FROM notification_events WHERE tenant_id=ANY($1::uuid[])
         AND kind='billing.dunning' ORDER BY id`,
        [accounts],
      )
    ).rows;
  const raise = (state) => ({
    tenant_id: target,
    action: "RAISE",
    state,
    dedupe_key: target + ":billing-dunning",
  });

  await locker.connect();
  try {
    await locker.query("BEGIN");
    assert.equal(
      (
        await locker.query(
          "SELECT 1 FROM tenant_subscriptions WHERE tenant_id=$1 FOR UPDATE",
          [tenant],
        )
      ).rowCount,
      1,
    );
    await admin.query("BEGIN");
    await admin.query("SET LOCAL lock_timeout='100ms'");
    await admin.query(
      `INSERT INTO tenants(id,name,slug,state)
       SELECT id,'Synthetic dunning','dunning-'||id,'ACTIVE'
       FROM unnest($1::uuid[]) id`,
      [accounts],
    );
    // Insert in queue order. Only the final account gets an invoice.
    for (const id of accounts) {
      await scope(id);
      await admin.query(
        `INSERT INTO tenant_subscriptions
           (tenant_id,plan_version_id,state,anchor_at,current_period_start,current_period_end)
         VALUES ($1,$2,'ACTIVE',now(),now(),now()+interval '1 month')`,
        [id, version],
      );
    }
    await admin.query(
      `INSERT INTO billing_invoices
        (tenant_id,invoice_number,plan_version_id,currency,subtotal_minor,tax_basis_points,
         tax_minor,total_minor,tax_treatment,sar_rate,period_start,period_end,due_at,seller,buyer)
       SELECT tenant_id,'synthetic-'||tenant_id,plan_version_id,'SAR',100,0,0,100,
         'STANDARD',1,current_period_start,current_period_end,now(),'{}','{}'
       FROM tenant_subscriptions WHERE tenant_id=$1`,
      [target],
    );

    const healthy = { state: "ACTIVE", lifecycle_state: "ACTIVE", grace: null };
    assert.equal(
      await advance(),
      0,
      "50 healthy accounts occupy the first batch",
    );
    assert.deepEqual(await lifecycle(target), healthy);
    assert.deepEqual(await alerts(), []);
    assert.equal(
      await advance(),
      1,
      "the next default batch reaches account 51",
    );
    const overdue = await lifecycle(target);
    assert.equal(overdue.state, "PAST_DUE");
    assert.equal(overdue.lifecycle_state, "PAST_DUE");
    assert.equal(overdue.grace.days, 9, "the target inherits its plan grace");
    assert.deepEqual(await alerts(), [raise("PAST_DUE")]);
    assert.deepEqual(await lifecycle(tenant), healthy, "the lock was skipped");

    await locker.query("ROLLBACK");
    assert.equal(await advance(1), 1, "the skipped row retained its turn");
    const unlocked = await lifecycle(tenant);
    assert.equal(unlocked.lifecycle_state, "PAST_DUE");
    assert.equal(unlocked.grace.days, 2, "the tenant override stays isolated");

    assert.equal(await advance(500), 2, "both overdue accounts enter grace");
    assert.equal(await advance(500), 0, "an immediate repeat changes nothing");
    const inGrace = [raise("PAST_DUE"), raise("GRACE")];
    assert.deepEqual(await alerts(), inGrace);
    assert.equal(
      (
        await admin.query(
          `SELECT 1 FROM tenant_subscriptions WHERE tenant_id=ANY($1::uuid[])
           AND state='ACTIVE' AND lifecycle_state='ACTIVE' AND revision=1
           AND lifecycle_revision=1 AND grace_deadline IS NULL
           AND last_dunning_notified_at IS NULL AND updated_at=created_at`,
          [controls],
        )
      ).rowCount,
      controls.length,
    );

    await admin.query(
      `UPDATE tenant_subscriptions SET last_dunning_notified_at=now()-interval '3 days'
       WHERE tenant_id=$1`,
      [target],
    );
    assert.equal(await advance(500), 0, "a reminder doesn't change standing");
    assert.equal(await advance(500), 0);
    const reminded = [...inGrace, raise("GRACE")];
    assert.deepEqual(
      await alerts(),
      reminded,
      "one reminder at the policy interval",
    );

    // Move only the due date so no invoice state trigger can perform recovery.
    await admin.query(
      "UPDATE billing_invoices SET due_at=now()+interval '1 day' WHERE tenant_id=$1",
      [target],
    );
    assert.equal(await advance(500), 1);
    assert.deepEqual(await lifecycle(target), {
      ...healthy,
      lifecycle_state: "RECOVERED",
    });
    assert.equal((await lifecycle(tenant)).lifecycle_state, "GRACE");
    assert.equal(await advance(500), 0);
    assert.deepEqual(await alerts(), [
      ...reminded,
      { ...raise(null), action: "RESOLVE" },
    ]);

    const [trial, renewal] = controls;
    for (const id of [trial, renewal]) {
      await scope(id);
      await admin.query(
        `UPDATE tenant_subscriptions SET current_period_end=now()+interval '1 day',
           state=$2,lifecycle_state=$3 WHERE tenant_id=$1`,
        [
          id,
          id === trial ? "TRIALING" : "ACTIVE",
          id === trial ? "TRIAL" : "ACTIVE",
        ],
      );
    }
    const notices = async () =>
      (
        await admin.query(
          `SELECT tenant_id,kind FROM notification_events
           WHERE tenant_id=ANY($1::uuid[]) AND kind IN
           ('billing.trial_expiring','billing.renewal_upcoming') ORDER BY tenant_id`,
          [accounts],
        )
      ).rows;
    assert.equal(await advance(500), 0);
    assert.equal(await advance(500), 0);
    assert.deepEqual(await notices(), [
      { tenant_id: trial, kind: "billing.trial_expiring" },
      { tenant_id: renewal, kind: "billing.renewal_upcoming" },
    ]);
    for (const id of [trial, renewal]) {
      await scope(id);
      await admin.query(
        "DELETE FROM notification_events WHERE tenant_id=$1 AND kind IN ('billing.trial_expiring','billing.renewal_upcoming')",
        [id],
      );
    }
    await advance(500);
    assert.deepEqual(
      await notices(),
      [],
      "dispatched notices stay deduplicated",
    );
  } finally {
    await locker.end();
    await admin.query("ROLLBACK");
  }
}
