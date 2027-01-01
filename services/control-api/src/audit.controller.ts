import {
  BadRequestException,
  Controller,
  Get,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import {
  AUDIT_ACTOR_GROUPS,
  AUDIT_AREA_ROOTS,
  AUDIT_NAMED_ROOTS,
  AUDIT_TARGET_ID_MAX_LENGTH,
  isAuditArea,
  type AuditActorGroup,
} from "@wasalx/core/audit-areas";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import { Requires } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";

type AuditRow = {
  id: string;
  actor_type: string;
  actor_id: string;
  actor_display_name: string | null;
  action: string;
  target_type: string;
  target_id: string;
  previous_value: unknown;
  new_value: unknown;
  request_id: string;
  created_at: string | Date;
  outcome?: "SUCCESS" | "DENIED" | "FAILED";
};

// Steps through the action roots that exist, using the area index.
const AUDIT_ROOTS = `roots AS (
      (SELECT app.audit_action_root(a.action) AS root FROM audit_events a
        WHERE a.tenant_id=$1 ORDER BY 1 LIMIT 1)
      UNION ALL
      SELECT (SELECT app.audit_action_root(a.action) FROM audit_events a
        WHERE a.tenant_id=$1 AND app.audit_action_root(a.action)>roots.root ORDER BY 1 LIMIT 1)
      FROM roots WHERE roots.root IS NOT NULL
    )`;

/**
 * One page of events, newest first. Each actor's name is resolved once per page, not once per event.
 * `namedRoots` is the parameter that holds the roots to leave out, for the workspace area only.
 */
function auditPageSql(
  where: string,
  limit: string,
  namedRoots?: string,
  targetId?: string,
) {
  const { source, filter } = auditTargetLookup(targetId);
  const events = (condition = "") => `SELECT a.* FROM ${source} a
      WHERE ${where} ${filter} ${condition}
      ORDER BY a.created_at DESC,a.id DESC LIMIT ${limit}`;
  const page =
    namedRoots === undefined
      ? `page AS MATERIALIZED (${events()})`
      : `${AUDIT_ROOTS}, page AS MATERIALIZED (
      SELECT found.* FROM roots CROSS JOIN LATERAL (
        ${events("AND app.audit_action_root(a.action)=roots.root")}
      ) found
       WHERE roots.root<>ALL(${namedRoots}::text[])
       ORDER BY found.created_at DESC,found.id DESC LIMIT ${limit}
    )`;
  return `WITH RECURSIVE ${page}, names AS MATERIALIZED (
      SELECT actor_id,app.audit_actor_display_name(actor_id) AS display_name
        FROM (SELECT DISTINCT actor_id FROM page) actors
    )
    SELECT page.id,page.actor_type,page.actor_id,names.display_name AS actor_display_name,page.action,
      page.target_type,page.target_id,page.previous_value,page.new_value,page.request_id,page.created_at,page.outcome
      FROM page JOIN names ON names.actor_id=page.actor_id
     ORDER BY page.created_at DESC,page.id DESC`;
}

const AUDIT_TARGET_LOOKUP_MAX_BYTES = 2048;
const AUDIT_LIST_DEFAULT_LIMIT = 100;
const AUDIT_LIST_MAX_LIMIT = 100;

function auditTargetLookup(targetId?: string) {
  if (targetId === undefined) return { source: "audit_events", filter: "" };
  const exact = 'AND app.audit_target_lookup_key(a.target_id) COLLATE "C" = app.audit_target_lookup_key($5)';
  if (Buffer.byteLength(targetId, "utf8") <= AUDIT_TARGET_LOOKUP_MAX_BYTES) {
    return { source: "audit_target_events", filter: exact };
  }
  // Oversized opaque IDs stay on the original log's fixed-width hash index.
  return {
    source: "audit_events",
    filter: `AND app.audit_target_hash(a.target_id) = app.audit_target_hash($5) ${exact}`,
  };
}

// The cursor's own row keeps the microseconds that its JSON timestamp loses. Without them, the
// next page would skip events recorded in the same millisecond. Row-level security keeps COALESCE out
// of the index condition, so it stays inside the subquery.
const AUDIT_CURSOR_FILTER = `AND (a.created_at,a.id)<((SELECT COALESCE((SELECT last.created_at FROM audit_events last
    WHERE last.tenant_id=$1 AND last.id=$3::uuid),$2::timestamptz)),$3::uuid)`;

const ACTOR_GROUP_FILTERS: Readonly<Record<AuditActorGroup, string>> = {
  support: "AND a.actor_type='PLATFORM_OPERATOR'",
  helpdesk: "AND a.actor_type IN ('ZAMMAD_USER','ZAMMAD_AGENT')",
  automation:
    "AND a.actor_type NOT IN ('USER','PLATFORM_OPERATOR','ZAMMAD_USER','ZAMMAD_AGENT')",
};

// Steps from one person to the next instead of reading every event. The range on actor_type means the
// same as ='USER', but leaves actor_type in the sort order, so only the index that groups people apart
// from automated entries can serve it. With ='USER' the planner can choose the (tenant_id,actor_id)
// index and read every automated entry on the way to the first person.
const AUDIT_PEOPLE = `WITH RECURSIVE actors AS (
    (SELECT a.actor_id FROM audit_events a
      WHERE a.tenant_id=$1 AND a.actor_type>='USER' AND a.actor_type<='USER'
      ORDER BY a.actor_type,a.actor_id LIMIT 1)
    UNION ALL
    SELECT (SELECT a.actor_id FROM audit_events a
      WHERE a.tenant_id=$1 AND (a.actor_type,a.actor_id)>('USER',actors.actor_id) AND a.actor_type<='USER'
      ORDER BY a.actor_type,a.actor_id LIMIT 1)
    FROM actors WHERE actors.actor_id IS NOT NULL
  )
  SELECT id,display_name FROM (
    SELECT found.actor_id AS id,app.audit_actor_display_name(found.actor_id) AS display_name
      FROM (SELECT actor_id FROM actors WHERE actor_id IS NOT NULL LIMIT 1000) found
  ) people WHERE display_name IS NOT NULL ORDER BY lower(display_name),id`;

@Controller("v1/audit-events")
export class AuditController {
  constructor(private readonly database: DatabaseService) {}

  @Get("verify-chain")
  @Requires("audit:read")
  verifyChain(@Req() request: AuthenticatedRequest) {
    return this.database.verifyAuditChain(request.principal.tenantId);
  }

  @Get()
  @Requires("audit:read")
  async list(
    @Req() request: AuthenticatedRequest,
    @Query("cursor") cursor?: unknown,
    @Query("cursorId") cursorId?: unknown,
    @Query("routine") routineValue?: string,
    @Query("targetId") rawTargetId?: unknown,
    @Query() query: Record<string, unknown> = {},
  ) {
    if ((cursor === undefined) !== (cursorId === undefined)) {
      throw new BadRequestException(
        "Audit cursor timestamp and ID must be provided together",
      );
    }
    const parsedCursor =
      cursor === undefined ? null : isoTimestamp(cursor, "cursor");
    const parsedCursorId =
      cursorId === undefined ? null : uuid(cursorId, "cursor ID");
    const limit = auditListLimit(query.limit);
    const includeRoutine = auditRoutine(routineValue) === "include";
    const targetId = auditTargetId(rawTargetId);
    const values: unknown[] = [
      request.principal.tenantId,
      parsedCursor,
      parsedCursorId,
      includeRoutine,
      ...(targetId === undefined ? [] : [targetId]),
    ];
    const from =
      query.from === undefined ? undefined : isoTimestamp(query.from, "from");
    const to =
      query.to === undefined ? undefined : isoTimestamp(query.to, "to");
    if (from && to && from >= to)
      throw new BadRequestException("Audit from must be earlier than to");
    const range = [
      from ? `AND a.created_at>=$${values.push(from)}` : "",
      to ? `AND a.created_at<$${values.push(to)}` : "",
    ].join(" ");
    const { conditions, namedRoots } = auditFilters(query, values);
    const rows = await this.database.rows<AuditRow>(
      request.principal.tenantId,
      auditPageSql(
        `a.tenant_id=$1
         ${parsedCursor ? AUDIT_CURSOR_FILTER : "AND $2::timestamptz IS NULL AND $3::uuid IS NULL"}
         AND ($4::boolean OR NOT (
           a.actor_type='SYSTEM'
           AND a.action='privacy.job_succeeded'
           AND a.target_type='privacy_job'
           AND EXISTS (
             SELECT 1 FROM privacy_jobs job
              WHERE job.tenant_id=a.tenant_id
                AND job.id::text=a.target_id
                AND job.job_type='RETENTION_SWEEP'
           )
           AND COALESCE(a.new_value->>'zammadTickets','0')='0'
           AND COALESCE(a.new_value->>'botConversations','0')='0'
           AND COALESCE(a.new_value->>'normalizedMessages','0')='0'
           AND COALESCE(a.new_value->>'deliveryBodies','0')='0'
           AND COALESCE(a.new_value->>'participantIdentities','0')='0'
           AND COALESCE(a.new_value->>'groupWorkspaceParticipants','0')='0'
           AND COALESCE(a.new_value->>'groupNotes','0')='0'
           AND COALESCE(a.new_value->>'mediaObjects','0')='0'
           AND COALESCE(a.new_value->>'exportArtifacts','0')='0'
           AND COALESCE(a.new_value->>'exportObjects','0')='0'
           AND COALESCE(a.new_value->>'unmatchedDiagnostics','0')='0'
         ))
         ${range} ${conditions}`,
        String(limit),
        namedRoots,
        targetId,
      ),
      values,
    );
    return rows.map(projectAuditRow);
  }

  @Get("people")
  @Requires("audit:read")
  people(@Req() request: AuthenticatedRequest) {
    return this.database.rows<{ id: string; display_name: string }>(
      request.principal.tenantId,
      AUDIT_PEOPLE,
      [request.principal.tenantId],
    );
  }

  @Get("export")
  @Requires("audit:export")
  async export(
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
    @Query("from") from?: unknown,
    @Query("to") to?: unknown,
    @Query("limit") rawLimit?: string,
    @Query("targetId") rawTargetId?: unknown,
    @Query() query: Record<string, unknown> = {},
  ) {
    const toValue =
      to === undefined ? new Date().toISOString() : isoTimestamp(to, "to");
    const fromValue =
      from === undefined
        ? new Date(new Date(toValue).getTime() - 30 * 86_400_000).toISOString()
        : isoTimestamp(from, "from");
    if (new Date(fromValue).getTime() >= new Date(toValue).getTime()) {
      throw new BadRequestException(
        "Audit export from must be earlier than to",
      );
    }
    if (
      new Date(toValue).getTime() - new Date(fromValue).getTime() >
      366 * 86_400_000
    ) {
      throw new BadRequestException(
        "Audit export range cannot exceed 366 days",
      );
    }
    const limit = rawLimit === undefined ? 5_000 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new BadRequestException(
        "Audit export limit must be between 1 and 10000",
      );
    }
    const targetId = auditTargetId(rawTargetId);
    const format = auditExportFormat(query.format);
    const values: unknown[] = [
      request.principal.tenantId,
      fromValue,
      toValue,
      limit,
      ...(targetId === undefined ? [] : [targetId]),
    ];
    const { conditions, namedRoots } = auditFilters(query, values);
    const rows = await this.database.withTenant(
      request.principal.tenantId,
      async (client) => {
        const exported = (
          await client.query<AuditRow>(
            auditPageSql(
              `a.tenant_id=$1 AND a.created_at>=$2 AND a.created_at<$3
             ${conditions}`,
              "$4 + 1",
              namedRoots,
              targetId,
            ),
            values,
          )
        ).rows;
        await appendAudit(client, request.principal, {
          action: "audit.exported",
          targetType: "audit_export",
          targetId: `${fromValue}/${toValue}`,
          requestId: String(request.id),
          newValue: {
            from: fromValue,
            to: toValue,
            area: query.area ?? null,
            actor: query.actor ?? null,
            action: query.action ?? null,
            outcome: query.outcome ?? null,
            targetType: query.targetType ?? null,
            targetId: targetId ?? null,
            format,
            requested_limit: limit,
            exported_rows: Math.min(exported.length, limit),
            redaction_policy: "SECRET_AND_MESSAGE_FIELDS",
          },
        });
        return exported;
      },
    );
    const truncated = rows.length > limit;
    const visibleRows = rows.slice(0, limit);
    const body = format === "json"
      ? JSON.stringify({ items: visibleRows.map(projectAuditRow), truncated })
      : auditCsv(visibleRows);
    reply
      .header("cache-control", "private, no-store")
      .header("content-type", format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8")
      .header(
        "content-disposition",
        `attachment; filename="wasalx-audit-${fromValue.slice(0, 10)}-${toValue.slice(0, 10)}.${format}"`,
      )
      .header("x-content-type-options", "nosniff")
      .send(body);
  }
}

export function auditCsv(rows: AuditRow[]) {
  const header = [
    "time",
    "actor_type",
    "actor_id",
    "actor_display_name",
    "action",
    "target_type",
    "target_id",
    "request_id",
    "previous_value",
    "new_value",
  ];
  const records = rows
    .map(projectAuditRow)
    .map((row) => [
      new Date(row.created_at).toISOString(),
      row.actor_type,
      row.actor_id,
      row.actor_display_name ?? "",
      row.action,
      row.target_type,
      row.target_id,
      row.request_id,
      safeJson(row.previous_value),
      safeJson(row.new_value),
    ]);
  return `\uFEFF${[header, ...records].map((record) => record.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function projectAuditRow(row: AuditRow): AuditRow {
  // Earlier extension events contain private notes in append-only history.
  const newValue = publicAuditValue(row.new_value);
  if (row.action === "privacy.request_deadline_extended" && newValue && typeof newValue === "object")
    Reflect.deleteProperty(newValue, "reason");
  return {
    ...row,
    actor_type: publicAuditLabel(row.actor_type),
    action: publicAuditLabel(row.action),
    target_type: publicAuditLabel(row.target_type),
    previous_value: publicAuditValue(row.previous_value),
    new_value: newValue,
  };
}

const PUBLIC_AUDIT_LABELS: Readonly<Record<string, string>> = {
  ZAMMAD_USER: "WORKSPACE_USER",
  ZAMMAD_AGENT: "WORKSPACE_AGENT",
  ZAMMAD_TICKET: "WORKSPACE_TICKET",
  ZAMMAD_USER_DATA_PRIVACY: "WORKSPACE_USER_DATA_PRIVACY",
  zammad_ticket: "workspace_ticket",
  zammad_email_route: "workspace_email_route",
  zammad_instance: "workspace_instance",
  "zammad_email.route_pinned": "workspace_email.route_pinned",
  "zammad_email.route_applied": "workspace_email.route_applied",
  "zammad_email.route_manually_overridden":
    "workspace_email.route_manually_overridden",
  "delivery.retry_requested_from_zammad":
    "delivery.retry_requested_from_workspace",
  zammad_ticket_id: "workspace_ticket_id",
  zammad_article_id: "workspace_article_id",
  zammad_group_id: "workspace_group_id",
  zammad_instance_id: "workspace_instance_id",
  zammad_state: "workspace_state",
  zammad_state_id: "workspace_state_id",
  zammad_state_name: "workspace_state_name",
  zammad_state_type_name: "workspace_state_type_name",
  zammadGroupId: "workspaceGroupId",
  zammadTickets: "workspaceTickets",
  ZAMMAD_ENDPOINT_INVALID: "WORKSPACE_ENDPOINT_INVALID",
  ZAMMAD_TIMEOUT_INVALID: "WORKSPACE_TIMEOUT_INVALID",
  ZAMMAD_ID_INVALID: "WORKSPACE_ID_INVALID",
  ZAMMAD_PRIVACY_ADMISSION_REQUIRED: "WORKSPACE_PRIVACY_ADMISSION_REQUIRED",
  ZAMMAD_PRIVACY_CREDENTIAL_INVALID: "WORKSPACE_PRIVACY_CREDENTIAL_INVALID",
  ZAMMAD_PRIVACY_PERMISSION_DENIED: "WORKSPACE_PRIVACY_PERMISSION_DENIED",
  ZAMMAD_PRIVACY_HTTP: "WORKSPACE_PRIVACY_HTTP",
  ZAMMAD_PRIVACY_RESPONSE_INVALID: "WORKSPACE_PRIVACY_RESPONSE_INVALID",
  ZAMMAD_PRIVACY_NETWORK: "WORKSPACE_PRIVACY_NETWORK",
  ZAMMAD_PRIVACY_RESPONSE_TOO_LARGE: "WORKSPACE_PRIVACY_RESPONSE_TOO_LARGE",
  ZAMMAD_PRIVACY_OUTCOME_UNKNOWN: "WORKSPACE_PRIVACY_OUTCOME_UNKNOWN",
  ZAMMAD_PRIVACY_TASK_FAILED: "WORKSPACE_PRIVACY_TASK_FAILED",
};

function publicAuditLabel(value: string) {
  return Object.hasOwn(PUBLIC_AUDIT_LABELS, value)
    ? PUBLIC_AUDIT_LABELS[value]!
    : value;
}

function publicAuditValue(value: unknown): unknown {
  const redacted = redactAuditValue(value);
  if (!redacted || typeof redacted !== "object" || Array.isArray(redacted))
    return redacted;
  // Only generated top-level metadata is translated; authored values and correlation IDs stay exact.
  return Object.fromEntries(
    Object.entries(redacted).map(([key, entry]) => [
      publicAuditLabel(key),
      ["scope_type", "disposition", "code", "error_code"].includes(key) &&
      typeof entry === "string"
        ? publicAuditLabel(entry)
        : entry,
    ]),
  );
}

/**
 * Area and actor conditions shared by the list and the export. Adds their parameters to `values`.
 * The workspace area is every root that no other area names, so it returns those as `namedRoots`.
 */
function auditFilters(query: Record<string, unknown>, values: unknown[]) {
  const conditions: string[] = [];
  let namedRoots: string | undefined;
  const { area, actor } = query;
  if (area !== undefined) {
    if (!isAuditArea(area))
      throw new BadRequestException("Audit area is invalid");
    if (area === "workspace") namedRoots = `$${values.push(AUDIT_NAMED_ROOTS)}`;
    else
      conditions.push(
        `AND app.audit_action_root(a.action)=ANY($${values.push(AUDIT_AREA_ROOTS[area])}::text[])`,
      );
  }
  if (actor !== undefined) {
    const group = AUDIT_ACTOR_GROUPS.find((value) => value === actor);
    conditions.push(
      group
        ? ACTOR_GROUP_FILTERS[group]
        : `AND a.actor_type='USER' AND a.actor_id=$${values.push(uuid(actor, "actor"))}`,
    );
  }
  for (const [key, column] of [["action", "action"], ["targetType", "target_type"]] as const) {
    if (query[key] === undefined) continue;
    const value = exactAuditText(query[key], `Audit ${key}`);
    conditions.push(`AND a.${column}=$${values.push(value)}`);
  }
  if (query.outcome !== undefined) {
    if (query.outcome !== "SUCCESS" && query.outcome !== "DENIED" && query.outcome !== "FAILED")
      throw new BadRequestException("Audit outcome is invalid");
    conditions.push(`AND a.outcome=$${values.push(query.outcome)}`);
  }
  return { conditions: conditions.join(" "), namedRoots };
}

function exactAuditText(value: unknown, label: string) {
  if (typeof value !== "string" || !value || value.length > 255 || hasControlCharacters(value))
    throw new BadRequestException(`${label} is invalid`);
  return value;
}

function auditExportFormat(value: unknown): "csv" | "json" {
  if (value === undefined || value === "csv") return "csv";
  if (value === "json") return "json";
  throw new BadRequestException("Audit export format is invalid");
}

export function isoTimestamp(value: unknown, label: string) {
  if (
    typeof value !== "string" ||
    value.length > 40 ||
    hasControlCharacters(value)
  ) {
    throw new BadRequestException(`Audit ${label} timestamp is invalid`);
  }
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new BadRequestException(`Audit ${label} timestamp is invalid`);
  }
  return timestamp.toISOString();
}

function auditTargetId(value: unknown) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value ||
    value.length > AUDIT_TARGET_ID_MAX_LENGTH ||
    hasControlCharacters(value)
  ) {
    throw new BadRequestException("Audit target ID is invalid");
  }
  return value;
}

function auditRoutine(value: string | undefined) {
  if (value === undefined) return "include";
  if (value !== "include" && value !== "exclude") {
    throw new BadRequestException("Audit routine filter is invalid");
  }
  return value;
}

function auditListLimit(value: unknown) {
  if (value === undefined) return AUDIT_LIST_DEFAULT_LIMIT;
  if (
    typeof value !== "string" ||
    !/^[1-9][0-9]{0,2}$/u.test(value) ||
    Number(value) > AUDIT_LIST_MAX_LIMIT
  ) {
    throw new BadRequestException("Audit list limit must be between 1 and 100");
  }
  return Number(value);
}

export function uuid(value: unknown, label: string) {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      value,
    )
  ) {
    throw new BadRequestException(`Audit ${label} is invalid`);
  }
  return value.toLowerCase();
}

function safeJson(value: unknown) {
  if (value === undefined || value === null) return "";
  return JSON.stringify(redactAuditValue(value));
}

export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[DEPTH_LIMIT]";
  if (Array.isArray(value)) {
    return value
      .slice(0, 100)
      .map((entry) => redactAuditValue(entry, depth + 1));
  }
  if (!value || typeof value !== "object") {
    return typeof value === "string" && value.length > 2_000
      ? `${value.slice(0, 2_000)}…`
      : value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, 200)
      .map(([key, entry]) => [
        key,
        isSensitiveAuditKey(key)
          ? "[REDACTED]"
          : redactAuditValue(entry, depth + 1),
      ]),
  );
}

function isSensitiveAuditKey(key: string) {
  const normalized = key.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
  return [
    "secret",
    "token",
    "password",
    "credential",
    "authorization",
    "apikey",
    "hmackey",
    "routetoken",
    "payload",
    "messagebody",
    "messagetext",
    "rawbody",
    "objectkey",
    // Retried privacy requests once recorded the data subject here; the rows are append-only.
    "scopevalue",
  ].some((sensitive) => normalized.includes(sensitive));
}

export function csvCell(value: unknown) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/u.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function hasControlCharacters(value: string) {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });
}
