import {
  Controller,
  HttpCode,
  Options,
  Param,
  Post,
  Req,
  Res,
  SetMetadata,
} from "@nestjs/common";
import { RouteConfig } from "@nestjs/platform-fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import { RateLimitService } from "./rate-limit.js";
import { denied, messagesPath, webChatRequest } from "./web-chat-http.js";
import { acceptWebChatMessage } from "./web-chat-messages.js";

@Controller(messagesPath)
export class WebChatMessagesController {
  constructor(
    private readonly database: DatabaseService,
    private readonly limits: RateLimitService,
  ) {}

  @Options()
  @RouteConfig({ cors: false })
  @SetMetadata(PUBLIC_ROUTE, true)
  @HttpCode(204)
  async preflight(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await webChatRequest(this.database, this.limits, widgetId, request, reply);
  }

  @Post()
  @RouteConfig({ cors: false })
  @SetMetadata(PUBLIC_ROUTE, true)
  @HttpCode(200)
  async accept(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { authorization } = request.headers;
    if (!authorization) denied();
    const { binding, origin } = await webChatRequest(
      this.database,
      this.limits,
      widgetId,
      request,
      reply,
    );
    try {
      return await acceptWebChatMessage(
        this.database,
        binding,
        String(request.id),
        new Headers({ origin, authorization }),
        request.body,
      );
    } catch {
      // Database constraint details may contain visitor content.
      denied();
    }
  }
}
