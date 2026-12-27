import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  GoneException,
  HttpCode,
  Post,
  SetMetadata,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import {
  accountPasswordProblem,
  personNameProblem,
} from "@wasalx/core/operator-field-rules";
import { companySignInAlias, emailDomain } from "@wasalx/core/company-sign-in";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import { IdentityAccountsService } from "./identity-accounts.service.js";

/**
 * What an invitee can do before they can sign in. The single-use token from the
 * invitation email is the credential, and it proves control of the address.
 */
@Controller("v1/invitations")
@SetMetadata(PUBLIC_ROUTE, true)
export class InvitationAccountController {
  constructor(
    private readonly database: DatabaseService,
    private readonly accounts: IdentityAccountsService,
  ) {}

  @Post("preview")
  @HttpCode(200)
  async preview(@Body() body: { token?: unknown }) {
    const invitation = await this.database.previewTenantInvitation(
      tokenHash(body.token),
    );
    if (!invitation) throw invitationGone();
    const company = await this.database.companySignInWorkspace(
      emailDomain(invitation.invited_email) ?? "",
    );
    const needsAccount =
      !company &&
      this.accounts.enabled &&
      (await this.accounts.state(invitation.invited_email)) !== "ready";
    return {
      email: invitation.invited_email,
      display_name: invitation.invited_name,
      workspace_name: invitation.tenant_name,
      next: needsAccount ? "create_account" : "sign_in",
      ...(company ? { provider: companySignInAlias(company) } : {}),
    };
  }

  @Post("account")
  async createAccount(
    @Body()
    body: {
      token?: unknown;
      firstName?: unknown;
      lastName?: unknown;
      password?: unknown;
    },
  ) {
    const hash = tokenHash(body.token);
    if (!this.accounts.enabled) throw accountExists();
    if (personNameProblem(body.firstName) || personNameProblem(body.lastName)) {
      throw new BadRequestException({
        code: "ACCOUNT_NAME_INVALID",
        message: "Enter a first and last name",
      });
    }
    if (accountPasswordProblem(body.password)) throw passwordRejected();
    try {
      return await this.database.withInvitationAccount(hash, async (email) => {
        const outcome = await this.accounts.create({
          email,
          firstName: String(body.firstName).trim(),
          lastName: String(body.lastName).trim(),
          password: String(body.password),
        });
        if (outcome === "exists") throw accountExists();
        if (outcome === "password_rejected") throw passwordRejected();
        return { email };
      });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "P0002")
        throw invitationGone();
      throw error;
    }
  }
}

function tokenHash(token: unknown) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(token)) {
    throw new BadRequestException({
      code: "INVITATION_TOKEN_INVALID",
      message: "Invitation token is invalid",
    });
  }
  return createHash("sha256").update(token).digest("hex");
}

function invitationGone() {
  return new GoneException("Invitation is invalid or expired");
}

function accountExists() {
  return new ConflictException({
    code: "ACCOUNT_EXISTS",
    message: "This person already has a sign-in account",
  });
}

function passwordRejected() {
  return new BadRequestException({
    code: "ACCOUNT_PASSWORD_INVALID",
    message: "The password does not meet the password policy",
  });
}
