import { randomBytes, randomUUID } from "node:crypto";
import {
  API_KEY_LIFETIME_DAYS,
  API_KEY_PREFIX,
  MAX_ACTIVE_API_KEYS,
  isApiKeyScope,
  isWebhookEventType,
  parseWebhookUrl,
  WEBHOOK_SECRET_OVERLAP_HOURS,
  WEBHOOK_SECRET_PREFIX,
  WEBHOOK_TEST_EVENT,
} from "../packages/core/src/developer-api.ts";
import type { ListPage } from "../packages/core/src/list-page.ts";
import {
  apiKeyState,
  type ApiKeyRow,
  type DeveloperMethod,
  type WebhookDeliveryRow,
  type WebhookRow,
} from "./developer-contract.ts";
import { fixtureListPage, type ListQuery } from "./list-page.ts";

const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();
const DAY = 1_440;

function initialState() {
  const webhook: WebhookRow = {
    id: "85000000-0000-4000-8000-000000000001",
    url: "https://hooks.northstar.example/wasalx",
    description: "Order system",
    event_types: ["case.created", "delivery.updated"],
    state: "ACTIVE",
    version: 1,
    consecutive_failures: 1,
    last_success_at: ago(95),
    last_failure_at: ago(12),
    created_at: ago(20 * DAY),
    updated_at: ago(20 * DAY),
  };
  const delivery = (
    index: number,
    minutes: number,
    part: Partial<WebhookDeliveryRow> & { event_type: string },
  ): WebhookDeliveryRow => {
    const event_id = `85000000-0000-4000-8000-00000000030${index}`;
    return {
      id: `85000000-0000-4000-8000-00000000020${index}`,
      event_id,
      payload: {
        id: event_id,
        type: part.event_type,
        created_at: ago(minutes),
        data: { id: `85000000-0000-4000-8000-00000000040${index}` },
      },
      state: "SUCCEEDED",
      attempts: 1,
      available_at: ago(minutes),
      response_status: 200,
      error_code: null,
      duration_ms: 182,
      last_attempt_at: ago(minutes),
      completed_at: ago(minutes),
      created_at: ago(minutes),
      ...part,
    };
  };
  const keys: ApiKeyRow[] = [
    {
      id: "85000000-0000-4000-8000-000000000101",
      name: "Reporting dashboard",
      key_hint: "wsx_Q7dk…x2Lw",
      scopes: ["case:read", "delivery:read"],
      expires_at: ago(-60 * DAY),
      last_used_at: ago(8),
      created_at: ago(30 * DAY),
      revoked_at: null,
      overlap_expires_at: null,
      rate_limit_per_minute: null,
      request_count: 0,
      error_count: 0,
      quota_exceeded_count: 0,
      created_by_name: "Maya Al-Salem",
    },
    {
      id: "85000000-0000-4000-8000-000000000102",
      name: "Old export script",
      key_hint: "wsx_b1Rz…9KtA",
      scopes: ["audit:read"],
      expires_at: null,
      last_used_at: null,
      created_at: ago(90 * DAY),
      revoked_at: ago(31 * DAY),
      overlap_expires_at: null,
      rate_limit_per_minute: null,
      request_count: 0,
      error_count: 0,
      quota_exceeded_count: 0,
      created_by_name: "Omar Haddad",
    },
  ];
  return {
    keys,
    webhooks: [webhook],
    deliveries: new Map([
      [
        webhook.id,
        [
          delivery(1, 12, {
            event_type: "delivery.updated",
            state: "PENDING",
            attempts: 2,
            available_at: ago(-18),
            response_status: 503,
            error_code: "HTTP_ERROR",
            completed_at: null,
          }),
          delivery(2, 95, { event_type: "case.created" }),
          delivery(3, 2 * DAY, {
            event_type: "delivery.updated",
            state: "FAILED",
            attempts: 8,
            response_status: null,
            error_code: "TIMED_OUT",
            duration_ms: 10_000,
          }),
        ],
      ],
    ]),
  };
}

let state = initialState();

export function resetFixtureDeveloper() {
  state = initialState();
}

const fail = (status: number, message: string, code?: string) =>
  Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const secret = () => WEBHOOK_SECRET_PREFIX + randomBytes(32).toString("base64");

/** The developer settings of the local preview. The caller has already checked the path and the role. */
export function fixtureDeveloperRequest(
  method: DeveloperMethod,
  path: string,
  query: ListQuery,
  body: Record<string, unknown>,
): ListPage<unknown> | Record<string, unknown> {
  const [area, id, action, deliveryId] = path.split("/");
  const now = new Date().toISOString();
  if (area === "api-keys") {
    if (method === "GET") return fixtureListPage(state.keys, query);
    if (method === "DELETE") {
      const key = state.keys.find((row) => row.id === id);
      if (!key) throw fail(404, "API key was not found");
      key.revoked_at ??= now;
      key.overlap_expires_at = null;
      return { id: key.id, revoked: true };
    }
    const previous =
      action === "rotate" ? state.keys.find((row) => row.id === id) : undefined;
    if (action === "rotate" && !previous)
      throw fail(404, "API key was not found");
    const instant = Date.parse(now);
    if (previous && apiKeyState(previous, instant) !== "active")
      throw fail(
        409,
        "Only an active key can be rotated",
        "API_KEY_NOT_ACTIVE",
      );
    const active = state.keys.filter((row) => {
      const status = apiKeyState(row, instant);
      return status === "active" || status === "overlap";
    });
    if (active.length >= MAX_ACTIVE_API_KEYS)
      throw fail(409, "Revoke a key first", "API_KEY_LIMIT");
    const { name, scopes } = previous ?? body;
    const days = previous ? null : body.expiresInDays;
    const rateLimitPerMinute =
      body.rateLimitPerMinute === undefined
        ? previous?.rate_limit_per_minute
        : body.rateLimitPerMinute;
    const validRateLimit =
      rateLimitPerMinute === null ||
      rateLimitPerMinute === undefined ||
      (typeof rateLimitPerMinute === "number" &&
        Number.isSafeInteger(rateLimitPerMinute) &&
        rateLimitPerMinute >= 1 &&
        rateLimitPerMinute <= 100_000);
    if (
      typeof name !== "string" ||
      !name.trim() ||
      !Array.isArray(scopes) ||
      !scopes.length ||
      !scopes.every(isApiKeyScope) ||
      (days !== null && !API_KEY_LIFETIME_DAYS.some((item) => item === days)) ||
      !validRateLimit
    )
      throw fail(400, "The key is invalid");
    const key = API_KEY_PREFIX + randomBytes(32).toString("base64url");
    const row: ApiKeyRow = {
      id: randomUUID(),
      name: name.trim(),
      key_hint: `${key.slice(0, 8)}…${key.slice(-4)}`,
      scopes,
      expires_at: previous
        ? previous.expires_at
        : days === null
          ? null
          : ago(-Number(days) * DAY),
      last_used_at: null,
      created_at: now,
      revoked_at: null,
      overlap_expires_at: null,
      rate_limit_per_minute:
        typeof rateLimitPerMinute === "number" ? rateLimitPerMinute : null,
      request_count: 0,
      error_count: 0,
      quota_exceeded_count: 0,
      created_by_name: "Maya Al-Salem",
    };
    if (previous) {
      previous.revoked_at = now;
      previous.overlap_expires_at = ago(-60);
    }
    state.keys.unshift(row);
    return {
      ...row,
      key,
      ...(previous ? { rotated_from: previous.id, overlap_seconds: 3600 } : {}),
    };
  }

  if (!id && method === "GET") return fixtureListPage(state.webhooks, query);
  const webhook = state.webhooks.find((row) => row.id === id);
  if (id && !webhook) throw fail(404, "Webhook was not found");
  if (!action && (method === "POST" || method === "PATCH")) {
    const url = parseWebhookUrl(body.url);
    if (!url) throw fail(400, "The address is invalid", "WEBHOOK_URL_INVALID");
    const events = body.eventTypes;
    if (
      !Array.isArray(events) ||
      !events.length ||
      !events.every(isWebhookEventType)
    )
      throw fail(400, "The events are invalid");
    const input = {
      url,
      description: String(body.description ?? "").trim(),
      event_types: events,
      updated_at: now,
    };
    if (webhook) {
      if (body.expectedVersion !== webhook.version)
        throw fail(409, "The webhook changed", "VERSION_CONFLICT");
      return Object.assign(webhook, input, {
        state: body.state === "PAUSED" ? "PAUSED" : "ACTIVE",
        version: webhook.version + 1,
      } as const);
    }
    const row: WebhookRow = {
      ...input,
      id: randomUUID(),
      state: "ACTIVE",
      version: 1,
      consecutive_failures: 0,
      last_success_at: null,
      last_failure_at: null,
      created_at: now,
    };
    state.webhooks.push(row);
    return { ...row, signing_secret: secret() };
  }
  if (!webhook) throw fail(404, "Webhook was not found");
  if (method === "DELETE") {
    state.webhooks = state.webhooks.filter((row) => row !== webhook);
    state.deliveries.delete(webhook.id);
    return { id: webhook.id, deleted: true };
  }
  if (action === "secret")
    return {
      id: webhook.id,
      signing_secret: secret(),
      overlap_hours: WEBHOOK_SECRET_OVERLAP_HOURS,
    };
  const log = state.deliveries.get(webhook.id) ?? [];
  if (method === "GET") return fixtureListPage(log, query);
  if (webhook.state !== "ACTIVE")
    throw fail(409, "Turn the webhook on first", "WEBHOOK_PAUSED");
  const answered = {
    state: "SUCCEEDED",
    attempts: 1,
    available_at: now,
    response_status: 200,
    error_code: null,
    duration_ms: 120,
    last_attempt_at: now,
    completed_at: now,
  } as const;
  webhook.consecutive_failures = 0;
  webhook.last_success_at = now;
  if (action === "test") {
    const event_id = randomUUID();
    const row: WebhookDeliveryRow = {
      ...answered,
      id: randomUUID(),
      event_id,
      event_type: WEBHOOK_TEST_EVENT,
      payload: {
        id: event_id,
        type: WEBHOOK_TEST_EVENT,
        created_at: now,
        data: {},
      },
      created_at: now,
    };
    state.deliveries.set(webhook.id, [row, ...log]);
    return { id: row.id };
  }
  const row = log.find((item) => item.id === deliveryId);
  if (!row || row.state === "PENDING" || row.state === "SENDING")
    throw fail(409, "The event is still waiting", "DELIVERY_NOT_FINISHED");
  Object.assign(row, answered);
  return { id: row.id };
}
