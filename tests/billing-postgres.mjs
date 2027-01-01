import assert from "node:assert/strict";
import { ContractTestPaymentGateway } from "../packages/core/dist/billing-gateway.js";
import { createHash, randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { PlatformBillingController } from "../services/control-api/dist/billing.controller.js";
import { BillingRepository } from "../services/control-api/dist/billing.repository.js";
import { DeliveriesController } from "../services/control-api/dist/deliveries.controller.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { InboundProcessor } from "../services/connector-worker/dist/services/connector-worker/src/inbound-processor.js";
import { MediaService } from "../packages/core/dist/media.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { pollFor } from "./support/poll-for.mjs";
import { verifyDunningBatches } from "./billing-dunning-postgres.mjs";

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
  const retryPool = new Pool({connectionString:String(appUrl),options:"-c role=wasalx_app"});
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
        plan("bad-enforcement", {
          limits: [{ key: "MEDIA_BYTES", value: 1, enforcement: "INVALID" }],
        }),
      ),
      code("23514"),
    );
    const operator = new PlatformBillingController(new BillingRepository({
      isConfigured: () => true,
      jsonFunction: async (sql, values) => (await platform.query(sql, values)).rows[0].result,
    }));
    const periodKeys = ["MEDIA_BYTES", "INBOUND_MESSAGES", "OUTBOUND_MESSAGES"];
    const periodBlockPlan = await operator.savePlan({id:"quota",platformOperator:{subject:actor}}, randomUUID(),
      plan("period-block", {selfService:false, limits:periodKeys.map(key=>({key,value:0,enforcement:"BLOCK"}))}));
    const periodLimits = (await catalogPlan(periodBlockPlan.targetId)).current.limits;
    assert.deepEqual(periodLimits.map(l=>[l.key,l.value,l.enforcement]).sort(),periodKeys.map(key=>[key,0,"BLOCK"]).sort());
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
    await verifyDunningBatches({ admin, adminUrl, tenant, version: starterV1.id });
    await assert.rejects(
      clock.query("SELECT app.advance_billing_periods(NULL)"),
      code("22023"),
      "NULL must not remove the batch bound",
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
    await verifyQuotaEnforcement({
      adminUrl, retryPool, app, plan, catalogPlan, members: [lifecycleUser, holder],
      admin,
      clock,
      platform,
      command,
      overview,
      addNumber,
    });

    // No runtime role touches the tables, and each function answers one role.
    for (const client of [app, clock, platform])
      for (const table of [
        "billing_plans",
        "tenant_subscriptions",
        "billing_invoices",
        "billing_payments",
        "billing_credit_notes",
        "tenant_billing_profiles",
        "billing_quota_alert_states",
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
      [admin, app, clock, platform, retryPool].map((client) => client.end()),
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

/** Multi-dimension OBSERVE/WARN/BLOCK enforcement, 80%/100% alerts, auto-resolve, dynamic labels, and isolation. */
async function verifyQuotaEnforcement({ adminUrl, retryPool, app, plan, catalogPlan, members, admin, clock, platform, command, overview, addNumber }) {
  const [tenantA, tenantB, tenantObs] = [randomUUID(), randomUUID(), randomUUID()];
  for (const [id, name] of [[tenantA, "quota-a"], [tenantB, "quota-b"], [tenantObs, "quota-obs"]])
    await admin.query("INSERT INTO tenants(id,name,slug,state) VALUES($1,$2,$3,'ACTIVE')", [id, name, `${name}-${id.slice(0, 8)}`]);

  assert.equal((await admin.query("SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE oid='public.billing_quota_alert_states'::regclass")).rows[0].forced, true);
  const catalog = (await platform.query("SELECT app.operator_billing_catalog() AS result")).rows[0].result;
  assert.equal(catalog.limitDefinitions.find((d) => d.key === "OUTBOUND_MESSAGES").labelAr, "الرسائل المرسلة");
  assert.equal(catalog.limitDefinitions.find((d) => d.key === "MEDIA_BYTES").labelEn, "Files");

  const makePlan = async (key, limits) => {
    const saved = await command("SAVE_PLAN", null, plan(key, { priceMinor: 0, selfService: false, limits }));
    return (await catalogPlan(saved.targetId)).current.id;
  };
  const starts = new Map();
  const assignNow = async (tenantId, planVersionId, expectedRevision) => {
    await command("SET_SUBSCRIPTION", tenantId, { planVersionId, when: "NOW", trialDays: 0, expectedRevision });
    starts.set(tenantId, (await overview(tenantId)).subscription.periodStart);
  };
  const usage = async (id, key) => (await overview(id)).usage.find((row) => row.key === key);
  const ingest = (tenantId, meterKey, quantity, suffix) =>
    clock.query("SELECT app.ingest_usage_meter_event($1,'connector-worker','quota-test',$2,$3,$4,$5::timestamptz,$5::timestamptz+interval '1 second',NULL) AS result",
      [tenantId, `${meterKey}-${suffix}`, meterKey, quantity, starts.get(tenantId)]);
  const eventsFor = async (tenantId, limitKey) =>
    (await admin.query("SELECT action,kind,dedupe_key,params FROM notification_events WHERE tenant_id=$1 AND kind IN ('billing.quota_warning','billing.quota_reached') AND dedupe_key LIKE $2 ORDER BY id", [tenantId, `${tenantId}:${limitKey}:%`])).rows;

  // 1. OBSERVE: tracks usage, never alerts, never blocks.
  await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenantObs]);
  await assignNow(tenantObs, await makePlan("q-obs", [{ key: "OUTBOUND_MESSAGES", value: 10, enforcement: "OBSERVE" }, { key: "NUMBERS", value: 1, enforcement: "OBSERVE" }]), 0);
  await ingest(tenantObs, "OUTBOUND_MESSAGES", 15, "obs-1");
  await ingest(tenantObs, "OUTBOUND_MESSAGES", 300_000_000, "obs-large");
  assert.equal((await usage(tenantObs, "OUTBOUND_MESSAGES")).percentUsed, 3_000_000_150);
  await addNumber(tenantObs);
  await addNumber(tenantObs);
  assert.deepEqual(await eventsFor(tenantObs, "OUTBOUND_MESSAGES"), []);
  assert.deepEqual(await eventsFor(tenantObs, "NUMBERS"), []);

  // 2. WARN + BLOCK across all 6 dimensions: 79% -> 80% -> deduped -> 100% -> >100%.
  const activePlan = await makePlan("q-active", [
    { key: "INBOUND_MESSAGES", value: 100, enforcement: "WARN" }, { key: "MEDIA_BYTES", value: 100, enforcement: "BLOCK" },
    { key: "OUTBOUND_MESSAGES", value: 10, enforcement: "BLOCK" }, { key: "NUMBERS", value: 5, enforcement: "BLOCK" },
    { key: "ACTIVE_GROUPS", value: 1, enforcement: "BLOCK" }, { key: "TEAM_MEMBERS", value: 2, enforcement: "BLOCK" },
  ]);
  await assignNow(tenantA, activePlan, 0);
  await assignNow(tenantB, activePlan, 0);
  await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenantA]);
  // Exercise a complete, closed UTC hour through the real reconciler.
  const hour = (await admin.query(`UPDATE tenant_subscriptions SET current_period_start=date_trunc('hour',now(),'UTC')-interval '2 days'
    WHERE tenant_id=$1 RETURNING current_period_start`, [tenantA])).rows[0].current_period_start;
  starts.set(tenantA, hour);
  await assert.rejects(clock.query("SELECT app.apply_billing_quota($1,'NUMBERS',0,NULL,false)", [tenantA]), code("42501"));

  await ingest(tenantA, "INBOUND_MESSAGES", 79, "w-79");
  assert.equal((await eventsFor(tenantA, "INBOUND_MESSAGES")).length, 0);
  await ingest(tenantA, "INBOUND_MESSAGES", 1, "w-80");
  const inboundEvents = await eventsFor(tenantA, "INBOUND_MESSAGES");
  assert.deepEqual([inboundEvents.length, inboundEvents[0].action, inboundEvents[0].kind, inboundEvents[0].params.percent, inboundEvents[0].params.enforcement], [1, "RAISE", "billing.quota_warning", 80, "WARN"]);
  assert.equal((await overview(tenantA)).usage.find((u) => u.key === "INBOUND_MESSAGES").thresholdState, "WARNING");
  await ingest(tenantA, "INBOUND_MESSAGES", 10, "w-90");
  assert.equal((await eventsFor(tenantA, "INBOUND_MESSAGES")).length, 1, "80% warning is deduped");
  await ingest(tenantA, "INBOUND_MESSAGES", 10, "w-100");
  await ingest(tenantA, "INBOUND_MESSAGES", 25, "w-125");
  assert.deepEqual((await eventsFor(tenantA, "INBOUND_MESSAGES")).map((e) => [e.action, e.kind]), [["RAISE", "billing.quota_warning"], ["RAISE", "billing.quota_reached"]]);
  assert.equal((await overview(tenantA)).usage.find((u) => u.key === "INBOUND_MESSAGES").thresholdState, "REACHED");

  // 3. BLOCK on MEDIA_BYTES, ACTIVE_GROUPS, TEAM_MEMBERS, and OUTBOUND_MESSAGES (usage_meter_events + delivery_outbox insert & retry).
  const media = (digest, size) => admin.query(`INSERT INTO media_objects(tenant_id,sha256,object_key,mime_type,byte_size,scan_state,expires_at,created_at)
    VALUES($1,$2,$3,'image/png',$4,'STAGING',now()+interval '1 day',$5) ON CONFLICT (tenant_id,sha256) DO UPDATE SET expires_at=EXCLUDED.expires_at`,
    [tenantA, digest.repeat(64), `${tenantA}/sha256/${digest.repeat(2)}/${digest.repeat(64)}`, size, hour]);
  await media("a", 80);
  await media("a", 80);
  assert.equal((await usage(tenantA, "MEDIA_BYTES")).used, 80);
  await ingest(tenantA, "MEDIA_BYTES", 20, "m-100");
  await assert.rejects(ingest(tenantA, "MEDIA_BYTES", 1, "m-101"), (e) => e.code === "WX402" && e.detail === "MEDIA_BYTES");
  await assert.rejects(media("b", 1), {code:"WX402", detail:"MEDIA_BYTES"});
  await media("a",80);
  assert.equal((await usage(tenantA,"MEDIA_BYTES")).used,100);
  assert.equal((await ingest(tenantA, "MEDIA_BYTES", 20, "m-100")).rows[0].result.duplicate, true);
  assert.deepEqual((await eventsFor(tenantA, "MEDIA_BYTES")).map((e) => [e.action, e.kind]), [["RAISE", "billing.quota_warning"], ["RAISE", "billing.quota_reached"]]);
  assert.equal((await overview(tenantA)).usage.find((u) => u.key === "MEDIA_BYTES").thresholdState, "BLOCKED");

  const connId = (await addNumber(tenantA)).rows[0].id;
  const [groupId, group2Id, ruleFamilyId, ruleSetId, bindingId, inviterId, failedDeliveryId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await admin.query("INSERT INTO users(id,oidc_subject,display_name,email) VALUES($1::uuid,$1::text,'Quota User',$1::text||'@example.test')", [inviterId]);
  await admin.query("INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,'tenant_owner','ACTIVE')", [tenantA, inviterId]);
  await admin.query("INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name) VALUES($1,$3,$4,$5,'G1'),($2,$3,$4,$6,'G2')", [groupId, group2Id, tenantA, connId, `${groupId}@g.us`, `${group2Id}@g.us`]);
  await admin.query("INSERT INTO rule_families(id,tenant_id,name,created_by) VALUES($1,$2,'quota-rules',$3)", [ruleFamilyId, tenantA, inviterId]);
  await admin.query("INSERT INTO rule_sets(id,tenant_id,family_id,name,version,state,revision,snapshot_sha256,created_by,activated_by,activated_at) VALUES($1,$2,$3,'quota-rules',1,'ACTIVE',1,repeat('b',64),$4,$4,now())", [ruleSetId, tenantA, ruleFamilyId, inviterId]);
  await admin.query("INSERT INTO group_bindings(id,tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,default_priority,assignment_mode,acknowledgement_template,agent_prefix,retention_days,state) VALUES($1,$2,$3,$4,'1','normal','zammad_auto','Ack','Agent',90,'ACTIVE')", [bindingId, tenantA, groupId, ruleSetId]);
  await assert.rejects(admin.query("INSERT INTO group_bindings(tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,default_priority,assignment_mode,acknowledgement_template,agent_prefix,retention_days,state) VALUES($1,$2,$3,'2','normal','zammad_auto','Ack','Agent',90,'ACTIVE')", [tenantA, group2Id, ruleSetId]), (e) => e.code === "WX402" && e.detail === "ACTIVE_GROUPS");
  await admin.query("INSERT INTO tenant_invitations(tenant_id,email,role,token_hash,state,expires_at,invited_by,create_idempotency_key,create_request_sha256) VALUES($1,'one@example.test','agent',$2,'PENDING',now()+interval '1 day',$3,'inv-1',$2)", [tenantA, "1".repeat(64), inviterId]);
  await assert.rejects(admin.query("INSERT INTO tenant_invitations(tenant_id,email,role,token_hash,state,expires_at,invited_by,create_idempotency_key,create_request_sha256) VALUES($1,'two@example.test','agent',$2,'PENDING',now()+interval '1 day',$3,'inv-2',$2)", [tenantA, "2".repeat(64), inviterId]), (e) => e.code === "WX402" && e.detail === "TEAM_MEMBERS");
  const send = (client, id, state="QUEUED", createdAt=hour) => client.query(`INSERT INTO delivery_outbox
    (id,tenant_id,connection_id,group_binding_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,delivery_origin,batch_id,batch_sequence,batch_part_count,created_at)
    VALUES($1,$2,$3,$4,'t1',$5,'body','text/plain',$5,$6,'TICKET',NULL,0,1,COALESCE($7::timestamptz,now()))
    ON CONFLICT (tenant_id,idempotency_key) DO NOTHING`, [id,tenantA,connId,bindingId,`out-${id}`,state,createdAt]);
  await send(admin, failedDeliveryId, "FAILED_TERMINAL");
  await ingest(tenantA, "OUTBOUND_MESSAGES", 8, "out-8");
  assert.equal((await usage(tenantA, "OUTBOUND_MESSAGES")).used, 9);
  const rival = new Client({connectionString:adminUrl});
  const activation = new Client({connectionString:adminUrl});
  const waitForWriter = (writer) => pollFor(async () =>
    (await writer.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked", [admin.processID])).rows[0].blocked,
    "outbox writer must wait for quota admission", 2000, 10);
  const winner = randomUUID();
  await rival.connect();
  try {
    await rival.query("BEGIN");
    await rival.query("SELECT set_config('app.tenant_id',$1,true)", [tenantA]);
    await send(rival, winner);
    const pending = send(admin, randomUUID()).catch((error) => error);
    await waitForWriter(rival);
    await ingest(tenantB, "OUTBOUND_MESSAGES", 1, "b-1");
    await rival.query("COMMIT");
    const refused = await pending;
    assert.deepEqual([refused.code,refused.detail], ["WX402","OUTBOUND_MESSAGES"]);
  } finally {
    await rival.end();
  }
  assert.equal((await send(admin, winner)).rowCount, 0);
  await assert.rejects(send(admin, randomUUID()), {code:"WX402", detail:"OUTBOUND_MESSAGES"});
  assert.equal((await usage(tenantA, "OUTBOUND_MESSAGES")).used, 10);
  assert.deepEqual((await eventsFor(tenantA,"OUTBOUND_MESSAGES")).map(e=>e.kind), ["billing.quota_warning","billing.quota_reached"]);
  for (const state of ["FAILED_TERMINAL","FAILED_RETRYABLE","OUTCOME_UNKNOWN"]) {
    await admin.query("UPDATE delivery_outbox SET state=$1 WHERE id=$2", [state,failedDeliveryId]);
    await assert.rejects(admin.query("UPDATE delivery_outbox SET state='QUEUED' WHERE id=$1", [failedDeliveryId]),
      {code:"WX402", detail:"OUTBOUND_MESSAGES"});
  }

  const retryKey = randomUUID();
  let wakes=0;
  const retryController = new DeliveriesController({pool:retryPool,withTenant:DatabaseService.prototype.withTenant},
    {wake:async id=>{assert.equal(id,tenantA);wakes++;}});
  const retry = () => retryController.retry({id:"quota-retry",principal:{tenantId:tenantA,userId:inviterId,role:"tenant_owner"}},
    failedDeliveryId,retryKey);
  await admin.query("UPDATE delivery_outbox SET state='FAILED_RETRYABLE' WHERE id=$1",[failedDeliveryId]);
  await assert.rejects(retry(),error=>error.getStatus()===409 && error.getResponse().limit==="OUTBOUND_MESSAGES");
  assert.equal(wakes,0);
  assert.equal((await admin.query("SELECT state FROM delivery_outbox WHERE id=$1",[failedDeliveryId])).rows[0].state,"FAILED_RETRYABLE");

  const inboxId = randomUUID();
  await admin.query(`INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status)
    VALUES($1,$2,$3,'META',$4,'message','{}',repeat('f',64),'PROCESSED')`, [inboxId,tenantA,connId,`in-${inboxId}`]);
  const receive = (id,fromMe=false,fromApi=false) => admin.query(`INSERT INTO normalized_messages
    (tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,external_participant_id,message_text,provider_timestamp,from_me,from_api,created_at)
    VALUES($1,$2,$3,$4,$5,'synthetic','body',$6,$7,$8,$6) ON CONFLICT DO NOTHING`, [tenantA,inboxId,connId,id,`${groupId}@g.us`,hour,fromMe,fromApi]);
  await receive("in");
  await receive("in");
  await receive("self", true);
  await receive("api", false, true);
  assert.equal((await usage(tenantA,"INBOUND_MESSAGES")).used, 126);
  await admin.query("BEGIN");
  try {
    await admin.query("UPDATE metering_capture_state SET next_period_start=$1", [hour]);
    await admin.query("SELECT app.capture_next_usage_metering_period()");
    for (const [key,total] of [["OUTBOUND_MESSAGES",10],["INBOUND_MESSAGES",126],["MEDIA_BYTES",100]]) {
      const row = (await admin.query(`SELECT sum(quantity)::int AS billed,app.billing_usage($1,$2,$3)::int AS used
        FROM usage_daily_rollups WHERE tenant_id=$1 AND meter_key=$2`, [tenantA,key,hour])).rows[0];
      assert.deepEqual(row,{billed:total,used:total});
    }
  } finally {
    await admin.query("ROLLBACK");
  }
  await ingest(tenantA, "INBOUND_MESSAGES", 3_000_000_000, "w-large");
  assert.equal((await usage(tenantA,"INBOUND_MESSAGES")).percentUsed, 3_000_000_126);

  // 4. Tenant B isolation.
  assert.equal((await usage(tenantB,"OUTBOUND_MESSAGES")).used, 1);
  await ingest(tenantB, "MEDIA_BYTES", 10, "b-m1");
  assert.deepEqual(await eventsFor(tenantB, "OUTBOUND_MESSAGES"), []);
  assert.deepEqual(await eventsFor(tenantB, "INBOUND_MESSAGES"), []);

  // 5. Auto-resolve on usage drop and on plan upgrade + retry unblocked.
  await admin.query("UPDATE group_bindings SET state='PAUSED' WHERE id=$1", [bindingId]);
  assert.ok((await eventsFor(tenantA, "ACTIVE_GROUPS")).some((e) => e.action === "RESOLVE" && e.kind === "billing.quota_reached"));
  const biggerPlan = await makePlan("q-bigger", catalog.limitDefinitions.map(({key}) => ({
    key, value: 1000, enforcement: key==="INBOUND_MESSAGES" ? "WARN" : "BLOCK",
  })));
  await assignNow(tenantA, biggerPlan, (await overview(tenantA)).subscription.revision);
  const queued = await retry();
  assert.deepEqual(queued,{id:failedDeliveryId,state:"QUEUED",duplicate:false});
  assert.deepEqual(await retry(),{...queued,duplicate:true});
  assert.equal((await usage(tenantA,"OUTBOUND_MESSAGES")).used,0);
  assert.equal((await admin.query("SELECT id FROM audit_events WHERE tenant_id=$1 AND action='delivery.retry_requested' AND target_id=$2",
      [tenantA,failedDeliveryId])).rowCount,1);

  const resolvedInbound = await eventsFor(tenantA, "INBOUND_MESSAGES");
  assert.ok(resolvedInbound.some((e) => e.action === "RESOLVE" && e.kind === "billing.quota_warning") && resolvedInbound.some((e) => e.action === "RESOLVE" && e.kind === "billing.quota_reached"));
  for (const state of ["OUTCOME_UNKNOWN","FAILED_RETRYABLE","FAILED_TERMINAL"]) {
    await admin.query("UPDATE delivery_outbox SET state=$1 WHERE id=$2", [state,failedDeliveryId]);
    assert.equal((await admin.query("UPDATE delivery_outbox SET state='QUEUED' WHERE id=$1", [failedDeliveryId])).rowCount, 1);
    assert.equal((await usage(tenantA,"OUTBOUND_MESSAGES")).used, 0);
  }
  await admin.query(`INSERT INTO tenant_memberships(tenant_id,user_id,role,state)
    SELECT $1,id,'tenant_admin','ACTIVE' FROM unnest($2::uuid[]) id`, [tenantA,members]);
  await assignNow(tenantA, activePlan, (await overview(tenantA)).subscription.revision);
  assert.equal((await usage(tenantA,"TEAM_MEMBERS")).used, 4);
  assert.equal((await admin.query("UPDATE tenant_memberships SET role='agent',state='ACTIVE' WHERE tenant_id=$1 AND user_id=$2", [tenantA,members[0]])).rowCount, 1);
  const extend = () => admin.query("UPDATE tenant_invitations SET state='PENDING',expires_at=now()+interval '2 days' WHERE tenant_id=$1", [tenantA]);
  assert.equal((await extend()).rowCount, 1);
  await admin.query("UPDATE tenant_invitations SET expires_at=now() WHERE tenant_id=$1", [tenantA]);
  await assert.rejects(extend(), {code:"WX402", detail:"TEAM_MEMBERS"});
  const changeMember = state => admin.query("UPDATE tenant_memberships SET state=$1 WHERE tenant_id=$2 AND user_id=$3", [state,tenantA,members[0]]);
  assert.equal((await changeMember("SUSPENDED")).rowCount, 1);
  await assert.rejects(changeMember("ACTIVE"), {code:"WX402", detail:"TEAM_MEMBERS"});
  // A downgrade must honor a reserved seat, even when already over the new cap.
  await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenantObs]);
  await admin.query(`INSERT INTO tenant_memberships(tenant_id,user_id,role)
    VALUES ($1,$2,'tenant_owner'),($1,$3,'agent')`, [tenantObs,...members]);
  const token = createHash("sha256").update(tenantObs).digest("hex");
  await admin.query(`INSERT INTO tenant_invitations(tenant_id,email,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256)
    VALUES ($1,'reserved@example.invalid','agent',$2,now()+interval '1 day',$3,'reserved',$2)`, [tenantObs,token,members[0]]);
  await assignNow(tenantObs, activePlan, (await overview(tenantObs)).subscription.revision);
  assert.equal((await usage(tenantObs,"TEAM_MEMBERS")).used,3);
  const directJoin = () => admin.query("INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'agent')",[tenantObs,inviterId]);
  await assert.rejects(directJoin(), {code:"WX402", detail:"TEAM_MEMBERS"});
  const accepted = await app.query("SELECT membership_role FROM app.accept_tenant_invitation($1,$2,'reserved@example.invalid','Reserved')", [token,randomUUID()]);
  assert.deepEqual(accepted.rows, [{membership_role:"agent"}]);
  assert.equal((await usage(tenantObs,"TEAM_MEMBERS")).used,3);
  await assert.rejects(directJoin(), {code:"WX402", detail:"TEAM_MEMBERS"});
  await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenantA]);
  const noInbound = await makePlan("q-inbound", [{key:"INBOUND_MESSAGES", value:0, enforcement:"BLOCK"}]);
  await assignNow(tenantA, noInbound, (await overview(tenantA)).subscription.revision);
  await assert.rejects(receive("blocked"), {code:"WX402", detail:"INBOUND_MESSAGES"});
  await receive("still-self",true);
  await receive("still-api",false,true);
  assert.equal((await usage(tenantA,"INBOUND_MESSAGES")).used,0);
  assert.equal((await admin.query("SELECT 1 FROM event_inbox WHERE id=$1", [inboxId])).rowCount, 1);
  await activation.connect();
  try {
    // A first plan is invisible to a concurrent source INSERT until commit.
    const single = await makePlan("q-start", [{key:"OUTBOUND_MESSAGES", value:1, enforcement:"BLOCK"}]);
    await admin.query("DELETE FROM tenant_subscriptions WHERE tenant_id=$1", [tenantA]);
    await activation.query("BEGIN");
    await activation.query("SELECT app.start_subscription($1,$2,0)", [tenantA,single]);
    const arriving = send(admin, randomUUID(), "QUEUED", null).catch(error => error);
    await waitForWriter(activation);
    await activation.query("COMMIT");
    assert.equal((await arriving).rowCount, 1);
    assert.equal((await usage(tenantA,"OUTBOUND_MESSAGES")).used, 1);
    assert.deepEqual((await eventsFor(tenantA,"OUTBOUND_MESSAGES")).slice(-2).map(e=>[e.action,e.params.threshold]),
      [["RAISE",80],["RAISE",100]]);
    await assert.rejects(send(admin, randomUUID()), {code:"WX402", detail:"OUTBOUND_MESSAGES"});
  } finally {
    await activation.end();
  }
  const warnPlan=await makePlan("q-warn",["OUTBOUND_MESSAGES","MEDIA_BYTES"].map(key=>({key,value:1,enforcement:"WARN"})));
  await assignNow(tenantA,warnPlan,(await overview(tenantA)).subscription.revision);
  await send(admin,randomUUID());
  await send(admin,randomUUID());
  await media("c",1);
  await ingest(tenantA,"MEDIA_BYTES",1,"warn-over");
  await admin.query("UPDATE delivery_outbox SET state='FAILED_RETRYABLE' WHERE id=$1",[failedDeliveryId]);
  await admin.query("UPDATE delivery_outbox SET state='QUEUED' WHERE id=$1",[failedDeliveryId]);
  for (const dimension of ["OUTBOUND_MESSAGES","MEDIA_BYTES"]) {
    const reading=await usage(tenantA,dimension);
    assert.deepEqual([reading.used,reading.thresholdState],[2,"REACHED"]);
  }
  const foreignEvent=randomUUID();
  await admin.query(`INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,
    status,received_at,safe_error,quota_participant_id,quota_chat_id)
    VALUES($1,$2,$3,'META','target','message','{"synthetic":true}',repeat('3',64),'FAILED_RETRYABLE',
      now()-interval '11 years','PLAN_LIMIT_REACHED','target','synthetic@g.us')`,[foreignEvent,tenantA,connId]);
  await verifyDeferredPrivacy(adminUrl, admin, assignNow, noInbound, inviterId, makePlan, overview);
  await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenantA]);
  assert.deepEqual((await admin.query("SELECT status,payload FROM event_inbox WHERE id=$1",[foreignEvent])).rows,
    [{status:"FAILED_RETRYABLE",payload:{synthetic:true}}]);

  await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenantB]);
  for (const key of ["INBOUND_MESSAGES","MEDIA_BYTES"]) {
    await ingest(tenantB, key, key==="MEDIA_BYTES" ? 69 : 79, "jump-start");
    await ingest(tenantB, key, 21, "jump-end");
    await ingest(tenantB, key, 21, "jump-end");
    assert.deepEqual((await eventsFor(tenantB,key)).map(e => e.params.threshold), [80,100]);
    const audits = await admin.query(`SELECT action FROM audit_events WHERE tenant_id=$1 AND target_id=$2
      AND request_id='billing-quota' ORDER BY action`, [tenantB,key]);
    assert.deepEqual(audits.rows.map(row => row.action), ["billing.quota_reached","billing.quota_warning"]);
  }

  // 6. Zero limit (limit = 0) and redacted quota audit entries.
  await assignNow(tenantB, await makePlan("q-zero", [{ key: "NUMBERS", value: 0, enforcement: "BLOCK" }, { key: "INBOUND_MESSAGES", value: 0, enforcement: "WARN" }]), (await overview(tenantB)).subscription.revision);
  await assert.rejects(addNumber(tenantB), (e) => e.code === "WX402" && e.detail === "NUMBERS");
  await ingest(tenantB, "INBOUND_MESSAGES", 1, "b-zero-1");
  assert.deepEqual((await eventsFor(tenantB, "INBOUND_MESSAGES")).filter(e => e.action==="RAISE" && e.params.limit===0)
    .map(e => e.kind), ["billing.quota_reached"]);
  await admin.query("RESET app.tenant_id");
  const quotaAudits = (await admin.query("SELECT action FROM audit_events WHERE tenant_id=$1 AND request_id='billing-quota'", [tenantA])).rows.map((r) => r.action);
  for (const a of ["billing.quota_warning", "billing.quota_reached", "billing.quota_resolved"]) assert.ok(quotaAudits.includes(a), a);
}

async function verifyDeferredPrivacy(adminUrl, admin, assignNow, noInbound, owner, makePlan, overview) {
  const tenantId = randomUUID();
  await admin.query("INSERT INTO tenants(id,name,slug,state) VALUES($1,'Deferred',$2,'ACTIVE')", [tenantId,`deferred-${tenantId.slice(0,8)}`]);
  await admin.query("SELECT set_config('app.tenant_id',$1,false)",[tenantId]);
  const connectionId = randomUUID();
  await admin.query(`INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
    VALUES ($1,$2,'Synthetic group','WAHA','GOWS','WORKING','secret://synthetic-group')`,[connectionId,tenantId]);
  await assignNow(tenantId, noInbound, 0);
  const pool = new Pool({connectionString:adminUrl, options:"-c role=wasalx_connector_worker"});
  const inbound = new InboundRepository(pool);
  const privacy = new PrivacyRepository(pool);
  const lease = randomUUID();
  try {
    await admin.query("INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'tenant_owner')",[tenantId,owner]);
    await verifyDirectQuotaReplay({admin,tenantId,owner,inbound,privacy,makePlan,assignNow,overview,noInbound});
    await admin.query(`INSERT INTO privacy_legal_holds(tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
      VALUES($1,'PARTICIPANT','held',repeat('b',64),'Synthetic',$2)`,[tenantId,owner]);
    await admin.query(`INSERT INTO whatsapp_groups(tenant_id,connection_id,external_group_id,display_name)
      VALUES($1,$2,'synthetic@g.us','Synthetic')`,[tenantId,connectionId]);
    for (const name of ["target","expired","other","held","partial","partial-held","partial-delete","recent"]) {
      await admin.query(`INSERT INTO event_inbox(tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at)
        VALUES($1,$2,'WAHA',$3,'message','{"synthetic":true}',repeat('c',64),'ACCEPTED',
          CASE WHEN $3 IN ('expired','held','partial','partial-held') THEN now()-interval '11 years' ELSE now() END)`, [tenantId,connectionId,name]);
    }
    const events = await inbound.claim(tenantId, lease);
    assert.equal(events.length,8);
    const mediaEvents = events.filter(e=>["partial","partial-held","partial-delete","recent"].includes(e.providerEventId));
    await assignNow(tenantId,await makePlan("q-files",[{key:"MEDIA_BYTES",value:0,enforcement:"BLOCK"}]),
      (await overview(tenantId)).subscription.revision);
    const media = new MediaService({scan:async()=>({state:"CLEAN",engine:"synthetic"})},
      {put:async()=>assert.fail("blocked media reached storage")},inbound);
    const history = [];
    const processor = new InboundProcessor({
      messageIsWithinAdmissionWindow:async()=>true,
      normalize:async(...args)=>{const result=await inbound.normalize(...args);history.push(result);return result;},
      context:async()=>({mediaEnabled:true,maxIdentifiers:5,retentionDays:30,rules:[
        {id:"match",name:"Order",matcherType:"exact_length",digitLength:10,pattern:"",priority:1,enabled:true,version:1},
      ]}),
      renewWahaWorkerAssignment:async(_,context)=>context,
      storedQuotedCommand:async()=>null,quotedCommandCandidate:async()=>null,
      deferQuota:inbound.deferQuota.bind(inbound),
      fail:async()=>assert.fail("quota may not spend the failure allowance"),
      complete:async()=>assert.fail("matched input must wait for media"),
    },{}, {prepare:async input=>media.ingest({tenantId:input.tenantId,retentionDays:input.retentionDays,
      declaredMime:"image/png",filename:"proof.png",bytes:Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0])})},
    1,undefined,undefined,{now:()=>0});
    for (const event of mediaEvents) {
      const participant=event.providerEventId==="partial-delete"?"target":event.providerEventId==="partial-held"?"held":event.providerEventId;
      const payload={event:"message",id:event.providerEventId,payload:{id:event.id,chatId:"synthetic@g.us",participant,
        body:"Order 1234567890",source:"app",fromMe:false,timestamp:Math.floor(Date.parse(event.receivedAt)/1000),
        media:{mimetype:"image/png",filename:"proof.png",url:"https://media.invalid/proof.png"}}};
      await admin.query("UPDATE event_inbox SET payload=$2 WHERE id=$1",[event.id,payload]);
      event.payload=payload;
      assert.equal(await processor.process(event,lease),false);
      assert.deepEqual(history.splice(0),["skipped","new"]);
    }
    assert.equal((await admin.query("SELECT id FROM media_objects WHERE tenant_id=$1",[tenantId])).rowCount,0);
    assert.equal((await overview(tenantId)).usage.find(u=>u.key==="INBOUND_MESSAGES").used,mediaEvents.length);
    await assignNow(tenantId,noInbound,(await overview(tenantId)).subscription.revision);
    const run = async (jobType) => {
      const retention = jobType==="RETENTION_SWEEP";
      const job = {id:randomUUID(),tenantId,jobType,scopeType:retention?"TENANT":"PARTICIPANT",
        scopeValue:retention?tenantId:"target",disposition:retention?"RETENTION_DELETE":"DELETE_TICKETS",
        stage:"DISCOVER",fencingToken:1,unmatchedDiagnosticHours:24};
      const row = await admin.query(`INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,
        state,attempts,lease_id,lease_expires_at,fencing_token,unmatched_diagnostic_hours_snapshot)
        VALUES($1::uuid,$2,$3,$4,$5,$6,$1::text,'RUNNING',1,$7,now()+interval '5 minutes',1,$8) RETURNING created_at`,
        [job.id,tenantId,jobType,job.scopeType,job.scopeValue,job.disposition,lease,retention?24:null]);
      job.createdAt=row.rows[0].created_at.toISOString();
      if (!retention) {
        await assert.rejects(privacy.discover(job,lease), {code:"TENANT_WORK_IN_FLIGHT"});
        for (const event of events) {
          if (mediaEvents.includes(event)) continue;
          const message = {messageId:event.id,groupId:"synthetic@g.us",participantId:event.providerEventId,
            text:"body",fromApi:false,timestamp:event.receivedAt};
          await assert.rejects(inbound.normalize(event,message), {code:"WX402",detail:"INBOUND_MESSAGES"});
          await inbound.deferQuota(event,lease,event.receivedAt,message);
        }
      }
      assert.deepEqual(await inbound.claim(tenantId,randomUUID()), []);
      await privacy.discover(job,lease);
      assert.deepEqual(await inbound.claim(tenantId,randomUUID()), []);
      const summary = await privacy.finalize({...job,stage:"EXTERNAL"},lease);
      assert.equal(summary.deferredInboxEvents,1);
      assert.equal(summary.normalizedMessages,1);
    };
    await run("DELETE");
    await run("RETENTION_SWEEP");
    for (const event of events) {
      const row = (await admin.query("SELECT status,payload,quota_participant_id,attempts FROM event_inbox WHERE id=$1",[event.id])).rows[0];
      assert.deepEqual(row,["other","held","recent","partial-held"].includes(event.providerEventId)
        ? {status:"FAILED_RETRYABLE",payload:event.payload,quota_participant_id:event.providerEventId==="partial-held"?"held":event.providerEventId,attempts:0}
        : {status:"REDACTED",payload:{},quota_participant_id:null,attempts:0});
    }
    const retained = await admin.query("SELECT external_participant_id,message_text FROM normalized_messages WHERE tenant_id=$1 AND connection_id=$2 ORDER BY 1",[tenantId,connectionId]);
    assert.deepEqual(retained.rows,["held","recent"].map(external_participant_id=>({external_participant_id,message_text:"Order 1234567890"})));
    assert.deepEqual((await inbound.claim(tenantId,randomUUID())).map(e=>e.providerEventId).sort(),["held","other","partial-held","recent"]);
  } finally {
    await pool.end();
  }
}

async function verifyDirectQuotaReplay({admin,tenantId,owner,inbound,privacy,makePlan,assignNow,overview,noInbound}) {
  const connectionId = randomUUID(), family = randomUUID(), version = randomUUID(), assignmentId = randomUUID();
  await admin.query(`INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
    VALUES ($1,$2,'Synthetic direct','WAHA','GOWS','WORKING','secret://synthetic')`,[connectionId,tenantId]);
  await admin.query("INSERT INTO bot_flow_families(id,tenant_id,name,created_by) VALUES($1,$2,'Synthetic',$3)",[family,tenantId,owner]);
  const flow={schemaVersion:1,name:"Synthetic",start:"reply",maxSteps:4,nodes:[
    {id:"reply",type:"choice",prompt:"Continue?",options:[{id:"continue",label:"Continue",next:"done"}]},
    {id:"done",type:"end"}]};
  await admin.query(`INSERT INTO bot_flow_versions(id,tenant_id,family_id,version,state,definition,snapshot_sha256,created_by,activated_by,activated_at)
    VALUES ($1,$2,$3,1,'ACTIVE',$4,repeat('a',64),$5,$5,now())`,[version,tenantId,family,flow,owner]);
  await admin.query(`INSERT INTO bot_assignments(id,tenant_id,connection_id,flow_family_id,flow_version_id,zammad_group_id,state,created_by,updated_by)
    VALUES ($1,$2,$3,$4,$5,'5','ACTIVE',$6,$6)`,[assignmentId,tenantId,connectionId,family,version,owner]);
  const assign = async plan => assignNow(tenantId,plan,(await overview(tenantId)).subscription.revision);
  await assign(await makePlan("q-replies",[{key:"OUTBOUND_MESSAGES",value:0,enforcement:"BLOCK"}]));
  const ticket = "96511", lease = randomUUID(), subject = "12025550177@c.us";
  const sends = async () => (await admin.query("SELECT id FROM delivery_outbox WHERE tenant_id=$1 AND connection_id=$2",[tenantId,connectionId])).rowCount;
  for (const [chatId, ticketId] of [[subject,ticket],["12025550178@c.us","96512"]]) {
    const id = randomUUID();
    await admin.query(`INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status)
      VALUES ($1,$2,$3,'WAHA',$4,'message','{"synthetic":true}',repeat('d',64),'ACCEPTED')`,[id,tenantId,connectionId,chatId]);
    let created = 0;
    const process = event => inbound.processDirectMessage(event,{assignmentId,assignmentZammadGroup:"5",zammadGroup:"5"},
      {provider:"waha",messageId:id,chatId,senderId:chatId,input:{type:"text",text:"Synthetic"},timestamp:event.receivedAt,fromMe:false},
      {id:77,login:"synthetic"},{create:async()=>{created++;return {id:ticketId,number:ticketId,articleId:"7101"};},
        append:async()=>assert.fail("Replay must not append another article")});
    for (let attempt=0;attempt<2;attempt++) {
      const [event] = await inbound.claim(tenantId,lease);
      assert.equal(event.id,id);
      await assert.rejects(process(event),{code:"WX402",detail:"OUTBOUND_MESSAGES"});
      await inbound.deferQuota(event,lease,event.receivedAt,{participantId:chatId,groupId:chatId},77);
      assert.equal(created,1);
      assert.equal(await sends(),0);
    }
    const links=await admin.query("SELECT zammad_ticket_id,zammad_article_id FROM message_links WHERE tenant_id=$1 AND external_message_id=$2",[tenantId,id]);
    assert.deepEqual(links.rows,[{zammad_ticket_id:ticketId,zammad_article_id:"7101"}]);
    if (chatId===subject) {
      const job={id:randomUUID(),tenantId,jobType:"DELETE",scopeType:"PARTICIPANT",scopeValue:subject,
        disposition:"DELETE_TICKETS",stage:"DISCOVER",fencingToken:1};
      await admin.query(`INSERT INTO privacy_legal_holds(tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
        VALUES($1,'ZAMMAD_TICKET',$2,encode(digest($2,'sha256'),'hex'),'Synthetic',$3)`,[tenantId,ticket,owner]);
      const row=await admin.query(`INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,
        state,attempts,lease_id,lease_expires_at,fencing_token)
        VALUES($1::uuid,$2,'DELETE','PARTICIPANT',$3,'DELETE_TICKETS',$1::text,'RUNNING',1,$4,now()+interval '5 minutes',1) RETURNING created_at`,
        [job.id,tenantId,subject,lease]);
      job.createdAt=row.rows[0].created_at.toISOString();
      await assert.rejects(privacy.discover(job,lease),{name:"PrivacyLegalHoldError"});
      await admin.query("UPDATE privacy_legal_holds SET state='RELEASED',released_by=$3,released_at=now() WHERE tenant_id=$1 AND scope_value=$2",[tenantId,ticket,owner]);
      await privacy.discover(job,lease);
      job.stage="EXTERNAL";
      const targets=await privacy.targets(job);
      assert.deepEqual(targets.map(t=>[t.type,t.targetId]),[["ZAMMAD_TICKET",ticket]]);
      await assert.rejects(privacy.finalize(job,lease),/external cleanup is incomplete/u);
      await privacy.beginTargetExternal(job,lease,targets[0]);
      await privacy.markTargetExternal(job,lease,targets[0]);
      assert.equal((await privacy.finalize(job,lease)).normalizedMessages,1);
      assert.deepEqual(await inbound.claim(tenantId,lease),[]);
    } else {
      // Another input reaches the same ticket before capacity returns.
      await admin.query("UPDATE event_inbox SET available_at='infinity' WHERE id=$1",[id]);
      const nextId=randomUUID();
      await admin.query(`INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status)
        VALUES ($1,$2,$3,'WAHA',$1::uuid::text,'message','{}',repeat('e',64),'ACCEPTED')`,[nextId,tenantId,connectionId]);
      let appends=0;
      const append=(event,afterHours)=>inbound.processDirectMessage(event,{assignmentId,assignmentZammadGroup:"5",zammadGroup:"5"},
        {provider:"waha",messageId:nextId,chatId,senderId:chatId,input:{type:"text",text:"Next"},timestamp:event.receivedAt,fromMe:false},
        {id:77,login:"synthetic"},{create:async()=>assert.fail("Must reuse existing ticket"),
          append:async target=>{assert.equal(target,ticketId);appends++;return "7102";}},afterHours);
      const [later]=await inbound.claim(tenantId,lease);
      await assert.rejects(append(later),{code:"WX402"});
      await inbound.deferQuota(later,lease,later.receivedAt,{participantId:chatId,groupId:chatId},77);
      assert.equal((await admin.query("SELECT id FROM message_links WHERE tenant_id=$1 AND zammad_ticket_id=$2 AND zammad_article_id='7102'",[tenantId,ticketId])).rowCount,1);
      assert.equal((await overview(tenantId)).usage.find(u=>u.key==="INBOUND_MESSAGES").used,3);
      // One remaining unit cannot admit the after-hours reply and the bot prompt together.
      await assign(await makePlan("q-one-reply",[{key:"OUTBOUND_MESSAGES",value:1,enforcement:"BLOCK"}]));
      const [limited]=await inbound.claim(tenantId,lease);
      await assert.rejects(append(limited,{text:"Outside hours",periodMinutes:60}),{code:"WX402"});
      await inbound.deferQuota(limited,lease,limited.receivedAt,{participantId:chatId,groupId:chatId},77);
      assert.equal(await sends(),0);
      assert.equal((await overview(tenantId)).usage.find(u=>u.key==="OUTBOUND_MESSAGES").used,0);
      await assign(noInbound);
      const [retry]=await inbound.claim(tenantId,lease);
      assert.equal((await append(retry)).queued,true);
      assert.equal((await append(retry)).duplicate,true);
      await inbound.complete(retry,lease,"PROCESSED",false);
      await admin.query("UPDATE event_inbox SET available_at=now() WHERE id=$1",[id]);
      const [stale]=await inbound.claim(tenantId,lease);
      assert.equal((await process(stale)).duplicate,true);
      await inbound.complete(stale,lease,"DUPLICATE",false);
      const current=await admin.query("SELECT state,step_count FROM bot_conversations WHERE tenant_id=$1 AND zammad_ticket_id=$2",[tenantId,ticketId]);
      assert.deepEqual(current.rows,[{state:"BOT",step_count:1}]);
      const discarded=await admin.query("SELECT processing_status,provider_metadata ? 'quota_reply' AS pending FROM normalized_messages WHERE event_inbox_id=$1",[id]);
      assert.deepEqual(discarded.rows,[{processing_status:"COMPLETE",pending:false}]);
      assert.equal(appends,1);
      assert.equal(created,1);
      assert.equal(await sends(),1);
    }
  }
}
