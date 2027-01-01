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

/** Rehearse the upgrade while the 0285 clock still runs, before the runner
 * migrates the protected prefix to head. Roll back both fixtures and DDL. */
export async function verifyDunningUpgrade(admin, migration) {
  const trial = "billing.trial_expiring";
  const renewal = "billing.renewal_upcoming";
  const fixtures = ["queued", "dispatched", "unnotified", "earlier"].flatMap(
    (status) =>
      [trial, renewal].map((kind) => ({ id: randomUUID(), kind, status })),
  );
  const ids = fixtures.map(({ id }) => id);
  const advance = async () => {
    await admin.query("SET LOCAL ROLE wasalx_metering_ingest_client");
    await admin.query("SELECT app.advance_billing_periods()");
    await admin.query("RESET ROLE");
  };
  const queued = async () =>
    (
      await admin.query(
        `SELECT id,tenant_id,kind,dedupe_key FROM notification_events
       WHERE tenant_id=ANY($1::uuid[]) AND action='RAISE' AND kind IN ($2,$3)
       ORDER BY id`,
        [ids, trial, renewal],
      )
    ).rows;
  const delivered = async () =>
    (
      await admin.query(
        `SELECT id,tenant_id,kind,dedupe_key,occurrences,read_at FROM notifications
       WHERE tenant_id=ANY($1::uuid[]) AND kind IN ($2,$3) ORDER BY id`,
        [ids, trial, renewal],
      )
    ).rows;
  const assertRecipients = (events, statuses) => {
    const expected = fixtures.filter(({ status }) => statuses.includes(status));
    assert.equal(events.length, expected.length);
    for (const { id, kind } of expected) {
      assert.ok(
        events.some((event) => event.tenant_id === id && event.kind === kind),
      );
    }
  };

  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL TIME ZONE 'Asia/Kathmandu'");
    const version = randomUUID();
    await admin.query(
      `WITH plan AS (
         INSERT INTO billing_plans(plan_key,state,self_service)
         VALUES ('du-'||$1::text,'ACTIVE',false) RETURNING id
       )
       INSERT INTO billing_plan_versions
         (id,plan_id,version,name_en,name_ar,currency,price_minor,billing_interval,created_by)
       SELECT $1::uuid,id,1,'Upgrade','Upgrade','SAR',0,'MONTH','fixture' FROM plan`,
      [version],
    );
    for (const { id, kind, status } of fixtures) {
      await admin.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
      await admin.query(
        "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Dunning upgrade',$2,'ACTIVE')",
        [id, "dunning-" + id],
      );
      await admin.query(
        `INSERT INTO tenant_subscriptions
           (tenant_id,plan_version_id,state,lifecycle_state,anchor_at,current_period_start,current_period_end)
         VALUES ($1,$2,$3,$4,now(),now(),now()+interval '1 day')`,
        [
          id,
          version,
          kind === trial ? "TRIALING" : "ACTIVE",
          kind === trial ? "TRIAL" : "ACTIVE",
        ],
      );
      if (status === "dispatched") {
        const user = randomUUID();
        await admin.query(
          "INSERT INTO users(id,oidc_subject,email,display_name) VALUES ($1,$2,$3,'Recipient')",
          [user, user, user + "@example.invalid"],
        );
        await admin.query(
          "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
          [id, user],
        );
      }
    }
    await advance();
    const legacy = await queued();
    assertRecipients(legacy, ["queued", "dispatched", "unnotified", "earlier"]);
    assert.ok(legacy.every(({ dedupe_key }) => dedupe_key.endsWith("+05:45")));

    for (const { id, status, kind } of fixtures) {
      await admin.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
      if (status === "dispatched") {
        await admin.query(
          `WITH event AS (
             DELETE FROM notification_events WHERE tenant_id=$1 AND kind=$2
             RETURNING tenant_id,kind,dedupe_key,params
           )
           INSERT INTO notifications(tenant_id,user_id,kind,dedupe_key,params,read_at)
           SELECT e.tenant_id,m.user_id,e.kind,e.dedupe_key,e.params,now()
           FROM event e JOIN tenant_memberships m USING (tenant_id)`,
          [id, kind],
        );
      } else if (status === "unnotified") {
        // A RESOLVE alone is not evidence that this reminder was raised.
        await admin.query(
          "UPDATE notification_events SET action='RESOLVE' WHERE tenant_id=$1 AND kind=$2",
          [id, kind],
        );
      } else if (status === "earlier") {
        await admin.query(
          "UPDATE tenant_subscriptions SET current_period_end=current_period_end+interval '1 microsecond' WHERE tenant_id=$1",
          [id],
        );
      }
    }
    const read = await delivered();
    assertRecipients(read, ["dispatched"]);
    const pending = await queued();
    assertRecipients(pending, ["queued", "earlier"]);

    await admin.query("SET LOCAL TIME ZONE 'UTC'");
    await admin.query(migration);
    const receipts = await admin.query(
      `SELECT tenant_id,
              trial_notice_period_end=current_period_end AS trial,
              renewal_notice_period_end=current_period_end AS renewal
       FROM tenant_subscriptions WHERE tenant_id=ANY($1::uuid[])`,
      [ids],
    );
    for (const { id, kind, status } of fixtures) {
      const sent = status === "queued" || status === "dispatched";
      assert.deepEqual(
        receipts.rows.find((row) => row.tenant_id === id),
        {
          tenant_id: id,
          trial: sent && kind === trial ? true : null,
          renewal: sent && kind === renewal ? true : null,
        },
      );
    }
    await advance();
    await advance();
    const first = await queued();
    assert.deepEqual(first.slice(0, pending.length), pending);
    assertRecipients(first.slice(pending.length), ["unnotified", "earlier"]);
    assert.deepEqual(await delivered(), read);

    for (const id of ids) {
      await admin.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
      await admin.query(
        "UPDATE tenant_subscriptions SET current_period_end=current_period_end+interval '1 day' WHERE tenant_id=$1",
        [id],
      );
    }
    await advance();
    await advance();
    const later = await queued();
    assert.deepEqual(later.slice(0, first.length), first);
    assertRecipients(later.slice(first.length), [
      "queued",
      "dispatched",
      "unnotified",
      "earlier",
    ]);
    assert.deepEqual(await delivered(), read);
    assert.equal(
      (
        await admin.query(
          "SELECT 1 FROM audit_events WHERE tenant_id=ANY($1::uuid[]) AND action='billing.lifecycle_changed'",
          [ids],
        )
      ).rowCount,
      0,
    );
  } finally {
    await admin.query("ROLLBACK");
  }
}
