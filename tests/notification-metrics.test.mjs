import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { parse } from "yaml";
import { OperationalMetricsSampler } from "../services/connector-worker/dist/services/connector-worker/src/operational-metrics.js";
import { NotificationMailerProcessor } from "../services/invitation-mailer/dist/notification-processor.js";
import { InvitationDeliveryError } from "../services/invitation-mailer/dist/provider.js";

test("notification alert fixtures use the mailer and independent queue sampler's OTel series", async (t) => {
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
  const job = {
    id: "33333333-3333-4333-8333-333333333333",
    tenant_id: "11111111-1111-4111-8111-111111111111",
    recipient_email: "staff@example.invalid",
    workspace_name: "Synthetic",
    kind: "connection.attention",
    params: { name: "Line" },
    occurrences: 1,
    attempts: 1,
  };
  const mailer = new NotificationMailerProcessor(
    {
      workerId: "worker",
      batchSize: 4,
      maxAttempts: 2,
      portalOrigin: "https://portal.invalid",
      sender: "alerts@example.invalid",
    },
    {
      claimNotifications: async () => [
        job,
        { ...job, attempts: 2 },
        { ...job, id: "sent" },
        { ...job, id: "stale" },
      ],
      failNotification: async () => true,
      completeNotification: async ({ id }) => id === "sent",
    },
    {
      async sendNotification({ deliveryId }) {
        if (deliveryId === job.id)
          throw new InvitationDeliveryError(
            "EMAIL_PROVIDER_UNAVAILABLE",
            true,
            "Unavailable",
          );
        return { messageId: "receipt" };
      },
    },
  );
  assert.deepEqual(await mailer.drainOnce(), {
    claimed: 4,
    sent: 1,
    retrying: 1,
    terminal: 1,
    stale: 1,
  });

  assert.equal((await mailer.drainOnce(AbortSignal.abort())).retrying, 4);

  const sampler = new OperationalMetricsSampler(
    {
      query: async () => ({
        rows: [
          {
            metric: "queue_age_seconds",
            dimension: "notification_email",
            value: "301",
          },
          {
            metric: "queue_depth",
            dimension: "notification_email",
            value: "2",
          },
        ],
      }),
    },
    { status: "ready" },
  );
  await sampler.tick();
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
  const queue = { queue: "notification_email" };
  assert.deepEqual(points("wasalx_work_queue_age_seconds"), [
    { attributes: queue, value: 301 },
  ]);
  assert.deepEqual(points("wasalx_queue_depth"), [
    { attributes: queue, value: 2 },
  ]);
  const emailPoint = (outcome, reason, value = 1) => ({
    attributes: { component: "notification_mailer", outcome, reason },
    value,
  });
  assert.deepEqual(
    new Set(points("wasalx_notification_email_total")),
    new Set([
      emailPoint("sent", "none"),
      emailPoint("stale", "none"),
      emailPoint("retrying", "email_provider_unavailable"),
      emailPoint("terminal", "email_provider_unavailable"),
      emailPoint("retrying", "email_delivery_deferred", 4),
    ]),
  );

  const collector = parse(
    await readFile(
      new URL("../infra/docker/full/otel/collector.yaml", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(
    collector.exporters.prometheus.translation_strategy,
    "UnderscoreEscapingWithoutSuffixes",
  );
  const fixture = parse(
    await readFile(
      new URL("./fixtures/production-backup-alerts.yaml", import.meta.url),
      "utf8",
    ),
  );
  const series = new Set(
    fixture.tests.flatMap(({ input_series }) =>
      input_series?.map(({ series }) => series),
    ),
  );
  for (const name of [
    "wasalx_notification_email_total",
    "wasalx_work_queue_age_seconds",
  ]) {
    for (const { attributes } of points(name)) {
      const labels = Object.entries(attributes)
        .sort()
        .map(([key, value]) => `${key}="${value}"`)
        .join(",");
      const selector = `${name}{${labels}}`;
      assert.ok(series.has(selector), `Missing promtool input for ${selector}`);
    }
  }
});
