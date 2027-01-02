import {
  BadRequestException,
  Body,
  Controller,
  Header,
  HttpCode,
  Post,
  Req,
} from "@nestjs/common";
import { DatabaseService } from "./database.service.js";
import {
  stageMessagingConnection,
  recoverMessagingConnectionStage,
} from "./messaging-provisioning.js";
import { Requires } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller("v1/messaging/connections")
export class MessagingStageController {
  constructor(private readonly database: DatabaseService) {}

  @Post("stage")
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  async stage(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.receipt(request, body, stageMessagingConnection);
  }

  @Post("stage/recover")
  @HttpCode(200)
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  async recover(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.receipt(request, body, recoverMessagingConnectionStage);
  }

  private async receipt(
    request: AuthenticatedRequest,
    body: unknown,
    action: typeof recoverMessagingConnectionStage,
  ) {
    if (request.query && Object.keys(request.query).length)
      throw new BadRequestException(
        "Messaging setup takes no query parameters",
      );
    const { connectionId, version } = await action(
      this.database,
      request.principal,
      request.id,
      body,
    );
    return { connectionId, version };
  }
}
