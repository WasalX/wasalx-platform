import {
  BadRequestException,
  Body,
  Controller,
  Header,
  Post,
  Req,
} from "@nestjs/common";
import { DatabaseService } from "./database.service.js";
import { stageMessagingConnection } from "./messaging-provisioning.js";
import { Requires } from "./permission.guard.js";
import type { AuthenticatedRequest } from "./types.js";

@Controller("v1/messaging/connections")
export class MessagingStageController {
  constructor(private readonly database: DatabaseService) {}

  @Post("stage")
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  async stage(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    if (request.query && Object.keys(request.query).length)
      throw new BadRequestException(
        "Messaging setup takes no query parameters",
      );
    const { connectionId, version } = await stageMessagingConnection(
      this.database,
      request.principal,
      request.id,
      body,
    );
    return { connectionId, version };
  }
}
