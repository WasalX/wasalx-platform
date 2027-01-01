import {
  ForbiddenException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { MEDIA_LIMITS } from "@wasalx/core/media";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseService } from "./database.service.js";
import {
  clientNetwork,
  RateLimitedException,
  type RateLimitService,
  RateLimitUnavailableException,
} from "./rate-limit.js";
import { resolveWebChatBinding } from "./web-chat-binding.js";

export const messagesPath = "/v1/web-chat/widgets/:widgetId/messages";

export function registerWebChatMessageHttp(adapter: FastifyAdapter) {
  adapter.getInstance().addHook("onRoute", (route) => {
    if (route.url !== messagesPath) return;
    // Allow the full canonical text limit even with JSON unicode escapes.
    route.bodyLimit = 6 * 65_536 + 1024;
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

export function denied(): never {
  throw new ForbiddenException("Web chat unavailable");
}

export async function webChatRequest(
  database: DatabaseService,
  limits: RateLimitService,
  widgetId: string,
  request: FastifyRequest,
  reply: FastifyReply,
  mode?: "attachments",
) {
  const { headers } = request;
  const origin = headers.origin;
  const preflight = request.method === "OPTIONS";
  if (
    !origin ||
    origin.length > 2048 ||
    origin.includes(",") ||
    headers.cookie !== undefined ||
    headers["x-wasalx-tenant-id"] !== undefined ||
    request.url.includes("?") ||
    (preflight && headers.authorization !== undefined)
  )
    denied();

  const allowed =
    mode === "attachments"
      ? "Authorization, Content-Type, Idempotency-Key"
      : "Authorization, Content-Type";
  if (preflight) {
    const requested = headers["access-control-request-headers"]
      ?.toLowerCase()
      .split(",")
      .map((name) => name.trim())
      .sort();
    if (
      headers["access-control-request-method"] !== "POST" ||
      requested?.join(", ") !== allowed.toLowerCase()
    )
      denied();
  } else if (mode === "attachments") {
    if (!Object.hasOwn(MEDIA_LIMITS, headers["content-type"] ?? "")) denied();
  } else if (
    !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(
      headers["content-type"] ?? "",
    )
  )
    denied();

  try {
    await limits.spend(
      `web-chat:network:${clientNetwork(request.ip)}`,
      limits.webChatPerMinute,
      60,
      "strict",
    );
    const binding = await resolveWebChatBinding(database, widgetId, origin);
    if (!binding) denied();
    reply.header("access-control-allow-origin", origin);
    if (preflight) {
      reply.header(
        "vary",
        "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
      );
      reply.header("access-control-allow-methods", "POST");
      reply.header("access-control-allow-headers", allowed);
    } else reply.header("vary", "Origin");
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
