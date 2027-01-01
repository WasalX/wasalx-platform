import { randomBytes, randomUUID } from "node:crypto";
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  API_KEY_LIFETIME_DAYS,
  API_KEY_PREFIX,
  isApiKeyScope,
  isWebhookEventType,
  isWebhookState,
  webhookReplay,
  webhookSettings,
  WEBHOOK_LIMITS,
  MAX_ACTIVE_API_KEYS,
  MAX_WEBHOOK_ENDPOINTS,
  parseWebhookUrl,
  WEBHOOK_ALERT_FAILURES,
  WEBHOOK_SECRET_OVERLAP_HOURS,
  WEBHOOK_SECRET_PREFIX,
  WEBHOOK_TEST_EVENT,
} from "@wasalx/core/developer-api";
import { isUUID } from "class-validator";
import type { FastifyReply } from "fastify";
import type { PoolClient } from "pg";
import { apiKeyDigest } from "./api-key.js";
import { appendAudit, auditRequestMetadata } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import {
  listCursor,
  listLimit,
  takeListPage,
  withListCursor,
  type ListPageQuery,
} from "./list-pagination.js";
import { resolveNotification } from "./notifications.js";
import { Requires } from "./permission.guard.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { can } from "./rbac.js";
import { SecretProvisioningService } from "./secret-provisioning.service.js";
import type { AuthenticatedRequest, Principal } from "./types.js";

type EndpointRow = {
  id: string;
  url: string;
  description: string;
  event_types: string[];
  state: "ACTIVE" | "PAUSED";
  version: string | number;
  consecutive_failures: number;
  circuit_state: "CLOSED" | "OPEN" | "HALF_OPEN";
  failure_threshold: number;
  circuit_cooldown_seconds: number;
};
const KEY_COLUMNS =
  "item.id,item.name,item.key_hint,item.scopes,item.expires_at,item.last_used_at,item.created_at,item.revoked_at,item.overlap_expires_at,item.rate_limit_per_minute,item.request_count,item.error_count,item.quota_exceeded_count";
const ENDPOINT_COLUMNS = `item.id,item.url,item.description,item.event_types,item.state,item.version::integer AS version,
  item.circuit_state,item.circuit_opened_at,item.circuit_retry_at,item.failure_threshold,item.circuit_cooldown_seconds,
  item.delivered_count,item.failed_count,item.last_duration_ms,
  (SELECT count(*) FROM webhook_deliveries d WHERE d.tenant_id=item.tenant_id AND d.endpoint_id=item.id
    AND d.state='DEAD_LETTER') AS dlq_count,
  item.consecutive_failures,item.last_success_at,item.last_failure_at,item.created_at,item.updated_at`;

const REQUEUE = `state='PENDING',attempts=0,available_at=now(),completed_at=NULL,dead_lettered_at=NULL,dead_letter_reason=NULL`;
const RESET = `circuit_revision=item.circuit_revision+1,circuit_state='CLOSED',consecutive_failures=0,circuit_opened_at=NULL,circuit_retry_at=NULL`;

/** Staff side of the customer API: keys, webhook endpoints and their delivery log. */
@Controller("v1/developer")
export class DeveloperController {
  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: SecretProvisioningService,
  ) {}

  @Get("api-keys")
  @Requires("developer:read")
  async listKeys(
    @Req() request: AuthenticatedRequest,
    @Query() query: ListPageQuery = {},
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    const limit = listLimit(query.limit ?? "100");
    const { tenantId } = request.principal;
    const rows = await this.database.rows<{ id: string }>(
      tenantId,
      `SELECT ${KEY_COLUMNS},creator.display_name AS created_by_name
        FROM api_keys item LEFT JOIN users creator ON creator.id=item.created_by
       WHERE item.tenant_id=$1 AND ($2::uuid IS NULL OR (item.created_at,item.id)<(
         SELECT previous.created_at,previous.id FROM api_keys previous WHERE previous.tenant_id=$1 AND previous.id=$2))
       ORDER BY item.created_at DESC,item.id DESC LIMIT $3`,
      [tenantId, listCursor(query.cursor), limit + 1],
    );
    return withListCursor(
      reply,
      takeListPage(rows, limit, (row) => row.id),
    );
  }

  /** The only answer that ever contains the key. */
  @Post("api-keys")
  @Requires("developer:write")
  @Header("Cache-Control", "no-store")
  async createKey(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const { principal } = request;
    const input = record(body, ["name", "scopes", "expiresInDays", "rateLimitPerMinute"]);
    const name = label(input.name, 100, "Key name");
    if (!name) throw new BadRequestException("Key name is required");
    const scopes = uniqueList(
      input.scopes,
      isApiKeyScope,
      "Choose at least one permission from the list",
    );
    // A key can never read more than the person who makes it.
    if (scopes.some((scope) => !can(principal.role, scope)))
      throw new ForbiddenException(
        "You can only give a key permissions you have",
      );
    const days = input.expiresInDays;
    if (
      days !== null &&
      !(API_KEY_LIFETIME_DAYS as readonly unknown[]).includes(days)
    )
      throw new BadRequestException("Choose one of the listed expiry times");
    const rateLimitPerMinute = apiKeyRateLimit(input.rateLimitPerMinute);
    const key = API_KEY_PREFIX + randomBytes(32).toString("base64url");
    return this.database.withTenant(principal.tenantId, async (client) => {
      await requirePrivilegedAuthentication(
        client,
        principal,
        "creating an API key",
      );
      await lockDeveloperSettings(client, principal);
      const policy = (await client.query<{ api_key_non_expiring_allowed: boolean }>(
        "SELECT api_key_non_expiring_allowed FROM tenant_settings WHERE tenant_id=$1",
        [principal.tenantId],
      )).rows[0];
      if (days === null && policy && !policy.api_key_non_expiring_allowed)
        throw new BadRequestException({
          statusCode: 400,
          code: "API_KEY_NON_EXPIRING_DISABLED",
          message: "This workspace requires an expiry date for API keys.",
        });
      await requireKeyCapacity(client, principal.tenantId);
      const created = (
        await client.query<{ id: string }>(
          `INSERT INTO api_keys AS item (tenant_id,name,key_sha256,key_hint,scopes,expires_at,rate_limit_per_minute,created_by)
        VALUES ($1,$2,$3,$4,$5,now()+make_interval(days=>$6),$7,$8) RETURNING ${KEY_COLUMNS}`,
          [
            principal.tenantId,
            name,
            apiKeyDigest(key),
            `${key.slice(0, 8)}…${key.slice(-4)}`,
            scopes,
            days,
            rateLimitPerMinute,
            principal.userId,
          ],
        )
      ).rows[0]!;
      await appendAudit(client, principal, {
        action: "developer.api_key_created",
        targetType: "api_key",
        targetId: created.id,
        requestId: String(request.id),
        newValue: { name, scopes, expiresInDays: days, rateLimitPerMinute },
      });
      return { ...created, key };
    });
  }

  @Post("api-keys/:id/rotate")
  @Requires("developer:write")
  @Header("Cache-Control", "no-store")
  async rotateKey(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
    @Body() body: unknown,
  ) {
    const { principal } = request;
    const id = uuid(rawId);
    const input = record(body ?? {}, ["rateLimitPerMinute"]);
    const requestedRateLimit = input.rateLimitPerMinute === undefined
      ? undefined
      : apiKeyRateLimit(input.rateLimitPerMinute);
    const key = API_KEY_PREFIX + randomBytes(32).toString("base64url");
    return this.database.withTenant(principal.tenantId, async (client) => {
      await requirePrivilegedAuthentication(client, principal, "rotating an API key");
      await lockDeveloperSettings(client, principal);
      const previous = (await client.query<{
        id: string; name: string; scopes: string[]; expires_at: Date | null;
        revoked_at: Date | null; expired: boolean; rate_limit_per_minute: number | null;
      }>(
        `SELECT id,name,scopes,expires_at,revoked_at,
                (expires_at IS NOT NULL AND expires_at<=now()) AS expired,
                rate_limit_per_minute
           FROM api_keys WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [principal.tenantId, id],
      )).rows[0];
      if (!previous) throw new NotFoundException("API key was not found");
      if (previous.revoked_at || previous.expired)
        throw new ConflictException({
          statusCode: 409,
          code: "API_KEY_NOT_ACTIVE",
          message: "Only an active API key can be rotated.",
        });
      const policy = (await client.query<{ api_key_non_expiring_allowed: boolean; api_key_rotation_grace_seconds: number }>(
        "SELECT api_key_non_expiring_allowed,api_key_rotation_grace_seconds FROM tenant_settings WHERE tenant_id=$1",
        [principal.tenantId],
      )).rows[0];
      if (previous.expires_at === null && policy && !policy.api_key_non_expiring_allowed)
        throw new BadRequestException({
          statusCode: 400,
          code: "API_KEY_NON_EXPIRING_DISABLED",
          message: "This workspace requires an expiry date for API keys.",
        });
      const graceSeconds = policy?.api_key_rotation_grace_seconds ?? 3600;
      // Zero grace replaces one usable key in place, even at the ceiling.
      if (graceSeconds > 0) await requireKeyCapacity(client, principal.tenantId);
      const rateLimitPerMinute = requestedRateLimit === undefined
        ? previous.rate_limit_per_minute
        : requestedRateLimit;
      const created = (await client.query<{ id: string }>(
        `INSERT INTO api_keys AS item (tenant_id,name,key_sha256,key_hint,scopes,expires_at,rate_limit_per_minute,created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${KEY_COLUMNS}`,
        [
          principal.tenantId,
          previous.name,
          apiKeyDigest(key),
          `${key.slice(0, 8)}…${key.slice(-4)}`,
          previous.scopes,
          previous.expires_at,
          rateLimitPerMinute,
          principal.userId,
        ],
      )).rows[0]!;
      await client.query(
        `UPDATE api_keys
            SET revoked_at=now(),
                overlap_expires_at=CASE WHEN $3>0 THEN now()+make_interval(secs=>$3) ELSE NULL END,
                successor_id=$4
          WHERE tenant_id=$1 AND id=$2`,
        [principal.tenantId, id, graceSeconds, created.id],
      );
      await appendAudit(client, principal, {
        action: "developer.api_key_rotated",
        targetType: "api_key",
        targetId: id,
        requestId: String(request.id),
        previousValue: { name: previous.name, rateLimitPerMinute: previous.rate_limit_per_minute },
        newValue: { successorId: created.id, overlapSeconds: graceSeconds, rateLimitPerMinute },
      });
      return { ...created, key, rotated_from: id, overlap_seconds: graceSeconds };
    });
  }

  @Delete("api-keys/:id")
  @Requires("developer:write")
  async revokeKey(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
  ) {
    const { principal } = request;
    const id = uuid(rawId);
    return this.database.withTenant(principal.tenantId, async (client) => {
      await lockDeveloperSettings(client, principal);
      const key = (
        await client.query<{ name: string; revoked_at: Date | null }>(
          "SELECT name,revoked_at FROM api_keys WHERE tenant_id=$1 AND id=$2",
          [principal.tenantId, id],
        )
      ).rows[0];
      if (!key) throw new NotFoundException("API key was not found");
      const revoked = await client.query(
        `UPDATE api_keys SET revoked_at=COALESCE(revoked_at,now()),overlap_expires_at=NULL
          WHERE tenant_id=$1 AND id=$2 AND (revoked_at IS NULL OR overlap_expires_at>now())`,
        [principal.tenantId, id],
      );
      if (revoked.rowCount)
        await appendAudit(client, principal, {
          action: "developer.api_key_revoked",
          targetType: "api_key",
          targetId: id,
          requestId: String(request.id),
          previousValue: { name: key.name },
        });
      return { id, revoked: true };
    });
  }

  @Get("webhooks")
  @Requires("developer:read")
  async listEndpoints(@Req() request: AuthenticatedRequest) {
    const { tenantId, role } = request.principal;
    const rows = await this.database.rows<EndpointRow>(
      tenantId,
      `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints item WHERE item.tenant_id=$1 ORDER BY item.created_at,item.id`,
      [tenantId],
    );
    return rows.map((row) =>
      presentEndpoint(row, can(role, "developer:write")),
    );
  }

  /** The signing secret is shown here and after a replacement, and never again. */
  @Post("webhooks")
  @Requires("developer:write")
  @Header("Cache-Control", "no-store")
  async createEndpoint(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ) {
    const { principal } = request;
    const input = record(body, ["url", "description", "eventTypes", "failureThreshold", "circuitCooldownSeconds"]);
    const { url, description, eventTypes, failureThreshold, circuitCooldownSeconds } = endpointInput(input);
    const id = randomUUID();
    return this.withNewSecret(principal, id, async (client, storeSecret) => {
      await requirePrivilegedAuthentication(
        client,
        principal,
        "adding a webhook",
      );
      await lockDeveloperSettings(client, principal);
      const count = (
        await client.query<{ count: number }>(
          "SELECT count(*)::integer AS count FROM webhook_endpoints WHERE tenant_id=$1",
          [principal.tenantId],
        )
      ).rows[0]!.count;
      if (count >= MAX_WEBHOOK_ENDPOINTS)
        throw new ConflictException({
          statusCode: 409,
          code: "WEBHOOK_LIMIT",
          message: `A workspace can have ${MAX_WEBHOOK_ENDPOINTS} webhooks. Delete one first.`,
        });
      const created = (
        await client.query<EndpointRow>(
          `INSERT INTO webhook_endpoints AS item (id,tenant_id,url,description,event_types,created_by,failure_threshold,circuit_cooldown_seconds)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${ENDPOINT_COLUMNS}`,
          [
            id,
            principal.tenantId,
            url,
            description,
            eventTypes,
            principal.userId,
            failureThreshold ?? WEBHOOK_LIMITS.failureThreshold.initial,
            circuitCooldownSeconds ?? WEBHOOK_LIMITS.circuitCooldownSeconds.initial,
          ],
        )
      ).rows[0]!;
      await this.audit(
        client,
        request,
        "developer.webhook_created",
        id,
        undefined,
        auditView(created),
      );
      return { ...created, signing_secret: await storeSecret() };
    });
  }

  @Patch("webhooks/:id")
  @Requires("developer:write")
  async updateEndpoint(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
    @Body() body: unknown,
  ) {
    const { principal } = request;
    const id = uuid(rawId);
    const input = record(body, [
      "url",
      "description",
      "eventTypes",
      "failureThreshold",
      "circuitCooldownSeconds",
      "state",
      "expectedVersion",
    ]);
    const { url, description, eventTypes, failureThreshold, circuitCooldownSeconds } = endpointInput(input);
    if (input.state !== "ACTIVE" && input.state !== "PAUSED")
      throw new BadRequestException("Webhook state is invalid");
    if (!Number.isSafeInteger(input.expectedVersion))
      throw new BadRequestException("Webhook version is required");
    return this.database.withTenant(principal.tenantId, async (client) => {
      const previous = await lockEndpoint(client, principal, id);
      if (previous.url !== url)
        await requirePrivilegedAuthentication(
          client,
          principal,
          "changing a webhook address",
        );
      if (Number(previous.version) !== input.expectedVersion)
        throw new ConflictException({
          statusCode: 409,
          code: "VERSION_CONFLICT",
          message: "The webhook changed. Reload and try again.",
        });
      const reset = previous.url !== url || previous.state !== input.state;
      const updated = (
        await client.query<EndpointRow>(
          `UPDATE webhook_endpoints AS item
          SET url=$3,description=$4,event_types=$5,state=$6,version=item.version+1,updated_at=now(),
              failure_threshold=$7,circuit_cooldown_seconds=$8${reset ? `,${RESET}` : ""}
        WHERE item.tenant_id=$1 AND item.id=$2 RETURNING ${ENDPOINT_COLUMNS}`,
          [principal.tenantId, id, url, description, eventTypes, input.state,
            failureThreshold ?? previous.failure_threshold, circuitCooldownSeconds ?? previous.circuit_cooldown_seconds],
        )
      ).rows[0]!;
      if (reset)
        await resolveFailureAlert(client, previous);
      await this.audit(
        client,
        request,
        "developer.webhook_updated",
        id,
        auditView(previous),
        auditView(updated),
      );
      return updated;
    });
  }

  @Delete("webhooks/:id")
  @Requires("developer:write")
  async deleteEndpoint(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
  ) {
    const { principal } = request;
    const id = uuid(rawId);
    return this.database.withTenant(principal.tenantId, async (client) => {
      const previous = await lockEndpoint(client, principal, id);
      await client.query(
        "DELETE FROM webhook_endpoints WHERE tenant_id=$1 AND id=$2",
        [principal.tenantId, id],
      );
      await resolveFailureAlert(client, previous);
      await this.audit(
        client,
        request,
        "developer.webhook_deleted",
        id,
        auditView(previous),
      );
      return { id, deleted: true };
    });
  }

  /** The old secret keeps signing beside the new one for a day. */
  @Post("webhooks/:id/secret")
  @Requires("developer:write")
  @Header("Cache-Control", "no-store")
  async replaceSecret(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
  ) {
    const { principal } = request;
    const id = uuid(rawId);
    return this.withNewSecret(principal, id, async (client, storeSecret) => {
      await requirePrivilegedAuthentication(
        client,
        principal,
        "replacing a signing secret",
      );
      await lockEndpoint(client, principal, id);
      // Only the newest secret overlaps; one already being replaced stops now.
      await client.query(
        `UPDATE webhook_signing_secrets
          SET expires_at=CASE WHEN expires_at IS NULL THEN now()+make_interval(hours=>$3) ELSE least(expires_at,now()) END
        WHERE tenant_id=$1 AND endpoint_id=$2`,
        [principal.tenantId, id, WEBHOOK_SECRET_OVERLAP_HOURS],
      );
      await this.audit(
        client,
        request,
        "developer.webhook_secret_replaced",
        id,
      );
      return {
        id,
        signing_secret: await storeSecret(),
        overlap_hours: WEBHOOK_SECRET_OVERLAP_HOURS,
      };
    });
  }

  @Post("webhooks/:id/test")
  @Requires("developer:write")
  @HttpCode(202)
  async sendTest(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
  ) {
    const { principal } = request;
    const id = uuid(rawId);
    return this.database.withTenant(principal.tenantId, async (client) => {
      const endpoint = await lockEndpoint(client, principal, id);
      requireActive(endpoint);
      const waiting = await client.query(
        "SELECT 1 FROM webhook_deliveries WHERE tenant_id=$1 AND endpoint_id=$2 AND event_type=$3 AND created_at>now()-interval '10 seconds'",
        [principal.tenantId, id, WEBHOOK_TEST_EVENT],
      );
      if (waiting.rowCount)
        throw new ConflictException({
          statusCode: 409,
          code: "TEST_ALREADY_SENT",
          message: "A test was just sent. Wait a few seconds.",
        });
      const eventId = randomUUID();
      const delivery = (
        await client.query<{ id: string }>(
          `INSERT INTO webhook_deliveries (tenant_id,endpoint_id,event_id,event_type,payload)
        VALUES ($1,$2,$3,$4,$5) RETURNING id`,
          [
            principal.tenantId,
            id,
            eventId,
            WEBHOOK_TEST_EVENT,
            {
              id: eventId,
              type: WEBHOOK_TEST_EVENT,
              created_at: new Date().toISOString(),
              data: {},
            },
          ],
        )
      ).rows[0]!;
      await this.audit(client, request, "developer.webhook_test_queued", id, null, { deliveryId: delivery.id });
      return { id: delivery.id };
    });
  }

  @Get("webhooks/:id/deliveries")
  @Requires("developer:read")
  async listDeliveries(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
    @Query() query: ListPageQuery & { state?: unknown } = {},
    @Res({ passthrough: true }) reply?: FastifyReply,
  ) {
    const { tenantId } = request.principal;
    if (query.state !== undefined && !isWebhookState(query.state)) throw new BadRequestException("Invalid delivery state");
    const limit = listLimit(query.limit ?? "50");
    const rows = await this.database.rows<{ id: string }>(
      tenantId,
      `SELECT item.id,item.event_id,item.event_type,item.payload,item.state,item.attempts,item.dead_lettered_at,item.dead_letter_reason,
        item.available_at,item.response_status,item.error_code,item.duration_ms,item.last_attempt_at,item.completed_at,item.created_at
       FROM webhook_deliveries item
      WHERE item.tenant_id=$1 AND item.endpoint_id=$2 AND ($5::text IS NULL OR item.state=$5) AND ($3::uuid IS NULL OR (item.created_at,item.id)<(
        SELECT previous.created_at,previous.id FROM webhook_deliveries previous WHERE previous.tenant_id=$1 AND previous.endpoint_id=$2 AND previous.id=$3))
      ORDER BY item.created_at DESC,item.id DESC LIMIT $4`,
      [tenantId, uuid(rawId), listCursor(query.cursor), limit + 1, query.state],
    );
    return withListCursor(
      reply,
      takeListPage(rows, limit, (row) => row.id),
    );
  }

  @Post("webhooks/:id/deliveries/:deliveryId/resend")
  @Requires("developer:write")
  @HttpCode(202)
  async resend(
    @Req() request: AuthenticatedRequest,
    @Param("id") rawId: string,
    @Param("deliveryId") rawDeliveryId: string,
  ) {
    const { principal } = request;
    const id = uuid(rawId);
    const deliveryId = uuid(rawDeliveryId);
    return this.database.withTenant(principal.tenantId, async (client) => {
      requireActive(await lockEndpoint(client, principal, id));
      const queued = await client.query(
        `UPDATE webhook_deliveries SET ${REQUEUE}
        WHERE tenant_id=$1 AND endpoint_id=$2 AND id=$3 AND state IN ('SUCCEEDED','FAILED','DEAD_LETTER')`,
        [principal.tenantId, id, deliveryId],
      );
      if (!queued.rowCount)
        throw new ConflictException({
          statusCode: 409,
          code: "DELIVERY_NOT_FINISHED",
          message:
            "This event is already waiting to be sent, or is no longer in the log.",
        });
      await this.audit(
        client,
        request,
        "developer.webhook_event_resent",
        id,
        undefined,
        { deliveryId },
      );
      return { id: deliveryId };
    });
  }

  @Post("webhooks/:id/deliveries/replay")
  @Requires("developer:write")
  @HttpCode(202)
  async replay(@Req() request: AuthenticatedRequest, @Param("id") rawId: string, @Body() body: unknown) {
    const { principal } = request;
    const id = uuid(rawId);
    const input = webhookReplay(record(body === undefined ? {} : body, ["state", "deliveryIds", "limit"]));
    if (!input) throw new BadRequestException("Invalid replay options");
    return this.database.withTenant(principal.tenantId, async (client) => {
      const endpoint = await lockEndpoint(client, principal, id);
      requireActive(endpoint);
      if (endpoint.circuit_state === "OPEN")
        throw new ConflictException({ statusCode: 409, code: "WEBHOOK_CIRCUIT_OPEN", message: "Reset the circuit first." });
      const { rows } = await client.query<{ id: string }>(
        `WITH selected AS (
          SELECT id FROM webhook_deliveries WHERE tenant_id=$1 AND endpoint_id=$2 AND state=$3
            AND ($4::uuid[] IS NULL OR id=ANY($4))
          ORDER BY dead_lettered_at,id LIMIT $5 FOR UPDATE SKIP LOCKED
        )
        UPDATE webhook_deliveries d SET ${REQUEUE} FROM selected
        WHERE d.tenant_id=$1 AND d.endpoint_id=$2 AND d.id=selected.id RETURNING d.id`,
        [principal.tenantId, id, input.state, input.deliveryIds, input.limit],
      );
      const ids = rows.map(row => row.id);
      await this.audit(client, request, "developer.webhook_dlq_replayed", id, undefined, { count: ids.length, deliveryIds: ids });
      return { replayed: ids.length, ids };
    });
  }

  @Post("webhooks/:id/circuit/reset")
  @Requires("developer:write")
  @HttpCode(200)
  async resetCircuit(@Req() request: AuthenticatedRequest, @Param("id") rawId: string) {
    const { principal } = request;
    const id = uuid(rawId);
    return this.database.withTenant(principal.tenantId, async (client) => {
      const previous = await lockEndpoint(client, principal, id);
      const updated = (await client.query<EndpointRow>(
        `UPDATE webhook_endpoints AS item SET ${RESET},updated_at=now()
         WHERE item.tenant_id=$1 AND item.id=$2 RETURNING ${ENDPOINT_COLUMNS}`,
        [principal.tenantId, id],
      )).rows[0]!;
      await resolveFailureAlert(client, previous);
      await this.audit(client, request, "developer.webhook_circuit_reset", id, { state: previous.circuit_state }, { state: updated.circuit_state });
      return updated;
    });
  }

  private audit(
    client: PoolClient,
    request: AuthenticatedRequest,
    action: string,
    targetId: string,
    previousValue?: unknown,
    newValue?: unknown,
  ) {
    return appendAudit(client, request.principal, {
      action,
      targetType: "webhook_endpoint",
      targetId,
      requestId: String(request.id),
      metadata: auditRequestMetadata(request, "developer"),
      previousValue,
      newValue,
    });
  }

  /** Stores the secret as the last step of the transaction, and removes it again if the transaction fails. */
  private async withNewSecret<T>(
    principal: Principal,
    endpointId: string,
    operation: (
      client: PoolClient,
      storeSecret: () => Promise<string>,
    ) => Promise<T>,
  ) {
    const secretId = randomUUID();
    const reference = `secret://tenants/${principal.tenantId}/webhook-endpoints/${endpointId}/${secretId}`;
    let attempted = false;
    try {
      return await this.database.withTenant(principal.tenantId, (client) =>
        operation(client, async () => {
          const secret =
            WEBHOOK_SECRET_PREFIX + randomBytes(32).toString("base64");
          await client.query(
            "INSERT INTO webhook_signing_secrets (id,tenant_id,endpoint_id,secret_reference) VALUES ($1,$2,$3,$4)",
            [secretId, principal.tenantId, endpointId, reference],
          );
          attempted = true;
          try {
            await this.secrets.storeWebhookSigningSecret(reference, secret);
          } catch {
            throw new ServiceUnavailableException(
              "The signing secret could not be saved. Try again.",
            );
          }
          return secret;
        }),
      );
    } catch (error) {
      if (attempted)
        await this.secrets.deleteSecret(reference).catch(() => undefined);
      throw error;
    }
  }
}

/** Call under the tenant developer lock. Count the same credentials the resolver accepts. */
async function requireKeyCapacity(client: PoolClient, tenantId: string) {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM api_keys
      WHERE tenant_id=$1 AND (expires_at IS NULL OR expires_at>now())
        AND (revoked_at IS NULL OR (successor_id IS NOT NULL AND overlap_expires_at>now()))`,
    [tenantId],
  );
  if (rows[0]!.count >= MAX_ACTIVE_API_KEYS)
    throw new ConflictException({
      statusCode: 409,
      code: "API_KEY_LIMIT",
      message: `A workspace can have ${MAX_ACTIVE_API_KEYS} active keys. Revoke one first.`,
    });
}

function lockDeveloperSettings(client: PoolClient, principal: Principal) {
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `developer:${principal.tenantId}`,
  ]);
}

async function lockEndpoint(
  client: PoolClient,
  principal: Principal,
  id: string,
) {
  const row = (
    await client.query<EndpointRow>(
      `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints item WHERE item.tenant_id=$1 AND item.id=$2 FOR UPDATE`,
      [principal.tenantId, id],
    )
  ).rows[0];
  if (!row) throw new NotFoundException("Webhook was not found");
  return row;
}

/** The worker raises this alert; a new address, a pause or a deletion ends the problem. */
async function resolveFailureAlert(client: PoolClient, endpoint: EndpointRow) {
  if (endpoint.circuit_state !== "CLOSED" || endpoint.consecutive_failures >= WEBHOOK_ALERT_FAILURES)
    await resolveNotification(client, {
      kind: "webhook.failing",
      key: endpoint.id,
    });
}

function requireActive(endpoint: EndpointRow) {
  if (endpoint.state !== "ACTIVE")
    throw new ConflictException({
      statusCode: 409,
      code: "WEBHOOK_PAUSED",
      message: "Turn the webhook on first.",
    });
}

/** An address can carry a token in its path or query, so only people who manage webhooks see all of it. */
function presentEndpoint<T extends EndpointRow>(row: T, full: boolean) {
  return full ? row : { ...row, url: new URL(row.url).origin };
}

function auditView(row: EndpointRow) {
  return {
    origin: new URL(row.url).origin,
    eventTypes: row.event_types,
    state: row.state,
    failureThreshold: row.failure_threshold,
    circuitCooldownSeconds: row.circuit_cooldown_seconds,
  };
}

function endpointInput(input: Record<string, unknown>) {
  const settings = webhookSettings(input);
  if (!settings) throw new BadRequestException("Invalid circuit settings");
  const url = parseWebhookUrl(input.url);
  if (!url)
    throw new BadRequestException({
      statusCode: 400,
      code: "WEBHOOK_URL_INVALID",
      message:
        "Use a public https:// address without a port, sign-in details or a # part.",
    });
  return {
    ...settings,
    url,
    description: label(input.description ?? "", 200, "Description"),
    eventTypes: uniqueList(
      input.eventTypes,
      isWebhookEventType,
      "Choose at least one event from the list",
    ),
  };
}

function record(value: unknown, allowed: readonly string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new BadRequestException("The request contains unsupported fields");
  return value as Record<string, unknown>;
}

function label(value: unknown, maximum: number, name: string) {
  const text = typeof value === "string" ? value.trim() : null;
  if (text === null || text.length > maximum || /\p{Cc}/u.test(text))
    throw new BadRequestException(`${name} is invalid`);
  return text;
}

function uniqueList<T>(
  value: unknown,
  accepts: (item: unknown) => item is T,
  message: string,
) {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 50 ||
    !value.every(accepts)
  )
    throw new BadRequestException(message);
  return [...new Set(value)];
}

function apiKeyRateLimit(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 100_000)
    throw new BadRequestException("The API key rate limit must be a whole number from 1 to 100000");
  return value;
}

function uuid(value: string) {
  if (!isUUID(value)) throw new BadRequestException("The ID is invalid");
  return value.toLowerCase();
}
