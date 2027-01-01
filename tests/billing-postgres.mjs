import assert from "node:assert/strict";
import { ContractTestPaymentGateway } from "../packages/core/dist/billing-gateway.js";
import { createHash, randomUUID } from "node:crypto";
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
  const addNumber = (tenantId, client = admin, state = "PROVISIONING") =>
    client.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
     SELECT id,$1::uuid,'Synthetic','META','CLOUD_API',$2,'secret://'||$1::text||'/connections/'||id||'/meta'
     FROM gen_random_uuid() AS id RETURNING id`,
      [tenantId, state],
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
    assert.equal(account.subscription.lifecycleState, "ACTIVE");
    let [invoice] = await invoices();

    const starterPlanId = starterV1.planId;
    await admin.query(
      `INSERT INTO billing_dunning_policies(scope,plan_id,grace_period_days,read_only_days)
       VALUES ('PLAN',$1,9,4)`,
      [starterPlanId],
    );
    assert.deepEqual(
      (
        await admin.query("SELECT * FROM app.billing_dunning_policy($1)", [
          tenant,
        ])
      ).rows[0],
      {
        trial_notice_days: 3,
        grace_period_days: 9,
        read_only_days: 4,
        dunning_interval_days: 3,
      },
      "plan policy overrides the system policy",
    );
    await admin.query(
      `INSERT INTO billing_dunning_policies(scope,tenant_id,grace_period_days)
       VALUES ('TENANT',$1,2)`,
      [tenant],
    );
    assert.deepEqual(
      (
        await admin.query("SELECT * FROM app.billing_dunning_policy($1)", [
          tenant,
        ])
      ).rows[0],
      {
        trial_notice_days: 3,
        grace_period_days: 2,
        read_only_days: 4,
        dunning_interval_days: 3,
      },
      "tenant policy overrides only its configured field and inherits the rest",
    );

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
    let featureVersion = 0;
    const setting = async (value) => {
      const result = (
        await platform.query(
          "SELECT app.operator_set_tenant_feature('reports',$1,$2,$3,$4,$5) AS result",
          [
            tenant,
            value,
            featureVersion,
            actor,
            `billing-feature-${featureVersion}`,
          ],
        )
      ).rows[0].result;
      featureVersion = result.version;
      return result;
    };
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

    // Platform billing writes must be visible in the tenant audit without private free text.
    const planNowRequest = "billing-plan-now-audit";
    await platform.query(
      "SELECT app.operator_billing_plan_now($1,$2,$3,$4,$5,$6,$7,$8) AS result",
      [
        tenant,
        (await version(growth)).id,
        await revision(),
        0,
        randomUUID(),
        "c".repeat(64),
        actor,
        planNowRequest,
      ],
    );
    const addonId = randomUUID();
    await admin.query(
      `INSERT INTO billing_addons(id,addon_key,name_en,name_ar,unit_price_minor,currency)
       VALUES($1,$2,'Synthetic add-on','إضافة تجريبية',500,'SAR')`,
      [addonId, `synthetic-${addonId.slice(0, 8)}`],
    );
    const addonRequest = "billing-addon-audit";
    await platform.query(
      "SELECT app.operator_billing_addon_override($1,$2,$3,$4,$5,$6,$7,$8) AS result",
      [tenant, addonId, 700, 10, "MONTH", 0, actor, addonRequest],
    );
    const adjustmentRequest = "billing-adjustment-audit";
    const adjustment = (
      await platform.query(
        "SELECT app.operator_billing_adjustment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result",
        [
          tenant,
          null,
          null,
          "CREDIT",
          25,
          "SAR",
          "Synthetic private reason that must not reach audit",
          actor,
          randomUUID(),
          "d".repeat(64),
          adjustmentRequest,
        ],
      )
    ).rows[0].result;
    const auditFor = async (requestId) =>
      (
        await admin.query(
          `SELECT actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id
             FROM audit_events WHERE tenant_id=$1 AND request_id=$2`,
          [tenant, requestId],
        )
      ).rows[0];
    const planAudit = await auditFor(planNowRequest);
    assert.equal(planAudit.actor_type, "PLATFORM_OPERATOR");
    assert.equal(planAudit.actor_id, actor);
    assert.equal(planAudit.action, "billing.plan_changed_immediately");
    assert.equal(planAudit.target_type, "tenant_subscription");
    assert.equal(planAudit.target_id, tenant);
    assert.equal(
      planAudit.previous_value.plan_version_id,
      (await version(growth)).id,
    );
    assert.equal(
      planAudit.new_value.plan_version_id,
      (await version(growth)).id,
    );
    assert.equal(planAudit.request_id, planNowRequest);
    assert.deepEqual(await auditFor(addonRequest), {
      actor_type: "PLATFORM_OPERATOR",
      actor_id: actor,
      action: "billing.addon_override_updated",
      target_type: "billing_addon",
      target_id: addonId,
      previous_value: null,
      new_value: {
        addon_id: addonId,
        price_minor: 700,
        quota: 10,
        term: "MONTH",
      },
      request_id: addonRequest,
    });
    assert.deepEqual(await auditFor(adjustmentRequest), {
      actor_type: "PLATFORM_OPERATOR",
      actor_id: actor,
      action: "billing.adjustment_recorded",
      target_type: "billing_adjustment",
      target_id: adjustment.targetId,
      previous_value: null,
      new_value: {
        kind: "CREDIT",
        amount_minor: 25,
        currency: "SAR",
        invoice_id: null,
        meta_cost_statement_id: null,
      },
      request_id: adjustmentRequest,
    });

    // Payments: partial, over and complete; overdue marks the subscription and payment clears it.
    invoice = (await invoices()).find((item) => item.planNameEn === "starter");
    await admin.query(
      "UPDATE billing_invoices SET due_at=now()-interval '1 day' WHERE id=$1",
      [invoice.id],
    );
    await advance();
    assert.equal((await overview()).subscription.state, "PAST_DUE");
    assert.equal((await overview()).subscription.lifecycleState, "PAST_DUE");
    // Seed work before the lifecycle closes. Existing rows must be fenced at
    // both ordinary workspace updates and the outbound claim/send boundary.
    const lifecycleUser = randomUUID();
    const lifecycleConnection = randomUUID();
    const lifecycleGroup = randomUUID();
    const lifecycleDelivery = randomUUID();
    await admin.query(
      "INSERT INTO users(id,oidc_subject,display_name,email) VALUES($1::uuid,$1::text,'Synthetic lifecycle user',$1::text||'@example.test')",
      [lifecycleUser],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,'tenant_owner','ACTIVE')",
      [tenant, lifecycleUser],
    );
    await admin.query(
      `INSERT INTO zammad_instances(tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES($1::uuid,'https://zammad.example.invalid','fixture','WORKING','db-'||$1::text,'search-'||$1::text,'storage-'||$1::text,
         'secret://tenants/'||$1::text||'/zammad/service','secret://tenants/'||$1::text||'/zammad/privacy')`,
      [tenant],
    );
    await admin.query(
      "UPDATE tenant_settings SET group_workspace_enabled=true WHERE tenant_id=$1",
      [tenant],
    );
    await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenant]);
    await admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
       VALUES($1::uuid,$2::uuid,'Lifecycle claim','META','CLOUD_API','WORKING','secret://'||$2::text||'/connections/'||$1::text||'/meta')`,
      [lifecycleConnection, tenant],
    );
    await admin.query(
      `INSERT INTO provider_sessions(tenant_id,connection_id,opaque_session_id,state,session_storage_reference)
       VALUES($1,$2,$3,'WORKING',$4)`,
      [tenant, lifecycleConnection, `lifecycle-${lifecycleConnection}`, `storage://${lifecycleConnection}`],
    );
    await admin.query(
      `INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name)
       VALUES($1,$2,$3,$4,'Lifecycle claim group')`,
      [lifecycleGroup, tenant, lifecycleConnection, `lifecycle-${lifecycleGroup}@g.us`],
    );
    await admin.query(
      `INSERT INTO group_workspace_settings(tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
       VALUES($1,$2,true,now(),90,'RESTRICTED',$3)`,
      [tenant, lifecycleGroup, lifecycleUser],
    );
    await admin.query(
      `INSERT INTO delivery_outbox(id,tenant_id,connection_id,group_workspace_group_id,message_body,content_type,idempotency_key,state,
         delivery_origin,batch_id,batch_sequence,batch_part_count,available_at,created_at)
       VALUES($1,$2,$3,$4,'Synthetic lifecycle delivery','text/plain',$5,'QUEUED','GROUP_WORKSPACE',NULL,0,1,now(),now())`,
      [lifecycleDelivery, tenant, lifecycleConnection, lifecycleGroup, `lifecycle-${lifecycleDelivery}`],
    );
    assert.equal(
      await asTenant(
        tenant,
        "SELECT count(*)::int AS result FROM app.claim_delivery_jobs($1,1)",
        [randomUUID()],
      ),
      1,
      "active lifecycle still permits delivery claims",
    );
    await admin.query(
      "UPDATE delivery_outbox SET state='QUEUED',lease_id=NULL,lease_expires_at=NULL,attempts=0 WHERE id=$1",
      [lifecycleDelivery],
    );
    await admin.query(
      "UPDATE tenant_subscriptions SET grace_deadline=now()-interval '1 day' WHERE tenant_id=$1",
      [tenant],
    );
    await admin.query("SELECT app.refresh_billing_lifecycle($1)", [tenant]);
    assert.equal((await overview()).subscription.lifecycleState, "READ_ONLY");
    await assert.rejects(
      asTenant(tenant, "UPDATE connections SET name=name WHERE id=$1", [lifecycleConnection]),
      code("55000"),
      "read-only lifecycle blocks ordinary connection updates",
    );
    await assert.rejects(
      asTenant(tenant, "SELECT id FROM app.claim_delivery_jobs($1,1)", [randomUUID()]),
      code("55000"),
      "read-only lifecycle blocks claims of queued deliveries",
    );
    await assert.rejects(
      asTenant(tenant, "UPDATE delivery_outbox SET state='SENDING' WHERE id=$1", [lifecycleDelivery]),
      code("55000"),
      "read-only lifecycle blocks the send transition",
    );
    assert.equal(
      (await admin.query("SELECT state FROM delivery_outbox WHERE id=$1", [lifecycleDelivery])).rows[0].state,
      "QUEUED",
      "a blocked claim leaves the queued delivery untouched",
    );
    await admin.query(
      "UPDATE tenant_subscriptions SET lifecycle_state='SUSPENDED',lifecycle_revision=lifecycle_revision+1 WHERE tenant_id=$1",
      [tenant],
    );
    await assert.rejects(
      asTenant(tenant, "SELECT id FROM app.claim_delivery_jobs($1,1)", [randomUUID()]),
      code("55000"),
      "suspended lifecycle also blocks queued delivery claims",
    );
    await assert.rejects(
      addNumber(tenant),
      code("55000"),
      "read-only lifecycle blocks mutations",
    );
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
    assert.equal((await overview()).subscription.lifecycleState, "RECOVERED");
    const settle = (id) =>
      admin.query(
        "SELECT app.settle_billing_payment($1,$2,100,'CARD','','2026-01-02','service','SYNTHETIC',$3)",
        [tenant, id, "pay_1"],
      );
    const open = (await invoices()).find((item) => item.state === "OPEN");
    await verifyGateway({admin,adminUrl,app,platform,tenant,foreign,open});
    await admin.query(
      "UPDATE billing_invoices SET due_at=now()-interval '1 day' WHERE id=$1",
      [open.id],
    );
    await advance();
    assert.equal(
      (await overview()).subscription.lifecycleState,
      "PAST_DUE",
      "recovered workspaces re-enter dunning",
    );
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

    // Abroad follows the setting when an invoice is issued; home, an unknown country or a Saudi VAT number does not.
    const taxed = async (treatment, country, taxNumber = "") => {
      const current = (
        await platform.query("SELECT app.operator_billing_catalog() AS result")
      ).rows[0].result.settings;
      await command("SAVE_SETTINGS", null, {
        ...current,
        sellerAddress: { ...current.sellerAddress, country: "SA" },
        abroadTaxTreatment: treatment,
        expectedVersion: current.version,
      });
      const id = randomUUID();
      await admin.query(
        "INSERT INTO tenants(id,name,slug,state) VALUES($1::uuid,'Synthetic',$1::text,'ACTIVE')",
        [id],
      );
      if (country)
        await admin.query(
          `INSERT INTO tenant_billing_profiles(tenant_id,legal_name,tax_number,address,billing_email)
           VALUES($1,'Synthetic',$2,$3::jsonb,'accounts@example.test')`,
          [id, taxNumber, JSON.stringify({ country })],
        );
      await command("SET_SUBSCRIPTION", id, {
        planVersionId: (await version(growth)).id,
        when: "NOW",
        trialDays: 0,
        expectedRevision: 0,
      });
      const [issued] = await invoices(id);
      return [
        issued.taxTreatment,
        issued.taxBasisPoints,
        issued.taxMinor,
        issued.taxReason?.en ?? null,
      ];
    };
    const standard = ["STANDARD", 1500, 7500, null];
    assert.deepEqual(await taxed("STANDARD", "AE"), standard);
    assert.deepEqual(await taxed("ZERO_RATED", "AE"), [
      "ZERO_RATED",
      0,
      0,
      "Export of services",
    ]);
    assert.deepEqual(await taxed("OUT_OF_SCOPE", "GB"), [
      "OUT_OF_SCOPE",
      0,
      0,
      "Service supplied to a customer outside Saudi Arabia",
    ]);
    assert.deepEqual(await taxed("ZERO_RATED", "SA"), standard);
    assert.deepEqual(await taxed("ZERO_RATED", null), standard);
    assert.deepEqual(
      await taxed("ZERO_RATED", "AE", "310000000000003"),
      standard,
    );

    // Closing a workspace keeps its tax records, without the details they do not need.
    await command("SET_SUBSCRIPTION", foreign, {
      planVersionId: (await version(growth)).id,
      when: "NOW",
      trialDays: 0,
      expectedRevision: (await overview(foreign)).subscription.revision,
    });
    const kept = (await invoices(foreign))[0];
    await admin.query(
      `INSERT INTO tenant_billing_profiles(tenant_id,legal_name,address,billing_email)
       VALUES($1,'Synthetic','{}','accounts@example.test')`,
      [foreign],
    );
    await admin.query("UPDATE tenants SET state='DELETING' WHERE id=$1", [
      foreign,
    ]);
    await advance();
    const closed = (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM tenant_billing_profiles WHERE tenant_id=$1) AS profiles,
          (SELECT count(*)::int FROM tenant_subscriptions WHERE tenant_id=$1) AS subscriptions,
          (SELECT buyer FROM billing_invoices WHERE id=$2) AS buyer`,
        [foreign, kept.id],
      )
    ).rows[0];
    assert.deepEqual([closed.profiles, closed.subscriptions], [0, 0]);
    assert.deepEqual(closed.buyer, { ...kept.buyer, email: "" });
    assert.equal(
      (
        await admin.query(
          `SELECT count(*)::int AS cascades FROM pg_constraint WHERE contype='f' AND confdeltype='c'
           AND conrelid IN ('billing_invoices'::regclass,'billing_credit_notes'::regclass,'billing_payments'::regclass)`,
        )
      ).rows[0].cascades,
      0,
      "deleting a workspace never cascades into its tax records",
    );
    // A closed workspace can still settle what it owes, but not start a plan.
    await command("RECORD_PAYMENT", foreign, {
      invoiceId: kept.id,
      expectedRevision: kept.revision,
      amountMinor: 1,
      method: "CASH",
      reference: "",
      receivedOn: "2026-01-02",
    });
    await assert.rejects(
      command("SET_SUBSCRIPTION", foreign, {
        planVersionId: (await version(internal)).id,
        when: "NOW",
        trialDays: 0,
        expectedRevision: 0,
      }),
      code("P0002"),
    );
    await assert.rejects(
      platform.query(
        "SELECT app.operator_billing_plan_now($1,$2,$3,$4,$5,$6,$7,$8) AS result",
        [
          foreign,
          (await version(internal)).id,
          0,
          0,
          randomUUID(),
          "e".repeat(64),
          actor,
          "billing-plan-now-deleting",
        ],
      ),
      code("P0002"),
      "an immediate plan change cannot recreate billing for a deleting workspace",
    );
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM tenant_subscriptions WHERE tenant_id=$1",
          [foreign],
        )
      ).rows[0].count,
      0,
    );
    // The time counts whole years after the last entry, and a legal hold stops it.
    const records = async () =>
      (await invoices(foreign)).filter(({ id }) => id === kept.id).length;
    const age = (table, column, value) =>
      admin.query(
        `UPDATE ${table} SET ${column}=(date_trunc('year',now() AT TIME ZONE 'UTC')-interval '10 years') AT TIME ZONE 'UTC'+$2::interval
         WHERE tenant_id=$1`,
        [foreign, value],
      );
    await age("billing_invoices", "issued_at", "-1 second");
    await advance();
    assert.equal(await records(), 1, "a later payment keeps the invoice");
    await age("billing_payments", "created_at", "0 seconds");
    await advance();
    assert.equal(await records(), 1, "the last year is not over yet");
    await age("billing_payments", "created_at", "-1 second");
    const holder = randomUUID();
    await admin.query(
      "INSERT INTO users(id,oidc_subject,display_name,email) VALUES($1::uuid,$1::text,'Synthetic',$1::text||'@example.test')",
      [holder],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,'tenant_owner','ACTIVE')",
      [foreign, holder],
    );
    await admin.query(
      `INSERT INTO privacy_legal_holds(tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
       VALUES($1::uuid,'TENANT',$1::text,$2,'Synthetic',$3)`,
      [foreign, "a".repeat(64), holder],
    );
    await advance();
    assert.equal(await records(), 1, "a legal hold keeps the invoice");
    await admin.query("DELETE FROM privacy_legal_holds WHERE tenant_id=$1", [
      foreign,
    ]);
    // An open workspace keeps its invoices whatever their age.
    await admin.query(
      "UPDATE billing_invoices SET issued_at='2001-01-01T00:00Z' WHERE id=$1",
      [invoice.id],
    );
    await advance();
    assert.equal(await records(), 0);
    assert.ok((await invoices()).some(({ id }) => id === invoice.id));

    await verifyOperatorList({ admin, app, clock, platform, addNumber });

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
    for (const table of [
      "billing_checkout_sessions",
      "billing_payment_methods",
      "billing_payment_webhooks",
      "billing_payment_refunds",
    ])
      await assert.rejects(app.query(`SELECT 1 FROM ${table}`), code("42501"));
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

async function verifyGateway({admin,adminUrl,app,platform,tenant,foreign,open}) {
  const adapter = new ContractTestPaymentGateway();
  const url = new URL(adminUrl);
  url.username = "gateway_" + randomUUID().replaceAll("-", "");
  url.password = randomUUID();
  const login = url.username;
  const client = new Client({connectionString:url.href,options:"-c role=wasalx_billing_gateway_client"});
  await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD '${url.password}' IN ROLE wasalx_billing_gateway_client`);
  try {
    await client.connect();
    const run = async (sql, values, context = tenant, connection = client) => {
      await connection.query("BEGIN");
      try {
        if (context) await connection.query("SELECT set_config('app.tenant_id',$1,true)",[context]);
        const result = await connection.query(`SELECT app.${sql} AS result`,values);
        await connection.query("COMMIT");
        return result.rows[0].result;
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      }
    };
    const provider = adapter.provider;
    const checkoutKey = randomUUID();
    const input = {invoiceId:open.id,idempotencyKey:checkoutKey,amountMinor:open.totalMinor-open.paidMinor,currency:open.currency};
    const checkout = {...input,...await adapter.createCheckoutSession({...input,tenantId:tenant})};
    const create = "create_billing_checkout_session($1,$2)";
    const request = randomUUID();
    await assert.rejects(run(create,[checkout,request]),code("42501"),"membership alone grants no tenant");
    await admin.query("INSERT INTO billing_gateway_grants(tenant_id,login_role,provider) VALUES($1,$2::regrole,$3)",[tenant,login,provider]);
    for (const table of ["billing_gateway_grants","billing_gateway_requests","billing_checkout_sessions","billing_payment_methods","billing_payment_webhooks","billing_payment_refunds"]) {
      await assert.rejects(client.query(`SELECT 1 FROM ${table}`),code("42501"));
      assert.equal((await admin.query("SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE oid=$1::regclass",[table])).rows[0].forced,true);
    }
    await assert.rejects(run(create,[checkout,request],tenant,app),code("42501"));
    await assert.rejects(run(create,[checkout,null]),code("42501"));
    await assert.rejects(run(create,[{...checkout,provider:"OTHER"},request]),code("42501"));
    await assert.rejects(run(create,[{...checkout,tenantId:foreign},request]),code("42501"));
    const session = await run(create,[checkout,request]);
    assert.equal(session.state,"PENDING");
    assert.equal((await run(create,[checkout,randomUUID()])).duplicate,true);
    await assert.rejects(run(create,[{...checkout,providerSessionId:"changed"},randomUUID()]),code("23505"));
    await admin.query("INSERT INTO billing_gateway_grants(tenant_id,login_role,provider) VALUES($1,$2::regrole,'OTHER')",[tenant,login]);
    await assert.rejects(run(create,[{...checkout,provider:"OTHER",providerSessionId:"second"},randomUUID()]),code("23505"),"a checkout key cannot switch providers");
    const complete = "transition_billing_checkout_session($1,'COMPLETED',$2,$3)";
    const transition = [session.id,session.revision,randomUUID()];
    assert.equal((await run(complete,transition)).state,"COMPLETED");
    assert.equal((await run(complete,transition)).revision,2);
    await assert.rejects(run(complete,[session.id,1,randomUUID()]),code("40001"));

    const save = "save_billing_payment_method($1,$2)";
    const methodInput = {provider,providerMethodId:"method-1",method:"CARD",label:"Synthetic card"};
    const method = await run(save,[methodInput,randomUUID()]);
    assert.equal(method.state,"PENDING");
    const ready = "transition_billing_payment_method($1,'READY',$2,$3)";
    assert.equal((await run(ready,[method.id,method.revision,randomUUID()])).state,"READY");

    const signed = adapter.signWebhook({kind:"PAYMENT_SETTLED",eventId:"event-1",invoiceId:open.id,providerPaymentId:"gateway-payment-1",amountMinor:1,currency:open.currency,occurredAt:"2026-01-02T00:00:00Z"});
    const event = adapter.verifyWebhook(signed.payload,signed.signature);
    const webhook = "record_billing_payment_webhook($1,$2,$3,$4,$5,$6,$7)";
    const payload = [tenant,provider,event.eventId,signed.signature,createHash("sha256").update(signed.payload).digest("hex"),event,randomUUID()];
    const other = payload.with(0,foreign);
    await assert.rejects(run(webhook,other,foreign,platform),code("42501"),"operations cannot write an arbitrary tenant webhook");
    await assert.rejects(run(webhook,payload,null),code("42501"),"missing context");
    await assert.rejects(run(webhook,other),code("42501"),"explicit tenant mismatch");
    await assert.rejects(run(webhook,other,foreign),code("42501"),"spoofed tenant setting");
    await assert.rejects(run(webhook,payload.with(1,"UNGRANTED")),code("42501"));
    // A rolled-back write must leave neither a receipt nor either audit entry.
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
      await client.query(`SELECT app.${webhook}`,payload);
    } finally {
      await client.query("ROLLBACK");
    }
    assert.equal((await run(webhook,payload)).duplicate,false);
    assert.equal((await run(webhook,payload)).state,"RECEIVED");
    assert.equal((await run(webhook,payload)).duplicate,true);
    const retry = payload.with(6,randomUUID());
    assert.equal((await run(webhook,retry)).duplicate,true);
    await assert.rejects(run(webhook,retry.with(2,"another-event")),code("23505"));
    await assert.rejects(run(webhook,payload.with(5,{...event,amountMinor:2}).with(6,randomUUID())),code("23505"));

    const settle = "settle_billing_gateway_payment($1,$2,$3,'CARD',$4,$5,'','2026-01-02',$6,$7)";
    const payment = [tenant,event.invoiceId,event.amountMinor,provider,event.providerPaymentId,login,randomUUID()];
    await assert.rejects(run(settle,payment.with(5,"spoofed")),code("42501"));
    await assert.rejects(run(settle,payment.with(0,foreign),foreign),code("42501"));
    await assert.rejects(run(settle,payment,tenant,platform),code("42501"));
    await run(settle,payment);
    await run(settle,payment.with(6,randomUUID()));
    await assert.rejects(run(settle,payment.with(2,2)),code("23505"));
    const {rows} = await admin.query("SELECT id,recorded_by FROM billing_payments WHERE tenant_id=$1 AND provider=$2 AND provider_payment_id=$3",[tenant,provider,event.providerPaymentId]);
    assert.equal(rows.length,1);
    assert.equal(rows[0].recorded_by,login);
    const refund = "refund_billing_payment($1,$2,$3,$4,$5,$6,$7,$8)";
    const reason = "Synthetic refund";
    const result = await adapter.refund({tenantId:tenant,paymentId:rows[0].id,amountMinor:1,reason,idempotencyKey:"refund-1"});
    const args = [tenant,rows[0].id,1,provider,result.providerRefundId,reason,result.state,randomUUID()];
    await assert.rejects(run(refund,args.with(0,foreign),foreign),code("42501"));
    await assert.rejects(run(refund,args,tenant,platform),code("42501"));
    const id = await run(refund,args);
    assert.ok(id);
    assert.equal(await run(refund,args.with(7,randomUUID())),id);
    await assert.rejects(run(refund,args.with(5,"changed")),code("23505"));
    await assert.rejects(run(refund,args.with(4,"refund-2").with(7,randomUUID())),code("22023"));

    const expected = ["billing.checkout_created","billing.checkout_transitioned","billing.payment_method_saved","billing.payment_method_transitioned","billing.webhook_received","billing.gateway_payment_settled","billing.payment_refunded"].sort();
    const tenantAudit = (await admin.query("SELECT action,target_id,target_type,request_id,tenant_id,actor_type,new_value,previous_value FROM audit_events WHERE actor_id=$1 ORDER BY action",[login])).rows;
    const platformAudit = (await admin.query("SELECT action,target_id,target_type,request_id,safe_metadata FROM platform_operations_audit_events WHERE operator_subject=$1 ORDER BY action",[login])).rows;
    assert.deepEqual(tenantAudit.map(row=>row.action).sort(),expected);
    assert.deepEqual(platformAudit,tenantAudit.map(({tenant_id,actor_type,new_value,previous_value,...common})=>{
      assert.deepEqual([tenant_id,actor_type,new_value,previous_value],[tenant,"SERVICE",{},null]);
      return {...common,safe_metadata:{tenant_id:tenant}};
    }));
    assert.equal(new Set(tenantAudit.map(row=>row.request_id)).size,expected.length);
    await admin.query("DELETE FROM billing_gateway_grants WHERE tenant_id=$1 AND login_role=$2::regrole",[tenant,login]);
    await assert.rejects(run(webhook,payload),code("42501"),"replay rechecks permissions");
  } finally {
    await client.end();
    await admin.query(`DROP ROLE ${login}`);
  }
}

/** The operators' workspace list names the live plan and counts connected numbers, per workspace. */
async function verifyOperatorList({ admin, app, clock, platform, addNumber }) {
  const [planned, cancelled, bare] = [randomUUID(), randomUUID(), randomUUID()];
  const query = `operator-list-${planned.slice(0, 8)}`;
  for (const id of [planned, cancelled, bare])
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,$2,$3,'ACTIVE')",
      [id, query, `${query}-${id.slice(0, 8)}`],
    );
  await admin.query(
    `WITH plan AS (INSERT INTO billing_plans(plan_key,state,self_service)
       VALUES($3,'ACTIVE',false) RETURNING id),
     version AS (INSERT INTO billing_plan_versions(plan_id,version,name_en,name_ar,currency,price_minor,billing_interval,created_by)
       SELECT id,1,'Listed plan','باقة القائمة','SAR',0,'MONTH','billing-test' FROM plan RETURNING id)
     INSERT INTO tenant_subscriptions(tenant_id,plan_version_id,state,anchor_at,current_period_start,current_period_end)
     SELECT tenant,version.id,state,now(),now(),now()+interval '1 month'
       FROM version,(VALUES($1::uuid,'ACTIVE'),($2::uuid,'CANCELLED')) AS row(tenant,state)`,
    [planned, cancelled, query],
  );
  const states = [
    [
      planned,
      ["WORKING", "PAUSED", "PROVISIONING", "AWAITING_AUTH", "REVOKED"],
    ],
    [cancelled, ["WORKING"]],
  ];
  for (const [id, list] of states)
    for (const state of list) await addNumber(id, admin, state);
  const sql =
    "SELECT app.operator_list_tenant_operations('list-operator','list-test',NULL,$1,50,NULL) AS result";
  const { items } = (await platform.query(sql, [query])).rows[0].result;
  const row = (id) => {
    const { plan, number_count } = items.find((item) => item.tenant_id === id);
    return { plan, number_count };
  };
  assert.equal(items.length, 3);
  assert.deepEqual(row(planned), {
    plan: { nameEn: "Listed plan", nameAr: "باقة القائمة" },
    number_count: 2,
  });
  assert.deepEqual(row(cancelled), { plan: null, number_count: 1 });
  assert.deepEqual(row(bare), { plan: null, number_count: 0 });
  assert.equal(items[0].tenant_state, "ACTIVE", "the other fields stay");
  for (const client of [app, clock])
    await assert.rejects(client.query(sql, [query]), code("42501"));
}
