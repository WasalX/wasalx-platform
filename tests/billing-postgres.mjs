import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

const code = (expected) => (error) => error.code === expected;

/** Plans, renewals, limits and payments against the real roles, row-level security and triggers. */
export async function verifyBilling({
  adminUrl,
  appUrl,
  meteringIngestUrl,
  platformOperationsUrl,
}) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({
    connectionString: String(appUrl),
    options: "-c role=wasalx_app",
  });
  const clock = new Client({
    connectionString: meteringIngestUrl,
    options: "-c role=wasalx_metering_ingest_client",
  });
  const platform = new Client({
    connectionString: platformOperationsUrl,
    options: "-c role=wasalx_platform_operations_client",
  });
  await Promise.all(
    [admin, app, clock, platform].map((client) => client.connect()),
  );
  const [tenant, foreign, newcomer] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const actor = "billing-operator";
  const command = async (
    action,
    tenantId,
    input,
    key = randomUUID(),
    hash = "a".repeat(64),
  ) =>
    (
      await platform.query(
        "SELECT app.operator_billing_command($1,$2,$3::jsonb,$4,$5,$6,'billing-test') AS result",
        [action, tenantId, JSON.stringify(input), key, hash, actor],
      )
    ).rows[0].result;
  const asTenant = async (tenantId, sql, values = []) => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const result = (await app.query(sql, values)).rows[0]?.result;
      await app.query("COMMIT");
      return result;
    } catch (error) {
      await app.query("ROLLBACK");
      throw error;
    }
  };
  const overview = (tenantId = tenant) =>
    asTenant(tenantId, "SELECT app.billing_overview() AS result");
  const invoices = async (tenantId = tenant) =>
    (
      await asTenant(
        tenantId,
        "SELECT app.tenant_billing_invoices(NULL,50) AS result",
      )
    ).invoices;
  const addNumber = (tenantId, client = admin) =>
    client.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
     SELECT id,$1::uuid,'Synthetic','META','CLOUD_API','PROVISIONING','secret://'||$1::text||'/connections/'||id||'/meta'
     FROM gen_random_uuid() AS id RETURNING id`,
      [tenantId],
    );
  // Moves the current period into the past, in place of waiting for it to end.
  const endPeriod = (interval) =>
    admin.query(
      `UPDATE tenant_subscriptions SET anchor_at=anchor_at-$2::interval,current_period_start=current_period_start-$2::interval,
       current_period_end=current_period_end-$2::interval WHERE tenant_id=$1`,
      [tenant, interval],
    );
  const advance = async () =>
    (await clock.query("SELECT app.advance_billing_periods() AS changed"))
      .rows[0].changed;
  try {
    for (const [id, name] of [
      [tenant, "billing-one"],
      [foreign, "billing-two"],
      [newcomer, "billing-three"],
    ])
      await admin.query(
        "INSERT INTO tenants(id,name,slug,state) VALUES($1,$2,$3,'ACTIVE')",
        [id, name, `${name}-${id.slice(0, 8)}`],
      );

    const settings = (
      await platform.query("SELECT app.operator_billing_catalog() AS result")
    ).rows[0].result.settings;
    const settingsInput = {
      ...settings,
      sellerName: "Synthetic Seller",
      sellerTaxNumber: "310000000000003",
      taxBasisPoints: 1500,
      expectedVersion: settings.version,
    };
    await command("SAVE_SETTINGS", null, settingsInput);
    await assert.rejects(
      command("SAVE_SETTINGS", null, settingsInput),
      code("40001"),
      "a stale settings form is refused",
    );

    const plan = (key, more = {}) => ({
      planId: null,
      expectedRevision: 0,
      key: `${key}-${tenant.slice(0, 8)}`,
      position: 1,
      state: "ACTIVE",
      selfService: true,
      nameEn: key,
      nameAr: "خطة",
      descriptionEn: "",
      descriptionAr: "",
      currency: "SAR",
      priceMinor: 10001,
      interval: "MONTH",
      trialDays: 0,
      limits: [
        { key: "NUMBERS", value: 1, enforcement: "BLOCK" },
        { key: "OUTBOUND_MESSAGES", value: 10, enforcement: "NOTIFY" },
      ],
      features: [{ key: "reports", included: false }],
      ...more,
    });
    const catalogPlan = async (id) =>
      (
        await platform.query("SELECT app.operator_billing_catalog() AS result")
      ).rows[0].result.plans.find((item) => item.id === id);
    const key = randomUUID();
    const starter = await command("SAVE_PLAN", null, plan("starter"), key);
    assert.deepEqual(
      await command("SAVE_PLAN", null, plan("starter"), key),
      { ...starter, duplicate: true },
      "a retry returns the first answer",
    );
    await assert.rejects(
      command("SAVE_PLAN", null, plan("starter"), key, "b".repeat(64)),
      code("23505"),
    );
    await assert.rejects(
      command(
        "SAVE_PLAN",
        null,
        plan("bad", {
          limits: [{ key: "MEDIA_BYTES", value: 1, enforcement: "BLOCK" }],
        }),
      ),
      code("22023"),
    );
    const growth = await command(
      "SAVE_PLAN",
      null,
      plan("growth", { priceMinor: 50000, trialDays: 14, limits: [] }),
    );
    const internal = await command(
      "SAVE_PLAN",
      null,
      plan("internal", { priceMinor: 0, selfService: false, limits: [] }),
    );
    const version = async (saved) =>
      (await catalogPlan(saved.targetId)).current;
    const starterV1 = await version(starter);

    // Nobody without a plan is limited.
    assert.equal((await overview()).subscription, null);
    await addNumber(newcomer);
    await addNumber(newcomer);

    const choose = (id, expected, tenantId = tenant) =>
      asTenant(tenantId, "SELECT app.choose_billing_plan($1,$2) AS result", [
        id,
        expected,
      ]);
    await assert.rejects(
      choose((await version(internal)).id, 0),
      code("P0002"),
      "a plan that is not self-service cannot be chosen",
    );
    const saveProfile = (tenantId) =>
      asTenant(
        tenantId,
        "SELECT app.save_billing_profile($1::jsonb) AS result",
        [
          JSON.stringify({
            legalName: "Synthetic Co",
            taxNumber: "",
            registrationNumber: "1010000000",
            address: { city: "Riyadh", country: "SA" },
            billingEmail: "billing@example.invalid",
            expectedRevision: 0,
          }),
        ],
      );
    await assert.rejects(
      choose(starterV1.id, 0),
      code("WX428"),
      "a paid plan needs to know whom to invoice",
    );
    assert.equal((await saveProfile(tenant)).profile.revision, 1);
    await saveProfile(newcomer);
    await assert.rejects(saveProfile(tenant), code("40001"));
    assert.equal((await overview(foreign)).profile, null);

    let account = await choose(starterV1.id, 0);
    assert.equal(account.subscription.state, "ACTIVE");
    let [invoice] = await invoices();
    assert.deepEqual(
      [
        invoice.subtotalMinor,
        invoice.taxMinor,
        invoice.totalMinor,
        invoice.state,
        invoice.seller.taxNumber,
        invoice.buyer.name,
        invoice.buyer.address.city,
        invoice.sarRate,
      ],
      [
        10001,
        1500,
        11501,
        "OPEN",
        "310000000000003",
        "Synthetic Co",
        "Riyadh",
        1,
      ],
    );
    await assert.rejects(
      choose(starterV1.id, 0),
      code("40001"),
      "a stale choice is refused",
    );
    assert.deepEqual(
      await invoices(foreign),
      [],
      "another organization sees no invoices",
    );

    // The plan decides a feature for its own organization; a workspace setting and "off for everyone" win over it.
    const reports = (tenantId) =>
      asTenant(
        tenantId,
        "SELECT app.feature_enabled('reports',true) AS result",
      );
    assert.deepEqual(
      [await reports(tenant), await reports(foreign)],
      [false, true],
    );
    const setting = (value) =>
      platform.query(
        "SELECT app.operator_set_tenant_feature('reports',$1,$2,$3,'billing-test')",
        [tenant, value, actor],
      );
    await setting(true);
    assert.equal(await reports(tenant), true);
    await setting(null);
    assert.equal(await reports(tenant), false);

    // A blocking limit stops the second number, including two at once.
    const {
      rows: [first],
    } = await addNumber(tenant);
    await assert.rejects(
      addNumber(tenant),
      (error) => error.code === "WX402" && error.detail === "NUMBERS",
    );
    await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenant]);
    await admin.query("UPDATE connections SET state='REVOKED' WHERE id=$1", [
      first.id,
    ]);
    await admin.query("RESET app.tenant_id");
    const rival = new Client({ connectionString: adminUrl });
    await rival.connect();
    await rival.query("BEGIN");
    await addNumber(tenant, rival);
    const second = assert.rejects(addNumber(tenant), code("WX402"));
    await rival.query("COMMIT");
    await rival.end();
    await second;
    assert.equal(
      (await overview()).usage.find((item) => item.key === "NUMBERS").used,
      1,
    );

    // A price change adds a version; the organization stays on the one it chose.
    const starterRow = await catalogPlan(starter.targetId);
    await command(
      "SAVE_PLAN",
      null,
      plan("starter", {
        planId: starter.targetId,
        expectedRevision: starterRow.revision,
        priceMinor: 20000,
      }),
    );
    assert.equal((await version(starter)).version, 2);
    assert.equal((await overview()).subscription.plan.priceMinor, 10001);
    const unchanged = await catalogPlan(starter.targetId);
    await command(
      "SAVE_PLAN",
      null,
      plan("starter", {
        planId: starter.targetId,
        expectedRevision: unchanged.revision,
        priceMinor: 20000,
        position: 7,
      }),
    );
    assert.equal(
      (await version(starter)).version,
      2,
      "reordering a plan does not add a version",
    );
    await assert.rejects(
      admin.query(
        "UPDATE billing_plan_versions SET price_minor=1 WHERE id=$1",
        [starterV1.id],
      ),
      code("42501"),
    );

    // A plan change waits for renewal, which issues the next invoice once.
    const revision = async () => (await overview()).subscription.revision;
    account = await choose((await version(growth)).id, await revision());
    assert.deepEqual(
      [account.subscription.plan.id, account.subscription.nextPlan.id],
      [starterV1.id, (await version(growth)).id],
    );
    await endPeriod("1 month 1 day");
    await advance();
    assert.equal(await advance(), 0, "a second pass changes nothing");
    account = await overview();
    assert.deepEqual(
      [account.subscription.plan.nameEn, account.subscription.nextPlan],
      ["growth", null],
    );
    assert.equal((await invoices()).length, 2);

    // Payments: partial, over and complete; overdue marks the subscription and payment clears it.
    invoice = (await invoices()).find((item) => item.planNameEn === "starter");
    await admin.query(
      "UPDATE billing_invoices SET due_at=now()-interval '1 day' WHERE id=$1",
      [invoice.id],
    );
    await advance();
    assert.equal((await overview()).subscription.state, "PAST_DUE");
    const pay = (
      amountMinor,
      expectedRevision,
      invoiceId = invoice.id,
      tenantId = tenant,
    ) =>
      command("RECORD_PAYMENT", tenantId, {
        invoiceId,
        amountMinor,
        method: "BANK_TRANSFER",
        reference: "TRF-1",
        receivedOn: "2026-01-02",
        expectedRevision,
      });
    await assert.rejects(
      pay(1, 1, invoice.id, foreign),
      code("P0002"),
      "an invoice cannot be paid through another organization",
    );
    await assert.rejects(pay(11502, 1), code("22023"));
    await pay(1501, 1);
    await assert.rejects(
      command("VOID_INVOICE", tenant, {
        invoiceId: invoice.id,
        reason: "Paid in part",
        expectedRevision: 2,
      }),
      code("22023"),
    );
    await pay(10000, 2);
    assert.equal(
      (await invoices()).find((item) => item.id === invoice.id).state,
      "PAID",
    );
    assert.equal((await overview()).subscription.state, "ACTIVE");
    const settle = (id) =>
      admin.query(
        "SELECT app.settle_billing_payment($1,$2,100,'CARD','','2026-01-02','service','SYNTHETIC',$3)",
        [tenant, id, "pay_1"],
      );
    const open = (await invoices()).find((item) => item.state === "OPEN");
    await settle(open.id);
    await assert.rejects(
      settle(open.id),
      code("23505"),
      "a payment service's payment counts once",
    );

    // Cancelling ends at the period end; returning gets no second trial.
    await asTenant(tenant, "SELECT app.cancel_billing_plan($1) AS result", [
      await revision(),
    ]);
    await endPeriod("1 month 1 day");
    await advance();
    assert.equal((await overview()).subscription.state, "CANCELLED");
    assert.equal(
      (await choose((await version(growth)).id, await revision())).subscription
        .state,
      "ACTIVE",
    );
    account = await choose((await version(growth)).id, 0, newcomer);
    assert.equal(account.subscription.state, "TRIALING");
    assert.deepEqual(await invoices(newcomer), [], "a trial has no invoice");

    // Voiding keeps the invoice and cancels it with a credit note, numbered in the same sequence.
    const [latest] = await invoices();
    await command("VOID_INVOICE", tenant, {
      invoiceId: latest.id,
      reason: "Synthetic mistake",
      expectedRevision: latest.revision,
    });
    const single = (id, tenantId = tenant) =>
      asTenant(tenantId, "SELECT app.tenant_billing_invoice($1) AS result", [
        id,
      ]);
    const cancelled = await single(latest.id);
    const sequence = (number) => Number(number.slice(-6));
    assert.equal(cancelled.state, "VOID");
    assert.equal(cancelled.totalMinor, latest.totalMinor);
    assert.equal(cancelled.creditNote.reason, "Synthetic mistake");
    assert.equal(
      sequence(cancelled.creditNote.number),
      sequence(latest.number) + 1,
    );
    assert.equal(
      await single(latest.id, foreign),
      null,
      "another organization cannot open the invoice",
    );
    await assert.rejects(
      platform.query(
        "SELECT app.operator_billing_invoice($1,$2,$3,'billing-test')",
        [foreign, latest.id, actor],
      ),
      code("P0002"),
    );

    // The end of a month does not drift.
    await command("SET_SUBSCRIPTION", foreign, {
      planVersionId: (await version(internal)).id,
      when: "NOW",
      trialDays: 0,
      expectedRevision: 0,
    });
    await admin.query(
      `UPDATE tenant_subscriptions SET anchor_at='2026-01-31T00:00Z',current_period_start='2026-01-31T00:00Z',
      current_period_end='2026-02-28T00:00Z' WHERE tenant_id=$1`,
      [foreign],
    );
    await clock.query("SET timezone='UTC'");
    await advance();
    assert.equal(
      new Date((await overview(foreign)).subscription.periodEnd).toISOString(),
      "2026-03-31T00:00:00.000Z",
    );

    // No runtime role touches the tables, and each function answers one role.
    for (const client of [app, clock, platform])
      for (const table of [
        "billing_plans",
        "tenant_subscriptions",
        "billing_invoices",
        "billing_payments",
        "billing_credit_notes",
        "tenant_billing_profiles",
      ])
        await assert.rejects(
          client.query(`SELECT 1 FROM ${table}`),
          code("42501"),
        );
    await assert.rejects(
      app.query("SELECT app.operator_billing_catalog()"),
      code("42501"),
    );
    await assert.rejects(
      app.query("SELECT app.billing_tenant_json($1)", [foreign]),
      code("42501"),
    );
    await assert.rejects(
      platform.query(
        "SELECT app.settle_billing_payment($1,$2,1,'CASH','','2026-01-02','x','MANUAL',NULL)",
        [tenant, invoice.id],
      ),
      code("42501"),
    );
    await assert.rejects(
      app.query("SELECT app.tenant_billing_invoices(NULL,50)"),
      code("42501"),
      "no tenant never means every tenant",
    );

    const audit = (
      await admin.query(
        "SELECT action FROM platform_operations_audit_events WHERE operator_subject=$1",
        [actor],
      )
    ).rows.map((row) => row.action);
    for (const action of [
      "billing.settings_updated",
      "billing.plan_created",
      "billing.plan_updated",
      "billing.plan_changed",
      "billing.payment_recorded",
      "billing.invoice_voided",
    ])
      assert.ok(audit.includes(action), action);
    return {
      renewals: "passed",
      limits: "passed",
      payments: "passed",
      isolation: "passed",
    };
  } finally {
    await Promise.all(
      [admin, app, clock, platform].map((client) => client.end()),
    );
  }
}
