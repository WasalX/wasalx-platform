import {
  BadRequestException,
  Body,
  Controller,
  Header,
  Post,
  Req,
} from "@nestjs/common";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import { randomUUID } from "node:crypto";
import { Requires } from "./permission.guard.js";
import { SlackOAuthService } from "./slack-oauth.service.js";
import type { AuthenticatedRequest } from "./types.js";

const path = "v1/messaging/connections/slack";
const routes = new Set([`/${path}/start`, `/${path}/callback`]);

// Register before observability when mounting. Parser and guard failures
// must also be uncached. OAuth values can resemble valid correlation IDs.
export function registerSlackOAuthBoundary(adapter: FastifyAdapter) {
  const instance = adapter.getInstance();
  instance.addHook("onRoute", (route) => {
    if (routes.has(route.url)) route.bodyLimit = 16 * 1024;
  });
  instance.addHook("onRequest", async (request, reply) => {
    if (!routes.has(request.routeOptions.url ?? "")) return;
    reply.header("Cache-Control", "no-store");
    request.headers["x-request-id"] = randomUUID();
    delete request.headers.tracestate;
    delete request.headers.traceparent;
    if (
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
        request.headers["content-type"] ?? "",
      )
    )
      return reply.code(415).send({ statusCode: 415 });
  });
}

function principal(request: AuthenticatedRequest) {
  if (request.url.includes("?") || Object.keys(request.query as object).length)
    throw new BadRequestException("Invalid Slack setup");
  return request.principal;
}

// Unmounted until trusted application selection, staging and recovery exist.
@Controller(path)
export class SlackOAuthController {
  constructor(private readonly oauth: SlackOAuthService) {}

  @Post("start")
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  start(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.oauth.start(principal(request), request.id, body);
  }

  @Post("callback")
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  callback(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.oauth.callback(principal(request), request.id, body);
  }
}
