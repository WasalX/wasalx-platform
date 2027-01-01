import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  Query,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import { recordAuthorizationAnomaly } from "@wasalx/observability";
import { appendAudit, recordSecurityEventBestEffort } from "./audit.js";
import {
  canDelegateBinding,
  canScoped,
  customRolePermissions,
  authorizationScopes,
  type AuthorizationScope,
  type Permission,
} from "./rbac.js";
import { Requires, RequiresBindingDelegation } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";
import { DatabaseService } from "./database.service.js";

import { isUuid } from "./auth.guard.js";
import { MAX_LIST_PAGE_SIZE, takeListPage } from "@wasalx/core/list-page";

function uuid(value: unknown) {
  if (typeof value !== "string" || !isUuid(value))
    throw new BadRequestException("Invalid identifier");
  return value;
}

type RoleRow = {
  id: string;
  name: string;
  permissions: Permission[];
  revision: number | string;
};
type BindingRow = {
  id: string;
  user_id: string;
  role_id: string;
  scope: AuthorizationScope;
  scope_id: string | null;
  revision: number | string;
};

const text = (value: unknown, field: string) => {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length < 1 ||
    value.length > (field === "role name" ? 80 : 128) ||
    [...value].some(
      (character) =>
        character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
    )
  )
    throw new BadRequestException(`Invalid ${field}`);
  return value;
};

function parsePermissions(value: unknown) {
  const permissions = Array.isArray(value) ? [...new Set(value)] : [];
  if (
    !permissions.length ||
    !permissions.every(
      (item): item is Permission =>
        typeof item === "string" &&
        customRolePermissions.some((allowed) => allowed === item),
    )
  )
    throw new BadRequestException("Invalid role permissions");
  return permissions;
}

function parseRevision(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new BadRequestException("Invalid expected revision");
  return value;
}

function requestId(request: AuthenticatedRequest) {
  return String(request.id);
}

function roleResult(row: RoleRow) {
  return { ...row, revision: Number(row.revision) };
}

function bindingResult(row: BindingRow) {
  return { ...row, revision: Number(row.revision) };
}

async function auditRole(
  client: PoolClient,
  request: AuthenticatedRequest,
  action: string,
  role: RoleRow,
  previousValue?: unknown,
) {
  await appendAudit(client, request.principal, {
    action,
    targetType: "custom_role",
    targetId: role.id,
    requestId: requestId(request),
    previousValue,
    newValue: {
      name: role.name,
      permissions: role.permissions,
      revision: Number(role.revision),
      scope: "TENANT",
    },
  });
}

async function auditBinding(
  client: PoolClient,
  request: AuthenticatedRequest,
  action: string,
  binding: BindingRow,
  previousValue?: unknown,
) {
  await appendAudit(client, request.principal, {
    action,
    targetType: "scoped_role_binding",
    targetId: binding.id,
    requestId: requestId(request),
    previousValue,
    newValue: {
      user_id: binding.user_id,
      role_id: binding.role_id,
      scope: binding.scope,
      scope_id: binding.scope_id,
      revision: Number(binding.revision),
    },
  });
}

type DenialAudit = {
  action: "authorization.role_denied" | "authorization.binding_denied";
  failureCode:
    | "tenant_role_admin_required"
    | "capability_escalation_denied"
    | "scope_delegation_denied";
  targetId: string;
  newValue: Record<string, unknown>;
};

class ScopedAuthorizationDeniedError extends Error {
  constructor(
    readonly clientMessage: string,
    readonly audit: DenialAudit,
  ) {
    super(clientMessage);
  }
}

function bindingScope(body: Record<string, unknown>) {
  const scope = text(body.scope, "scope") as AuthorizationScope;
  const scopeId = scope === "TENANT" ? null : text(body.scope_id, "scope id");
  if (
    !authorizationScopes.includes(scope) ||
    (scope === "TENANT" && body.scope_id != null)
  )
    throw new BadRequestException("Invalid scope");
  return { scope, scopeId };
}

@Controller("v1/authorization")
export class ScopedRbacController {
  constructor(private readonly database: DatabaseService) {}

  private async deny(
    request: AuthenticatedRequest,
    message: string,
    audit: DenialAudit,
  ): Promise<never> {
    recordAuthorizationAnomaly("tenant_api", audit.failureCode);
    await recordSecurityEventBestEffort(this.database, request, {
      tenantId: request.principal.tenantId,
      actorType: "USER",
      actorId: request.principal.userId,
      action: audit.action,
      targetType: "authorization",
      targetId: audit.targetId,
      metadata: {
        outcome: "DENIED",
        failureCode: audit.failureCode,
      },
      newValue: audit.newValue,
    });
    throw new ForbiddenException(message);
  }

  private async withTenantAuditingDenials<T>(
    request: AuthenticatedRequest,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.database.withTenant(
        request.principal.tenantId,
        operation,
      );
    } catch (error) {
      if (error instanceof ScopedAuthorizationDeniedError) {
        return this.deny(request, error.clientMessage, error.audit);
      }
      throw error;
    }
  }

  private async assertDelegation(
    request: AuthenticatedRequest,
    scope: AuthorizationScope,
    scopeId: string | null,
    targetId: string,
    roleId: string,
    userId: string,
  ) {
    if (!canDelegateBinding(request.principal, scope, scopeId))
      await this.deny(request, "Scope delegation is not allowed", {
        action: "authorization.binding_denied",
        failureCode: "scope_delegation_denied",
        targetId,
        newValue: {
          target_type: "scoped_role_binding",
          reason: "requested_scope",
          scope,
          role_id: roleId,
          user_id: userId,
        },
      });
  }

  @Get("roles")
  @Requires("team:read")
  async roles(
    @Req() request: AuthenticatedRequest,
    @Query("cursor") cursor?: string,
  ) {
    const rows = await this.database.rows<RoleRow>(
      request.principal.tenantId,
      "SELECT id,name,permissions,revision FROM custom_roles WHERE tenant_id=$1 AND state='ACTIVE' AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3",
      [
        request.principal.tenantId,
        cursor === undefined ? null : uuid(cursor),
        MAX_LIST_PAGE_SIZE + 1,
      ],
    );
    return takeListPage(
      rows.map(roleResult),
      MAX_LIST_PAGE_SIZE,
      (row) => row.id,
    );
  }

  @Post("roles")
  @Requires("team:write")
  async createRole(
    @Req() request: AuthenticatedRequest,
    @Body() body: Record<string, unknown>,
  ) {
    const name = text(body.name, "role name");
    const permissions = parsePermissions(body.permissions);
    if (!canScoped(request.principal, "team:write"))
      await this.deny(request, "Tenant-wide role administration is required", {
        action: "authorization.role_denied",
        failureCode: "tenant_role_admin_required",
        targetId: request.principal.tenantId,
        newValue: { target_type: "custom_role", scope: "TENANT" },
      });
    if (
      permissions.some(
        (permission) => !canScoped(request.principal, permission),
      )
    )
      await this.deny(request, "Cannot grant a capability you do not hold", {
        action: "authorization.role_denied",
        failureCode: "capability_escalation_denied",
        targetId: request.principal.tenantId,
        newValue: {
          target_type: "custom_role",
          scope: "TENANT",
          permissions,
        },
      });
    return this.database.withTenant(
      request.principal.tenantId,
      async (client) => {
        const created = (
          await client.query<RoleRow>(
            "INSERT INTO custom_roles(tenant_id,name,permissions,created_by,updated_by) VALUES($1,$2,$3,$4,$4) ON CONFLICT DO NOTHING RETURNING id,name,permissions,revision",
            [
              request.principal.tenantId,
              name,
              permissions,
              request.principal.userId,
            ],
          )
        ).rows[0];
        if (!created) throw new ForbiddenException("Role was not created");
        await auditRole(client, request, "authorization.role_created", created);
        return roleResult(created);
      },
    );
  }

  @Patch("roles/:id")
  @Requires("team:write")
  async updateRole(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const roleId = uuid(id);
    const name = text(body.name, "role name");
    const permissions = parsePermissions(body.permissions);
    const revision = parseRevision(body.expected_revision);
    if (!canScoped(request.principal, "team:write"))
      await this.deny(request, "Tenant-wide role administration is required", {
        action: "authorization.role_denied",
        failureCode: "tenant_role_admin_required",
        targetId: roleId,
        newValue: { target_type: "custom_role", scope: "TENANT" },
      });
    if (
      permissions.some(
        (permission) => !canScoped(request.principal, permission),
      )
    )
      await this.deny(request, "Cannot grant a capability you do not hold", {
        action: "authorization.role_denied",
        failureCode: "capability_escalation_denied",
        targetId: roleId,
        newValue: {
          target_type: "custom_role",
          scope: "TENANT",
          permissions,
        },
      });
    return this.database.withTenant(
      request.principal.tenantId,
      async (client) => {
        const previous = (
          await client.query<RoleRow>(
            "SELECT id,name,permissions,revision FROM custom_roles WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE' FOR UPDATE",
            [request.principal.tenantId, roleId],
          )
        ).rows[0];
        if (!previous) throw new NotFoundException("Role not found");
        const updated = (
          await client.query<RoleRow>(
            `UPDATE custom_roles
              SET name=$3,permissions=$4,revision=revision+1,updated_by=$5,updated_at=now()
            WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE'${revision === undefined ? "" : " AND revision=$6"}
            RETURNING id,name,permissions,revision`,
            revision === undefined
              ? [
                  request.principal.tenantId,
                  id,
                  name,
                  permissions,
                  request.principal.userId,
                ]
              : [
                  request.principal.tenantId,
                  id,
                  name,
                  permissions,
                  request.principal.userId,
                  revision,
                ],
          )
        ).rows[0];
        if (!updated)
          throw new ForbiddenException("Role changed; reload before saving");
        await auditRole(
          client,
          request,
          "authorization.role_updated",
          updated,
          {
            name: previous.name,
            permissions: previous.permissions,
            revision: Number(previous.revision),
            scope: "TENANT",
          },
        );
        return roleResult(updated);
      },
    );
  }

  @Post("roles/:id/revoke")
  @Requires("team:write")
  async revokeRole(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: Record<string, unknown> = {},
  ) {
    const roleId = uuid(id);
    const revision = parseRevision(body.expected_revision);
    if (!canScoped(request.principal, "team:write"))
      await this.deny(request, "Tenant-wide role administration is required", {
        action: "authorization.role_denied",
        failureCode: "tenant_role_admin_required",
        targetId: roleId,
        newValue: { target_type: "custom_role", scope: "TENANT" },
      });
    return this.database.withTenant(
      request.principal.tenantId,
      async (client) => {
        const previous = (
          await client.query<RoleRow>(
            "SELECT id,name,permissions,revision FROM custom_roles WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE' FOR UPDATE",
            [request.principal.tenantId, roleId],
          )
        ).rows[0];
        if (!previous) throw new NotFoundException("Role not found");
        const revoked = (
          await client.query<RoleRow>(
            `UPDATE custom_roles SET state='ARCHIVED',revision=revision+1,updated_by=$3,updated_at=now()
             WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE'${revision === undefined ? "" : " AND revision=$4"}
             RETURNING id,name,permissions,revision`,
            revision === undefined
              ? [request.principal.tenantId, id, request.principal.userId]
              : [
                  request.principal.tenantId,
                  id,
                  request.principal.userId,
                  revision,
                ],
          )
        ).rows[0];
        if (!revoked)
          throw new ForbiddenException("Role changed; reload before saving");
        await auditRole(
          client,
          request,
          "authorization.role_revoked",
          revoked,
          {
            name: previous.name,
            permissions: previous.permissions,
            revision: Number(previous.revision),
            scope: "TENANT",
          },
        );
        return roleResult(revoked);
      },
    );
  }

  @Post("bindings")
  @RequiresBindingDelegation("requestedBinding")
  async bind(
    @Req() request: AuthenticatedRequest,
    @Body() body: Record<string, unknown>,
  ) {
    const { scope, scopeId } = bindingScope(body);
    const roleId = uuid(body.role_id);
    const userId = uuid(body.user_id);
    await this.assertDelegation(
      request,
      scope,
      scopeId,
      request.principal.tenantId,
      roleId,
      userId,
    );
    return this.withTenantAuditingDenials(request, async (client) => {
      await assertRoleCanBeBound(
        client,
        request,
        request.principal.tenantId,
        roleId,
        userId,
        scope,
        scopeId,
      );
      const created = (
        await client.query<BindingRow>(
          "INSERT INTO scoped_role_bindings(tenant_id,user_id,role_id,scope,scope_id,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$6) ON CONFLICT DO NOTHING RETURNING id,user_id,role_id,scope,scope_id,revision",
          [
            request.principal.tenantId,
            userId,
            roleId,
            scope,
            scopeId,
            request.principal.userId,
          ],
        )
      ).rows[0];
      if (!created) return undefined;
      await auditBinding(
        client,
        request,
        "authorization.binding_created",
        created,
      );
      return bindingResult(created);
    });
  }

  @Patch("bindings/:id")
  @RequiresBindingDelegation("requestedBinding")
  async updateBinding(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const bindingId = uuid(id);
    const { scope, scopeId } = bindingScope(body);
    const roleId = uuid(body.role_id);
    const userId = uuid(body.user_id);
    const revision = parseRevision(body.expected_revision);
    await this.assertDelegation(
      request,
      scope,
      scopeId,
      bindingId,
      roleId,
      userId,
    );
    return this.withTenantAuditingDenials(request, async (client) => {
      const previous = await lockDelegatedBinding(client, request, bindingId);
      await assertRoleCanBeBound(
        client,
        request,
        bindingId,
        roleId,
        userId,
        scope,
        scopeId,
      );
      const updated = (
        await client.query<BindingRow>(
          `UPDATE scoped_role_bindings
              SET user_id=$3,role_id=$4,scope=$5,scope_id=$6,revision=revision+1,updated_by=$7,updated_at=now()
            WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE'${revision === undefined ? "" : " AND revision=$8"}
            RETURNING id,user_id,role_id,scope,scope_id,revision`,
          revision === undefined
            ? [
                request.principal.tenantId,
                bindingId,
                userId,
                roleId,
                scope,
                scopeId,
                request.principal.userId,
              ]
            : [
                request.principal.tenantId,
                bindingId,
                userId,
                roleId,
                scope,
                scopeId,
                request.principal.userId,
                revision,
              ],
        )
      ).rows[0];
      if (!updated)
        throw new ForbiddenException("Binding changed; reload before saving");
      await auditBinding(
        client,
        request,
        "authorization.binding_updated",
        updated,
        {
          user_id: previous.user_id,
          role_id: previous.role_id,
          scope: previous.scope,
          scope_id: previous.scope_id,
          revision: Number(previous.revision),
        },
      );
      return bindingResult(updated);
    });
  }

  @Post("bindings/:id/revoke")
  @RequiresBindingDelegation("storedBinding")
  async revokeBinding(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: Record<string, unknown> = {},
  ) {
    const bindingId = uuid(id);
    const revision = parseRevision(body.expected_revision);
    return this.withTenantAuditingDenials(request, async (client) => {
      const previous = await lockDelegatedBinding(client, request, bindingId);
      const revoked = (
        await client.query<BindingRow>(
          `UPDATE scoped_role_bindings SET state='REVOKED',revision=revision+1,updated_by=$3,updated_at=now()
             WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE'${revision === undefined ? "" : " AND revision=$4"}
             RETURNING id,user_id,role_id,scope,scope_id,revision`,
          revision === undefined
            ? [request.principal.tenantId, bindingId, request.principal.userId]
            : [
                request.principal.tenantId,
                bindingId,
                request.principal.userId,
                revision,
              ],
        )
      ).rows[0];
      if (!revoked)
        throw new ForbiddenException("Binding changed; reload before saving");
      await auditBinding(
        client,
        request,
        "authorization.binding_revoked",
        revoked,
        {
          user_id: previous.user_id,
          role_id: previous.role_id,
          scope: previous.scope,
          scope_id: previous.scope_id,
          revision: Number(previous.revision),
        },
      );
      return bindingResult(revoked);
    });
  }
}

async function lockDelegatedBinding(
  client: PoolClient,
  request: AuthenticatedRequest,
  bindingId: string,
) {
  const [previous] = (
    await client.query<BindingRow>(
      "SELECT id,user_id,role_id,scope,scope_id,revision FROM scoped_role_bindings WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE' FOR UPDATE",
      [request.principal.tenantId, bindingId],
    )
  ).rows;
  if (!previous) throw new NotFoundException("Binding not found");
  if (!canDelegateBinding(request.principal, previous.scope, previous.scope_id))
    throw new ScopedAuthorizationDeniedError(
      "Scope delegation is not allowed",
      {
        action: "authorization.binding_denied",
        failureCode: "scope_delegation_denied",
        targetId: bindingId,
        newValue: {
          target_type: "scoped_role_binding",
          reason: "persisted_scope",
          scope: previous.scope,
        },
      },
    );
  return previous;
}

async function assertRoleCanBeBound(
  client: PoolClient,
  request: AuthenticatedRequest,
  targetId: string,
  roleId: string,
  userId: string,
  scope: AuthorizationScope,
  scopeId: string | null,
) {
  const role = (
    await client.query<{ permissions: Permission[] }>(
      `SELECT permissions FROM custom_roles WHERE tenant_id=$1 AND id=$2 AND state='ACTIVE'
         AND EXISTS (SELECT 1 FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$3 AND state='ACTIVE')
       FOR SHARE`,
      [request.principal.tenantId, roleId, userId],
    )
  ).rows[0];
  if (
    !role ||
    role.permissions.some(
      (permission) =>
        !canScoped(request.principal, permission, { kind: scope, id: scopeId }),
    )
  )
    throw new ScopedAuthorizationDeniedError(
      "Cannot grant a capability you do not hold",
      {
        action: "authorization.binding_denied",
        failureCode: "capability_escalation_denied",
        targetId,
        newValue: {
          target_type: "scoped_role_binding",
          scope,
          role_id: roleId,
          user_id: userId,
        },
      },
    );
}
