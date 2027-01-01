import assert from "node:assert/strict";
import test from "node:test";
import {
  isProductFeature,
  PRODUCT_FEATURES,
  productFeatureDefault,
  productFeatureEnabled,
} from "../packages/core/dist/product-features.js";
import {
  PLATFORM_SETTING_DEFAULTS,
  parsePlatformSetting,
} from "../packages/core/dist/platform-settings.js";
import {
  FeatureGuard,
  RequiresFeature,
} from "../services/control-api/dist/feature.guard.js";
import { FeaturesController } from "../services/control-api/dist/features.controller.js";
import { PlatformSettingsController } from "../services/control-api/dist/platform-settings.controller.js";
import { PlatformSettingsService } from "../services/control-api/dist/platform-settings.service.js";
import { WebhookSecretResolutionError } from "../services/control-api/dist/webhook-secret.service.js";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";

const tenantId = "10000000-0000-4000-8000-000000000001";
const request = {
  id: "request-1",
  platformOperator: { subject: "synthetic-operator" },
};
const app = {
  secretReference: "secret://meta/second/app-secret",
  verifyTokenReference: "secret://meta/second/verify-token",
  enabled: true,
  expectedVersion: 0,
};

function withEnvironment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}
function settings(
  repository = {},
  secrets = { resolveHmac: async () => ({}) },
) {
  return new PlatformSettingsController(
    new PlatformSettingsService(
      { isConfigured: () => true, ...repository },
      secrets,
    ),
  );
}
const code = (expected, status) => (error) =>
  error.getStatus() === status && error.getResponse().code === expected;

test("a feature keeps the state its server variable gave it until someone changes it", async () => {
  assert.equal(productFeatureDefault("meta.guided-signup", {}), false);
  assert.equal(
    productFeatureDefault("meta.guided-signup", {
      META_SIGNUP_ENABLED: "true",
    }),
    true,
  );
  assert.equal(
    productFeatureDefault("meta.coexistence", {
      META_COEXISTENCE_ENABLED: "true",
    }),
    true,
  );
  assert.equal(
    productFeatureDefault("routing.external-connectors", {
      CLIENT_ROUTING_EXTERNAL_CONNECTORS_ENABLED: "yes",
    }),
    false,
  );
  for (const key of [
    "routing.customer",
    "automation.plugin-actions",
    "reports",
  ])
    assert.equal(productFeatureDefault(key, {}), true);
  assert.equal(isProductFeature("unknown"), false);

  const calls = [];
  const client = {
    query: async (sql, values) => {
      calls.push(values);
      return { rows: [{ enabled: "true" }] };
    },
  };
  assert.equal(
    await productFeatureEnabled(client, "reports"),
    false,
    "only a real true turns a feature on",
  );
  assert.deepEqual(calls, [["reports", true]]);
});

test("platform setting schemas reject unknown fields and unsafe values", () => {
  assert.deepEqual(
    parsePlatformSetting("retention", PLATFORM_SETTING_DEFAULTS.retention),
    { value: PLATFORM_SETTING_DEFAULTS.retention },
  );
  for (const [key, value] of [
    ["retention", { ...PLATFORM_SETTING_DEFAULTS.retention, mediaDays: 0 }],
    ["retention", { ...PLATFORM_SETTING_DEFAULTS.retention, extra: 1 }],
    [
      "maintenance_mode",
      { ...PLATFORM_SETTING_DEFAULTS.maintenance_mode, messageAr: "\u0000" },
    ],
    [
      "provider_defaults",
      { ...PLATFORM_SETTING_DEFAULTS.provider_defaults, inbound: "OTHER" },
    ],
    ["unknown", {}],
  ])
    assert.ok(
      "problem" in parsePlatformSetting(key, value),
      `${key} should fail`,
    );
});

test("every feature has a name and an explanation in both languages", () => {
  for (const key of PRODUCT_FEATURES.keys())
    for (const messages of [englishMessages, arabicMessages])
      for (const text of [
        `billing.feature.${key}`,
        `platformSettings.feature.${key}.help`,
      ])
        assert.ok(messages[text], text);
});

test("a route refuses a workspace without its feature, and the portal can read what is on", async () => {
  const tenants = [],
    on = new Set(["routing.customer"]);
  const database = {
    withTenant: async (tenant, run) => {
      tenants.push(tenant);
      return run({
        query: async (sql, values) => {
          if (sql.includes("unnest")) {
            const [keys] = values;
            return { rows: keys.map((key) => ({ key, enabled: on.has(key) })) };
          }
          const [key] = values;
          return { rows: [{ enabled: on.has(key) }] };
        },
      });
    },
  };
  class Routes {
    open() {}
    on() {}
    off() {}
  }
  const mark = (key, name) =>
    RequiresFeature(key)(
      Routes.prototype,
      name,
      Object.getOwnPropertyDescriptor(Routes.prototype, name),
    );
  mark("routing.customer", "on");
  mark("reports", "off");
  const guard = new FeatureGuard(
    {
      getAllAndOverride: (key, targets) =>
        targets
          .map((target) => Reflect.getMetadata(key, target))
          .find((value) => value !== undefined),
    },
    database,
  );
  const context = (name) => ({
    getHandler: () => Routes.prototype[name],
    getClass: () => Routes,
    switchToHttp: () => ({ getRequest: () => ({ principal: { tenantId } }) }),
  });
  assert.equal(await guard.canActivate(context("open")), true);
  assert.deepEqual(tenants, [], "an unmarked route reads nothing");
  assert.equal(await guard.canActivate(context("on")), true);
  await assert.rejects(
    guard.canActivate(context("off")),
    (error) =>
      code("FEATURE_DISABLED", 403)(error) &&
      error.getResponse().feature === "reports",
  );
  const { features } = await new FeaturesController(database).list({
    principal: { tenantId },
  });
  assert.deepEqual(Object.keys(features), PRODUCT_FEATURES.keys());
  assert.deepEqual(
    Object.keys(features).filter((key) => features[key]),
    ["routing.customer"],
  );
  assert.deepEqual(new Set(tenants), new Set([tenantId]));
});

test("operator settings refuse unknown features and malformed changes before the database", async () => {
  const api = settings();
  assert.throws(
    () =>
      api.setMode(request, "unknown", { mode: "NOBODY", expectedVersion: 0 }),
    (error) => error.getStatus() === 404,
  );
  for (const body of [
    null,
    {},
    { mode: "MAYBE", expectedVersion: 0 },
    { mode: "NOBODY", expectedVersion: -1 },
    { mode: "NOBODY", expectedVersion: 0, extra: true },
  ])
    assert.throws(
      () => api.setMode(request, "reports", body),
      (error) => error.getStatus() === 400,
    );
  assert.throws(
    () => api.setWorkspace(request, "reports", tenantId, { enabled: "true" }),
    (error) => error.getStatus() === 400,
  );
  assert.throws(
    () => api.setWorkspace(request, "reports", "other", { enabled: true }),
    (error) => error.getStatus() === 400,
  );
  for (const change of [
    { secretReference: "plain-secret" },
    { secretReference: `secret://tenants/${tenantId}/webhook` },
    { secretReference: `secret://${tenantId}/webhook` },
    { verifyTokenReference: app.secretReference },
    { enabled: "true" },
  ])
    assert.throws(
      () => api.saveMetaApp(request, "2000000002", { ...app, ...change }),
      (error) => error.getStatus() === 400,
    );
});

test("operator platform registry validates before it reaches the repository", () => {
  const calls = [];
  const api = settings({
    setPlatformSetting: async (...args) => calls.push(args),
  });
  assert.throws(
    () =>
      api.setPlatformSetting(request, "retention", {
        value: { mediaDays: 0 },
        expectedVersion: 1,
      }),
    (error) => error.getStatus() === 400,
  );
  return api
    .setPlatformSetting(request, "retention", {
      value: PLATFORM_SETTING_DEFAULTS.retention,
      expectedVersion: 1,
    })
    .then(() => assert.equal(calls.length, 1));
});

test("a stale change, a missing workspace and an outage are told apart", async () => {
  const failing = (failure) =>
    settings({
      setFeatureMode: async () => {
        throw Object.assign(new Error("private detail"), { code: failure });
      },
    }).setMode(request, "reports", { mode: "NOBODY", expectedVersion: 0 });
  await assert.rejects(failing("40001"), code("PLATFORM_SETTING_CHANGED", 409));
  await assert.rejects(failing("P0002"), (error) => error.getStatus() === 404);
  await assert.rejects(
    failing("08006"),
    (error) =>
      error.getStatus() === 503 &&
      !JSON.stringify(error.getResponse()).includes("private detail"),
  );
});

test("a Meta app is stored only when it can check webhooks, and never replaces the main app", async (t) => {
  withEnvironment(t, {
    META_APP_ID: "1000000001",
    META_APP_SECRET_REFERENCE: "secret://meta/main/app-secret",
    META_WEBHOOK_APPS_FILE: undefined,
  });
  const saved = [];
  const repository = {
    saveMetaWebhookApp: async (input) => {
      saved.push(input);
      return input;
    },
    metaWebhookApps: async () => ({ items: [] }),
  };
  const save = (id, change = {}, secrets) =>
    settings(repository, secrets).saveMetaApp(request, id, {
      ...app,
      ...change,
    });
  await assert.rejects(save("1000000001"), code("META_APP_IS_MAIN", 400));
  await assert.rejects(
    save("2000000002", { secretReference: "secret://meta/main/app-secret" }),
    code("META_APP_REFERENCE_IN_USE", 409),
  );
  const missing = {
    resolveHmac: async () => {
      throw Object.assign(
        Object.create(WebhookSecretResolutionError.prototype),
        { retryable: false },
      );
    },
  };
  await assert.rejects(
    save("2000000002", {}, missing),
    code("META_APP_SECRET_MISSING", 400),
  );
  await assert.rejects(
    save(
      "2000000002",
      {},
      {
        resolveHmac: async () => {
          throw new Error("offline");
        },
      },
    ),
    (error) => error.getStatus() === 503,
  );
  assert.deepEqual(saved, []);
  await save("2000000002", { enabled: false }, missing);
  await save("2000000002");
  assert.deepEqual(
    saved.map(({ appId, enabled }) => [appId, enabled]),
    [
      ["2000000002", false],
      ["2000000002", true],
    ],
  );
  assert.deepEqual(await settings(repository).metaApps(), {
    mainAppId: "1000000001",
    items: [],
  });
});
