import { Controller, Get, Header, Query, Req } from "@nestjs/common";
import { API_DEFAULT_PAGE_SIZE } from "@wasalx/core/developer-api";
import type { QueryResultRow } from "pg";
import { ApiKeyRoute, type ApiKeyRequest } from "./api-key.js";
import { DatabaseService } from "./database.service.js";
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
