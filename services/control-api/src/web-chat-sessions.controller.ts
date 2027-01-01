import {
  Controller,
  ForbiddenException,
  HttpCode,
  Options,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  SetMetadata,
} from "@nestjs/common";
import { RouteConfig, type FastifyAdapter } from "@nestjs/platform-fastify";
import { createWebChatAdapter } from "#web-chat";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import {
  clientNetwork,
  RateLimitedException,
  RateLimitService,
  RateLimitUnavailableException,
} from "./rate-limit.js";
import { resolveWebChatBinding } from "./web-chat-binding.js";
import { createWebChatSessionStore } from "./web-chat-session-store.js";
import { WebhookSecretService } from "./webhook-secret.service.js";

const path = "/v1/web-chat/widgets/:widgetId/sessions";
const exchange = z.strictObject({
  requestId: z.uuid(),
  visitor: z.strictObject({
    name: z
      .string()
      .max(128)
      .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u)
      .trim()
      .min(1),
    email: z.email({ pattern: z.regexes.html5Email }).max(254).optional(),
  }),
  proof: z.unknown().optional(),
});

export function registerWebChatSessionHttp(adapter: FastifyAdapter) {
  adapter.getInstance().addHook("onRoute", (route) => {
    if (route.url !== path) return;
    route.bodyLimit = 4096;
    // Parser failures run before Nest handlers and can include JSON fragments.
    route.onSend = async (_request, reply, payload) => {
      reply.header("cache-control", "no-store");
      if (reply.statusCode < 400) return payload;
      reply.type("application/json").removeHeader("content-length");
      return JSON.stringify({
        statusCode: reply.statusCode,
        error: "Web chat unavailable",
      });
    };
  });
}

function denied(): never {
  throw new ForbiddenException("Web chat unavailable");
}

@Controller(path)
export class WebChatSessionsController {
  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: WebhookSecretService,
    private readonly limits: RateLimitService,
  ) {}

  private async binding(
    widgetId: string,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const { headers } = request;
    const origin = headers.origin;
    if (
      !origin ||
      origin.length > 2048 ||
      origin.includes(",") ||
      headers.cookie !== undefined ||
      headers.authorization !== undefined ||
      headers["x-wasalx-tenant-id"] !== undefined ||
      request.url.includes("?")
    )
      denied();

    try {
      await this.limits.spend(
        `web-chat:network:${clientNetwork(request.ip)}`,
        this.limits.webChatPerMinute,
        60,
        "strict",
      );
      const binding = await resolveWebChatBinding(
        this.database,
        widgetId,
        origin,
      );
      if (!binding) denied();
      reply.header("access-control-allow-origin", origin);
      return { binding, origin };
    } catch (error) {
      if (
        error instanceof RateLimitedException ||
        error instanceof RateLimitUnavailableException
      ) {
        reply.header("retry-after", String(error.retryAfterSeconds));
        throw error;
      }
      if (error instanceof ForbiddenException) throw error;
      throw new ServiceUnavailableException("Web chat unavailable");
    }
  }

  @Options()
  @RouteConfig({ cors: false })
  @SetMetadata(PUBLIC_ROUTE, true)
  @HttpCode(204)
  async preflight(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const headers = request.headers;
    if (
      headers["access-control-request-method"] !== "POST" ||
      headers["access-control-request-headers"]?.toLowerCase() !==
        "content-type"
    )
      denied();
    await this.binding(widgetId, request, reply);
    reply.header(
      "vary",
      "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    );
    reply.header("access-control-allow-methods", "POST");
    reply.header("access-control-allow-headers", "Content-Type");
  }

  @Post()
  @RouteConfig({ cors: false })
  @SetMetadata(PUBLIC_ROUTE, true)
  @HttpCode(200)
  async open(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (
      !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(
        request.headers["content-type"] ?? "",
      )
    )
      denied();
    const input = exchange.safeParse(request.body);
    if (!input.success) denied();
    const { requestId, visitor, proof } = input.data;
    const { binding, origin } = await this.binding(widgetId, request, reply);
    const { tenantId, connectionId, configuration, secretReference } = binding;
    const store = createWebChatSessionStore(this.database, {
      ...binding,
      requestId,
      traceId: String(request.id),
      visitor,
    });
    const adapter = createWebChatAdapter({
      tenantId,
      connectionId,
      configuration,
      ...store,
      signingKeyFor: async (scope, reference) => {
        if (
          scope.tenantId !== tenantId ||
          scope.connectionId !== connectionId ||
          reference !== secretReference
        )
          return null;
        const key = await this.secrets.resolveHmac(reference, {
          kind: "exact",
          expectedReference: secretReference,
        });
        return Buffer.from(key, "utf8");
      },
      resolveMedia: async () => denied(),
      publish: async () => denied(),
    });
    try {
      return await adapter.openSession(
        proof === undefined ? {} : { proof },
        new Headers({ origin }),
      );
    } catch {
      denied();
    }
  }
}
