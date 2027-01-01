import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { productFeatureEnabled } from "../packages/core/dist/product-features.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { FeaturesController } from "../services/control-api/dist/features.controller.js";
import { requireFeature } from "../services/control-api/dist/feature.guard.js";
import { PlatformOperationsRepository } from "../services/control-api/dist/platform-operations.repository.js";

/** Runs the stored flags and Meta app list through the roles the services use. */
export async function verifyPlatformSettings(adminUrl, appUrl, operationsUrl) {
  const saved = {
    DATABASE_URL: process.env.DATABASE_URL,
    PLATFORM_OPERATIONS_DATABASE_URL:
      process.env.PLATFORM_OPERATIONS_DATABASE_URL,
  };
  process.env.DATABASE_URL = appUrl;
  process.env.PLATFORM_OPERATIONS_DATABASE_URL = operationsUrl;
  const admin = new Client({ connectionString: adminUrl });
  const database = new DatabaseService();
  const operations = new PlatformOperationsRepository();
  const operator = { subject: `fixture-settings-${randomUUID()}` };
  const [first, second] = [randomUUID(), randomUUID()];
  const names = [`First ${first}`, `Second of ${first}`];
  const key = "routing.external-connectors";
  const enabled = (tenantId, fallback) =>
    database.withTenant(tenantId, (client) =>
      productFeatureEnabled(client, key, fallback),
    );
  const setMode = (mode, version) =>
    operations.setFeatureMode(key, mode, version, operator, "fixture-request");
  const tenantVersions = new Map();
  const setTenant = async (tenantId, value) => {
    const expectedVersion = tenantVersions.get(tenantId) ?? 0;
    const result = await operations.setTenantFeature(
      key,
      tenantId,
      value,
      expectedVersion,
      operator,
      "fixture-request",
    );
    tenantVersions.set(tenantId, result.version);
    return result;
  };
  await admin.connect();
  try {
    await admin.query(
      `INSERT INTO tenants(id,name,slug,state) VALUES($1::uuid,$3,'settings-first-'||left($1::uuid::text,8),'ACTIVE'),($2::uuid,$4,'settings-second-'||left($2::uuid::text,8),'ACTIVE')`,
      [first, second, ...names],
    );

    // Nothing stored: the caller's default decides, so an upgrade changes nothing.
    assert.equal(await enabled(first, true), true);
    assert.equal(await enabled(first, false), false);
    await assert.rejects(
      admin.query("SELECT app.feature_enabled($1,true)", [key]),
      /tenant context is required/u,
    );

    // One workspace's own setting reaches only that workspace.
    await setTenant(first, true);
    assert.equal(await enabled(first, false), true);
    assert.equal(await enabled(second, false), false);
    const features = new FeaturesController(database);
    const firstList = await features.list({ principal: { tenantId: first } });
    const secondList = await features.list({ principal: { tenantId: second } });
    assert.equal(firstList.features[key], true);
    assert.equal(secondList.features[key], false);
    await database.withTenant(first, (client) => requireFeature(client, key));
    await assert.rejects(
      database.withTenant(second, (client) => requireFeature(client, key)),
      (error) =>
        error?.response?.code === "FEATURE_DISABLED" &&
        error.response.feature === key,
    );
    await setTenant(first, false);
    assert.equal(await enabled(first, true), false);

    assert.equal((await setMode("EVERYONE", 0)).version, 1);
    assert.equal(await enabled(first, true), false);
    assert.equal(await enabled(second, false), true);
    assert.equal((await setMode("SELECTED", 1)).version, 2);
    assert.equal(await enabled(second, true), false);
    await setTenant(second, true);
    assert.equal(await enabled(second, false), true);
    assert.equal((await setMode("NOBODY", 2)).version, 3);
    assert.equal(
      await enabled(second, true),
      false,
      "Off for everyone wins over a workspace setting",
    );

    // A repeated request returns the saved result; a stale one conflicts.
    assert.equal((await setMode("NOBODY", 2)).version, 3);
    await assert.rejects(setMode("EVERYONE", 1), { code: "40001" });
    await assert.rejects(setMode("EVERYONE", 0), { code: "40001" });
    const raced = await Promise.allSettled([
      setMode("EVERYONE", 3),
      setMode("SELECTED", 3),
    ]);
    assert.deepEqual(raced.map(({ status }) => status).sort(), [
      "fulfilled",
      "rejected",
    ]);
    await assert.rejects(setTenant(randomUUID(), true), { code: "P0002" });

    await setTenant(second, null);
    await setTenant(second, null);
    const list = await operations.featureWorkspaces(
      key,
      { query: null, cursor: null, limit: 1 },
      operator,
      "fixture-request",
    );
    assert.deepEqual(list.items, [
      { tenantId: first, name: names[0], override: false, version: 2 },
    ]);
    assert.equal(list.nextCursor, null);
    const found = await operations.featureWorkspaces(
      key,
      { query: first, cursor: null, limit: 1 },
      operator,
      "fixture-request",
    );
    assert.equal(found.nextCursor, [first, second].sort()[0]);
    const next = await operations.featureWorkspaces(
      key,
      { query: first, cursor: found.nextCursor, limit: 1 },
      operator,
      "fixture-request",
    );
    assert.deepEqual(
      [found.items[0].tenantId, next.items[0].tenantId],
      [first, second].sort(),
    );
    assert.equal(next.nextCursor, null);

    // Clearing keeps the version needed for the next edit, scoped to this feature.
    const bySlug = (feature) =>
      operations.featureWorkspaces(
        feature,
        {
          query: `SETTINGS-SECOND-${second.slice(0, 8)}`,
          cursor: null,
          limit: 1,
        },
        operator,
        "fixture-request",
      );
    const cleared = {
      tenantId: second,
      name: names[1],
      override: null,
      version: 2,
    };
    assert.deepEqual(await bySlug(key), { items: [cleared], nextCursor: null });
    assert.deepEqual(await bySlug("reports"), {
      items: [{ ...cleared, version: 0 }],
      nextCursor: null,
    });
    await assert.rejects(
      database.rows(
        first,
        "SELECT app.operator_list_feature_workspaces('reports','settings',NULL,1,'fixture','fixture-request')",
      ),
      { code: "42501" },
    );

    const history = [];
    let cursor = null;
    do {
      const page = await operations.featureHistory(key, { cursor, limit: 3 });
      history.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    const own = history.filter((row) => row.operator === operator.subject);
    assert.equal(
      own.length,
      8,
      "Four modes and four workspace changes, without repeats",
    );
    assert.equal(new Set(own.map((row) => row.id)).size, 8);
    assert.deepEqual(own.at(-1), {
      ...own.at(-1),
      action: "platform.feature_access_changed",
      workspace: names[0],
      previous: null,
      value: true,
    });
    const visible = await database.rows(
      second,
      "SELECT actor_type,previous_value,new_value FROM audit_events WHERE target_type='feature' ORDER BY created_at,id",
    );
    assert.deepEqual(visible, [
      {
        actor_type: "PLATFORM_OPERATOR",
        previous_value: { enabled: null, version: 0 },
        new_value: { enabled: true, version: 1 },
      },
      {
        actor_type: "PLATFORM_OPERATOR",
        previous_value: { enabled: true, version: 1 },
        new_value: { enabled: null, version: 2 },
      },
    ]);

    // The service roles reach the tables only through these functions.
    for (const sql of [
      "SELECT * FROM platform_feature_rollouts",
      "SELECT * FROM tenant_feature_overrides",
      "SELECT * FROM platform_meta_webhook_apps",
      "SELECT app.operator_list_feature_rollouts()",
      "SELECT app.operator_list_meta_webhook_apps()",
    ])
      await assert.rejects(database.rows(first, sql), { code: "42501" }, sql);

    const app = {
      appId: String(Date.now()),
      secretReference: `secret://fixture/${first}/hmac`,
      verifyTokenReference: `secret://fixture/${first}/verify`,
      enabled: true,
      expectedVersion: 0,
    };
    const saveApp = (input) =>
      operations.saveMetaWebhookApp(input, operator, "fixture-request");
    assert.equal(await database.resolveMetaWebhookApp(app.appId), null);
    assert.equal((await saveApp(app)).version, 1);
    assert.equal((await saveApp(app)).version, 1);
    assert.deepEqual(await database.resolveMetaWebhookApp(app.appId), {
      appId: app.appId,
      secretReference: app.secretReference,
      verifyTokenReference: app.verifyTokenReference,
      enabled: true,
    });
    await assert.rejects(
      saveApp({
        ...app,
        appId: `${app.appId}1`,
        secretReference: app.verifyTokenReference,
        verifyTokenReference: `${app.verifyTokenReference}-2`,
      }),
      { code: "23505" },
    );
    await assert.rejects(saveApp({ ...app, enabled: false }), {
      code: "40001",
    });
    await saveApp({ ...app, enabled: false, expectedVersion: 1 });
    assert.equal(
      (await database.resolveMetaWebhookApp(app.appId)).enabled,
      false,
    );
    const audited = await admin.query(
      "SELECT action,safe_metadata::text AS metadata FROM platform_operations_audit_events WHERE target_type='meta_app' AND target_id=$1 ORDER BY created_at",
      [app.appId],
    );
    assert.deepEqual(
      audited.rows.map((row) => row.action),
      ["platform.meta_app_added", "platform.meta_app_changed"],
    );
    assert.equal(
      audited.rows.some((row) => row.metadata.includes("secret://")),
      false,
    );
    const registry = await operations.platformSettings();
    for (const item of registry.items) {
      assert.deepEqual(Object.keys(item).sort(), [
        "key",
        "updatedAt",
        "value",
        "version",
      ]);
    }
    assert.deepEqual(
      registry.items.map((row) => row.key),
      [
        "guardrails",
        "maintenance_mode",
        "notification_defaults",
        "provider_defaults",
        "retention",
      ],
    );
    const retention = registry.items.find((row) => row.key === "retention");
    assert.equal(retention.version, 1);
    const savedRetention = await operations.setPlatformSetting(
      "retention",
      { resolvedCaseDays: 120, mediaDays: 30, groupHistoryDays: 90 },
      retention.version,
      operator,
      "fixture-request",
    );
    assert.equal(savedRetention.version, 2);
    assert.deepEqual(Object.keys(savedRetention).sort(), [
      "key",
      "updatedAt",
      "value",
      "version",
    ]);
    await assert.rejects(
      operations.setPlatformSetting(
        "retention",
        { resolvedCaseDays: 150, mediaDays: 30, groupHistoryDays: 90 },
        1,
        operator,
        "fixture-request",
      ),
      { code: "40001" },
    );
    await assert.rejects(
      admin.query(
        "DELETE FROM platform_setting_versions WHERE setting_key='retention' AND version=1",
      ),
      { code: "55000" },
    );
    await admin.query(
      `INSERT INTO tenant_platform_setting_states(tenant_id,setting_key,applied_version,draft_version)
       VALUES($1,'retention',1,1)`,
      [first],
    );
    await operations.setPlatformSetting(
      "retention",
      { resolvedCaseDays: 150, mediaDays: 30, groupHistoryDays: 90 },
      2,
      operator,
      "fixture-request",
    );
    const upgradeEvents = await admin.query(
      `SELECT tenant_id,action,kind,dedupe_key FROM notification_events
        WHERE kind='workspace.upgrade_required' ORDER BY tenant_id,action`,
    );
    assert.deepEqual(upgradeEvents.rows, [
      {
        tenant_id: first,
        action: "RAISE",
        kind: "workspace.upgrade_required",
        dedupe_key: "platform-setting:retention",
      },
    ]);
    // Applying the draft clears it so the next version can upgrade automatically.
    await admin.query(
      `UPDATE tenant_platform_setting_states SET applied_version=3,draft_version=NULL
        WHERE tenant_id=$1 AND setting_key='retention'`,
      [first],
    );
    await operations.setPlatformSetting(
      "retention",
      { resolvedCaseDays: 180, mediaDays: 30, groupHistoryDays: 90 },
      3,
      operator,
      "fixture-request",
    );
    const upgraded = await database.rows(
      first,
      "SELECT applied_version,draft_version FROM tenant_platform_setting_states WHERE setting_key='retention'",
    );
    assert.deepEqual(upgraded, [{ applied_version: "4", draft_version: null }]);
    const resolved = await admin.query(
      `SELECT action FROM notification_events WHERE tenant_id=$1
        AND kind='workspace.upgrade_required' ORDER BY id`,
      [first],
    );
    assert.deepEqual(
      resolved.rows.map((row) => row.action),
      ["RAISE", "RESOLVE"],
    );
    return { features: "isolated", history: own.length, metaApps: "stored" };
  } finally {
    await admin.query(
      "DELETE FROM platform_feature_rollouts WHERE feature_key=$1",
      [key],
    );
    await admin.query(
      "DELETE FROM platform_meta_webhook_apps WHERE secret_reference LIKE $1",
      [`secret://fixture/${first}/%`],
    );
    await admin.query(
      "DELETE FROM tenant_feature_overrides WHERE tenant_id=ANY($1::uuid[])",
      [[first, second]],
    );
    await admin.query(
      "DELETE FROM tenant_platform_setting_states WHERE tenant_id=ANY($1::uuid[])",
      [[first, second]],
    );
    await admin.end();
    await database.onModuleDestroy();
    await operations.onModuleDestroy();
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}
