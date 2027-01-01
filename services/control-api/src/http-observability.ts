import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import type { ApiKeyRequest } from "./api-key.js";
import { DatabaseService } from "./database.service.js";
import {
  observeDuration,
  type Provider,
  recordMetric,
  recordStructuredLog,
  recordWebhook,
  safeErrorCode,
  safeRequestId,
  traceCarrierHeadersFrom,
  withSpan,
} from "@wasalx/observability";

const startedAt = new WeakMap<object, number>();
const rejectedWebhooks = new WeakSet<object>();

// A controller can classify a rejection before the HTTP status fallback runs.
export function recordWebhookRejection(request: object, provider: Provider, reason: string) {
  if (rejectedWebhooks.has(request)) return;
  rejectedWebhooks.add(request);
  recordWebhook(provider, "rejected", reason);
}

export function registerHttpObservability(app: NestFastifyApplication) {
  const instance = app.getHttpAdapter().getInstance();
  instance.addHook("onRequest", async (request, reply) => {
    startedAt.set(request, Date.now());
    const requestId = safeRequestId(header(request.headers["x-request-id"]));
    request.id = requestId;
    const incomingCarrier = {
      traceparent: header(request.headers.traceparent),
      tracestate: header(request.headers.tracestate),
      requestId,
    };
    const telemetry = traceCarrierHeadersFrom(incomingCarrier, requestId);
    (request as typeof request & { telemetry?: typeof telemetry }).telemetry = telemetry;
    for (const [name, value] of Object.entries(telemetry)) reply.header(name, value);
  });
  instance.addHook("onResponse", async (request, reply) => {
    const carrier = (request as typeof request & { telemetry?: { traceparent?: string; tracestate?: string; requestId: string } }).telemetry;
    await withSpan("control_api.http", {
      carrier,
      attributes: { "wasalx.component": "control_api", "wasalx.request_id": carrier?.requestId ?? "unavailable" },
    }, async () => {
      const start = startedAt.get(request) ?? Date.now();
      const method = boundedMethod(request.method);
      const status = statusClass(reply.statusCode);
      recordMetric("wasalx_http_server_requests_total", 1, { component: "control_api", operation: method, status });
      observeDuration("wasalx_http_server_duration_seconds", start, { component: "control_api", operation: method, status });
      if (reply.statusCode >= 400 && request.url.startsWith("/webhooks/")) {
        recordWebhookRejection(request, webhookProvider(request.url), status);
      }
      const apiKey = (request as ApiKeyRequest).apiKey;
      if (apiKey && reply.statusCode >= 400) {
        try {
          await app.get(DatabaseService).recordApiKeyUsage(apiKey.tenantId, apiKey.id, "error");
        } catch {
          recordStructuredLog("warn", "api_key.telemetry_unavailable", { component: "control_api" });
        }
      }
    });
  });
  instance.addHook("onError", async (request, reply, error) => {
    recordStructuredLog(reply.statusCode >= 500 ? "error" : "warn", "http.request.failed", {
      request_id: request.id,
      component: "control_api",
      operation: boundedMethod(request.method),
      route: boundedRoute(request.routeOptions?.url),
      status: reply.statusCode,
      error_code: safeErrorCode(error),
    });
  });
}

function header(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function boundedMethod(value: string) {
  const normalized = value.toUpperCase();
  return new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]).has(normalized)
    ? normalized
    : "OTHER";
}

function statusClass(value: number) {
  return value >= 100 && value <= 599 ? `${Math.floor(value / 100)}xx` : "unknown";
}

function webhookProvider(url: string) {
  if (url.startsWith("/webhooks/waha/")) return "waha";
  if (url === "/webhooks/meta" || url.startsWith("/webhooks/meta?") || url.startsWith("/webhooks/meta/apps/")) return "meta";
  return "unknown";
}

function boundedRoute(value: string | undefined) {
  if (!value) return "unknown";
  return value.replace(/[^A-Za-z0-9_/:.-]/gu, "_").slice(0, 160);
}
