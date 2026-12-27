import { Controller, Get, Header, Req } from "@nestjs/common";
import {
  PRODUCT_FEATURES,
  productFeatureEnabled,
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
        const features: Record<string, boolean> = {};
        for (const key of PRODUCT_FEATURES.keys())
          features[key] = await productFeatureEnabled(
            client,
            key as ProductFeature,
          );
        return { features };
      },
    );
  }
}
