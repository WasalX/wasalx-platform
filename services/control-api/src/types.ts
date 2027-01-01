import type { FastifyRequest } from "fastify";
import type { ScopeCapability, TenantRole } from "./rbac.js";
export type Principal = {
  subject: string;
  userId: string;
  tenantId: string;
  email: string;
  displayName: string;
  role: TenantRole;
  scopedCapabilities?: readonly ScopeCapability[];
  authenticatedAt?: number;
  authenticationMethods?: string[];
  authenticationContext?: string;
  /** Set when the person signed in through a company sign-in. */
  identityProvider?: string;
  /** The identity provider's session, which is this device. */
  sessionId?: string;
};
export type AuthenticatedRequest = FastifyRequest & { principal: Principal };
