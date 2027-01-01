import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { registerHttpObservability } from "../services/control-api/dist/http-observability.js";
import { RoutingConnectorsConfig } from "../services/control-api/dist/routing-connectors.config.js";
import { SecretProvisioningService } from "../services/control-api/dist/secret-provisioning.service.js";
import { TenantDrainService } from "../services/control-api/dist/tenant-drain.service.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";
import { WebhookSecretService } from "../services/control-api/dist/webhook-secret.service.js";

test("WAHA ingress and the HTTP fallback export one outcome per request", async (t) => {
  const require = createRequire(
    new URL("../packages/observability/package.json", import.meta.url),
  );
  const { metrics } = require("@opentelemetry/api");
  const {
    InMemoryMetricExporter,
    MeterProvider,
    PeriodicExportingMetricReader,
  } = require("@opentelemetry/sdk-metrics");
  const exporter = new InMemoryMetricExporter();
  const provider = new MeterProvider({
    readers: [new PeriodicExportingMetricReader({ exporter })],
  });
  assert.equal(metrics.setGlobalMeterProvider(provider), true);
  t.after(async () => {
    metrics.disable();
    await provider.shutdown();
  });

  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-10-16T10:00:00Z"),
  });
  const previous = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = '["12025550123"]';
  t.after(() => {
    if (previous === undefined)
      delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
    else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = previous;
  });
  const secret = "synthetic-webhook-fixture";
  let admissions = 0;
  const database = {
    resolveWahaWebhookRoute: async () => ({
      tenant_id: "tenant",
      connection_id: "connection",
      provider: "WAHA",
      hmac_secret_reference: "secret://fixture",
    }),
    acceptWebhookEvent: async () => ({
      id: "event",
      duplicate: ++admissions > 1,
    }),
  };
  const wakeInbound = t.mock.fn();
  const resolveHmac = t.mock.fn(async () => secret);
  class TestModule {}
  Module({
    controllers: [WebhookIngressController],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: WebhookSecretService, useValue: { resolveHmac } },
      { provide: TenantDrainService, useValue: { wakeInbound } },
      { provide: RoutingConnectorsConfig, useValue: {} },
      { provide: SecretProvisioningService, useValue: {} },
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, new FastifyAdapter(), {
    rawBody: true,
    logger: false,
    abortOnError: false,
  });
  t.after(() => app.close());
  registerHttpObservability(app);
  await app.init();

  const url = "/webhooks/waha/" + "a".repeat(48);
  const send = (fields = {}, headers = {}) => {
    const body = {
      timestamp: Date.now(),
      event: "session.status",
      session: "fixture",
      metadata: { connectionId: "connection" },
      ...fields,
    };
    const payload = JSON.stringify(body);
    return app.inject({
      method: "POST",
      url,
      payload,
      headers: {
        "content-type": "application/json",
        "x-webhook-timestamp": String(body.timestamp),
        "x-webhook-hmac-algorithm": "sha512",
        "x-webhook-hmac": createHmac("sha512", secret)
          .update(payload)
          .digest("hex"),
        ...headers,
      },
    });
  };
  assert.equal(
    (await app.inject({ method: "POST", url: "/webhooks/waha/short" }))
      .statusCode,
    404,
  );
  assert.equal(
    (await send({}, { "x-webhook-hmac-algorithm": "invalid" })).statusCode,
    401,
  );
  assert.equal(
    (await send({}, { "x-webhook-timestamp": "0" })).statusCode,
    401,
  );
  assert.equal(
    (await send({ timestamp: Date.now() - 301_000 })).statusCode,
    401,
  );
  assert.equal(
    (await send({}, { "x-webhook-hmac": "0".repeat(128) })).statusCode,
    401,
  );
  assert.equal((await send({ event: "invalid" })).statusCode, 400);
  assert.equal((await send({ metadata: {} })).statusCode, 400);
  assert.deepEqual((await send({ event: "message" })).json(), {
    accepted: false,
    dropped: true,
  });

  // Parsing errors and unavailable dependencies bypass the specific rejection path.
  const malformed = await app.inject({
    method: "POST",
    url,
    payload: "{",
    headers: { "content-type": "application/json" },
  });
  assert.equal(malformed.statusCode, 400);
  resolveHmac.mock.mockImplementationOnce(async () => {
    throw new Error("unavailable");
  });
  assert.equal((await send()).statusCode, 503);
  for (const duplicate of [false, true]) {
    const response = await send();
    assert.equal(response.statusCode, 202);
    assert.deepEqual(response.json(), {
      accepted: true,
      duplicate,
      event_id: "event",
    });
  }
  assert.equal(wakeInbound.mock.callCount(), 1);

  await provider.forceFlush();
  const exported = exporter
    .getMetrics()
    .flatMap(({ scopeMetrics }) =>
      scopeMetrics.flatMap(({ metrics }) => metrics),
    );
  const points = (name) =>
    exported
      .find(({ descriptor }) => descriptor.name === name)
      .dataPoints.map(({ attributes, value }) => ({ attributes, value }));
  const point = (reason) => ({
    attributes: { provider: "waha", reason },
    value: 1,
  });
  assert.deepEqual(points("wasalx_webhook_accepted_total"), [point("none")]);
  assert.deepEqual(points("wasalx_webhook_duplicates_total"), [point("none")]);
  assert.deepEqual(
    new Set(points("wasalx_webhook_rejected_total")),
    new Set(
      [
        "route",
        "algorithm",
        "timestamp",
        "stale",
        "signature",
        "event",
        "ownership",
        "test_recipient_scope",
        "4xx",
        "5xx",
      ].map(point),
    ),
  );
  assert.deepEqual(
    Object.fromEntries(
      points("wasalx_http_server_requests_total").map(
        ({ attributes, value }) => [attributes.status, value],
      ),
    ),
    { "2xx": 3, "4xx": 8, "5xx": 1 },
  );
});
