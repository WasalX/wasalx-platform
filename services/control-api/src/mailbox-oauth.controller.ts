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
} from "./mailbox-oauth-attempts.js";
import {
  mailboxOAuthGrants,
  mailboxOAuthSlot,
  type MailboxOAuthSlot,
} from "./mailbox-oauth-grants.js";
import { mailboxOAuthTargets } from "./mailbox-oauth-target.js";
import { Requires } from "./permission.guard.js";
import { PortalWorkspaceController } from "./portal-workspace.controller.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import type { AuthenticatedRequest } from "./types.js";
import { WebhookSecretService } from "./webhook-secret.service.js";

const failed = { status: "failed" } as const;
const unavailable = () =>
  new ServiceUnavailableException("Mailbox authorization is unavailable");

function pins(slot: MailboxOAuthSlot) {
  const { replaces, slotVersion, membershipId, membershipVersion } = slot;
  return { replaces, slotVersion, membershipId, membershipVersion };
}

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
      const slot = await mailboxOAuthSlot(this.database, target);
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
      const context = await new EncryptJWT({
        mailboxId,
        authorization: pins(slot),
      })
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
        const slot = await mailboxOAuthSlot(this.database, target);
        if (!isDeepStrictEqual(pins(slot), payload.authorization))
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
          const secret = await clientSecret(scope);
          await currentSlot();
          return secret;
        },
        saveGrant: async (scope, grant) => {
          // Refresh retention after provider I/O. The store checks the pinned
          // membership and slot versions again under lock, even for an empty slot.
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
