import type { Permission } from "./tenant-permissions.js";

/** What an API key may be allowed to do. Each is the staff permission that guards the same data. */
export const API_KEY_SCOPES = [
  "connection:read",
  "group:read",
  "case:read",
  "delivery:read",
  "audit:read",
] as const satisfies readonly Permission[];
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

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
      version: "1",
      description:
        "Read a workspace's numbers, groups, cases, messages and audit log. The API key selects the workspace. " +
        "The same key can be used for many requests at once; retry 429 and 5xx answers with increasing waits.",
    },
    servers: [{ url: serverUrl }],
    security: [{ apiKey: [] }],
    paths: Object.fromEntries(
      (API_OPERATIONS as readonly Operation[]).map((operation) => [
        operation.path,
        {
          get: {
            operationId: operation.id,
            summary: operation.summary,
            description: `Needs the ${operation.scope} permission.`,
            parameters: [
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
    },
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
