import {
  BadRequestException,
  Body,
  Controller,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
  SetMetadata,
} from "@nestjs/common";
import { billingId } from "@wasalx/core/billing";
import { appendAudit } from "./audit.js";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { BillingGatewayService } from "./billing-gateway.service.js";
import { DatabaseService } from "./database.service.js";
import { Requires } from "./permission.guard.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller()
export class BillingGatewayController {
  constructor(
    private readonly database: DatabaseService,
    private readonly gateway: BillingGatewayService,
  ) {}

  @Post("v1/billing/invoices/:invoiceId/checkout")
  @Requires("billing:write")
  @Header("cache-control", "private, no-store")
  async checkout(
    @Req() request: AuthenticatedRequest,
    @Param("invoiceId") id: string,
    @Body() body: unknown,
  ) {
    let invoiceId: string;
    try {
      invoiceId = billingId(id);
    } catch {
      throw new BadRequestException("Invalid invoice");
    }
    if (
      body !== undefined &&
      (!body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).length)
    )
      throw new BadRequestException("Checkout requires only an invoice");
    const { principal } = request;
    await this.database.withTenant(principal.tenantId, async (client) => {
      await requirePrivilegedAuthentication(
        client,
        principal,
        "starting checkout",
      );
      await appendAudit(client, principal, {
        action: "billing.checkout_requested",
        targetType: "tenant_subscription",
        targetId: principal.tenantId,
        requestId: String(request.id),
      });
    });
    return this.gateway.checkout(principal.tenantId, invoiceId);
  }

  @Post("webhooks/billing/:provider/:tenantId")
  @SetMetadata(PUBLIC_ROUTE, true)
  @HttpCode(202)
  webhook(
    @Param("tenantId") tenantId: string,
    @Param("provider") provider: string,
    @Req() request: { rawBody?: Uint8Array; headers: Record<string, unknown> },
  ) {
    return this.gateway.accept(
      tenantId,
      provider,
      request.rawBody,
      request.headers["x-billing-signature"],
    );
  }
}
