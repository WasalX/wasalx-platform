import { createHash } from "node:crypto";
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  Headers,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import { API_DEFAULT_PAGE_SIZE, API_VERSION } from "@wasalx/core/developer-api";
import type { QueryResultRow } from "pg";
import { ApiKeyRoute, type ApiKeyRequest } from "./api-key.js";
import { DatabaseService } from "./database.service.js";
import { requireOperationKey } from "./idempotent-operation.js";
import {
  listCursor,
  listLimit,
  takeListPage,
  type ListPageQuery,
} from "./list-pagination.js";

/**
 * The customer API. Its fields are listed in API_OPERATIONS and are a contract:
 * add fields freely, never rename or remove one. The workspace is always the key's own.
 */
@Controller("api/v1")
export class PublicApiController {
  constructor(private readonly database: DatabaseService) {}

  @Get("connections")
  @ApiKeyRoute("connection:read")
  @Header("X-API-Version", API_VERSION)
  @Header("Cache-Control", "no-store")
  connections(
    @Req() request: ApiKeyRequest,
    @Query() query: ListPageQuery = {},
  ) {
    return this.page(
      request,
      query,
      `SELECT connection.id,connection.name,lower(connection.provider) AS provider,
        connection.phone_e164 AS phone_number,lower(connection.state) AS status,connection.created_at,connection.updated_at
       FROM connections connection
      WHERE connection.tenant_id=$1 AND ($2::uuid IS NULL OR connection.id>$2)
      ORDER BY connection.id LIMIT $3`,
    );
  }

  @Get("groups")
  @ApiKeyRoute("group:read")
  @Header("X-API-Version", API_VERSION)
  @Header("Cache-Control", "no-store")
  groups(@Req() request: ApiKeyRequest, @Query() query: ListPageQuery = {}) {
    return this.page(
      request,
      query,
      `SELECT item.id,item.connection_id,COALESCE(item.wasalx_name,item.display_name) AS name,
        CASE WHEN item.participant_count_known THEN item.participant_count END AS participant_count,item.updated_at
       FROM whatsapp_groups item
      WHERE item.tenant_id=$1 AND ($2::uuid IS NULL OR item.id>$2)
      ORDER BY item.id LIMIT $3`,
    );
  }

  @Get("cases")
  @ApiKeyRoute("case:read")
  @Header("X-API-Version", API_VERSION)
  @Header("Cache-Control", "no-store")
  cases(@Req() request: ApiKeyRequest, @Query() query: ListPageQuery = {}) {
    return this.page(
      request,
      query,
      `SELECT item.id,binding.whatsapp_group_id AS group_id,item.normalized_reference AS reference,
        item.zammad_ticket_id AS ticket_id,item.zammad_ticket_number AS ticket_number,lower(item.state) AS status,
        item.created_at,item.updated_at
       FROM case_correlations item
       JOIN group_bindings binding ON binding.tenant_id=item.tenant_id AND binding.id=item.group_binding_id
      WHERE item.tenant_id=$1 AND ($2::uuid IS NULL OR (item.created_at,item.id)<(
        SELECT previous.created_at,previous.id FROM case_correlations previous WHERE previous.tenant_id=$1 AND previous.id=$2))
      ORDER BY item.created_at DESC,item.id DESC LIMIT $3`,
    );
  }

  @Get("deliveries")
  @ApiKeyRoute("delivery:read")
  @Header("X-API-Version", API_VERSION)
  @Header("Cache-Control", "no-store")
  deliveries(
    @Req() request: ApiKeyRequest,
    @Query() query: ListPageQuery = {},
  ) {
    return this.page(
      request,
      query,
      `SELECT item.id,item.connection_id,item.zammad_ticket_id AS ticket_id,
        app.public_delivery_status(item.state) AS status,item.attempts,item.created_at,item.updated_at
       FROM delivery_outbox item
      WHERE item.tenant_id=$1 AND ($2::uuid IS NULL OR (item.created_at,item.id)<(
        SELECT previous.created_at,previous.id FROM delivery_outbox previous WHERE previous.tenant_id=$1 AND previous.id=$2))
      ORDER BY item.created_at DESC,item.id DESC LIMIT $3`,
    );
  }

  @Get("audit-events")
  @ApiKeyRoute("audit:read")
  @Header("X-API-Version", API_VERSION)
  @Header("Cache-Control", "no-store")
  auditEvents(
    @Req() request: ApiKeyRequest,
    @Query() query: ListPageQuery = {},
  ) {
    // Saved values are left out: the API answers who did what, not what it contained.
    return this.page(
      request,
      query,
      `SELECT item.id,item.action,item.actor_type,item.actor_id,item.target_type,item.target_id,item.created_at
       FROM audit_events item
      WHERE item.tenant_id=$1 AND ($2::uuid IS NULL OR (item.created_at,item.id)<(
        SELECT previous.created_at,previous.id FROM audit_events previous WHERE previous.tenant_id=$1 AND previous.id=$2))
      ORDER BY item.created_at DESC,item.id DESC LIMIT $3`,
    );
  }

  /**
   * Adds a staff-only note. The note ID is derived from the idempotency key so the
   * existing RLS-protected group_notes table supplies the durable receipt without
   * introducing another customer-API table.
   */
  @Post("groups/:groupId/notes")
  @ApiKeyRoute("group:write")
  @Header("X-API-Version", API_VERSION)
  async addGroupNote(
    @Req() request: ApiKeyRequest,
    @Param("groupId") groupId: string,
    @Headers("idempotency-key") idempotencyHeader: string | undefined,
    @Body() body: unknown,
  ) {
    if (!UUID.test(groupId))
      throw new BadRequestException("Group ID is invalid");
    const key = requireOperationKey(idempotencyHeader);
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new BadRequestException("Note is invalid");
    const input = body as Record<string, unknown>;
    if (
      Object.keys(input).some((field) => field !== "text") ||
      typeof input.text !== "string"
    )
      throw new BadRequestException("Note is invalid");
    const text = input.text.replace(/\r\n?/gu, "\n").trim();
    if (!text || [...text].length > 4096 || /[^\P{Cc}\t\n]/u.test(text))
      throw new BadRequestException("Note is invalid");
    const id = idempotencyUuid(key);
    const tenantId = request.apiKey.tenantId;
    return this.database.withTenant(tenantId, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        [`customer-api:group-note:${tenantId}:${key}`],
      );
      const group = (
        await client.query(
          `SELECT 1
             FROM whatsapp_groups group_record
             JOIN tenant_settings tenant
               ON tenant.tenant_id=group_record.tenant_id
             JOIN group_workspace_settings workspace
               ON workspace.tenant_id=group_record.tenant_id
              AND workspace.whatsapp_group_id=group_record.id
            WHERE group_record.tenant_id=$1
              AND group_record.id=$2
              AND tenant.group_workspace_enabled
              AND workspace.capture_enabled
            FOR SHARE OF group_record,tenant,workspace`,
          [tenantId, groupId.toLowerCase()],
        )
      ).rows[0];
      if (!group) throw new NotFoundException("Group was not found");
      const existing = (
        await client.query<{
          id: string;
          whatsapp_group_id: string;
          body: string;
          created_at: Date;
        }>(
          "SELECT id,whatsapp_group_id,body,created_at FROM group_notes WHERE tenant_id=$1 AND id=$2",
          [tenantId, id],
        )
      ).rows[0];
      if (existing) {
        if (
          existing.whatsapp_group_id !== groupId.toLowerCase() ||
          existing.body !== text
        )
          throw new ConflictException(
            "The Idempotency-Key was already used for another note",
          );
        return {
          id: existing.id,
          group_id: existing.whatsapp_group_id,
          text: existing.body,
          created_at: existing.created_at,
          duplicate: true,
        };
      }
      const created = (
        await client.query<{
          id: string;
          whatsapp_group_id: string;
          body: string;
          created_at: Date;
        }>(
          `INSERT INTO group_notes (tenant_id,id,whatsapp_group_id,author_user_id,author_name,body)
           VALUES ($1,$2,$3,NULL,'Customer API',$4) RETURNING id,whatsapp_group_id,body,created_at`,
          [tenantId, id, groupId.toLowerCase(), text],
        )
      ).rows[0]!;
      await client.query(
        `INSERT INTO audit_events
          (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
         VALUES ($1,'API_KEY',$2,'customer_api.group_note_added','whatsapp_group',$3,$4,$5)`,
        [
          tenantId,
          request.apiKey.id,
          groupId.toLowerCase(),
          { note_id: id },
          String(request.id),
        ],
      );
      return {
        id: created.id,
        group_id: created.whatsapp_group_id,
        text: created.body,
        created_at: created.created_at,
        duplicate: false,
      };
    });
  }

  private async page(
    request: ApiKeyRequest,
    query: ListPageQuery,
    sql: string,
  ) {
    const limit = listLimit(query.limit ?? String(API_DEFAULT_PAGE_SIZE));
    const rows = await this.database.rows<QueryResultRow & { id: string }>(
      request.apiKey.tenantId,
      sql,
      [request.apiKey.tenantId, listCursor(query.cursor), limit + 1],
    );
    const page = takeListPage(rows, limit, (row) => row.id);
    return { data: page.items, next_cursor: page.next_cursor };
  }
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function idempotencyUuid(key: string) {
  const bytes = createHash("sha256").update(key).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
