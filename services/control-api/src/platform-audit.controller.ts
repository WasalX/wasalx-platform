import {
  BadRequestException,
  Controller,
  Get,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import {
  csvCell,
  isoTimestamp,
  redactAuditValue,
  uuid,
} from "./audit.controller.js";
import type { PlatformAuditPage } from "./platform-operations.repository.js";
import { PlatformOperationsService } from "./platform-operations.service.js";
import {
  PlatformOperatorGuard,
  PlatformOperatorOnly,
  RequiresPlatform,
  SkipTenantAuthentication,
} from "./platform-operator-auth.js";
import type { PlatformOperatorRequest } from "./tenant-provisioning.types.js";

const PAGE_SIZE = 50;
const EXPORT_ROWS = 10_000;
const FILTERS = ["tenantId", "operator", "reads", "from", "to", "action", "outcome", "targetType", "targetId"];

/** What platform operators did, across organizations. Organization activity stays with the organization. */
@Controller("platform/v1/audit-events")
@SkipTenantAuthentication()
@PlatformOperatorOnly()
@UseGuards(PlatformOperatorGuard)
export class PlatformAuditController {
  constructor(private readonly operations: PlatformOperationsService) {}

  @Get("verify-chain")
  async verifyChain(@Req() request: PlatformOperatorRequest) {
    void request;
    return this.operations.verifyPlatformAuditChain();
  }

  @Get()
  @RequiresPlatform("platform:read")
  async list(
    @Req() request: PlatformOperatorRequest,
    @Query() query: Record<string, unknown>,
  ) {
    const page = await this.operations.audit(
      {
        ...auditFilter(query, [...FILTERS, "cursor"]),
        cursor: auditCursor(query.cursor),
        limit: PAGE_SIZE,
        exporting: false,
      },
      request.platformOperator,
      String(request.id),
    );
    return {
      items: page.items.map(safeRow),
      next_cursor: page.next_cursor
        ? `${page.next_cursor.time}~${page.next_cursor.id}`
        : null,
      truncated: page.truncated ?? page.next_cursor !== null,
    };
  }

  @Get("export")
  @RequiresPlatform("platform:read")
  async export(
    @Req() request: PlatformOperatorRequest,
    @Query() query: Record<string, unknown>,
    @Res() reply: FastifyReply,
  ) {
    const format = auditExportFormat(query.format);
    const page = await this.operations.audit(
      { ...auditFilter(query, [...FILTERS, "format"]), limit: EXPORT_ROWS, exporting: true },
      request.platformOperator,
      String(request.id),
    );
    reply
      .header("cache-control", "private, no-store")
      .header("content-type", format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8")
      .header(
        "content-disposition",
        `attachment; filename="wasalx-platform-audit.${format}"`,
      )
      .header("x-content-type-options", "nosniff")
      .send(format === "json"
        ? JSON.stringify({ items: page.items.map(safeRow), truncated: page.truncated ?? page.next_cursor !== null })
        : platformAuditCsv(page.items));
  }
}

function safeRow(row: PlatformAuditPage["items"][number]) {
  return { ...row, details: redactAuditValue(row.details) };
}

export function platformAuditCsv(rows: PlatformAuditPage["items"]) {
  const header = [
    "time",
    "operator_id",
    "operator_name",
    "action",
    "outcome",
    "target_type",
    "target_id",
    "workspace_id",
    "workspace_name",
    "request_id",
    "details",
  ];
  const records = rows
    .map(safeRow)
    .map((row) => [
      new Date(row.created_at).toISOString(),
      row.operator_subject,
      row.operator_name,
      row.action,
      row.outcome,
      row.target_type,
      row.target_id,
      row.tenant_id,
      row.tenant_name,
      row.request_id,
      row.details ? JSON.stringify(row.details) : "",
    ]);
  return `\uFEFF${[header, ...records].map((record) => record.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function auditFilter(query: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(query).some((key) => !allowed.includes(key)))
    throw new BadRequestException("Audit filter is invalid");
  const { operator, reads } = query;
  if (
    operator !== undefined &&
    (typeof operator !== "string" || !/^[^\p{Cc}]{1,255}$/u.test(operator))
  )
    throw new BadRequestException("Audit operator is invalid");
  if (reads !== undefined && reads !== "include")
    throw new BadRequestException("Audit reads filter is invalid");
  const from =
    query.from === undefined ? undefined : isoTimestamp(query.from, "from");
  const to = query.to === undefined ? undefined : isoTimestamp(query.to, "to");
  if (from && to && from >= to)
    throw new BadRequestException("Audit from must be earlier than to");
  const exact = (key: string) => {
    const value = query[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value || value.length > 255 || /[\p{Cc}\p{Cf}]/u.test(value))
      throw new BadRequestException(`Audit ${key} is invalid`);
    return value;
  };
  const outcome = exact("outcome");
  if (outcome !== undefined && !["SUCCESS", "DENIED", "FAILED"].includes(outcome))
    throw new BadRequestException("Audit outcome is invalid");
  return {
    tenantId:
      query.tenantId === undefined
        ? undefined
        : uuid(query.tenantId, "workspace"),
    operator: operator as string | undefined,
    action: exact("action"),
    outcome: outcome as "SUCCESS" | "DENIED" | "FAILED" | undefined,
    targetType: exact("targetType"),
    targetId: exact("targetId"),
    includeReads: reads === "include",
    from,
    to,
  };
}

function auditExportFormat(value: unknown): "csv" | "json" {
  if (value === undefined || value === "csv") return "csv";
  if (value === "json") return "json";
  throw new BadRequestException("Audit export format is invalid");
}

function auditCursor(value: unknown) {
  if (value === undefined) return undefined;
  const match =
    typeof value === "string" && value.length <= 80
      ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))~(.+)$/u.exec(
          value,
        )
      : null;
  if (!match || !Number.isFinite(Date.parse(match[1]!)))
    throw new BadRequestException("Audit cursor is invalid");
  return { time: match[1]!, id: uuid(match[2], "cursor ID") };
}
