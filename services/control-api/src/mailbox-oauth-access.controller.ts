import {
  Controller,
  Header,
  Headers,
  HttpCode,
  Post,
  Req,
  SetMetadata,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import { mailboxOAuthGrants } from "./mailbox-oauth-grants.js";
import {
  mailboxBinding,
  mailboxSlot,
  readMailboxTarget,
} from "./mailbox-oauth-native.js";
import { approvedMailboxOAuthTargets } from "./mailbox-oauth-target.js";
import { mailboxOAuthOpaque, refreshMailboxOAuth } from "./mailbox-oauth.js";
import {
  MAILBOX_OAUTH_SCOPE,
  ServiceAuthService,
  type ZammadServiceRequest,
} from "./service-auth.service.js";
import { WebhookSecretService } from "./webhook-secret.service.js";
import { ZammadServiceSecretService } from "./zammad-service-secret.service.js";

const route = "internal/v1/zammad/mailbox-oauth/access";
const unavailable = () =>
  new ServiceUnavailableException("Mailbox access unavailable");

@Controller(route)
@SetMetadata(PUBLIC_ROUTE, true)
export class MailboxOAuthAccessController {
  constructor(
    private readonly database: DatabaseService,
    private readonly auth: ServiceAuthService,
    private readonly secrets: WebhookSecretService,
    private readonly nativeSecrets: ZammadServiceSecretService,
  ) {}

  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async access(
    @Headers("authorization") authorization: string | undefined,
    @Req() request: ZammadServiceRequest,
  ) {
    const { rawBody, headers } = request;
    if (
      request.method !== "POST" ||
      request.url !== "/" + route ||
      !rawBody?.byteLength ||
      rawBody.byteLength > 4096 ||
      headers?.origin !== undefined ||
      headers?.["sec-fetch-mode"] !== undefined
    )
      throw new UnauthorizedException();

    // Consume the signed POST once, including on a subsequent refresh. Parse
    // only the actual bytes whose digest was authenticated, never a second DTO.
    const claims = await this.auth.verify(
      authorization,
      MAILBOX_OAUTH_SCOPE,
      request,
    );
    const expiresAt = Number(claims.expiresAt) * 1000;
    if (
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() ||
      claims.userId !== undefined ||
      claims.membershipRevision !== undefined ||
      claims.groupAdmin ||
      claims.groupIds.length
    )
      throw new UnauthorizedException();

    try {
      const binding = mailboxBinding(rawBody, claims);
      const { database, secrets, nativeSecrets } = this;
      const { mailbox_id: mailboxId } = binding;
      const slot = await mailboxSlot(database, claims, mailboxId);
      const approvals = approvedMailboxOAuthTargets({
        tenantId: claims.tenantId,
        actorId: slot.actor_id,
        secrets,
        readSource: async (id) => {
          if (id !== mailboxId || Date.now() >= expiresAt) return null;
          return readMailboxTarget(nativeSecrets, slot, binding, expiresAt);
        },
      });
      const resolveTarget = async (id: string) => {
        const approved = await approvals.resolveTarget(id);
        return Date.now() < expiresAt ? approved : null;
      };
      const target = await resolveTarget(mailboxId);
      if (!target) throw unavailable();
      const version = { grantId: slot.grant_id, generation: slot.generation };
      const store = mailboxOAuthGrants({
        database,
        secrets,
        target,
        resolveTarget,
        requestId: String(request.id),
        replaces: version,
        retentionDays: slot.connection_operation_days,
      });
      const verified = async () => ({ target, expiresAt });
      let access = await store.resolveAccess(verified);
      let generation = version.generation;
      if (access?.status === "refresh_required") {
        // Resolve and validate credentials before destructively claiming the
        // refresh token. The same store must own both claim and commit.
        const secret = await approvals.clientSecret(target.scope);
        if (Date.now() >= expiresAt) throw unavailable();
        const status = await refreshMailboxOAuth(target.scope, version, {
          now: Date.now,
          loadGrant: store.loadGrant,
          commitRefresh: store.commitRefresh,
          clientSecret: async () => {
            if (Date.now() >= expiresAt) throw unavailable();
            return secret;
          },
        });
        if (status !== "refreshed" || Date.now() >= expiresAt)
          throw unavailable();
        generation++;
        access = await store.resolveAccess(verified);
      }
      if (
        access?.status !== "active" ||
        !mailboxOAuthOpaque(access.accessToken, 32768) ||
        !Number.isSafeInteger(access.expiresAt) ||
        !(await resolveTarget(mailboxId))
      )
        throw unavailable();

      // Audit, COMMIT and native I/O can outlive the permission or token.
      // A different grant in the same mailbox must never satisfy this call.
      const current = await mailboxSlot(database, claims, mailboxId);
      const now = Date.now();
      if (
        !isDeepStrictEqual(current, {
          ...slot,
          generation,
          retain_until: current.retain_until,
        }) ||
        now >= expiresAt ||
        now >= current.retain_until.getTime() ||
        now >= access.expiresAt ||
        access.expiresAt > now + 86_400_000
      )
        throw unavailable();
      return {
        binding,
        access_token: access.accessToken,
        expires_at: access.expiresAt,
      };
    } catch {
      throw unavailable();
    }
  }
}
