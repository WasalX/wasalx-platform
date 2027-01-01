import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  GoneException,
  Headers,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  SetMetadata,
  UnauthorizedException,
  Optional,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import { AuthService } from "./auth.service.js";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import { InvitationTokenService } from "./invitation-token.service.js";
import { IdentityAccountsService } from "./identity-accounts.service.js";
import { IdentityOffboardingService } from "./identity-offboarding.service.js";
import { identityOffboardingMaxAttemptsFromEnvironment } from "./identity-offboarding-policy.js";
import { HelpDeskTimeZoneService } from "./help-desk-time-zone.service.js";
import { NativeMembershipService } from "./native-membership.service.js";
import { memberPolicyQuery } from "./policy-resolver.service.js";
import { Requires } from "./permission.guard.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { LimitsInvitationEmail } from "./rate-limit.js";
import { can, isTenantRole, type TenantRole } from "./rbac.js";
import type { AuthenticatedRequest } from "./types.js";
import { listCursor, listLimit, takeListPage } from "./list-pagination.js";
import {
  INVITATION_DISPLAY_NAME_MAX_LENGTH,
  INVITATION_EXPIRY_DAYS,
  invitationDisplayNameProblem,
  invitationEmailValid,
  invitationExpiryValid,
  normalizeInvitationDisplayName,
  normalizeInvitationEmail,
} from "@wasalx/core/operator-field-rules";
import { workspaceContactEmailValid, workspaceTimeZoneValid } from "@wasalx/core/workspace-profile";

const IDENTITY_OFFBOARDING_MAX_ATTEMPTS = identityOffboardingMaxAttemptsFromEnvironment();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ACCENT_COLOR = /^#[0-9A-F]{6}$/iu;
const THEMES = new Set(["LIGHT", "DARK", "SYSTEM"]);
const LOCALES = new Set(["en", "ar"]);

type WorkspaceInput = {
  expectedVersion?: number;
  name?: string;
  slug?: string;
  accentColor?: string;
  defaultTheme?: string;
  groupDisclosureEnabled?: boolean;
  groupDisclosureMessage?: string;
  mfaRequiredRoles?: string[];
  sessionTimeoutMinutes?: number;
  privilegedReauthMinutes?: number;
  supportAccessRequiresApproval?: boolean;
  /** Null follows each person's browser; left out keeps the saved value. */
  defaultLocale?: string | null;
  timeZone?: string | null;
  contactEmail?: string | null;
};

type MemberRow = {
  id: string;
  user_id: string;
  email: string;
  display_name: string;
  role: TenantRole;
  state: "ACTIVE" | "SUSPENDED";
  whatsapp_numbers: string[];
  version: string | number;
  created_at: string;
  updated_at: string;
  oidc_subject?: string;
};

/** A support team an invited person joins, by its help desk ID. */
type InvitedTeam = { team_id: string; access: string[] };

type InvitationRow = {
  id: string;
  email: string;
  display_name: string | null;
  role: TenantRole;
  state: string;
  expires_at: string;
  version: string | number;
  created_at: string;
  updated_at: string;
  teams?: InvitedTeam[];
  teams_result?: { state: "APPLIED" | "PARTIAL"; requested_team_ids: string[]; applied_team_ids: string[]; missing_team_ids: string[] } | null;
  delivery_state?: string | null;
  delivery_attempts?: number | null;
  delivery_error_code?: string | null;
  delivery_error?: string | null;
  delivery_updated_at?: string | null;
};

/** Whether the help desk has not yet taken the workspace's time zone. */
const HELP_DESK_TIME_ZONE_PENDING = `(s.time_zone IS NOT NULL AND EXISTS (
                SELECT 1 FROM zammad_instances z
                  LEFT JOIN help_desk_time_zones h ON h.tenant_id=z.tenant_id AND h.zammad_instance_id=z.id
                 WHERE z.tenant_id=s.tenant_id AND z.state='WORKING' AND h.time_zone IS DISTINCT FROM s.time_zone))`;

@Controller("v1")
export class TenantAdministrationController {
  constructor(
    private readonly database: DatabaseService,
    private readonly tokens: InvitationTokenService,
    private readonly auth: AuthService,
    private readonly nativeMembership: NativeMembershipService,
    private readonly helpDeskTimeZone: HelpDeskTimeZoneService,
    @Optional() private readonly accounts?: IdentityAccountsService,
    @Optional() private readonly offboarding?: IdentityOffboardingService,
  ) {}

  @Get("settings/workspace")
  @Requires("settings:read")
  async workspace(@Req() request: AuthenticatedRequest) {
    const { settings, presentation } = await this.readWorkspace(request.principal, true);
    // A settings form round-trips these top-level fields on every edit, even
    // when only the name changed. Never seed it with a member or plan overlay.
    return { ...settings, presentation };
  }

  /** What the portal needs to present the workspace to every member, whatever their role. */
  @Get("workspace/presentation")
  @Requires("connection:read")
  async presentation(@Req() request: AuthenticatedRequest) {
    const { settings, presentation } = await this.readWorkspace(request.principal, false);
    return { ...settings, ...presentation };
  }

  private async readWorkspace(principal: AuthenticatedRequest["principal"], includeSettings: boolean) {
    const { sql, values } = memberPolicyQuery(principal, "workspace.settings");
    const [row] = await this.database.rows<Record<string, unknown>>(
      principal.tenantId,
      `SELECT t.name,s.accent_color,s.default_theme,s.default_locale,s.time_zone,s.contact_email,
              logo.sha256 AS logo_sha256,policy.value AS policy
              ${includeSettings ? `,t.id,t.slug,t.state,
              s.group_disclosure_enabled,s.group_disclosure_message,
              s.mfa_required_roles,s.session_timeout_minutes,
              s.privileged_reauth_minutes,s.support_access_requires_approval,
              s.security_policy_state,s.policy_verified_at,
              s.policy_verification_evidence_sha256,s.version,s.updated_at,
              ${HELP_DESK_TIME_ZONE_PENDING} AS help_desk_time_zone_pending` : ""}
         FROM tenants t JOIN tenant_settings s ON s.tenant_id=t.id
         LEFT JOIN (${sql}) policy ON true
         LEFT JOIN workspace_logos logo ON logo.tenant_id=t.id
        WHERE t.id=$2`,
      values,
    );
    if (!row) throw new NotFoundException("Workspace settings were not found");
    const { policy, ...settings } = row;
    return { settings, presentation: workspacePresentation(settings, policy) };
  }

  @Put("settings/workspace")
  @Requires("settings:write")
  async updateWorkspace(@Req() request: AuthenticatedRequest, @Body() body: WorkspaceInput) {
    if (request.principal.role !== "tenant_owner") {
      throw new ForbiddenException("Only a tenant owner can change workspace and identity policy");
    }
    const input = validateWorkspace(body);
    try {
      const saved = await this.database.withTenant(request.principal.tenantId, async (client) => {
        const previous = (await client.query<Record<string, unknown>>(
          `SELECT t.name,t.slug,s.accent_color,s.default_theme,
                  s.group_disclosure_enabled,s.group_disclosure_message,
                  s.mfa_required_roles,s.session_timeout_minutes,
                  s.privileged_reauth_minutes,s.support_access_requires_approval,
                  s.security_policy_state,s.policy_verified_at,
                  s.policy_verification_evidence_sha256,
                  s.default_locale,s.time_zone,s.contact_email,s.version,s.updated_at
             FROM tenants t JOIN tenant_settings s ON s.tenant_id=t.id
            WHERE t.id=$1`,
          [request.principal.tenantId],
        )).rows[0];
        if (!previous) throw new NotFoundException("Workspace settings were not found");
        if (changesSecurityPolicy(previous, input)) {
          await requirePrivilegedAuthentication(client, request.principal, "changing workspace sign-in and security policy");
        }
        const updated = (await client.query<Record<string, unknown>>(
          `SELECT * FROM app.save_tenant_workspace(
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15
           )`,
          [
            input.expectedVersion,
            input.name,
            input.slug,
            input.accentColor,
            input.defaultTheme,
            input.groupDisclosureEnabled,
            input.groupDisclosureMessage,
            input.mfaRequiredRoles,
            input.sessionTimeoutMinutes,
            input.privilegedReauthMinutes,
            input.supportAccessRequiresApproval,
            input.defaultLocale === undefined ? previous.default_locale ?? null : input.defaultLocale,
            input.timeZone === undefined ? previous.time_zone ?? null : input.timeZone,
            input.contactEmail === undefined ? previous.contact_email ?? null : input.contactEmail,
            request.principal.userId,
          ],
        )).rows[0];
        if (!updated) throw new ConflictException("The workspace changed; reload before saving");
        await appendAudit(client, request.principal, {
          action: "settings.workspace_updated",
          targetType: "tenant",
          targetId: request.principal.tenantId,
          requestId: String(request.id),
          ...changedFields(previous, updated),
        });
        const { sql, values } = memberPolicyQuery(request.principal, "workspace.settings");
        const [helpDesk] = (await client.query<{ pending: boolean; policy: unknown }>(
          `SELECT ${HELP_DESK_TIME_ZONE_PENDING} AS pending,policy.value AS policy
             FROM tenant_settings s LEFT JOIN (${sql}) policy ON true WHERE s.tenant_id=$2`,
          values,
        )).rows;
        return {
          ...updated,
          presentation: workspacePresentation(updated, helpDesk?.policy),
          help_desk_time_zone_pending: helpDesk?.pending === true,
        };
      });
      if (saved.help_desk_time_zone_pending) this.helpDeskTimeZone.wake(request.principal.tenantId);
      return saved;
    } catch (error) {
      const code = postgresCode(error);
      if (code === "40001") throw new ConflictException("The workspace changed; reload before saving");
      if (code === "23505") throw new ConflictException("That workspace slug is already in use");
      throw error;
    }
  }

  @Get("team")
  @Requires("team:read")
  async team(
    @Req() request: AuthenticatedRequest,
    @Query() query: { limit?: unknown; member_cursor?: unknown; invitation_cursor?: unknown } = {},
  ) {
    const limit = listLimit(query.limit);
    const memberCursor = listCursor(query.member_cursor);
    const invitationCursor = listCursor(query.invitation_cursor);
    const tenantId = request.principal.tenantId;
    const canManage = request.principal.role === "tenant_owner" || request.principal.role === "tenant_admin";

    const memberRows = memberCursor || !invitationCursor
      ? await this.database.rows<MemberRow>(tenantId,
          `WITH ranked AS (
            SELECT m.id,m.user_id,u.email,u.display_name,m.role,m.state,m.version,m.whatsapp_numbers,
                   m.created_at,m.updated_at,
                   CASE m.role WHEN 'tenant_owner' THEN 1 WHEN 'tenant_admin' THEN 2
                     WHEN 'supervisor' THEN 3 WHEN 'agent' THEN 4 ELSE 5 END AS role_order,
                   lower(u.display_name) AS display_order
              FROM tenant_memberships m JOIN users u ON u.id=m.user_id
             WHERE m.tenant_id=$1
          )
          SELECT id,user_id,email,display_name,role,state,version,whatsapp_numbers,created_at,updated_at
            FROM ranked
           WHERE $2::uuid IS NULL OR (role_order,display_order,id)>
                 (SELECT role_order,display_order,id FROM ranked WHERE id=$2::uuid)
           ORDER BY role_order,display_order,id LIMIT $3`,
          [tenantId,memberCursor,limit+1],
        )
      : [];
    const invitationRows = canManage && (invitationCursor || !memberCursor)
      ? await this.database.rows<InvitationRow>(
          tenantId,
          `WITH cursor_position AS (
            SELECT created_at,id FROM tenant_invitations WHERE tenant_id=$1 AND id=$2::uuid
          )
          SELECT invitation.id,invitation.email,invitation.display_name,invitation.role,
                  CASE WHEN invitation.state='PENDING' AND invitation.expires_at<=now()
                    THEN 'EXPIRED' ELSE invitation.state END AS state,
                  invitation.expires_at,invitation.version,invitation.created_at,invitation.updated_at,invitation.teams,invitation.teams_result,
                  delivery.state AS delivery_state,delivery.attempts AS delivery_attempts,
                  delivery.error_code AS delivery_error_code,delivery.safe_error AS delivery_error,
                  delivery.updated_at AS delivery_updated_at
             FROM tenant_invitations invitation
        LEFT JOIN LATERAL (
                  SELECT state,attempts,error_code,safe_error,updated_at
                    FROM tenant_invitation_email_outbox
                   WHERE tenant_id=invitation.tenant_id AND invitation_id=invitation.id
                   ORDER BY created_at DESC,id DESC LIMIT 1
                ) delivery ON true
            WHERE invitation.tenant_id=$1 AND ($2::uuid IS NULL OR
                  (invitation.created_at,invitation.id)<(SELECT created_at,id FROM cursor_position))
            ORDER BY invitation.created_at DESC,invitation.id DESC LIMIT $3`,
          [tenantId,invitationCursor,limit+1],
        )
      : [];
    const { items: members, next_cursor: members_next_cursor } = takeListPage(memberRows, limit, row => row.id);
    const { items: invitations, next_cursor: invitations_next_cursor } = takeListPage(invitationRows, limit, row => row.id);
    const captured=new Map(members.map(member=>[member.user_id,{email:member.email,display_name:member.display_name,role:member.role,member_state:member.state}]));
    const observations=members.length&&this.nativeMembership?await this.nativeMembership.observe(request.principal.tenantId,members.map(member=>member.user_id),captured):new Map();
    return {
      members: members.map((member) => ({
        ...member,
        nativeObservation:observations.get(member.user_id),
        version: Number(member.version),
        is_current_user: member.user_id === request.principal.userId,
      })),
      invitations: invitations.map((invitation) => ({
        ...invitation,
        version: Number(invitation.version),
        delivery_error_code: publicInvitationDeliveryCode(invitation.delivery_error_code),
      })),
      members_next_cursor,
      invitations_next_cursor,
      capabilities: {
        can_invite: canManage,
        can_invite_to_teams: canManage && can(request.principal.role, "team:write"),
        can_manage_members: canManage,
        can_manage_owners: request.principal.role === "tenant_owner",
      },
    };
  }

  @Post("team/invitations")
  @Requires("team:invite")
  @LimitsInvitationEmail()
  async invite(
    @Req() request: AuthenticatedRequest,
    @Headers("idempotency-key") idempotencyHeader: string | undefined,
    @Body() body: { email?: string; displayName?: string; role?: string; expiresInDays?: number; teams?: unknown },
  ) {
    const idempotencyKey = requireIdempotencyKey(idempotencyHeader);
    const { teams, ...input } = validateInvite(body);
    assertCanAssignRole(request.principal.role, input.role);
    if (teams.length && !can(request.principal.role, "team:write")) throw new ForbiddenException("Your role cannot manage support teams");
    // Without teams the hash stays what an earlier version stored, so its replay still matches.
    const requestHash = canonicalHash({ action: "INVITE", ...input, ...(teams.length ? { teams } : {}) });
    return this.database.withTenant(request.principal.tenantId, async (client) => {
      await lockIdempotency(client, request.principal.tenantId, idempotencyKey);
      const replay = (await client.query<InvitationRow & { request_sha256: string }>(
        `SELECT invitation.id,invitation.email,invitation.display_name,invitation.role,
                invitation.state,invitation.expires_at,invitation.version,
                invitation.created_at,invitation.updated_at,
                delivery.state AS delivery_state,delivery.error_code AS delivery_error_code,
                delivery.request_sha256
           FROM tenant_invitation_email_outbox delivery
           JOIN tenant_invitations invitation
             ON invitation.tenant_id=delivery.tenant_id AND invitation.id=delivery.invitation_id
          WHERE delivery.tenant_id=$1 AND delivery.idempotency_key=$2`,
        [request.principal.tenantId, idempotencyKey],
      )).rows[0];
      if (replay) {
        if (replay.request_sha256 !== requestHash) {
          throw new ConflictException("The idempotency key was already used for another invitation request");
        }
        return invitationResponse(replay, true);
      }
      await lockTenantMembershipWrites(client, request.principal.tenantId);
      const expiredIds = (await client.query<{ id: string }>(
        `SELECT id FROM tenant_invitations
          WHERE tenant_id=$1 AND email=$2 AND state='PENDING' AND expires_at<=now()
          ORDER BY id FOR UPDATE`,
        [request.principal.tenantId, input.email],
      )).rows.map((row) => row.id);
      const livePrincipal = await activeActorPrincipal(client, request.principal);
      assertCanAssignRole(livePrincipal.role, input.role);
      if (teams.length && !can(livePrincipal.role, "team:write")) {
        throw new ForbiddenException("Your role cannot manage support teams");
      }
      await requirePrivilegedAuthentication(client, livePrincipal, "inviting a team member");

      const expired = expiredIds.length
        ? (await client.query<{ id: string; version: string | number }>(
            `UPDATE tenant_invitations SET state='EXPIRED',version=version+1,updated_at=now()
              WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND state='PENDING' AND expires_at<=now()
              RETURNING id,version`,
            [request.principal.tenantId, expiredIds],
          )).rows
        : [];
      for (const item of expired) {
        await appendAudit(client, livePrincipal, {
          action: "team.invitation_expired",
          targetType: "tenant_invitation",
          targetId: item.id,
          requestId: String(request.id),
          previousValue: { state: "PENDING" },
          newValue: { state: "EXPIRED", version: Number(item.version) },
        });
      }
      const existingMember = (await client.query<{ id: string }>(
        `SELECT m.id FROM tenant_memberships m JOIN users u ON u.id=m.user_id
          WHERE m.tenant_id=$1 AND lower(u.email)=$2 LIMIT 1`,
        [request.principal.tenantId, input.email],
      )).rows[0];
      if (existingMember) throw new ConflictException("This person already belongs to the workspace");
      const pending = (await client.query<{ id: string }>(
        `SELECT id FROM tenant_invitations
          WHERE tenant_id=$1 AND email=$2 AND state='PENDING' LIMIT 1`,
        [request.principal.tenantId, input.email],
      )).rows[0];
      if (pending) throw new ConflictException("A pending invitation already exists; resend or revoke it instead");

      const envelope = this.tokens.issue();
      const invitation = (await client.query<InvitationRow>(
        `INSERT INTO tenant_invitations (
           tenant_id,email,display_name,role,token_hash,expires_at,invited_by,
           create_idempotency_key,create_request_sha256,teams
         ) VALUES ($1,$2,$3,$4,$5,now()+make_interval(days=>$6),$7,$8,$9,$10::jsonb)
         RETURNING id,email,display_name,role,state,expires_at,version,created_at,updated_at`,
        [
          request.principal.tenantId,input.email,input.displayName,input.role,
          envelope.tokenHash,input.expiresInDays,livePrincipal.userId,idempotencyKey,requestHash,JSON.stringify(teams),
        ],
      )).rows[0]!;
      const delivery = (await client.query<{ state: string }>(
        `INSERT INTO tenant_invitation_email_outbox (
           tenant_id,invitation_id,action,recipient_email,token_ciphertext,
           token_key_version,idempotency_key,request_sha256
         ) VALUES ($1,$2,'INVITE',$3,$4,$5,$6,$7)
         RETURNING state`,
        [
          request.principal.tenantId,invitation.id,input.email,envelope.ciphertext,
          envelope.keyVersion,idempotencyKey,requestHash,
        ],
      )).rows[0]!;
      await appendAudit(client, livePrincipal, {
        action: "team.invitation_created",
        targetType: "tenant_invitation",
        targetId: invitation.id,
        requestId: String(request.id),
        newValue: { email: input.email, role: input.role, state: invitation.state, expires_at: invitation.expires_at, delivery_state: delivery.state, ...(teams.length ? { teams } : {}) },
      });
      return invitationResponse({ ...invitation, delivery_state: delivery.state }, false);
    });
  }

  @Post("team/invitations/:id/resend")
  @Requires("team:invite")
  @LimitsInvitationEmail()
  async resend(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyHeader: string | undefined,
    @Body() body: { expiresInDays?: number; confirmUnknownDelivery?: boolean },
  ) {
    assertUuid(id, "Invitation ID");
    const idempotencyKey = requireIdempotencyKey(idempotencyHeader);
    const expiresInDays = invitationExpiry(body.expiresInDays);
    if (body.confirmUnknownDelivery !== undefined && typeof body.confirmUnknownDelivery !== "boolean") {
      throw new BadRequestException("Unknown delivery confirmation must be a boolean");
    }
    const confirmUnknownDelivery = body.confirmUnknownDelivery === true;
    const digest = (invitationId: string) =>
      canonicalHash({ action: "RESEND", invitationId, expiresInDays, confirmUnknownDelivery });
    const legacyHash = digest(id);
    id = id.toLowerCase();
    const requestHash = digest(id);
    return this.database.withTenant(request.principal.tenantId, async (client) => {
      await lockIdempotency(client, request.principal.tenantId, idempotencyKey);
      const replay = (await client.query<InvitationRow & { request_sha256: string }>(
        `SELECT invitation.id,invitation.email,invitation.display_name,invitation.role,
                invitation.state,invitation.expires_at,invitation.version,
                invitation.created_at,invitation.updated_at,
                delivery.state AS delivery_state,delivery.error_code AS delivery_error_code,
                delivery.request_sha256
           FROM tenant_invitation_email_outbox delivery
           JOIN tenant_invitations invitation
             ON invitation.tenant_id=delivery.tenant_id AND invitation.id=delivery.invitation_id
          WHERE delivery.tenant_id=$1 AND delivery.idempotency_key=$2`,
        [request.principal.tenantId, idempotencyKey],
      )).rows[0];
      if (replay) {
        if (replay.id !== id || (replay.request_sha256 !== requestHash && replay.request_sha256 !== legacyHash)) {
          throw new ConflictException("The idempotency key was already used for another invitation request");
        }
        return invitationResponse(replay, true);
      }
      await lockTenantMembershipWrites(client, request.principal.tenantId);
      const previous = (await client.query<InvitationRow>(
        `SELECT id,email,display_name,role,state,expires_at,version,created_at,updated_at
           FROM tenant_invitations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [request.principal.tenantId, id],
      )).rows[0];
      const livePrincipal = await activeActorPrincipal(client, request.principal);
      if (livePrincipal.role !== "tenant_owner" && livePrincipal.role !== "tenant_admin") {
        throw new ForbiddenException("Your role cannot manage invitations");
      }
      if (!previous) throw new NotFoundException("Invitation not found");
      assertCanManageInvitation(livePrincipal.role, previous.role);
      await requirePrivilegedAuthentication(client, livePrincipal, "resending an invitation");
      if (previous.state === "ACCEPTED" || previous.state === "REVOKED") {
        throw new ConflictException(`A ${previous.state.toLowerCase()} invitation cannot be resent`);
      }
      const activeDeliveries = await lockActiveInvitationDeliveries(client, request.principal.tenantId, id);
      if (activeDeliveries.some((delivery) => delivery.state === "SENDING")) {
        throw new ConflictException("Invitation delivery is already in progress");
      }
      const latestDelivery = (await client.query<{ state: string; error_code: string | null }>(
        `SELECT state,error_code
           FROM tenant_invitation_email_outbox
          WHERE tenant_id=$1 AND invitation_id=$2
          ORDER BY created_at DESC,id DESC LIMIT 1`,
        [request.principal.tenantId, id],
      )).rows[0];
      const unknownDelivery = latestDelivery?.state === "FAILED_TERMINAL" && [
        "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN",
        "EMAIL_PROVIDER_RECEIPT_PERSISTENCE_UNKNOWN",
      ].includes(latestDelivery.error_code ?? "");
      if (unknownDelivery && !confirmUnknownDelivery) {
        throw new ConflictException("Check the destination mailbox, then explicitly confirm the resend");
      }
      const envelope = this.tokens.issue();
      const updated = (await client.query<InvitationRow>(
        `UPDATE tenant_invitations
            SET token_hash=$3,state='PENDING',expires_at=now()+make_interval(days=>$4),
                version=version+1,updated_at=now()
          WHERE tenant_id=$1 AND id=$2
          RETURNING id,email,display_name,role,state,expires_at,version,created_at,updated_at`,
        [request.principal.tenantId, id, envelope.tokenHash, expiresInDays],
      )).rows[0]!;
      await client.query(
        `UPDATE tenant_invitation_email_outbox
            SET state='CANCELLED',lease_id=NULL,lease_expires_at=NULL,updated_at=now()
          WHERE tenant_id=$1 AND invitation_id=$2
            AND state IN ('PENDING','FAILED_RETRYABLE')`,
        [request.principal.tenantId, id],
      );
      const delivery = (await client.query<{ state: string }>(
        `INSERT INTO tenant_invitation_email_outbox (
           tenant_id,invitation_id,action,recipient_email,token_ciphertext,
           token_key_version,idempotency_key,request_sha256
         ) VALUES ($1,$2,'RESEND',$3,$4,$5,$6,$7)
         RETURNING state`,
        [
          request.principal.tenantId,id,updated.email,envelope.ciphertext,
          envelope.keyVersion,idempotencyKey,requestHash,
        ],
      )).rows[0]!;
      await appendAudit(client, livePrincipal, {
        action: "team.invitation_resent",
        targetType: "tenant_invitation",
        targetId: id,
        requestId: String(request.id),
        previousValue: { state: previous.state, expires_at: previous.expires_at, version: Number(previous.version), delivery_state: latestDelivery?.state, delivery_error_code: latestDelivery?.error_code },
        newValue: { state: updated.state, expires_at: updated.expires_at, version: Number(updated.version), delivery_state: delivery.state, unknown_delivery_confirmed: unknownDelivery && confirmUnknownDelivery },
      });
      return invitationResponse({ ...updated, delivery_state: delivery.state }, false);
    });
  }

  @Post("team/invitations/:id/revoke")
  @Requires("team:invite")
  async revoke(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: { expectedVersion?: number },
  ) {
    assertUuid(id, "Invitation ID");
    const expectedVersion = positiveInteger(body.expectedVersion, "Invitation version");
    return this.database.withTenant(request.principal.tenantId, async (client) => {
      await lockTenantMembershipWrites(client, request.principal.tenantId);
      const previous = (await client.query<InvitationRow>(
        `SELECT id,email,display_name,role,state,expires_at,version,created_at,updated_at
           FROM tenant_invitations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [request.principal.tenantId, id],
      )).rows[0];
      const livePrincipal = await activeActorPrincipal(client, request.principal);
      if (livePrincipal.role !== "tenant_owner" && livePrincipal.role !== "tenant_admin") {
        throw new ForbiddenException("Your role cannot manage invitations");
      }
      if (!previous) throw new NotFoundException("Invitation not found");
      assertCanManageInvitation(livePrincipal.role, previous.role);
      if (Number(previous.version) !== expectedVersion) {
        throw new ConflictException("The invitation changed; reload before revoking it");
      }
      if (previous.state === "ACCEPTED") throw new ConflictException("An accepted invitation cannot be revoked");
      if (previous.state === "REVOKED") return invitationResponse(previous, true);
      const activeDeliveries = await lockActiveInvitationDeliveries(client, request.principal.tenantId, id);
      if (activeDeliveries.some((delivery) => delivery.state === "SENDING")) {
        throw new ConflictException("Invitation delivery is already in progress");
      }
      const updated = (await client.query<InvitationRow>(
        `UPDATE tenant_invitations
            SET state='REVOKED',revoked_by=$3,revoked_at=now(),version=version+1,updated_at=now()
          WHERE tenant_id=$1 AND id=$2
          RETURNING id,email,display_name,role,state,expires_at,version,created_at,updated_at`,
        [request.principal.tenantId, id, livePrincipal.userId],
      )).rows[0]!;
      await client.query(
        `UPDATE tenant_invitation_email_outbox
            SET state='CANCELLED',lease_id=NULL,lease_expires_at=NULL,updated_at=now()
          WHERE tenant_id=$1 AND invitation_id=$2
            AND state IN ('PENDING','FAILED_RETRYABLE')`,
        [request.principal.tenantId, id],
      );
      await appendAudit(client, livePrincipal, {
        action: "team.invitation_revoked",
        targetType: "tenant_invitation",
        targetId: id,
        requestId: String(request.id),
        previousValue: { state: previous.state, version: Number(previous.version) },
        newValue: { state: updated.state, version: Number(updated.version) },
      });
      return invitationResponse(updated, false);
    });
  }

  @Patch("team/members/:id")
  @Requires("team:write")
  async updateMember(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: { role?: string; state?: string; expectedVersion?: number; whatsappNumbers?: unknown },
  ) {
    assertUuid(id, "Membership ID");
    const role = requireRole(body.role);
    const state = body.state;
    if (state !== "ACTIVE" && state !== "SUSPENDED") throw new BadRequestException("Membership state is invalid");
    const expectedVersion = positiveInteger(body.expectedVersion, "Membership version");
    const whatsappNumbers = body.whatsappNumbers === undefined ? undefined
      : Array.isArray(body.whatsappNumbers) ? body.whatsappNumbers.map(value =>
        typeof value === "string" ? value.trim().replace(/[\s()-]/g, "") : "") : null;
    if (whatsappNumbers === null || whatsappNumbers?.some(value => !/^\+[1-9][0-9]{1,14}$/.test(value))) {
      throw new BadRequestException("Enter WhatsApp numbers in international format");
    }
    if (whatsappNumbers && new Set(whatsappNumbers).size !== whatsappNumbers.length) {
      throw new BadRequestException("WhatsApp numbers must not contain duplicates");
    }
    try {
      const result = await this.database.withTenant(request.principal.tenantId, async (client) => {
        await lockTenantMembershipWrites(client, request.principal.tenantId);
        const livePrincipal = await activeActorPrincipal(client, request.principal);
        const previous = await memberForUpdate(client, request.principal.tenantId, id);
        if (!previous) throw new NotFoundException("Team member not found");
        if (previous.oidc_subject) await lockIdentityMembershipWrites(client, previous.oidc_subject);
        const changesAccess = role !== previous.role || state !== previous.state;
        const numberOnlySelfUpdate = previous.user_id === livePrincipal.userId
          && !changesAccess && body.whatsappNumbers !== undefined;
        assertCanManageMember(livePrincipal, previous, role, numberOnlySelfUpdate);
        if (changesAccess) {
          await requirePrivilegedAuthentication(client, livePrincipal, "changing workspace access");
        }
        if (Number(previous.version) !== expectedVersion) {
          throw new ConflictException("The membership changed; reload before saving");
        }
        const offboarded = state === "SUSPENDED" && previous.state === "ACTIVE" && previous.oidc_subject
          ? await offboardFinalIdentity(client, previous.oidc_subject, id, this.accounts)
          : false;
        const updated = (await client.query<MemberRow>(
          `UPDATE tenant_memberships
              SET role=$3,state=$4,version=version+1,updated_by=$5,updated_at=now(),
                  whatsapp_numbers=CASE WHEN $6::boolean THEN $7::text[] ELSE whatsapp_numbers END
            WHERE tenant_id=$1 AND id=$2
            RETURNING id,user_id,role,state,version,whatsapp_numbers,created_at,updated_at,
              (SELECT email FROM users WHERE id=user_id) AS email,
              (SELECT display_name FROM users WHERE id=user_id) AS display_name`,
          [request.principal.tenantId, id, role, state, livePrincipal.userId, body.whatsappNumbers !== undefined, whatsappNumbers ?? []],
        )).rows[0]!;
        if (offboarded) await enqueueIdentityOffboarding(client, previous.oidc_subject!, previous.user_id, this.accounts);
        await appendAudit(client, livePrincipal, {
          action: "team.membership_updated",
          targetType: "tenant_membership",
          targetId: id,
          requestId: String(request.id),
          previousValue: { user_id: previous.user_id, role: previous.role, state: previous.state, version: Number(previous.version), whatsapp_numbers_registered: (previous.whatsapp_numbers ?? []).length },
          newValue: { user_id: updated.user_id, role: updated.role, state: updated.state, version: Number(updated.version), whatsapp_numbers_registered: updated.whatsapp_numbers.length, whatsapp_numbers_changed: JSON.stringify(previous.whatsapp_numbers ?? []) !== JSON.stringify(updated.whatsapp_numbers) },
        });
        if (offboarded) await appendAudit(client, livePrincipal, {
          action: "account.offboarded", targetType: "user", targetId: previous.user_id,
          requestId: String(request.id), newValue: { reason: "final_workspace_membership_suspended" },
        });
        return { ...updated, version: Number(updated.version), is_current_user: updated.user_id === livePrincipal.userId, oidc_subject: previous.oidc_subject };
      });
      this.nativeMembership?.wake(request.principal.tenantId);
      this.offboarding?.wake();
      const { oidc_subject, ...publicResult } = result;
      void oidc_subject;
      return publicResult;
    } catch (error) {
      if (lastOwnerError(error)) throw new ConflictException("Every workspace must retain at least one active owner");
      throw error;
    }
  }

  @Delete("team/members/:id")
  @Requires("team:write")
  async removeMember(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: { expectedVersion?: number },
  ) {
    assertUuid(id, "Membership ID");
    const expectedVersion = positiveInteger(body.expectedVersion, "Membership version");
    try {
      await this.database.withTenant(request.principal.tenantId, async (client) => {
        await lockTenantMembershipWrites(client, request.principal.tenantId);
        const livePrincipal = await activeActorPrincipal(client, request.principal);
        const previous = await memberForUpdate(client, request.principal.tenantId, id);
        if (!previous) throw new NotFoundException("Team member not found");
        if (previous.oidc_subject) await lockIdentityMembershipWrites(client, previous.oidc_subject);
        assertCanManageMember(livePrincipal, previous);
        await requirePrivilegedAuthentication(client, livePrincipal, "removing a team member");
        if (Number(previous.version) !== expectedVersion) {
          throw new ConflictException("The membership changed; reload before removing it");
        }
        const offboarded = previous.state === "ACTIVE" && previous.oidc_subject
          ? await offboardFinalIdentity(client, previous.oidc_subject, id, this.accounts)
          : false;
        await client.query("DELETE FROM tenant_memberships WHERE tenant_id=$1 AND id=$2", [request.principal.tenantId, id]);
        if (offboarded) await enqueueIdentityOffboarding(client, previous.oidc_subject!, previous.user_id, this.accounts);
        await appendAudit(client, livePrincipal, {
          action: "team.membership_removed",
          targetType: "tenant_membership",
          targetId: id,
          requestId: String(request.id),
          previousValue: { user_id: previous.user_id, email: previous.email, role: previous.role, state: previous.state },
          newValue: { state: "REMOVED" },
        });
        if (offboarded) await appendAudit(client, livePrincipal, {
          action: "account.offboarded", targetType: "user", targetId: previous.user_id,
          requestId: String(request.id), newValue: { reason: "final_workspace_membership_lost" },
        });
        return { id, removed: true, user_id: previous.user_id, oidc_subject: previous.oidc_subject };
      });
      this.nativeMembership?.wake(request.principal.tenantId);
      this.offboarding?.wake();
      return { id, removed: true };
    } catch (error) {
      if (lastOwnerError(error)) throw new ConflictException("Every workspace must retain at least one active owner");
      throw error;
    }
  }


  @Post("invitations/accept")
  @SetMetadata(PUBLIC_ROUTE, true)
  async acceptInvitation(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: { token?: string; expectedSubject?: string },
  ) {
    if (!authorization?.startsWith("Bearer ")) throw new UnauthorizedException("A valid identity token is required");
    const token = body.token?.trim();
    if (!token || token.length < 32 || token.length > 256 || !/^[A-Za-z0-9_-]+$/u.test(token)) {
      throw new BadRequestException("Invitation token is invalid");
    }
    const expectedSubject = body.expectedSubject;
    if (typeof expectedSubject !== "string" || expectedSubject !== expectedSubject.trim() || expectedSubject.length < 1 || expectedSubject.length > 320 || hasControlCharacters(expectedSubject)) {
      throw new BadRequestException("Identity subject is invalid");
    }
    const identity = await this.auth.authenticateInvitationIdentity(authorization.slice(7));
    if (identity.subject !== expectedSubject) throw new UnauthorizedException("The verified identity changed during invitation acceptance");
    try {
      const result = await this.database.acceptTenantInvitation({
        tokenHash: createHash("sha256").update(token).digest("hex"),
        oidcSubject: identity.subject,
        email: identity.email,
        displayName: identity.displayName,
      });
      if (!result) throw new GoneException("Invitation is invalid or expired");
      this.nativeMembership?.wake(result.tenant_id);
      return result;
    } catch (error) {
      const code = postgresCode(error);
      if (code === "P0002") throw new GoneException("Invitation is invalid or expired");
      if (code === "42501") throw new ForbiddenException("The signed-in identity does not match this invitation");
      if (code === "23505") throw new ConflictException("This identity already has a conflicting membership");
      throw error;
    }
  }
}

function workspacePresentation(settings: Record<string, unknown>, policy: unknown) {
  if (!policy || typeof policy !== "object")
    throw new ForbiddenException("An active tenant membership is required");
  const { accent_color, default_theme } = policy as Record<string, unknown>;
  return {
    accent_color: typeof accent_color === "string" && ACCENT_COLOR.test(accent_color)
      ? accent_color : settings.accent_color,
    default_theme: typeof default_theme === "string" && THEMES.has(default_theme)
      ? default_theme : settings.default_theme,
  };
}

/** Branding saves stay a single step; anything that changes how people sign in or re-verify does not. */
function changesSecurityPolicy(previous: Record<string, unknown>, input: ReturnType<typeof validateWorkspace>) {
  const roles = (value: unknown) => JSON.stringify(Array.isArray(value) ? [...value].sort() : value);
  return roles(input.mfaRequiredRoles) !== roles(previous.mfa_required_roles)
    || input.sessionTimeoutMinutes !== Number(previous.session_timeout_minutes)
    || input.privilegedReauthMinutes !== Number(previous.privileged_reauth_minutes)
    || input.supportAccessRequiresApproval !== previous.support_access_requires_approval;
}

function validateWorkspace(body: WorkspaceInput) {
  const expectedVersion = positiveInteger(body.expectedVersion, "Workspace version");
  const name = cleanRequired(body.name, 2, 100, "Workspace name");
  const slug = cleanRequired(body.slug, 3, 48, "Workspace slug").toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(slug) || slug.includes("--")) {
    throw new BadRequestException("Workspace slug must use lowercase letters, numbers, and single hyphens");
  }
  const accentColor = String(body.accentColor ?? "").toUpperCase();
  if (!ACCENT_COLOR.test(accentColor)) throw new BadRequestException("Accent color must be a six-digit hex color");
  const defaultTheme = String(body.defaultTheme ?? "").toUpperCase();
  if (!THEMES.has(defaultTheme)) throw new BadRequestException("Default theme is invalid");
  if (typeof body.groupDisclosureEnabled !== "boolean") throw new BadRequestException("Group disclosure setting is required");
  const groupDisclosureMessage = cleanRequired(body.groupDisclosureMessage, 1, 500, "Group disclosure message", true);
  const mfaRequiredRoles = validateMfaRoles(body.mfaRequiredRoles);
  if(body.supportAccessRequiresApproval!==true)throw new BadRequestException("Support access always requires workspace approval");
  return {
    expectedVersion,name,slug,accentColor,defaultTheme,
    groupDisclosureEnabled: body.groupDisclosureEnabled,groupDisclosureMessage,
    mfaRequiredRoles,
    sessionTimeoutMinutes: integerRange(body.sessionTimeoutMinutes, 15, 1440, "Session timeout"),
    privilegedReauthMinutes: integerRange(body.privilegedReauthMinutes, 5, 120, "Privileged reauthentication window"),
    supportAccessRequiresApproval: true,
    ...validateProfile(body),
  };
}

function validateProfile(body: WorkspaceInput) {
  const { defaultLocale, timeZone } = body;
  if (defaultLocale != null && !LOCALES.has(defaultLocale)) throw new BadRequestException("Workspace language is invalid");
  if (timeZone != null && !workspaceTimeZoneValid(timeZone)) throw new BadRequestException("Workspace time zone is invalid");
  const contactEmail = body.contactEmail === undefined ? undefined : normalizeInvitationEmail(body.contactEmail) || null;
  if (contactEmail && !workspaceContactEmailValid(contactEmail)) throw new BadRequestException("Contact email is invalid");
  return { defaultLocale, timeZone, contactEmail };
}

/** The audit entry names only what changed; the version ties it to the save. */
function changedFields(previous: Record<string, unknown>, updated: Record<string, unknown>) {
  const changed = Object.keys(previous).filter((key) =>
    key === "version" || (key !== "updated_at" && JSON.stringify(previous[key]) !== JSON.stringify(updated[key])));
  const pick = (row: Record<string, unknown>) => Object.fromEntries(changed.map((key) => [key, row[key] ?? null]));
  return { previousValue: pick(previous), newValue: pick(updated) };
}

function validateInvite(body: { email?: string; displayName?: string; role?: string; expiresInDays?: number; teams?: unknown }) {
  // The Team invite form checks the same shared rule before it sends (DESIGN.md Inputs).
  const email = normalizeInvitationEmail(body.email);
  if (!invitationEmailValid(email)) {
    throw new BadRequestException({ code: "INVITATION_EMAIL_INVALID", message: "A valid invitation email is required" });
  }
  const role = requireRole(body.role);
  return {
    email,
    displayName: invitationDisplayName(body.displayName),
    role,
    expiresInDays: invitationExpiry(body.expiresInDays),
    teams: invitedTeams(body.teams, role),
  };
}

const TEAM_ACCESS = ["read", "create", "change", "overview"];

/** Only roles whose access comes from their teams can be given some. */
function invitedTeams(value: unknown, role: TenantRole): InvitedTeam[] {
  const refused = () => new BadRequestException({ code: "INVITATION_TEAMS_INVALID", message: "The support teams for this invitation are invalid" });
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20 || (value.length > 0 && role !== "supervisor" && role !== "agent")) throw refused();
  const teams = value.map((team: unknown) => {
    const { team_id, access, ...rest } = (team ?? {}) as Record<string, unknown>;
    if (Object.keys(rest).length || typeof team_id !== "string" || !/^[1-9][0-9]{0,15}$/u.test(team_id) || !Array.isArray(access)) throw refused();
    const known = access.length === 1 && access[0] === "full" ? ["full"] : TEAM_ACCESS.filter((name) => access.includes(name));
    if (!known.length || known.length !== access.length) throw refused();
    return { team_id, access: known };
  });
  if (new Set(teams.map((team) => team.team_id)).size !== teams.length) throw refused();
  return teams;
}

function invitationDisplayName(value: unknown) {
  if (invitationDisplayNameProblem(value) !== null) {
    throw new BadRequestException({
      code: "INVITATION_DISPLAY_NAME_INVALID",
      message: `Display name must be at most ${INVITATION_DISPLAY_NAME_MAX_LENGTH} characters without control characters`,
    });
  }
  return normalizeInvitationDisplayName(value);
}

function invitationExpiry(value: unknown) {
  const days = value ?? INVITATION_EXPIRY_DAYS.default;
  if (!invitationExpiryValid(days)) {
    throw new BadRequestException({
      code: "INVITATION_EXPIRY_INVALID",
      message: `Invitation expiry must be an integer between ${INVITATION_EXPIRY_DAYS.min} and ${INVITATION_EXPIRY_DAYS.max}`,
    });
  }
  return Number(days);
}

function invitationResponse(row: InvitationRow, duplicate: boolean) {
  return {
    id: row.id,email: row.email,display_name: row.display_name,role: row.role,
    state: row.state,expires_at: row.expires_at,version: Number(row.version),
    delivery_state: row.delivery_state ?? null,
    delivery_error_code: publicInvitationDeliveryCode(row.delivery_error_code),duplicate,
  };
}

function publicInvitationDeliveryCode(code: string | null | undefined) {
  if (!code) return null;
  return ["EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN", "EMAIL_PROVIDER_RECEIPT_PERSISTENCE_UNKNOWN"].includes(code)
    ? "INVITATION_DELIVERY_OUTCOME_UNKNOWN"
    : "INVITATION_DELIVERY_FAILED";
}

async function lockActiveInvitationDeliveries(client: PoolClient, tenantId: string, invitationId: string) {
  return (await client.query<{ state: string }>(
    `SELECT state
       FROM tenant_invitation_email_outbox
      WHERE tenant_id=$1 AND invitation_id=$2
        AND state IN ('PENDING','SENDING','FAILED_RETRYABLE')
      ORDER BY created_at,id
      FOR UPDATE`,
    [tenantId, invitationId],
  )).rows;
}

async function lockTenantMembershipWrites(client: PoolClient, tenantId: string) {
  await client.query("SELECT app.lock_tenant_membership_writes($1)", [tenantId]);
}

async function lockIdentityMembershipWrites(client: PoolClient, subject: string) {
  await client.query("SELECT app.lock_identity_membership_writes($1)", [subject]);
}

async function offboardFinalIdentity(client: PoolClient, subject: string, membershipId: string, accounts: IdentityAccountsService | undefined) {
  if (!accounts?.enabled) return false;
  const otherActive = (await client.query<{ active: boolean }>(`SELECT EXISTS (
       SELECT 1 FROM tenant_memberships membership JOIN users person ON person.id=membership.user_id
       WHERE person.oidc_subject=$1 AND membership.state='ACTIVE' AND membership.id<>$2
     ) AS active`, [subject, membershipId])).rows[0]?.active === true;
  if (otherActive) return false;
  return true;
}

async function enqueueIdentityOffboarding(client: PoolClient, subject: string, userId: string, accounts: IdentityAccountsService | undefined) {
  if (!accounts?.enabled) return;
  await client.query(
    `INSERT INTO identity_offboarding_jobs (subject,user_id,max_attempts) VALUES ($1,$2,$3)
     ON CONFLICT (subject) DO UPDATE SET user_id=excluded.user_id,
       state=CASE WHEN identity_offboarding_jobs.state IN ('SUCCEEDED','FAILED_TERMINAL') THEN 'PENDING' ELSE identity_offboarding_jobs.state END,
       attempts=CASE WHEN identity_offboarding_jobs.state IN ('SUCCEEDED','FAILED_TERMINAL') THEN 0 ELSE identity_offboarding_jobs.attempts END,
       max_attempts=CASE WHEN identity_offboarding_jobs.state IN ('SUCCEEDED','FAILED_TERMINAL') THEN excluded.max_attempts ELSE identity_offboarding_jobs.max_attempts END,
       available_at=CASE WHEN identity_offboarding_jobs.state IN ('SUCCEEDED','FAILED_TERMINAL') THEN now() ELSE identity_offboarding_jobs.available_at END,
       completed_at=CASE WHEN identity_offboarding_jobs.state IN ('SUCCEEDED','FAILED_TERMINAL') THEN NULL ELSE identity_offboarding_jobs.completed_at END,
       last_error_code=CASE WHEN identity_offboarding_jobs.state IN ('SUCCEEDED','FAILED_TERMINAL') THEN NULL ELSE identity_offboarding_jobs.last_error_code END,
       updated_at=now()`, [subject, userId, IDENTITY_OFFBOARDING_MAX_ATTEMPTS]);
}

async function activeActorPrincipal(
  client: PoolClient,
  principal: AuthenticatedRequest["principal"],
): Promise<AuthenticatedRequest["principal"]> {
  const actor = (await client.query<{ role: TenantRole; state: "ACTIVE" | "SUSPENDED" }>(
    "SELECT role,state FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
    [principal.tenantId, principal.userId],
  )).rows[0];
  if (!actor || actor.state !== "ACTIVE") {
    throw new ForbiddenException("An active tenant membership is required");
  }
  return { ...principal, role: actor.role };
}

async function memberForUpdate(client: PoolClient, tenantId: string, id: string) {
  return (await client.query<MemberRow>(
    `SELECT m.id,m.user_id,u.email,u.display_name,u.oidc_subject,m.role,m.state,m.version,m.whatsapp_numbers,m.created_at,m.updated_at
       FROM tenant_memberships m JOIN users u ON u.id=m.user_id
      WHERE m.tenant_id=$1 AND m.id=$2 FOR UPDATE OF m`,
    [tenantId, id],
  )).rows[0] ?? null;
}

function assertCanManageMember(
  principal: AuthenticatedRequest["principal"],
  target: MemberRow,
  nextRole?: TenantRole,
  numberOnlySelfUpdate = false,
) {
  if (target.user_id === principal.userId && !numberOnlySelfUpdate) {
    throw new ForbiddenException("You cannot change or remove your own workspace access");
  }
  if (principal.role === "tenant_admin" && (target.role === "tenant_owner" || nextRole === "tenant_owner")) {
    throw new ForbiddenException("Tenant administrators cannot change owner access");
  }
  if (principal.role !== "tenant_owner" && principal.role !== "tenant_admin") {
    throw new ForbiddenException("Your role cannot manage workspace access");
  }
}

function lastOwnerError(error: unknown) {
  return error instanceof Error && error.message.includes("WASALX_LAST_ACTIVE_OWNER");
}

function assertCanAssignRole(actorRole: TenantRole, role: TenantRole) {
  if (actorRole === "tenant_admin" && role === "tenant_owner") {
    throw new ForbiddenException("Tenant administrators cannot invite owners");
  }
  if (actorRole !== "tenant_owner" && actorRole !== "tenant_admin") {
    throw new ForbiddenException("Your role cannot invite workspace members");
  }
}

function assertCanManageInvitation(actorRole: TenantRole, invitationRole: TenantRole) {
  if (actorRole === "tenant_admin" && invitationRole === "tenant_owner") {
    throw new ForbiddenException("Tenant administrators cannot manage owner invitations");
  }
  if (actorRole !== "tenant_owner" && actorRole !== "tenant_admin") {
    throw new ForbiddenException("Your role cannot manage invitations");
  }
}

async function lockIdempotency(client: PoolClient, tenantId: string, key: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${tenantId}:${key}`]);
}

function requireIdempotencyKey(value: string | undefined) {
  const key = value?.trim();
  if (!key || key.length > 255 || hasControlCharacters(key)) throw new BadRequestException("A valid Idempotency-Key header is required");
  return key;
}

function requireRole(value: string | undefined) {
  if (!value || !isTenantRole(value)) throw new BadRequestException({ code: "WORKSPACE_ROLE_INVALID", message: "Workspace role is invalid" });
  return value;
}

function validateMfaRoles(value: string[] | undefined) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) {
    throw new BadRequestException("At least one MFA-required role is required");
  }
  const roles = [...new Set(value.map((role) => requireRole(role)))];
  if (!roles.includes("tenant_owner")) throw new BadRequestException("MFA must remain required for tenant owners");
  return roles;
}

function cleanRequired(value: unknown, minimum: number, maximum: number, label: string, allowNewline = false) {
  const normalized = String(value ?? "").trim();
  if (normalized.length < minimum || normalized.length > maximum || hasControlCharacters(normalized, allowNewline)) {
    throw new BadRequestException(`${label} must be between ${minimum} and ${maximum} characters`);
  }
  return normalized;
}

function positiveInteger(value: unknown, label: string) { return integerRange(value, 1, Number.MAX_SAFE_INTEGER, label); }
function integerRange(value: unknown, minimum: number, maximum: number, label: string) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new BadRequestException(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return number;
}
function assertUuid(value: string, label: string) { if (!UUID.test(value)) throw new BadRequestException(`${label} is invalid`); }
function canonicalHash(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function postgresCode(error: unknown) { return error && typeof error === "object" && "code" in error ? String(error.code) : null; }
function hasControlCharacters(value: string, allowNewline = false) {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    if (allowNewline && (code === 9 || code === 10 || code === 13)) return false;
    return code < 32 || code === 127;
  });
}
