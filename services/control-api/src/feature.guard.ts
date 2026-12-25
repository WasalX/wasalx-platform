import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import {
  productFeatureEnabled,
  type ProductFeature,
} from "@wasalx/core/product-features";
import type { PoolClient } from "pg";
import { DatabaseService } from "./database.service.js";
import type { AuthenticatedRequest } from "./types.js";

const FEATURE = "wasalx:feature";
export const RequiresFeature = (key: ProductFeature) =>
  SetMetadata(FEATURE, key);

/** Runs after the permission check, so only someone who may use a route learns that its feature is off. */
@Injectable()
export class FeatureGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly database: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const key = this.reflector.getAllAndOverride<ProductFeature>(FEATURE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (key === undefined) return true;
    const { principal } = context
      .switchToHttp()
      .getRequest<AuthenticatedRequest>();
    await this.database.withTenant(principal.tenantId, (client) =>
      requireFeature(client, key),
    );
    return true;
  }
}

export async function requireFeature(client: PoolClient, key: ProductFeature) {
  if (await productFeatureEnabled(client, key)) return;
  throw new ForbiddenException({
    code: "FEATURE_DISABLED",
    feature: key,
    message: "This feature is not available in this workspace",
  });
}
