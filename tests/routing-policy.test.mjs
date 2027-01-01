import assert from "node:assert/strict";
import test from "node:test";
import { BotFlowsService } from "../services/control-api/dist/bot-flows.service.js";
import { PolicyResolverService } from "../services/control-api/dist/policy-resolver.service.js";
import { RoutingConnectorsConfig } from "../services/control-api/dist/routing-connectors.config.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const userId = "10100000-0000-4000-8000-000000000001";
const principal = {
  tenantId,
  userId,
  subject: "fixture",
  role: "tenant_owner",
};
const untrusted = { teamId: userId, mailboxId: userId, planId: userId };

function fixture({
  enabled = true,
  value = {},
  member = true,
  sources = [],
} = {}) {
  const policies = [];
  const features = [];
  const database = {
    withTenant: async (tenant, operation) =>
      operation({
        query: async (sql, params) => {
          assert.equal(tenant, tenantId);
          assert.match(sql, /app\.feature_enabled/u);
          features.push(params[0]);
          return { rows: [{ enabled }] };
        },
      }),
    rows: async (tenant, sql, params) => {
      assert.equal(tenant, tenantId);
      if (sql.includes("FROM client_routing_source_state")) return sources;
      assert.match(sql, /app\.resolve_policy_configuration/u);
      policies.push(params);
      return member ? [{ value }] : [];
    },
    resolveClientRoutingWebhookRoute: async () => ({ tenant_id: tenantId }),
  };
  const config = new RoutingConnectorsConfig(
    database,
    new PolicyResolverService(database),
  );
  const service = new BotFlowsService(
    database,
    null,
    null,
    {
      routingRouteToken: () => assert.fail("route token must remain hidden"),
    },
    config,
  );
  return { database, config, service, policies, features };
}

test("routing capabilities resolve the authenticated member once and ignore supplied scopes", async () => {
  const { service, policies, features } = fixture();
  const result = await service.routingCapabilities({
    ...principal,
    ...untrusted,
  });
  assert.equal(result.externalConnectorsEnabled, true);
  assert.deepEqual(policies, [
    ["routing.policy", tenantId, userId, principal.subject],
  ]);
  assert.deepEqual(features, ["routing.external-connectors"]);
});

test("a positive policy cannot enable a disabled deployment", async () => {
  const { service, policies } = fixture({
    enabled: false,
    value: { externalConnectorsEnabled: true },
  });
  assert.deepEqual(await service.routingCapabilities(principal), {
    externalConnectorsEnabled: false,
    notionOAuthEnabled: false,
  });
  assert.deepEqual(policies, []);
});

test("an unverified member cannot fall back to an enabled tenant", async () => {
  const { service } = fixture({ member: false });
  await assert.rejects(
    service.routingCapabilities(principal),
    (error) => error.getStatus() === 403,
  );
});

test("routing restrictions apply before sync and credential operations and once per source list", async () => {
  const sources = ["one", "two"].map((source_id) => ({
    source_id,
    sync_mode: "WEBHOOK",
    snapshot_revision: "1",
  }));
  const { service, policies } = fixture({
    sources,
    value: { externalConnectorsEnabled: false },
  });
  const rows = await service.listRoutingSources(principal);
  assert.deepEqual(
    rows.map((row) => row.webhook_path),
    [null, null],
  );
  assert.equal(policies.length, 1);
  for (const attempt of [
    () =>
      service.syncRoutingSource(principal, "one", "key", "request", untrusted),
    () =>
      service.storeRoutingCredential(principal, "key", "request", untrusted),
    () =>
      service.testRoutingCredential(
        principal,
        userId,
        "key",
        "request",
        untrusted,
      ),
    () =>
      service.qualifyRoutingSource(
        principal,
        userId,
        "one",
        "key",
        "request",
        untrusted,
      ),
  ])
    await assert.rejects(attempt, /not enabled in this deployment/u);
  assert.deepEqual(
    policies,
    Array(5).fill(["routing.policy", tenantId, userId, principal.subject]),
  );
});

test("webhook policy uses only the stored route tenant even with forged scope IDs", async () => {
  const { database, config, policies } = fixture({
    value: { externalConnectorsEnabled: false },
  });
  const ingress = new WebhookIngressController(
    database,
    {
      resolveHmac: () =>
        assert.fail("disabled route must not resolve a secret"),
    },
    null,
    config,
  );
  const body = { ...untrusted, userId, tenantId: userId };
  await assert.rejects(
    ingress.routing(
      "a".repeat(43),
      {
        headers: { "content-type": "application/json" },
        rawBody: Buffer.from(JSON.stringify(body)),
      },
      body,
    ),
    (error) => error.getStatus() === 404,
  );
  assert.deepEqual(policies, [
    ["routing.policy", null, tenantId, null, null, null],
  ]);
});

test("invalid connector policy values fail closed", async () => {
  for (const externalConnectorsEnabled of ["true", 1, null]) {
    const { service } = fixture({ value: { externalConnectorsEnabled } });
    assert.equal(
      (await service.routingCapabilities(principal)).externalConnectorsEnabled,
      false,
    );
  }
});

test("Notion capabilities share the member decision and OAuth rechecks it before starting or completing", async () => {
  const env = {
    NOTION_OAUTH_CLIENT_ID: "fixture",
    NOTION_OAUTH_CLIENT_SECRET_REFERENCE: "secret://fixture/notion",
    PUBLIC_PORTAL_BASE_URL: "https://portal.example.invalid",
  };
  const saved = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  try {
    Object.assign(process.env, env);
    const { service, policies } = fixture();
    assert.deepEqual(await service.routingCapabilities(principal), {
      externalConnectorsEnabled: true,
      notionOAuthEnabled: true,
    });
    assert.equal(policies.length, 1);
    const denied = fixture({ value: { externalConnectorsEnabled: false } });
    await assert.rejects(
      denied.service.startNotionRoutingOAuth(principal, "request", untrusted),
      /not configured/u,
    );
    await assert.rejects(
      denied.service.completeNotionRoutingOAuth(
        principal,
        "request",
        untrusted,
      ),
      /not configured/u,
    );
    assert.deepEqual(
      denied.policies,
      Array(2).fill(["routing.policy", tenantId, userId, principal.subject]),
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
