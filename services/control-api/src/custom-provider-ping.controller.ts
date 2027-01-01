import {
  BadRequestException,
  Body,
  Controller,
  Header,
  HttpCode,
  Post,
  Req,
} from "@nestjs/common";
import { pingCustomProvider } from "@wasalx/core/custom-http-transport";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import { Requires } from "./permission.guard.js";
import { LimitsProviderPing } from "./rate-limit.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller("v1/custom-providers")
export class CustomProviderPingController {
  constructor(private readonly database: DatabaseService) {}

  @Post("test-ping")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Requires("connection:write")
  @LimitsProviderPing()
  async testPing(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      !("url" in body) ||
      typeof body.url !== "string" ||
      !body.url.length ||
      body.url.length > 2048
    )
      throw new BadRequestException("Provide only the draft outbound URL.");

    const { principal, id } = request;
    // Never hold a tenant transaction open while awaiting an external host.
    const result = await pingCustomProvider(body.url);
    const reached = result.code === "REACHABLE";
    await this.database.withTenant(principal.tenantId, (client) =>
      appendAudit(client, principal, {
        action: "connection.custom_provider.test_ping",
        targetType: "custom_provider_draft",
        targetId: principal.tenantId,
        requestId: id,
        newValue: result,
        metadata: {
          traceId: id,
          outcome: reached ? "SUCCESS" : "FAILED",
          failureCode: reached ? null : result.code,
        },
      }),
    );
    return result;
  }
}
