import {
  Controller,
  HttpCode,
  HttpException,
  Options,
  Param,
  Post,
  Req,
  Res,
  SetMetadata,
  UnprocessableEntityException,
} from "@nestjs/common";
import { RouteConfig, type FastifyAdapter } from "@nestjs/platform-fastify";
import {
  MEDIA_LIMITS,
  MediaUploadAdmission,
  MediaValidationError,
} from "@wasalx/core/media";
import { webChatIdentifier } from "@wasalx/core/web-chat-session";
import { createWebChatAdapter } from "#web-chat";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import { RateLimitService } from "./rate-limit.js";
import { TenantDrainService } from "./tenant-drain.service.js";
import type { WebChatBinding } from "./web-chat-binding.js";
import { denied, webChatRequest } from "./web-chat-http.js";
import { reserveWebChatUpload, resolveWebChatMedia } from "./web-chat-media.js";
import { createWebChatSessionStore } from "./web-chat-session-store.js";
import { sendWebChatUpload } from "./web-chat-upload-worker.js";
import { readWorkspaceUpload } from "./workspace-binary.js";

const path = "/v1/web-chat/widgets/:widgetId/attachments";
const admission = new MediaUploadAdmission(2, 1);

export function registerWebChatAttachmentHttp(adapter: FastifyAdapter) {
  const server = adapter.getInstance();
  server.addContentTypeParser(
    Object.keys(MEDIA_LIMITS),
    (request, stream, done) => {
      if (request.method !== "POST" || request.routeOptions.url !== path)
        return done(
          Object.assign(new Error("Unsupported media"), { statusCode: 415 }),
          undefined,
        );
      // Preserve backpressure until the visitor and tenant are admitted.
      done(null, stream);
    },
  );
  server.addHook("onRoute", (route) => {
    if (route.url !== path) return;
    route.onRequest = async (request, reply) => {
      // Node can silently discard duplicate authorization and content-type fields.
      const seen = new Set<string>();
      const { rawHeaders } = request.raw;
      for (let i = 0; i < rawHeaders.length; i += 2) {
        const name = rawHeaders[i].toLowerCase();
        if (seen.has(name)) return reply.code(400).send();
        seen.add(name);
      }
      const headers = request.headers;
      if (
        headers["content-encoding"] !== undefined ||
        headers["transfer-encoding"] !== undefined
      )
        return reply.code(400).send();
      // Reject other parsers (especially JSON) before they can buffer any data.
      if (request.method === "OPTIONS") {
        if (
          headers["content-type"] !== undefined ||
          headers["idempotency-key"] !== undefined ||
          (headers["content-length"] ?? "0") !== "0"
        )
          return reply.code(400).send();
      } else if (!Object.hasOwn(MEDIA_LIMITS, headers["content-type"] ?? "")) {
        return reply.code(415).send();
      }
    };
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

async function authenticate(
  db: Pick<DatabaseService, "withTenant">,
  binding: WebChatBinding,
  requestId: string,
  headers: { origin: string; authorization: string },
) {
  const { tenantId, connectionId, configuration } = binding;
  const store = createWebChatSessionStore(db, {
    ...binding,
    requestId,
    traceId: requestId,
  });
  return createWebChatAdapter({
    tenantId,
    connectionId,
    configuration,
    findSession: store.findSession,
    createSession: async () => denied(),
    signingKeyFor: async () => denied(),
    resolveMedia: async () => denied(),
    publish: async () => denied(),
  }).authenticateSession(new Headers(headers));
}

@Controller(path)
@SetMetadata(PUBLIC_ROUTE, true)
export class WebChatAttachmentsController {
  constructor(
    private readonly database: DatabaseService,
    private readonly limits: RateLimitService,
    private readonly drain: TenantDrainService,
  ) {}

  @Options()
  @RouteConfig({ cors: false })
  @HttpCode(204)
  async preflight(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await webChatRequest(
      this.database,
      this.limits,
      widgetId,
      request,
      reply,
      "attachments",
    );
  }

  @Post()
  @RouteConfig({ cors: false })
  @HttpCode(200)
  async upload(
    @Param("widgetId") widgetId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const {
      authorization,
      "content-type": mimeType,
      "content-length": length,
      "idempotency-key": operationId,
    } = request.headers;
    if (
      !authorization ||
      !mimeType ||
      typeof operationId !== "string" ||
      !webChatIdentifier.safeParse(operationId).success ||
      !length ||
      !/^[1-9][0-9]*$/u.test(length)
    )
      denied();
    const size = Number(length);
    if (size > MEDIA_LIMITS[mimeType])
      throw new HttpException("Upload too large", 413);
    const { binding, origin } = await webChatRequest(
      this.database,
      this.limits,
      widgetId,
      request,
      reply,
      "attachments",
    );
    const { tenantId } = binding;
    const requestId = String(request.id);
    const headers = { origin, authorization };
    const visitor = await authenticate(
      this.database,
      binding,
      requestId,
      headers,
    ).catch(denied);
    if (!visitor) denied();

    const scope = {
      ...visitor,
      direction: "INBOUND" as const,
      // Run the store's binding and session FOR SHARE reads on the grant
      // transaction itself. A separate withTenant would release the locks early.
      lockVisitor: (client: PoolClient) =>
        authenticate(
          {
            async withTenant(tenant, run) {
              if (tenant !== tenantId) denied();
              return run(client);
            },
          },
          binding,
          requestId,
          headers,
        ),
    };
    const release = admission.tryAcquire(tenantId);
    if (!release) throw new HttpException("Upload busy", 429);
    try {
      const bytes = await readWorkspaceUpload(request.body, size);
      const { id, ready } = await this.database.withTenant(tenantId, (client) =>
        reserveWebChatUpload(client, scope, {
          operationId,
          mimeType,
          bytes,
          requestId,
          traceId: requestId,
        }),
      );
      if (!ready) await sendWebChatUpload(this.drain, { tenantId, id, bytes });
      await this.database.withTenant(tenantId, (client) =>
        resolveWebChatMedia(client, scope, [id]),
      );
      return { id };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof MediaValidationError)
        throw new UnprocessableEntityException("Upload rejected");
      denied();
    } finally {
      release();
    }
  }
}
