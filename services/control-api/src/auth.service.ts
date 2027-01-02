import { BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { createHash } from "node:crypto";
import { companySignInWorkspace, emailDomain } from "@wasalx/core/company-sign-in";
import { invitationEmailValid } from "@wasalx/core/operator-field-rules";
import { DatabaseService } from "./database.service.js";
import { listCursor } from "./list-pagination.js";
import { hasAuthoritativeMfa, hasRecentAuthentication } from "./privileged-auth.js";
import type { Principal } from "./types.js";
import { API_KEY_PATTERN } from "@wasalx/core/developer-api";
import { apiKeyDigest, type ApiKeyIdentity } from "./api-key.js";

const discoveryPageSize = 100;
const discoveryMaximumBytes = 256 * 1024;

type DiscoveryTenant = {
  id: string;
  name: string;
  slug: string;
  state: string;
  role: Principal["role"];
  mfaRequiredRoles: string[];
  sessionTimeoutMinutes: number;
  /** The sign-in this workspace needs instead of the current one. */
  signIn?: "company" | "own";
};

@Injectable()
export class AuthService {
  private readonly issuer:string;private readonly audience:string;private readonly jwks:ReturnType<typeof createRemoteJWKSet>;
  constructor(private readonly database:DatabaseService){this.issuer=required("OIDC_ISSUER");this.audience=required("OIDC_AUDIENCE");this.jwks=createRemoteJWKSet(new URL(process.env.OIDC_JWKS_URI??`${this.issuer.replace(/\/$/,"")}/protocol/openid-connect/certs`))}
  async authenticate(token: string, tenantId: string): Promise<Principal> {
    const identity = await this.verify(token);
    const memberships = await this.database.rows<{user_id:string;email:string;display_name:string;role:Principal["role"];active_mfa_required_roles:string[];active_session_timeout_minutes:number|string;company_sign_in_required:boolean}>(tenantId,"SELECT u.id AS user_id,u.email,u.display_name,m.role,settings.active_mfa_required_roles,settings.active_session_timeout_minutes,m.role<>'tenant_owner' AND EXISTS (SELECT 1 FROM tenant_sign_in_providers provider JOIN tenant_sign_in_domains entry ON entry.tenant_id=provider.tenant_id WHERE provider.tenant_id=m.tenant_id AND provider.required AND entry.verified_at IS NOT NULL AND entry.domain=lower(split_part(u.email,'@',2))) AS company_sign_in_required FROM tenant_memberships m JOIN users u ON u.id=m.user_id JOIN tenants t ON t.id=m.tenant_id JOIN tenant_settings settings ON settings.tenant_id=m.tenant_id WHERE u.oidc_subject=$1 AND m.tenant_id=$2 AND m.state='ACTIVE' AND t.state IN ('ACTIVE','PROVISIONING')",[identity.subject,tenantId]);
    const membership = memberships[0];
    if (!membership) throw new ForbiddenException("An active tenant membership is required");
    const sessionMinutes = Number(membership.active_session_timeout_minutes);
    if (!Number.isSafeInteger(sessionMinutes) || sessionMinutes < 15 || sessionMinutes > 1440 || !hasRecentAuthentication(identity,sessionMinutes))
      throw new UnauthorizedException("Session has expired");
    if (membership.active_mfa_required_roles.includes(membership.role) && !hasAuthoritativeMfa(identity))
      throw new ForbiddenException("Multi-factor authentication is required");
    const company = await this.acceptedCompany(identity, membership.email);
    if (membership.company_sign_in_required && company !== tenantId.toLowerCase())
      throw new ForbiddenException({ code: "COMPANY_SIGN_IN_REQUIRED", message: "This workspace requires company sign-in" });
    return {
      subject: identity.subject, userId: membership.user_id, tenantId, email: membership.email,
      displayName: membership.display_name, role: membership.role, authenticatedAt: identity.authenticatedAt,
      authenticationMethods: identity.authenticationMethods, authenticationContext: identity.authenticationContext,
      identityProvider: identity.identityProvider, sessionId: identity.sessionId,
    };
  }

  /** The sign-in hint is untrusted. Bind the verified token to the live domain and account instead. */
  private async acceptedCompany(identity: Awaited<ReturnType<AuthService["verify"]>>, accountEmail: string) {
    if (identity.identityProvider === undefined && identity.brokerIdentity === undefined && identity.companyBinding === undefined) return null;
    const company = companySignInWorkspace(identity.identityProvider);
    const email = identity.email?.toLowerCase();
    const domain = email && emailDomain(email);
    const denied = () => new ForbiddenException({
      code: "OWN_SIGN_IN_REQUIRED", message: "Sign in with your own account to open this workspace",
    });
    if (!company || !domain || !email || !identity.emailVerified || !invitationEmailValid(email) ||
        email !== email.trim() || email !== accountEmail.toLowerCase() ||
        identity.authenticatedAt === undefined || !Number.isSafeInteger(identity.authenticatedAt))
      throw denied();
    const protocol = await this.database.companySignInProtocol(company, domain, identity.authenticatedAt, identity.companyBinding);
    // OIDC usernames are arbitrary. Only the SAML mapper carries the current assertion address.
    if (!protocol || (protocol === "saml" && identity.brokerIdentity?.toLowerCase() !== `saml:${email}`)) throw denied();
    return company;
  }
  async authenticateApiKey(key: string): Promise<ApiKeyIdentity | null> {
    if (!API_KEY_PATTERN.test(key)) return null;
    const found = await this.database.resolveApiKey(apiKeyDigest(key));
    if (!found) return null;
    // Last use is shown to staff, so a few minutes of precision is enough.
    await this.database.rows(found.tenant_id, "UPDATE api_keys SET last_used_at=CASE WHEN $3::boolean THEN now() ELSE last_used_at END,request_count=request_count+1 WHERE tenant_id=$1 AND id=$2", [found.tenant_id, found.api_key_id, found.touch_due]);
    return { id: found.api_key_id, tenantId: found.tenant_id, scopes: found.scopes, rateLimitPerMinute: found.rate_limit_per_minute };
  }
  async discover(
    token: string,
    query: { cursor?: string; tenantId?: string; currentTenantId?: string } = {},
  ) {
    const identity = await this.verify(token);
    const { cursor } = query;
    const requestedTenant = listCursor(query.tenantId)?.toLowerCase() ?? null;
    const currentTenant = listCursor(query.currentTenantId)?.toLowerCase() ?? null;
    if (requestedTenant && (cursor !== undefined || currentTenant))
      throw new BadRequestException("A direct workspace lookup cannot be paged");

    // A current-only first page resumes before the first non-current workspace.
    const startCursor = currentTenant ? `start.${currentTenant}` : null;
    let after: string | null = null;
    let afterNameSha256: string | null = null;
    if (cursor !== undefined && cursor !== startCursor) {
      const boundary = typeof cursor === "string"
        ? /^v1\.([a-f0-9-]{36})\.([a-f0-9]{64})$/u.exec(cursor)
        : null;
      if (!boundary) throw new BadRequestException("Workspace page cursor is invalid");
      after = listCursor(boundary[1]);
      afterNameSha256 = boundary[2]!;
    }
    const memberships = await this.database.resolveOidcMemberships(
      identity.subject, after, afterNameSha256, requestedTenant, currentTenant,
    );
    const account = memberships[0];
    const selectedTenant = requestedTenant ?? currentTenant;
    if (!account || (selectedTenant && account.tenant_id !== selectedTenant) ||
      (!account.tenant_id && cursor === undefined))
      throw new ForbiddenException("Tenant membership is required");
    if (selectedTenant && account.tenant_id &&
      (!account.mfa_required_roles || account.session_timeout_minutes === null))
      throw new ForbiddenException("Tenant identity policy is unavailable");
    if (!account.boundary_valid)
      throw new ConflictException("Workspace list changed. Restart from the first page.");

    const discovery = {
      subject: identity.subject,
      tenants: [] as DiscoveryTenant[],
      user: { id: account.user_id, email: account.email, display_name: account.display_name },
    };
    const rows = currentTenant && cursor !== undefined ? memberships.slice(1) : memberships;
    const company = await this.acceptedCompany(identity, account.email);
    const companyRequired = new Set(await this.database.companySignInRequired(
      identity.subject, rows.flatMap((row) => row.tenant_id ? [row.tenant_id] : []),
    ));
    let bytes = Buffer.byteLength(JSON.stringify(discovery));
    for (const row of rows.slice(0, discoveryPageSize)) {
      if (!row.tenant_id) break;
      if (!row.mfa_required_roles || row.session_timeout_minutes === null)
        throw new ForbiddenException("Tenant identity policy is unavailable");
      const tenant: DiscoveryTenant = {
        id: row.tenant_id,
        name: row.tenant_name,
        slug: row.tenant_slug,
        state: row.tenant_state,
        role: row.membership_role,
        mfaRequiredRoles: row.mfa_required_roles,
        sessionTimeoutMinutes: Number(row.session_timeout_minutes),
        ...(companyRequired.has(row.tenant_id) && company !== row.tenant_id ? { signIn: "company" as const } : {}),
      };
      const tenantBytes = Buffer.byteLength(JSON.stringify(tenant)) + Number(discovery.tenants.length > 0);
      if (bytes + tenantBytes > discoveryMaximumBytes) break;
      bytes += tenantBytes;
      discovery.tenants.push(tenant);
    }
    if (bytes > discoveryMaximumBytes || (!discovery.tenants.length && rows[0]?.tenant_id))
      throw new ServiceUnavailableException("Workspace discovery response is too large");
    const last = discovery.tenants.at(-1);
    const nextCursor = last && rows.length > discovery.tenants.length
      ? last.id === currentTenant
        ? startCursor
        : `v1.${last.id}.${createHash("sha256").update(last.name).digest("hex")}`
      : null;
    return { discovery, nextCursor, validatedWorkspace: currentTenant };
  }
  async authenticateInvitationIdentity(token: string) {
    const identity = await this.verify(token);
    if (!identity.email || identity.emailVerified !== true)
      throw new UnauthorizedException("A verified email claim is required to accept an invitation");
    if (!hasAuthoritativeMfa(identity)||!hasRecentAuthentication(identity,1))
      throw new UnauthorizedException("Recent multi-factor authentication is required to accept an invitation");
    await this.acceptedCompany(identity, identity.email);
    return { subject: identity.subject, email: identity.email.toLowerCase(), displayName: identity.displayName ?? identity.email };
  }

  private async verify(token: string) {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer, audience: this.audience, algorithms: ["RS256", "ES256"], clockTolerance: 5,
      }));
    } catch {
      throw new UnauthorizedException("Invalid access token");
    }
    if (!payload.sub) throw new UnauthorizedException("Access token subject is missing");
    if ((payload.identity_provider !== undefined && typeof payload.identity_provider !== "string") ||
        (payload.company_binding !== undefined && typeof payload.company_binding !== "string") ||
        (payload.broker_identity !== undefined && typeof payload.broker_identity !== "string"))
      throw new UnauthorizedException("Invalid identity provider claim");
    const displayName = typeof payload.name === "string" ? payload.name
      : typeof payload.preferred_username === "string" ? payload.preferred_username : undefined;
    return {
      subject: payload.sub, displayName,
      authenticatedAt: typeof payload.auth_time === "number" ? payload.auth_time : undefined,
      authenticationMethods: Array.isArray(payload.amr) ? payload.amr.filter((method: unknown): method is string => typeof method === "string") : [],
      authenticationContext: typeof payload.acr === "string" ? payload.acr : undefined,
      sessionId: typeof payload.sid === "string" ? payload.sid : undefined,
      identityProvider: payload.identity_provider, brokerIdentity: payload.broker_identity, companyBinding: payload.company_binding,
      email: typeof payload.email === "string" ? payload.email : undefined,
      emailVerified: typeof payload.email_verified === "boolean" ? payload.email_verified : undefined,
    };
  }
}
function required(name:string){const value=process.env[name];if(!value)throw new Error(`${name} is required`);return value}
