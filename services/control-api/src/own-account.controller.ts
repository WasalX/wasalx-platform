import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Optional,
  Param,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import { personNameProblem } from "@wasalx/core/operator-field-rules";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import { IdentityAccountsService } from "./identity-accounts.service.js";
import { SignInHistoryService } from "./sign-in-history.service.js";
import { listCursor, listLimit } from "./list-pagination.js";
import { Requires } from "./permission.guard.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import type { AuthenticatedRequest } from "./types.js";

/** What a person manages about their own sign-in. Every call acts on the signed-in person only. */
@Controller("v1/account")
export class OwnAccountController {
  constructor(
    private readonly database: DatabaseService,
    private readonly accounts: IdentityAccountsService,
    @Optional() private readonly history?: SignInHistoryService,
  ) {}

  @Get()
  @Requires("account:own")
  async read(@Req() request: AuthenticatedRequest) {
    const { principal } = request;
    const own = {
      name: principal.displayName,
      company_sign_in: Boolean(principal.identityProvider),
    };
    if (!this.accounts.enabled)
      return { ...own, available: false, authenticators: [], sessions: [] };
    const [credentials, sessions] = await Promise.all([
      this.accounts.credentials(principal.subject),
      this.accounts.sessions(principal.subject),
    ]);
    return {
      ...own,
      available: true,
      password_changed_at:
        credentials.find(({ type }) => type === "password")?.createdAt ?? null,
      authenticators: credentials
        .filter(({ type }) => type === "otp")
        .map(({ id, label, createdAt }) => ({
          id,
          label,
          created_at: createdAt,
        })),
      sessions: sessions
        .map((session) => ({
          id: session.id,
          address: session.address,
          started_at: session.startedAt,
          last_active_at: session.lastActiveAt,
          current: session.id === principal.sessionId,
        }))
        .sort(
          (left, right) =>
            Number(right.current) - Number(left.current) ||
            right.last_active_at.localeCompare(left.last_active_at),
        ),
    };
  }

  @Get("sign-in-history")
  @Requires("account:own")
  async signInHistory(
    @Req() request: AuthenticatedRequest,
    @Query("cursor") cursorValue?: string,
    @Query("limit") limitValue?: string,
  ) {
    if (!this.history) return { events: [], next_cursor: null };
    return this.history.page(
      request.principal.tenantId,
      request.principal.userId,
      // Legacy identity events use digest UUIDs without version or variant bits.
      listCursor(cursorValue, "loose"),
      listLimit(limitValue),
    );
  }

  @Put("name")
  @Requires("account:own")
  async rename(
    @Req() request: AuthenticatedRequest,
    @Body() body: { name?: unknown },
  ) {
    const name = String(body.name ?? "")
      .trim()
      .replace(/\s+/gu, " ");
    // The identity provider stops the next sign-in to ask for a missing last name.
    if (personNameProblem(name) || !name.includes(" "))
      throw new BadRequestException({
        code: "NAME_INVALID",
        message: "Enter your first and last name, without symbols",
      });
    const { principal } = request;
    await this.database.withTenant(principal.tenantId, async (client) => {
      await client.query("SELECT app.rename_own_account($1,$2,$3)", [
        principal.userId,
        principal.subject,
        name,
      ]);
      await this.audit(client, request, "account.name_changed");
      if (this.accounts.enabled)
        await this.accounts.rename(principal.subject, name);
    });
    return { name };
  }

  /** Signs out one other device, or every other device for `others`. */
  @Delete("sessions/:id")
  @Requires("account:own")
  async endSessions(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
  ) {
    const { principal } = request;
    // Without it the current device could not be told apart from the others.
    if (!this.accounts.enabled || !principal.sessionId)
      throw new ConflictException({
        code: "ACCOUNT_UNAVAILABLE",
        message: "Signed-in devices are not available here",
      });
    const others = (await this.accounts.sessions(principal.subject)).filter(
      (session) => session.id !== principal.sessionId,
    );
    const ending =
      id === "others" ? others : others.filter((session) => session.id === id);
    if (id !== "others" && !ending.length)
      throw new NotFoundException("The device is already signed out");
    for (const session of ending) await this.accounts.endSession(session.id);
    if (ending.length)
      await this.database.withTenant(principal.tenantId, (client) =>
        this.audit(client, request, "account.sessions_ended", {
          count: ending.length,
        }),
      );
    return this.read(request);
  }

  @Delete("authenticators/:id")
  @Requires("account:own")
  async removeAuthenticator(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
  ) {
    const { principal } = request;
    await this.database.withTenant(principal.tenantId, async (client) => {
      await requirePrivilegedAuthentication(
        client,
        principal,
        "removing an authenticator app",
      );
      // One removal at a time, so two cannot leave the account without any.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `own-authenticator:${principal.userId}`,
      ]);
      const authenticators = (
        await this.accounts.credentials(principal.subject)
      ).filter(({ type }) => type === "otp");
      if (!authenticators.some((entry) => entry.id === id))
        throw new NotFoundException("The authenticator app was removed");
      if (authenticators.length === 1)
        throw new ConflictException({
          code: "LAST_AUTHENTICATOR",
          message: "Add another authenticator app before you remove this one",
        });
      await this.audit(client, request, "account.authenticator_removed");
      await this.accounts.removeCredential(principal.subject, id);
    });
    return this.read(request);
  }

  private audit(
    client: Parameters<typeof appendAudit>[0],
    request: AuthenticatedRequest,
    action: string,
    newValue?: Record<string, unknown>,
  ) {
    return appendAudit(client, request.principal, {
      action,
      targetType: "user",
      targetId: request.principal.userId,
      requestId: String(request.id),
      newValue,
    });
  }
}
