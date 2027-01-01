import type { Permission } from "./tenant-permissions.js";

/** What an API key may be allowed to do. Each is the staff permission that guards the same data. */
export const API_KEY_SCOPES = [
  "connection:read",
  "group:read",
  "group:write",
  "case:read",
  "delivery:read",
  "audit:read",
] as const satisfies readonly Permission[];
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** The version selected by `/api/v1`. Keep this value stable for the lifetime of v1. */
export const API_VERSION = "1";
export const API_VERSION_HEADER = "X-API-Version";

export const WEBHOOK_EVENT_TYPES = [
  "delivery.updated",
  "case.created",
  "case.updated",
  "connection.updated",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
/** Sent only by the "Send test" button, whatever the endpoint subscribes to. */
export const WEBHOOK_TEST_EVENT = "webhook.test";

export const API_KEY_PREFIX = "wsx_";
export const API_KEY_PATTERN = /^wsx_[A-Za-z0-9_-]{43}$/u;
export const WEBHOOK_SECRET_PREFIX = "whsec_";
export const MAX_ACTIVE_API_KEYS = 25;
export const MAX_WEBHOOK_ENDPOINTS = 10;
export const API_KEY_LIFETIME_DAYS = [30, 90, 180, 365] as const;
export const WEBHOOK_SECRET_OVERLAP_HOURS = 24;
export const WEBHOOK_LOG_DAYS = 30;
/** Wait before each retry, in seconds. The first attempt plus these is every attempt. */
export const WEBHOOK_RETRY_SECONDS = [
  60, 300, 1_800, 7_200, 21_600, 43_200, 86_400,
] as const;
/** Failed tries in a row, over all events, before staff are alerted. */
export const WEBHOOK_ALERT_FAILURES = 3;

export const WEBHOOK_LIMITS = {
  failureThreshold: { min: WEBHOOK_ALERT_FAILURES, max: 100, initial: 10 },
  circuitCooldownSeconds: { min: 30, max: 86400, initial: 300 },
  replay: { min: 1, max: 100, initial: 25 },
} as const;
export const WEBHOOK_STATES = ["PENDING", "SENDING", "SUCCEEDED", "FAILED", "DEAD_LETTER"] as const;
export type WebhookDeliveryState = (typeof WEBHOOK_STATES)[number];

export function isWebhookState(value: unknown): value is WebhookDeliveryState {
  return (WEBHOOK_STATES as readonly unknown[]).includes(value);
}

export function webhookNumber(value: unknown, key: keyof typeof WEBHOOK_LIMITS): value is number {
  const { min, max } = WEBHOOK_LIMITS[key];
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function webhookSettings({ failureThreshold, circuitCooldownSeconds }: Record<string, unknown>) {
  if (failureThreshold !== undefined && !webhookNumber(failureThreshold, "failureThreshold")) return null;
  if (circuitCooldownSeconds !== undefined && !webhookNumber(circuitCooldownSeconds, "circuitCooldownSeconds")) return null;
  return { failureThreshold, circuitCooldownSeconds };
}

export function webhookReplay(input: Record<string, unknown>) {
  const { limit = WEBHOOK_LIMITS.replay.initial, deliveryIds, state = "DEAD_LETTER" } = input;
  if (Object.keys(input).some(key => !["limit", "deliveryIds", "state"].includes(key)) ||
      !webhookNumber(limit, "replay") || (state !== "DEAD_LETTER" && state !== "FAILED")) return null;
  if (deliveryIds !== undefined && (!Array.isArray(deliveryIds) || !webhookNumber(deliveryIds.length, "replay") ||
      !deliveryIds.every(id => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)))) return null;
  return { limit, deliveryIds: deliveryIds?.map((id: string) => id.toLowerCase()), state };
}

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return (API_KEY_SCOPES as readonly unknown[]).includes(value);
}

export function isWebhookEventType(value: unknown): value is WebhookEventType {
  return (WEBHOOK_EVENT_TYPES as readonly unknown[]).includes(value);
}

/**
 * Rejects addresses that can never be a public receiver, for early feedback. The worker still
 * resolves the name before every request and connects only to the public address it checked.
 */
export function parseWebhookUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2_000) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username ||
    url.password ||
    url.hash ||
    // The URL parser normalizes every numeric IPv4 spelling to dotted digits.
    host.startsWith("[") ||
    /^[\d.]+$/u.test(host) ||
    !host.includes(".") ||
    /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|svc|arpa)$/u.test(
      host,
    )
  )
    return null;
  return url.href.length <= 2_000 ? url.href : null;
}

type Field = {
  name: string;
  type: "string" | "integer" | "boolean";
  format?: "uuid" | "date-time";
  nullable?: true;
  values?: readonly string[];
};
type Operation = {
  id: "connections" | "groups" | "cases" | "deliveries" | "auditEvents";
  path: string;
  scope: ApiKeyScope;
  summary: string;
  fields: readonly Field[];
};

type WriteOperation = {
  id: "groupNotes";
  method: "post";
  path: string;
  scope: ApiKeyScope;
  summary: string;
  description: string;
};

const id = { name: "id", type: "string", format: "uuid" } as const;
const time = (name: string) =>
  ({ name, type: "string", format: "date-time" }) as const;
const CONNECTION_STATUSES = [
  "provisioning",
  "awaiting_auth",
  "connecting",
  "working",
  "degraded",
  "action_required",
  "failed",
  "paused",
  "revoked",
] as const;
export const DELIVERY_STATUSES = [
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
  "unknown",
  "cancelled",
] as const;

/** The whole public API. The routes, the OpenAPI file and the reference page all read this list. */
export const API_OPERATIONS = [
  {
    id: "connections",
    path: "/api/v1/connections",
    scope: "connection:read",
    summary: "List WhatsApp numbers",
    fields: [
      id,
      { name: "name", type: "string" },
      { name: "provider", type: "string", values: ["waha", "meta"] },
      { name: "phone_number", type: "string", nullable: true },
      { name: "status", type: "string", values: CONNECTION_STATUSES },
      time("created_at"),
      time("updated_at"),
    ],
  },
  {
    id: "groups",
    path: "/api/v1/groups",
    scope: "group:read",
    summary: "List WhatsApp groups",
    fields: [
      id,
      { name: "connection_id", type: "string", format: "uuid" },
      { name: "name", type: "string" },
      { name: "participant_count", type: "integer", nullable: true },
      time("updated_at"),
    ],
  },
  {
    id: "cases",
    path: "/api/v1/cases",
    scope: "case:read",
    summary: "List cases opened from groups, newest first",
    fields: [
      id,
      { name: "group_id", type: "string", format: "uuid" },
      { name: "reference", type: "string" },
      { name: "ticket_id", type: "string" },
      { name: "ticket_number", type: "string" },
      {
        name: "status",
        type: "string",
        values: ["open", "resolved", "detached"],
      },
      time("created_at"),
      time("updated_at"),
    ],
  },
  {
    id: "deliveries",
    path: "/api/v1/deliveries",
    scope: "delivery:read",
    summary: "List outgoing messages and their status, newest first",
    fields: [
      id,
      { name: "connection_id", type: "string", format: "uuid" },
      { name: "ticket_id", type: "string", nullable: true },
      { name: "status", type: "string", values: DELIVERY_STATUSES },
      { name: "attempts", type: "integer" },
      time("created_at"),
      time("updated_at"),
    ],
  },
  {
    id: "auditEvents",
    path: "/api/v1/audit-events",
    scope: "audit:read",
    summary: "List audit log entries, newest first",
    fields: [
      id,
      { name: "action", type: "string" },
      { name: "actor_type", type: "string" },
      { name: "actor_id", type: "string" },
      { name: "target_type", type: "string" },
      { name: "target_id", type: "string" },
      time("created_at"),
    ],
  },
] as const satisfies readonly Operation[];

/** Narrow, idempotent mutations. Keep this list deliberately smaller than the staff API. */
export const API_WRITE_OPERATIONS = [
  {
    id: "groupNotes",
    method: "post",
    path: "/api/v1/groups/{group_id}/notes",
    scope: "group:write",
    summary: "Add a private group note",
    description:
      "Adds a note visible to workspace staff. The note never reaches WhatsApp. Requires Idempotency-Key.",
  },
] as const satisfies readonly WriteOperation[];
export const API_ROUTES = [...API_OPERATIONS, ...API_WRITE_OPERATIONS] as const;

/** Checks a request path against the published route templates before proxying it. */
export function isApiRoute(method: "GET" | "POST", path: string) {
  if (method === "GET")
    return API_OPERATIONS.some((operation) => operation.path === path);
  return API_WRITE_OPERATIONS.some((operation) => {
    const pattern = `^${operation.path.replaceAll(/\{[^}]+\}/gu, "[^/]+")}$`;
    return new RegExp(pattern, "u").test(path);
  });
}

export const API_DEFAULT_PAGE_SIZE = 50;
export const API_MAX_PAGE_SIZE = 200;

function fieldSchema(field: Field) {
  return {
    type: field.nullable ? [field.type, "null"] : field.type,
    ...(field.format ? { format: field.format } : {}),
    ...(field.values ? { enum: field.values } : {}),
  };
}

export function openApiDocument(serverUrl: string) {
  const problem = (description: string) => ({
    description,
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/Error" } },
    },
  });
  return {
    openapi: "3.1.0",
    info: {
      title: "WasalX API",
      version: API_VERSION,
      description:
        "Read a workspace's numbers, groups, cases, messages and audit log. The API key selects the workspace. " +
        "The same key can be used for many requests at once; retry 429 and 5xx answers with increasing waits.",
    },
    servers: [{ url: serverUrl }],
    security: [{ apiKey: [] }],
    paths: Object.fromEntries(
      [
        (API_OPERATIONS as readonly Operation[]).map((operation) => [
          operation.path,
          {
            get: {
              operationId: operation.id,
              summary: operation.summary,
              description: `Needs the ${operation.scope} permission.`,
              parameters: [
                {
                  name: API_VERSION_HEADER,
                  in: "header",
                  description: "The API version to use. Defaults to v1.",
                  schema: {
                    type: "string",
                    const: API_VERSION,
                    default: API_VERSION,
                  },
                },
                {
                  name: "limit",
                  in: "query",
                  description: "Items per page.",
                  schema: {
                    type: "integer",
                    minimum: 1,
                    maximum: API_MAX_PAGE_SIZE,
                    default: API_DEFAULT_PAGE_SIZE,
                  },
                },
                {
                  name: "cursor",
                  in: "query",
                  description: "next_cursor from the previous page.",
                  schema: { type: "string", format: "uuid" },
                },
              ],
              responses: {
                200: {
                  description: "One page.",
                  headers: responseHeaders(),
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["data", "next_cursor"],
                        properties: {
                          data: {
                            type: "array",
                            items: {
                              type: "object",
                              required: operation.fields.map(
                                (field) => field.name,
                              ),
                              properties: Object.fromEntries(
                                operation.fields.map((field) => [
                                  field.name,
                                  fieldSchema(field),
                                ]),
                              ),
                            },
                          },
                          next_cursor: {
                            type: ["string", "null"],
                            format: "uuid",
                          },
                        },
                      },
                    },
                  },
                },
                400: problem("The limit or cursor is invalid."),
                401: problem("The key is missing, wrong, expired or revoked."),
                403: problem("The key lacks the permission."),
                429: problem("Too many requests."),
              },
            },
          },
        ]),
        (API_WRITE_OPERATIONS as readonly WriteOperation[]).map((operation) => [
          operation.path,
          {
            [operation.method]: {
              operationId: operation.id,
              summary: operation.summary,
              description: `${operation.description} Needs the ${operation.scope} permission.`,
              parameters: [
                {
                  name: "group_id",
                  in: "path",
                  required: true,
                  schema: { type: "string", format: "uuid" },
                },
                {
                  name: "Idempotency-Key",
                  in: "header",
                  required: true,
                  description:
                    "A stable key for safe retries of this mutation.",
                  schema: { type: "string", minLength: 1, maxLength: 255 },
                },
              ],
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["text"],
                      additionalProperties: false,
                      properties: {
                        text: { type: "string", minLength: 1, maxLength: 4096 },
                      },
                    },
                  },
                },
              },
              responses: {
                201: {
                  description: "The note was created or replayed.",
                  headers: responseHeaders(),
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: [
                          "id",
                          "group_id",
                          "text",
                          "created_at",
                          "duplicate",
                        ],
                        properties: {
                          id: { type: "string", format: "uuid" },
                          group_id: { type: "string", format: "uuid" },
                          text: { type: "string" },
                          created_at: { type: "string", format: "date-time" },
                          duplicate: { type: "boolean" },
                        },
                      },
                    },
                  },
                },
                400: problem(
                  "The group ID, body or Idempotency-Key is invalid.",
                ),
                401: problem("The key is missing, wrong, expired or revoked."),
                403: problem("The key lacks the group:write permission."),
                404: problem(
                  "The group was not found or group workspace is disabled.",
                ),
                409: problem(
                  "The Idempotency-Key was already used for another note.",
                ),
                429: problem("Too many requests."),
              },
            },
          },
        ]),
      ].flat(),
    ),
    webhooks: Object.fromEntries(
      WEBHOOK_EVENT_TYPES.map((type) => [
        type,
        {
          post: {
            summary: type,
            description:
              "Signed with the Standard Webhooks scheme: webhook-id, webhook-timestamp and webhook-signature headers. " +
              "Answer with any 2xx status within 10 seconds. An event can arrive more than once or out of order.",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id", "type", "created_at", "data"],
                    properties: {
                      id: { type: "string", format: "uuid" },
                      type: { const: type },
                      created_at: { type: "string", format: "date-time" },
                      data: webhookDataSchema(type),
                    },
                  },
                },
              },
            },
            responses: { "2XX": { description: "Received." } },
          },
        },
      ]),
    ),
    components: {
      securitySchemes: {
        apiKey: {
          type: "http",
          scheme: "bearer",
          description: "An API key from Settings, API and webhooks.",
        },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["statusCode", "message"],
          properties: {
            statusCode: { type: "integer" },
            message: { type: "string" },
            error: { type: "string" },
          },
        },
      },
      headers: {
        [API_VERSION_HEADER]: {
          description: "The customer API version used for this response.",
          schema: { type: "string", const: API_VERSION },
        },
        Deprecation: {
          description:
            "Optional RFC 9745 deprecation marker. Present only when a route is deprecated.",
          schema: { type: "string" },
        },
        Sunset: {
          description:
            "Optional RFC 8594 sunset date. Present only when a route has a scheduled removal.",
          schema: { type: "string", format: "date-time" },
        },
      },
    },
  };
}

function responseHeaders() {
  return {
    [API_VERSION_HEADER]: {
      $ref: `#/components/headers/${API_VERSION_HEADER}`,
    },
    Deprecation: { $ref: "#/components/headers/Deprecation" },
    Sunset: { $ref: "#/components/headers/Sunset" },
  };
}

function webhookDataSchema(type: WebhookEventType) {
  const text = { type: "string" };
  const uuid = { type: "string", format: "uuid" };
  if (type === "delivery.updated")
    return {
      type: "object",
      properties: {
        id: uuid,
        status: {
          type: "string",
          enum: DELIVERY_STATUSES.filter((status) => status !== "queued"),
        },
        connection_id: uuid,
        ticket_id: { type: ["string", "null"] },
      },
    };
  if (type === "connection.updated")
    return {
      type: "object",
      properties: {
        id: uuid,
        status: { type: "string", enum: CONNECTION_STATUSES },
      },
    };
  return {
    type: "object",
    properties: {
      id: uuid,
      status: { type: "string", enum: ["open", "resolved", "detached"] },
      ticket_id: text,
      ticket_number: text,
    },
  };
}
