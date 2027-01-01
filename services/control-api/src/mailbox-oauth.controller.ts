import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  Post,
  Req,
  ServiceUnavailableException,
} from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { isUUID } from "class-validator";
import { EncryptJWT, jwtDecrypt } from "jose";
import {
  mailboxOAuthComplete,
  mailboxOAuthLifetimeSeconds,
  mailboxOAuthStart,
} from "@wasalx/core/mailbox-oauth-contract";
import { DatabaseService } from "./database.service.js";
import { beginMailboxOAuth, completeMailboxOAuth } from "./mailbox-oauth.js";
import {
  mailboxOAuthAttempts,
  mailboxRedirectKey,
  type MailboxOAuthTarget,
} from "./mailbox-oauth-attempts.js";
import { mailboxOAuthGrants } from "./mailbox-oauth-grants.js";
import { mailboxOAuthTargets } from "./mailbox-oauth-target.js";
import { Requires } from "./permission.guard.js";
import { PortalWorkspaceController } from "./portal-workspace.controller.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import type { AuthenticatedRequest } from "./types.js";
import { WebhookSecretService } from "./webhook-secret.service.js";

const failed = { status: "failed" } as const;
const unavailable = () =>
  new ServiceUnavailableException("Mailbox authorization is unavailable");

@Controller("v1/mailbox-oauth")
@Requires("settings:write")
export class MailboxOAuthController {
  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: WebhookSecretService,
    private readonly workspace: PortalWorkspaceController,
  ) {}

  private flow(request: AuthenticatedRequest) {
    const { database, secrets, workspace } = this;
    const { resolveTarget, clientSecret } = mailboxOAuthTargets({
      request,
      workspace,
      secrets,
    });
    const options = {
      database,
      secrets,
      principal: request.principal,
      requestId: String(request.id),
      resolveTarget,
    };
    return { options, clientSecret, ...mailboxOAuthAttempts(options) };
  }

  private async slot({ scope, instanceId }: MailboxOAuthTarget) {
    const { tenantId, mailboxId } = scope;
    const [row] = await this.database.rows<{
      connection_operation_days: number;
      grant_id: string | null;
      generation: number | null;
    }>(
      tenantId,
      `SELECT p.connection_operation_days,g.grant_id,g.generation
        FROM retention_policies p LEFT JOIN mailbox_oauth_grants g
          ON g.tenant_id=p.tenant_id AND g.instance_id=$2 AND g.mailbox_id=$3
        WHERE p.tenant_id=$1`,
      [tenantId, instanceId, mailboxId],
    );
    if (!row) throw unavailable();
    const {
      connection_operation_days: retentionDays,
      grant_id: grantId,
      generation,
    } = row;
    if (
      !Number.isSafeInteger(retentionDays) ||
      retentionDays < 1 ||
      retentionDays > 3650
    )
      throw unavailable();
    if (grantId === null && generation === null)
      return { retentionDays, replaces: null };
    if (
      !grantId ||
      !isUUID(grantId) ||
      !generation ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    )
      throw unavailable();
    return { retentionDays, replaces: { grantId, generation } };
  }

  @Post("start")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async start(@Req() request: AuthenticatedRequest, @Body() value: unknown) {
    const input = mailboxOAuthStart.safeParse(value);
    if (!input.success)
      throw new BadRequestException("Invalid mailbox selection");
    const { mailboxId, provider } = input.data;
    try {
      const { options, issue } = this.flow(request);
      const target = await options.resolveTarget(mailboxId);
      if (
        !target ||
        target.scope.provider !== provider ||
        !request.principal.sessionId
      )
        throw unavailable();
      const { replaces } = await this.slot(target);
      const now = Date.now();
      const result = await beginMailboxOAuth(target.scope, {
        issue,
        now: () => now,
      });
      if (result.status !== "redirect") throw unavailable();
      const state = new URL(result.url).searchParams.get("state")!;
      const key = await mailboxRedirectKey(
        this.secrets,
        request.principal,
        provider,
        state,
      );
      const context = await new EncryptJWT({ mailboxId, replaces })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setExpirationTime(Math.floor(now / 1000) + mailboxOAuthLifetimeSeconds)
        .encrypt(key);
      return { url: result.url, context };
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      throw unavailable();
    }
  }

  @Post("complete")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async complete(@Req() request: AuthenticatedRequest, @Body() value: unknown) {
    const input = mailboxOAuthComplete.safeParse(value);
    if (!input.success) return failed;
    const { provider, context, state, iss, denied, code } = input.data;
    const { principal } = request;
    try {
      await this.database.withTenant(principal.tenantId, (client) =>
        requirePrivilegedAuthentication(
          client,
          principal,
          "changing customer email",
        ),
      );
      const key = await mailboxRedirectKey(
        this.secrets,
        principal,
        provider,
        state,
      );
      const { payload } = await jwtDecrypt(context, key, {
        keyManagementAlgorithms: ["dir"],
        contentEncryptionAlgorithms: ["A256GCM"],
        requiredClaims: ["exp"],
      });
      const { mailboxId } = mailboxOAuthStart.parse({
        provider,
        mailboxId: payload.mailboxId,
      });
      const { options, consume, issue, clientSecret } = this.flow(request);
      const target = await options.resolveTarget(mailboxId);
      if (!target || target.scope.provider !== provider) return failed;

      const currentSlot = async () => {
        const slot = await this.slot(target);
        if (!isDeepStrictEqual(slot.replaces, payload.replaces))
          throw unavailable();
        return slot;
      };
      const callback = new URLSearchParams({ state });
      if (iss !== undefined) callback.set("iss", iss);
      if (denied) callback.set("error", "access_denied");
      if (code !== undefined) callback.set("code", code);
      const status = await completeMailboxOAuth(target.scope, callback, {
        now: Date.now,
        issue,
        consume,
        clientSecret: async (scope) => {
          // Consume first, even on denial. Never exchange against a newer slot.
          await currentSlot();
          return clientSecret(scope);
        },
        saveGrant: async (scope, grant) => {
          // Refresh policy after provider I/O. The store enforces the same version
          // atomically at commit, including insert-only for an empty slot.
          const slot = await currentSlot();
          await mailboxOAuthGrants({ ...options, target, ...slot }).saveGrant(
            scope,
            grant,
          );
        },
      });
      return status === "authorized" || status === "denied"
        ? { status }
        : failed;
    } catch {
      return failed;
    }
  }
}
