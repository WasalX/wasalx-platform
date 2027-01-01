import { Module } from "../../services/control-api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { DatabaseService } from "../../services/control-api/dist/database.service.js";
import { RateLimitService } from "../../services/control-api/dist/rate-limit.js";
import { WebhookSecretService } from "../../services/control-api/dist/webhook-secret.service.js";
import { registerWebChatMessageHttp } from "../../services/control-api/dist/web-chat-http.js";
import {
  registerWebChatSessionHttp,
  WebChatSessionsController,
} from "../../services/control-api/dist/web-chat-sessions.controller.js";
import { WebChatMessagesController } from "../../services/control-api/dist/web-chat-messages.controller.js";

export async function webChatApp(database, limits, secrets = {}) {
  class TestModule {}
  Module({
    controllers: [WebChatSessionsController, WebChatMessagesController],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: WebhookSecretService, useValue: secrets },
      { provide: RateLimitService, useValue: limits },
    ],
  })(TestModule);
  const adapter = new FastifyAdapter();
  registerWebChatSessionHttp(adapter);
  registerWebChatMessageHttp(adapter);
  const app = await NestFactory.create(TestModule, adapter, {
    logger: false,
    rawBody: true,
  });
  app.enableCors({
    origin: ["https://site.example.invalid", "https://portal.example.invalid"],
    credentials: true,
    methods: ["GET", "POST"],
  });
  await app.init();
  return app;
}
