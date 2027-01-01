import { createHash } from "node:crypto";
import { SetMetadata } from "@nestjs/common";
import type { ApiKeyScope } from "@wasalx/core/developer-api";
import type { FastifyRequest } from "fastify";

export const API_KEY_ROUTE = "wasalx:api-key-scope";
/** Opens a route to API keys that hold the scope, and closes it to staff sessions. */
export const ApiKeyRoute = (scope: ApiKeyScope) =>
  SetMetadata(API_KEY_ROUTE, scope);

export type ApiKeyIdentity = { id: string; tenantId: string; scopes: string[]; rateLimitPerMinute: number | null };
export type ApiKeyRequest = FastifyRequest & { apiKey: ApiKeyIdentity };

export function apiKeyDigest(key: string) {
  return createHash("sha256").update(key).digest("hex");
}
