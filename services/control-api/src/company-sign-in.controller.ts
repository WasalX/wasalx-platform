import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  SetMetadata,
  UnprocessableEntityException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import type { PoolClient } from "pg";
import {
  companySignInAlias,
  companySignInWorkspace,
  emailDomain,
  signInDomain,
} from "@wasalx/core/company-sign-in";
import {
  hasControlCharacters,
  invitationEmailValid,
  normalizeInvitationEmail,
} from "@wasalx/core/operator-field-rules";
import { appendAudit } from "./audit.js";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import {
  IdentityProvidersService,
  normalizePemCertificate,
} from "./identity-providers.service.js";
import { Requires } from "./permission.guard.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import type { AuthenticatedRequest } from "./types.js";

const DOMAIN_LIMIT = 20;

type ProviderRow = {
  name: string;
  issuer: string;
  client_id: string;
  required: boolean;
  version: number | string;
  protocol: "oidc" | "saml";
  saml_entity_id: string | null;
  saml_sso_url: string | null;
  saml_certificate: string | null;
};
type DomainRow = {
  domain: string;
  verification_code: string;
  verified_at: Date | null;
};

/** Reads the DNS record that proves a workspace controls a domain. */
@Injectable()
export class DomainProofService {
  async published(domain: string, value: string) {
    try {
      const resolver = new Resolver({ timeout: 2_000, tries: 2 });
      const records = await resolver.resolveTxt(recordName(domain));
      return records.some((parts) => parts.join("").trim() === value);
    } catch {
      return false;
    }
  }
}

/** A workspace's own OpenID Connect sign-in, the email domains it serves, and whether people must use it. */
@Controller("v1/settings/company-sign-in")
export class CompanySignInController {
  constructor(
    private readonly database: DatabaseService,
    private readonly providers: IdentityProvidersService,
    private readonly proof: DomainProofService,
  ) {}

  @Get()
  @Requires("settings:read")
  async read(@Req() request: AuthenticatedRequest) {
    return this.database.withTenant(request.principal.tenantId, (client) =>
      this.view(client, request),
    );
  }

  @Put()
  @Requires("settings:write")
  async save(
    @Req() request: AuthenticatedRequest,
    @Body()
    body: {
      name?: unknown;
      issuer?: unknown;
      clientId?: unknown;
      clientSecret?: unknown;
      protocol?: unknown;
      samlEntityId?: unknown;
      samlSsoUrl?: unknown;
      samlCertificate?: unknown;
      expectedVersion?: unknown;
    },
  ) {
    const input = providerInput(body);
    if (!this.providers.enabled) throw unavailableHere();
    // Checked before the slow request, and again on the change itself.
    await this.change(request, async () => undefined);
    const metadata =
      input.protocol === "saml"
        ? this.providers.discoverSaml(
            input.samlEntityId,
            input.samlSsoUrl,
            input.samlCertificate,
          )
        : await this.providers.discover(input.issuer);
    if (!metadata)
      throw new UnprocessableEntityException({
        code: "COMPANY_SIGN_IN_ADDRESS_INVALID",
        message: "The address did not return a usable sign-in configuration",
      });
    return this.change(request, async (client, tenantId) => {
      const previous = await providerForUpdate(client);
      if (Number(previous?.version ?? 0) !== input.expectedVersion)
        throw changed();
      const sameProvider =
        previous?.protocol === input.protocol &&
        previous?.issuer === metadata.issuer;
      if (
        input.protocol === "oidc" &&
        !input.clientSecret &&
        !(sameProvider && previous.client_id === input.clientId)
      )
        throw new BadRequestException({
          code: "COMPANY_SIGN_IN_SECRET_REQUIRED",
          message: "Enter the client secret",
        });
      const saved = await client.query<{ generation: string }>(
        `INSERT INTO tenant_sign_in_providers
           (tenant_id,name,issuer,client_id,protocol,saml_entity_id,saml_sso_url,saml_certificate,updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (tenant_id) DO UPDATE
           SET name=excluded.name,issuer=excluded.issuer,client_id=excluded.client_id,
               protocol=excluded.protocol,saml_entity_id=excluded.saml_entity_id,
               saml_sso_url=excluded.saml_sso_url,saml_certificate=excluded.saml_certificate,
               required=tenant_sign_in_providers.required AND $10,
               created_at=CASE WHEN $10 THEN tenant_sign_in_providers.created_at ELSE clock_timestamp() END,
               version=tenant_sign_in_providers.version+1,
               updated_by=excluded.updated_by,updated_at=now()
         WHERE tenant_sign_in_providers.version=$11
         RETURNING extract(epoch FROM created_at)::text AS generation`,
        [
          tenantId,
          input.name,
          metadata.issuer,
          input.clientId,
          input.protocol,
          input.protocol === "saml" ? input.samlEntityId : null,
          input.protocol === "saml" ? input.samlSsoUrl : null,
          input.protocol === "saml" ? input.samlCertificate : null,
          request.principal.userId,
          sameProvider,
          input.expectedVersion,
        ],
      );
      if (saved.rowCount !== 1) throw changed();
      await audit(client, request, "settings.company_sign_in_saved", tenantId, {
        name: input.name,
        issuer: metadata.issuer,
        protocol: input.protocol,
        secret_changed: Boolean(input.clientSecret),
      });
      const alias = companySignInAlias(tenantId);
      // Accounts are linked by the old provider's user IDs, which mean nothing at a new one.
      if (previous && !sameProvider) await this.providers.remove(alias);
      await this.providers.save({
        protocol: input.protocol,
        alias,
        generation: saved.rows[0]!.generation,
        name: input.name,
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        metadata,
        domains: await verifiedDomains(client),
      });
      return this.view(client, request);
    });
  }

  @Delete()
  @Requires("settings:write")
  async remove(@Req() request: AuthenticatedRequest) {
    return this.change(request, async (client, tenantId) => {
      const previous = await providerForUpdate(client);
      if (previous) {
        await client.query(
          "DELETE FROM tenant_sign_in_providers WHERE tenant_id=$1",
          [tenantId],
        );
        await audit(
          client,
          request,
          "settings.company_sign_in_removed",
          tenantId,
          { name: previous.name, issuer: previous.issuer },
        );
        await this.providers.remove(companySignInAlias(tenantId));
      }
      return this.view(client, request);
    });
  }

  @Put("required")
  @Requires("settings:write")
  async setRequired(
    @Req() request: AuthenticatedRequest,
    @Body() body: { required?: unknown; expectedVersion?: unknown },
  ) {
    const { required } = body;
    if (typeof required !== "boolean")
      throw new BadRequestException("Choose whether people must use it");
    return this.change(request, async (client, tenantId) => {
      const provider = await providerForUpdate(client);
      if (!provider || Number(provider.version) !== body.expectedVersion)
        throw changed();
      // The owner's own session is the proof that the company sign-in works.
      if (required && !signedInWithCompany(request))
        throw new ConflictException({
          code: "COMPANY_SIGN_IN_NOT_TESTED",
          message: "Sign in with it once before you require it",
        });
      await client.query(
        `UPDATE tenant_sign_in_providers
            SET required=$2,version=version+1,updated_by=$3,updated_at=now()
          WHERE tenant_id=$1`,
        [tenantId, required, request.principal.userId],
      );
      await audit(
        client,
        request,
        required
          ? "settings.company_sign_in_required"
          : "settings.company_sign_in_made_optional",
        tenantId,
      );
      return this.view(client, request);
    });
  }

  @Post("domains")
  @HttpCode(200)
  @Requires("settings:write")
  async addDomain(
    @Req() request: AuthenticatedRequest,
    @Body() body: { domain?: unknown },
  ) {
    const domain = requiredDomain(body.domain);
    return this.change(request, async (client, tenantId) => {
      const { rows } = await client.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM tenant_sign_in_domains WHERE tenant_id=$1",
        [tenantId],
      );
      if (rows[0]!.count >= DOMAIN_LIMIT)
        throw new ConflictException({
          code: "SIGN_IN_DOMAIN_LIMIT",
          message: `A workspace can have ${DOMAIN_LIMIT} domains`,
        });
      const added = await client.query(
        `INSERT INTO tenant_sign_in_domains (tenant_id,domain,verification_code,created_by)
         VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,domain) DO NOTHING`,
        [
          tenantId,
          domain,
          randomBytes(16).toString("hex"),
          request.principal.userId,
        ],
      );
      if (added.rowCount)
        await audit(client, request, "settings.sign_in_domain_added", domain);
      return this.view(client, request);
    });
  }

  @Post("domains/:domain/check")
  @HttpCode(200)
  @Requires("settings:write")
  async checkDomain(
    @Req() request: AuthenticatedRequest,
    @Param("domain") value: string,
  ) {
    const domain = requiredDomain(value);
    const entry = await this.change(request, (client, tenantId) =>
      domainEntry(client, tenantId, domain),
    );
    if (
      !entry.verified_at &&
      !(await this.proof.published(domain, recordValue(entry)))
    )
      throw new UnprocessableEntityException({
        code: "SIGN_IN_DOMAIN_NOT_PROVED",
        message: "The DNS record was not found yet",
      });
    try {
      return await this.change(request, async (client, tenantId) => {
        const provider = await providerForUpdate(client);
        // Removing and adding a domain gives it a new code, which the record just read does not prove.
        const verified = await client.query(
          `UPDATE tenant_sign_in_domains SET verified_at=now()
            WHERE tenant_id=$1 AND domain=$2 AND verification_code=$3 AND verified_at IS NULL`,
          [tenantId, domain, entry.verification_code],
        );
        if (verified.rowCount) {
          await audit(
            client,
            request,
            "settings.sign_in_domain_verified",
            domain,
          );
          if (provider)
            await this.providers.setDomains(
              companySignInAlias(tenantId),
              await verifiedDomains(client),
            );
        }
        return this.view(client, request);
      });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "23505")
        throw new ConflictException({
          code: "SIGN_IN_DOMAIN_TAKEN",
          message: "Another workspace already uses this domain",
        });
      throw error;
    }
  }

  @Delete("domains/:domain")
  @Requires("settings:write")
  async removeDomain(
    @Req() request: AuthenticatedRequest,
    @Param("domain") value: string,
  ) {
    const domain = requiredDomain(value);
    return this.change(request, async (client, tenantId) => {
      const provider = await providerForUpdate(client);
      const removed = await client.query<DomainRow>(
        `DELETE FROM tenant_sign_in_domains WHERE tenant_id=$1 AND domain=$2
         RETURNING domain,verification_code,verified_at`,
        [tenantId, domain],
      );
      if (removed.rows[0]) {
        await audit(client, request, "settings.sign_in_domain_removed", domain);
        if (provider && removed.rows[0].verified_at)
          await this.providers.setDomains(
            companySignInAlias(tenantId),
            await verifiedDomains(client),
          );
      }
      return this.view(client, request);
    });
  }

  /** Every change needs an owner with a recent two-step sign-in, and holds one transaction. */
  private change<T>(
    request: AuthenticatedRequest,
    operation: (client: PoolClient, tenantId: string) => Promise<T>,
  ) {
    const { principal } = request;
    if (principal.role !== "tenant_owner")
      throw new ForbiddenException(
        "Only a workspace owner can change company sign-in",
      );
    return this.database.withTenant(principal.tenantId, async (client) => {
      await requirePrivilegedAuthentication(
        client,
        principal,
        "changing company sign-in",
      );
      return operation(client, principal.tenantId);
    });
  }

  private async view(client: PoolClient, request: AuthenticatedRequest) {
    const { tenantId } = request.principal;
    const provider = (
      await client.query<ProviderRow>(
        "SELECT name,issuer,client_id,required,version,protocol,saml_entity_id,saml_sso_url,saml_certificate FROM tenant_sign_in_providers WHERE tenant_id=$1",
        [tenantId],
      )
    ).rows[0];
    const domains = (
      await client.query<DomainRow>(
        `SELECT domain,verification_code,verified_at FROM tenant_sign_in_domains
          WHERE tenant_id=$1 ORDER BY created_at,domain`,
        [tenantId],
      )
    ).rows;
    return {
      available: this.providers.enabled,
      callback_url: `${(process.env.OIDC_ISSUER ?? "").replace(/\/$/u, "")}/broker/${companySignInAlias(tenantId)}/endpoint`,
      signed_in_with_it: signedInWithCompany(request),
      provider: provider
        ? { ...provider, version: Number(provider.version) }
        : null,
      domains: domains.map((entry) => ({
        domain: entry.domain,
        verified: entry.verified_at !== null,
        record_name: recordName(entry.domain),
        record_value: recordValue(entry),
      })),
    };
  }
}

/** Finds the company sign-in for a work address, before anyone is signed in. */
@Controller("v1/sign-in")
@SetMetadata(PUBLIC_ROUTE, true)
export class SignInRouteController {
  constructor(private readonly database: DatabaseService) {}

  @Post("company")
  @HttpCode(200)
  async company(@Body() body: { email?: unknown }) {
    const email = normalizeInvitationEmail(body.email);
    if (!invitationEmailValid(email))
      throw new BadRequestException({
        code: "EMAIL_INVALID",
        message: "Enter a valid email address",
      });
    const workspace = await this.database.companySignInWorkspace(
      emailDomain(email) ?? "",
    );
    return { provider: workspace ? companySignInAlias(workspace) : null };
  }
}

function signedInWithCompany({ principal }: AuthenticatedRequest) {
  return (
    companySignInWorkspace(principal.identityProvider) ===
    principal.tenantId.toLowerCase()
  );
}

async function providerForUpdate(client: PoolClient) {
  return (
    await client.query<ProviderRow>(
      `SELECT name,issuer,client_id,required,version,protocol,saml_entity_id,saml_sso_url,saml_certificate FROM tenant_sign_in_providers
        WHERE tenant_id=app.current_tenant_id() FOR UPDATE`,
    )
  ).rows[0];
}

async function verifiedDomains(client: PoolClient) {
  const { rows } = await client.query<{ domain: string }>(
    `SELECT domain FROM tenant_sign_in_domains
      WHERE tenant_id=app.current_tenant_id() AND verified_at IS NOT NULL ORDER BY domain`,
  );
  return rows.map(({ domain }) => domain);
}

async function domainEntry(
  client: PoolClient,
  tenantId: string,
  domain: string,
) {
  const entry = (
    await client.query<DomainRow>(
      `SELECT domain,verification_code,verified_at FROM tenant_sign_in_domains
        WHERE tenant_id=$1 AND domain=$2`,
      [tenantId, domain],
    )
  ).rows[0];
  if (!entry) throw new NotFoundException("The domain was not found");
  return entry;
}

function recordName(domain: string) {
  return `_wasalx.${domain}`;
}

function recordValue(entry: Pick<DomainRow, "verification_code">) {
  return `wasalx-verification=${entry.verification_code}`;
}

function audit(
  client: PoolClient,
  request: AuthenticatedRequest,
  action: string,
  targetId: string,
  newValue?: Record<string, unknown>,
) {
  return appendAudit(client, request.principal, {
    action,
    targetType:
      targetId === request.principal.tenantId ? "tenant" : "sign_in_domain",
    targetId,
    requestId: String(request.id),
    newValue,
  });
}

function requiredDomain(value: unknown) {
  const domain = signInDomain(value);
  if (!domain)
    throw new BadRequestException({
      code: "SIGN_IN_DOMAIN_INVALID",
      message: "Enter a domain such as example.com",
    });
  return domain;
}

export function providerInput(body: {
  name?: unknown;
  issuer?: unknown;
  clientId?: unknown;
  clientSecret?: unknown;
  protocol?: unknown;
  samlEntityId?: unknown;
  samlSsoUrl?: unknown;
  samlCertificate?: unknown;
  expectedVersion?: unknown;
}) {
  const text = (value: unknown, maximum: number) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed &&
      trimmed.length <= maximum &&
      !hasControlCharacters(trimmed)
      ? trimmed
      : null;
  };
  const name = text(body.name, 100);
  const protocol = body.protocol === undefined ? "oidc" : body.protocol;
  const expectedVersion = body.expectedVersion;
  if (
    !name ||
    (protocol !== "oidc" && protocol !== "saml") ||
    !Number.isSafeInteger(expectedVersion) ||
    Number(expectedVersion) < 0
  )
    throw new BadRequestException({
      code: "COMPANY_SIGN_IN_INVALID",
      message: "Enter valid company sign-in settings",
    });
  if (protocol === "saml") {
    const entityId = httpsIssuer(text(body.samlEntityId ?? body.issuer, 500));
    const ssoUrl = httpsIssuer(text(body.samlSsoUrl, 500));
    // PEM deliberately contains line breaks. Normalize it before the generic
    // control-character rule so textarea and one-line API submissions share
    // the same canonical PEM in storage.
    const certificate = normalizePemCertificate(body.samlCertificate);
    if (!entityId || !ssoUrl || !certificate)
      throw new BadRequestException({
        code: "COMPANY_SIGN_IN_INVALID",
        message: "Enter a SAML entity, SSO URL and signing certificate",
      });
    return {
      name,
      protocol: "saml" as const,
      issuer: entityId,
      clientId: text(body.clientId, 255) ?? entityId,
      clientSecret: undefined,
      samlEntityId: entityId,
      samlSsoUrl: ssoUrl,
      samlCertificate: certificate,
      expectedVersion: Number(expectedVersion),
    };
  }
  const clientId = text(body.clientId, 255);
  const issuer = httpsIssuer(text(body.issuer, 500));
  const clientSecret = body.clientSecret
    ? text(body.clientSecret, 1_024)
    : undefined;
  if (!clientId || /\s/u.test(clientId) || clientSecret === null)
    throw new BadRequestException({
      code: "COMPANY_SIGN_IN_INVALID",
      message: "Enter a name, a client ID and a client secret",
    });
  if (!issuer)
    throw new BadRequestException({
      code: "COMPANY_SIGN_IN_ADDRESS_INVALID",
      message: "Enter the provider's HTTPS address",
    });
  return {
    name,
    protocol: "oidc" as const,
    clientId,
    issuer,
    clientSecret,
    samlEntityId: null,
    samlSsoUrl: null,
    samlCertificate: null,
    expectedVersion: Number(expectedVersion),
  };
}

function httpsIssuer(value: string | null) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
      ? value!
      : null;
  } catch {
    return null;
  }
}

function changed() {
  return new ConflictException({
    code: "COMPANY_SIGN_IN_CHANGED",
    message: "Company sign-in changed; reload before saving",
  });
}

function unavailableHere() {
  return new ConflictException({
    code: "COMPANY_SIGN_IN_UNAVAILABLE",
    message: "Company sign-in is not set up on this installation",
  });
}
