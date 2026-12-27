import { Controller, Get, Header, Req } from "@nestjs/common";
import {
  PRODUCT_FEATURES,
  productFeatureDefault,
  type ProductFeature,
} from "@wasalx/core/product-features";
import { DatabaseService } from "./database.service.js";
import { Requires } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";

/** Which features the signed-in workspace has, so that the portal shows only those. */
@Controller("v1/features")
export class FeaturesController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  @Requires("connection:read")
  list(@Req() request: AuthenticatedRequest) {
    return this.database.withTenant(
      request.principal.tenantId,
      async (client) => {
        const keys = [...PRODUCT_FEATURES.keys()] as ProductFeature[];
        const result = await client.query<{ key: string; enabled: boolean }>(
          `SELECT feature.key,app.feature_enabled(feature.key,feature.fallback) AS enabled
             FROM unnest($1::text[],$2::boolean[]) AS feature(key,fallback)`,
          [keys, keys.map((key) => productFeatureDefault(key))],
        );
        const features: Record<string, boolean> = Object.fromEntries(
          result.rows.map((row) => [row.key, row.enabled === true]),
        );
        return { features };
      },
    );
  }
}
