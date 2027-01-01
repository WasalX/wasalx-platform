import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import type {
  PlatformOperatorIdentity,
  PlatformOperatorRequest,
} from "./tenant-provisioning.types.js";
import { recordAuthorizationAnomaly } from "@wasalx/observability";
import {
  permissionsForPlatformRoles,
  type PlatformPermission,
} from "@wasalx/core/platform-permissions";
import { PlatformOperationsRepository } from "./platform-operations.repository.js";
import { recordPlatformSecurityEventBestEffort } from "./audit.js";

export const PLATFORM_OPERATOR_ROUTE = "wasalx:platform-operator";
export const PlatformOperatorOnly = () =>
  SetMetadata(PLATFORM_OPERATOR_ROUTE, true);
/** Every platform route that changes something names its permission; an unmarked GET needs `platform:read`. */
export const PLATFORM_PERMISSION = "wasalx:platform-permission";
export const RequiresPlatform = (permission: PlatformPermission) =>
  SetMetadata(PLATFORM_PERMISSION, permission);
/** For the one route that tells a signed-in operator which roles they hold, even none. */
export const PLATFORM_ANY_OPERATOR = "wasalx:platform-any-operator";
export const AnyPlatformOperator = () =>
  SetMetadata(PLATFORM_ANY_OPERATOR, true);
export const SkipTenantAuthentication = () => SetMetadata(PUBLIC_ROUTE, true);

@Injectable()
export class PlatformOperatorAuthService {
  private readonly configured: boolean;
  private readonly issuer: string;
  private readonly audience: string;
  private readonly maxAuthenticationAge: number;
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor() {
    this.issuer =
      process.env.PLATFORM_OPERATOR_OIDC_ISSUER?.replace(/\/+$/u, "") ?? "";
    this.audience = process.env.PLATFORM_OPERATOR_OIDC_AUDIENCE?.trim() ?? "";
    this.maxAuthenticationAge = boundedInteger(
      process.env.PLATFORM_OPERATOR_MAX_AUTH_AGE_SECONDS,
      900,
      60,
      3_600,
    );
    const ordinaryAudience = process.env.OIDC_AUDIENCE;
    let configured = false;
    if (this.issuer && this.audience && this.audience !== ordinaryAudience) {
      try {
        const issuer = new URL(this.issuer);
        const jwks = new URL(
          process.env.PLATFORM_OPERATOR_OIDC_JWKS_URI ??
            `${this.issuer}/protocol/openid-connect/certs`,
        );
        if (isAllowedOidcUrl(issuer) && isAllowedOidcUrl(jwks)) {
          this.jwks = createRemoteJWKSet(jwks);
          configured = true;
        }
      } catch {
        // Malformed or insecure operator identity configuration fails closed.
      }
    }
    this.configured = configured;
  }

  isConfigured() {
    return this.configured;
  }

  async authenticate(authorization: string | undefined) {
    if (!this.configured || !this.jwks) {
      throw new ServiceUnavailableException(
        "Platform operator authentication is not configured",
      );
    }
    if (!authorization?.startsWith("Bearer ")) {
      throw new UnauthorizedException(
        "Platform operator bearer token is required",
      );
    }
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(authorization.slice(7), this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ["RS256", "ES256"],
        clockTolerance: 5,
      }));
    } catch {
      throw new UnauthorizedException("Invalid platform operator token");
    }
    return assertPlatformOperatorClaims(
      payload,
      Math.floor(Date.now() / 1_000),
      this.maxAuthenticationAge,
    );
  }
}

@Injectable()
export class PlatformOperatorGuard implements CanActivate {
  constructor(
    private readonly auth: PlatformOperatorAuthService,
    private readonly reflector: Reflector,
    private readonly operations: PlatformOperationsRepository,
  ) {}

  async canActivate(context: ExecutionContext) {
    const required = this.reflector.getAllAndOverride<boolean>(
      PLATFORM_OPERATOR_ROUTE,
      [context.getHandler(), context.getClass()],
    );
    if (!required) return true;
    const request = context
      .switchToHttp()
      .getRequest<PlatformOperatorRequest>();
    if (request.headers["x-wasalx-tenant-id"] !== undefined) {
      recordAuthorizationAnomaly(
        "service_api",
        "operator_tenant_header_forbidden",
      );
      await this.recordDenied(request, "operator.tenant_header_forbidden");
      throw new UnauthorizedException(
        "Platform operator requests must not use tenant-session headers",
      );
    }
    const authorization = request.headers.authorization;
    let identity: PlatformOperatorIdentity;
    try {
      identity = await this.auth.authenticate(
        Array.isArray(authorization) ? authorization[0] : authorization,
      );
    } catch (error) {
      recordAuthorizationAnomaly("service_api", "operator_claims_rejected");
      await this.recordDenied(request, "operator.claims_rejected");
      throw error;
    }
    // Roles are read on every request, so a removed role stops working at once.
    let roles: string[];
    try {
      roles = await this.operations.resolveOperatorRoles(
        identity,
        isNamedPlatformOwner(identity),
        String(request.id),
      );
    } catch {
      throw new ServiceUnavailableException(
        "Operator roles are temporarily unavailable",
      );
    }
    const permissions = permissionsForPlatformRoles(roles);
    request.platformOperator = { ...identity, roles, permissions };
    if (
      this.reflector.get<boolean>(
        PLATFORM_ANY_OPERATOR,
        context.getHandler(),
      ) === true
    )
      return true;
    const permission =
      this.reflector.get<PlatformPermission>(
        PLATFORM_PERMISSION,
        context.getHandler(),
      ) ?? (request.method === "GET" ? "platform:read" : undefined);
    if (!permission || !permissions.includes(permission)) {
      recordAuthorizationAnomaly("service_api", "permission_denied");
      await this.recordDenied(request, "operator.permission_denied", identity);
      throw new ForbiddenException(
        permission
          ? `Missing permission ${permission}`
          : "Route permission is required",
      );
    }
    return true;
  }

  private recordDenied(
    request: PlatformOperatorRequest,
    ...[action, identity]:
      | ["operator.tenant_header_forbidden" | "operator.claims_rejected"]
      | ["operator.permission_denied", PlatformOperatorIdentity]
  ) {
    return recordPlatformSecurityEventBestEffort(this.operations, request, {
      actorType: "PLATFORM_OPERATOR",
      actorId: identity?.subject ?? "anonymous",
      action,
      targetType: "platform_operator",
      targetId: "unknown",
      metadata: { outcome: "DENIED", failureCode: action.replace("operator.", "") },
    });
  }
}

export function assertPlatformOperatorClaims(
  payload: JWTPayload,
  now: number,
  maxAuthenticationAge: number,
): PlatformOperatorIdentity {
  const realmAccess = payload.realm_access as { roles?: unknown } | undefined;
  const realmRoles = Array.isArray(realmAccess?.roles)
    ? realmAccess.roles.filter(
        (role): role is string => typeof role === "string",
      )
    : [];
  if (
    payload.platform_role !== "platform_operator" &&
    !realmRoles.includes("wasalx-platform-operator")
  ) {
    throw new UnauthorizedException("Platform operator role is required");
  }
  const methods = Array.isArray(payload.amr)
    ? payload.amr.filter(
        (method): method is string => typeof method === "string",
      )
    : [];
  if (!methods.some((method) => ["mfa", "otp", "hwk"].includes(method))) {
    throw new UnauthorizedException("Platform operator MFA is required");
  }
  if (
    typeof payload.auth_time !== "number" ||
    payload.auth_time > now + 5 ||
    now - payload.auth_time > maxAuthenticationAge
  ) {
    throw new UnauthorizedException(
      "Recent platform operator authentication is required",
    );
  }
  if (
    typeof payload.sub !== "string" ||
    !payload.sub ||
    typeof payload.email !== "string" ||
    !payload.email
  ) {
    throw new UnauthorizedException("Platform operator identity is incomplete");
  }
  return {
    subject: payload.sub,
    email: payload.email,
    displayName:
      typeof payload.name === "string" && payload.name
        ? payload.name
        : payload.email,
    authenticatedAt: payload.auth_time,
    emailVerified: payload.email_verified === true,
  };
}

/** The installation names its first owner by email; the identity provider must have verified that email. */
export function isNamedPlatformOwner(
  identity: PlatformOperatorIdentity,
  ownerEmail = process.env.PLATFORM_OWNER_EMAIL,
) {
  const named = ownerEmail?.trim().toLowerCase();
  return (
    Boolean(named) &&
    identity.emailVerified &&
    identity.email.trim().toLowerCase() === named
  );
}

function boundedInteger(
  raw: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `Platform operator authentication age must be between ${minimum} and ${maximum} seconds`,
    );
  }
  return value;
}

function isAllowedOidcUrl(url: URL) {
  const localHttp =
    process.env.NODE_ENV !== "production" &&
    process.env.ALLOW_INSECURE_PLATFORM_OPERATOR_OIDC === "true";
  return (
    (url.protocol === "https:" || (url.protocol === "http:" && localHttp)) &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}
