import { createServer } from "node:http";
import {
  recordMetric,
  recordStructuredLog,
  safeErrorCode,
  safeRequestId,
  traceCarrierHeadersFrom,
} from "@wasalx/observability";
import { loadInvitationMailerConfig } from "./config.js";
import {
  HttpsTransactionalEmailProvider,
  SmtpTransactionalEmailProvider,
  invitationDeliverySecretsReady,
} from "./provider.js";
import { shutdownMailer, startPollLoop } from "./lifecycle.js";
import { InvitationMailerProcessor } from "./processor.js";
import { NotificationMailerProcessor } from "./notification-processor.js";
import { PostgresInvitationMailerStore } from "./repository.js";
import { SidecarMailerSecretResolver } from "./secrets.js";

const config = loadInvitationMailerConfig();
const store = new PostgresInvitationMailerStore(
  config.databaseUrl,
  config.tenantId,
);
const secrets = new SidecarMailerSecretResolver(
  config.secretSidecarUrl,
  config.secretSidecarToken,
  { cacheTtlMs: config.secretCacheTtlMs },
);
const smtp = ["smtp:", "smtps:"].includes(config.providerUrl.protocol);
const provider = smtp
  ? new SmtpTransactionalEmailProvider(
      config.providerUrl,
      config.providerSecretReference,
      secrets,
      config.sender,
      {
        caFile: config.providerCaFile,
        pool: {
          maxConnections: config.smtpMaxConnections,
          maxMessages: config.smtpMaxMessages,
        },
      },
    )
  : new HttpsTransactionalEmailProvider(
      config.providerUrl,
      config.providerSecretReference,
      secrets,
    );
const processor = new InvitationMailerProcessor(
  config,
  store,
  secrets,
  provider,
);
// An HTTPS provider renders its own templates, so alerts wait until it has one for them.
const notifications =
  smtp || config.notificationTemplateId
    ? new NotificationMailerProcessor(config, store, provider)
    : undefined;

const stopping = new AbortController();
let lastSuccessfulPollAt = 0;

const server = createServer(async (request, response) => {
  const telemetry = traceCarrierHeadersFrom({
    traceparent: header(request.headers.traceparent),
    tracestate: header(request.headers.tracestate),
    requestId: header(request.headers["x-request-id"]),
  }, safeRequestId(header(request.headers["x-request-id"])),);
  setHeaders(response);
  for (const [name, value] of Object.entries(telemetry)) response.setHeader(name, value);
  if (request.method === "GET" && request.url === "/livez") {
    response
      .writeHead(stopping.signal.aborted ? 503 : 200)
      .end(stopping.signal.aborted ? "stopping" : "ok");
    return;
  }
  if (request.method === "GET" && request.url === "/readyz") {
    const [database, secretSidecar, deliverySecrets, providerReadiness] =
      await Promise.all([
        store.ready(),
        secrets.ready(),
        invitationDeliverySecretsReady({
          providerSecretReference: config.providerSecretReference,
          privateKeyReferences: config.privateKeyReferences,
          secrets,
        }),
        provider.ready(),
      ]);
    const { ready: providerConnection, errorClass: providerConnectionError } =
      providerReadiness;
    const pollHealthy =
      lastSuccessfulPollAt > 0 &&
      Date.now() - lastSuccessfulPollAt <=
        Math.max(30_000, config.pollIntervalMs * 5);
    const ready =
      !stopping.signal.aborted &&
      database &&
      secretSidecar &&
      deliverySecrets &&
      providerConnection &&
      pollHealthy;
    recordMetric("wasalx_dependency_ready", database ? 1 : 0, {
      component: "invitation_mailer",
      dependency: "postgresql",
    });
    recordMetric("wasalx_dependency_ready", secretSidecar ? 1 : 0, {
      component: "invitation_mailer",
      dependency: "secret_sidecar",
    });
    recordMetric("wasalx_dependency_ready", deliverySecrets ? 1 : 0, {
      component: "invitation_mailer",
      dependency: "delivery_secrets",
    });
    recordMetric("wasalx_worker_heartbeat", ready ? 1 : 0, {
      component: "invitation_mailer",
    });
    response
      .writeHead(ready ? 200 : 503, { "content-type": "application/json" })
      .end(
        JSON.stringify({
          status: ready ? "ready" : "not_ready",
          database,
          secretSidecar,
          deliverySecrets,
          providerConnection,
          providerConnectionError,
          polling: pollHealthy,
        }),
      );
    return;
  }
  response.writeHead(404).end("not found");
});

server.listen(config.port, "0.0.0.0", () => {
  recordStructuredLog("info", "invitation_mailer.listening", {
    port: config.port,
    notification_emails: notifications !== undefined,
  });
});

const loop = startPollLoop({
  pollIntervalMs: config.pollIntervalMs,
  drain: async () => {
    const result = await processor.drainOnce(stopping.signal);
    lastSuccessfulPollAt = Date.now();
    recordMetric("wasalx_worker_heartbeat", 1, {
      component: "invitation_mailer",
    });
    if (result.claimed > 0) {
      recordStructuredLog("info", "invitation_mailer.batch_finished", result);
    }
    if (!notifications || stopping.signal.aborted) {
      return { backlog: result.claimed >= config.batchSize };
    }
    const alerts = await notifications.drainOnce(stopping.signal);
    lastSuccessfulPollAt = Date.now();
    if (alerts.claimed > 0) {
      recordStructuredLog("info", "notification_mailer.batch_finished", alerts);
    }
    return {
      backlog: Math.max(result.claimed, alerts.claimed) >= config.batchSize,
    };
  },
  onError: (error) => {
    recordMetric("wasalx_worker_heartbeat", 0, {
      component: "invitation_mailer",
    });
    recordStructuredLog("error", "invitation_mailer.poll_failed", {
      error_code: safeErrorCode(error),
    });
  },
});

async function shutdown(signal: string) {
  if (stopping.signal.aborted) return;
  stopping.abort();
  recordStructuredLog("info", "invitation_mailer.stopping", { signal });
  await shutdownMailer({
    loop,
    closeServer: () =>
      new Promise<void>((resolve) => server.close(() => resolve())),
    provider,
    secrets,
    store,
  });
}

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

function setHeaders(response: import("node:http").ServerResponse) {
  response.setHeader("cache-control", "no-store");
  response.setHeader(
    "content-security-policy",
    "default-src 'none'; frame-ancestors 'none'",
  );
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
  response.setHeader("referrer-policy", "no-referrer");
}

function header(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}
