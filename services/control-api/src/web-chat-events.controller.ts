import {
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Options,
  Param,
  Req,
  Res,
  ServiceUnavailableException,
  SetMetadata,
} from "@nestjs/common";
import { RouteConfig } from "@nestjs/platform-fastify";
import { recordStructuredLog } from "@wasalx/observability";
import { createWebChatAdapter } from "#web-chat";
import type { FastifyReply, FastifyRequest } from "fastify";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import {
  clientNetwork,
  RateLimitedException,
  RateLimitService,
  RateLimitUnavailableException,
} from "./rate-limit.js";
import {
  resolveWebChatBinding,
  type WebChatBinding,
} from "./web-chat-binding.js";
import { createWebChatSessionStore } from "./web-chat-session-store.js";
import { streamWebChatEvents, type ReadReplies } from "./web-chat-events.js";
import { readWebChatReplies } from "./web-chat-events.repository.js";

function denied(): never {
  throw new ForbiddenException("Web chat unavailable");
}

function unavailable(): never {
  throw new ServiceUnavailableException("Web chat unavailable");
}

export function webChatEventReader(
  db: Pick<DatabaseService, "withTenant">,
  binding: WebChatBinding,
  headers: Headers,
  requestId: string,
): ReadReplies {
  const { tenantId, connectionId, revisionId, configuration, route } = binding;
  return (after) =>
    db.withTenant(tenantId, async (client) => {
      const fence = await client.query(
        "SELECT 1 WHERE pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0))",
      );
      if (!fence.rowCount) return null;
      // Reuse the session store's route/revision checks and row locks for the
      // entire page, without opening a second transaction or retaining a client.
      const store = createWebChatSessionStore(
        {
          withTenant: async (tenant, operation) => {
            if (tenant !== tenantId) denied();
            return operation(client);
          },
        },
        { ...binding, requestId, traceId: requestId },
      );
      let tokenHash: string | undefined;
      const adapter = createWebChatAdapter({
        tenantId,
        connectionId,
        configuration,
        findSession: async (key) => {
          tokenHash = key.tokenHash;
          return store.findSession(key);
        },
        createSession: async () => denied(),
        signingKeyFor: async () => denied(),
        publish: async () => denied(),
        resolveMedia: async () => denied(),
      });
      const session = await adapter.authenticateSession(headers);
      if (!session || !tokenHash) return null;
      return readWebChatReplies(
        client,
        {
          ...session,
          revisionId,
          routeId: route.routeId,
          tokenHash,
        },
        after,
      );
    });
}

@Controller("/v1/web-chat/widgets/:widgetId/events")
@SetMetadata(PUBLIC_ROUTE, true)
export class WebChatEventsController {
  constructor(
    private readonly database: DatabaseService,
    private readonly limits: RateLimitService,
  ) {}

  private async binding(
    widgetId: string,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const { origin, cookie } = request.headers;
    if (
      !origin ||
      origin.length > 2048 ||
      origin.includes(",") ||
      cookie !== undefined ||
      request.headers["x-wasalx-tenant-id"] !== undefined ||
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
      unavailable();
    }
  }

  @Options()
  @RouteConfig({ cors: false })
  @HttpCode(204)
  async preflight(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    reply.header("cache-control", "no-store");
    const requested = request.headers["access-control-request-headers"]
      ?.toLowerCase()
      .split(",")
      .map((h) => h.trim());
    if (
      request.headers.authorization !== undefined ||
      request.headers["access-control-request-method"] !== "GET" ||
      !requested?.includes("authorization") ||
      requested.some((h) => h !== "authorization" && h !== "last-event-id")
    )
      denied();
    await this.binding(widgetId, request, reply);
    reply.header(
      "vary",
      "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    );
    reply.header("access-control-allow-methods", "GET");
    reply.header(
      "access-control-allow-headers",
      "Authorization, Last-Event-ID",
    );
  }

  @Get()
  @RouteConfig({ cors: false })
  async events(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    reply.header("cache-control", "no-store").header("vary", "Origin");
    const { authorization, "last-event-id": cursor } = request.headers;
    if (
      request.method !== "GET" ||
      !authorization ||
      request.raw.rawHeaders.filter(
        (h, i) => i % 2 === 0 && h.toLowerCase() === "authorization",
      ).length !== 1 ||
      (cursor !== undefined &&
        (typeof cursor !== "string" ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(cursor)))
    )
      denied();
    const { binding, origin } = await this.binding(widgetId, request, reply);
    const read = webChatEventReader(
      this.database,
      binding,
      new Headers({ origin, authorization }),
      String(request.id),
    );
    const first = await read(cursor).catch(unavailable);
    if (!first || !(first.expiresAt > Date.now())) denied();
    if (reply.raw.destroyed) return;
    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    try {
      await streamWebChatEvents(reply.raw, first, read, cursor);
    } catch {
      recordStructuredLog("warn", "web_chat.stream_failed", {
        request_id: request.id,
      });
    }
  }
}
