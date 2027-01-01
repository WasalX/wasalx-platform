import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Header,
  Inject,
  Optional,
  Post,
  Req,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { FastifyAdapter } from "@nestjs/platform-fastify";
import {
  TelegramStageCredential,
  TelegramStageRequest,
  type TelegramStageWriter,
} from "@wasalx/core/messaging-providers";
import { isUUID } from "class-validator";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { DatabaseService } from "./database.service.js";
import { stageMessagingCredentials } from "./messaging-credentials.js";
import { reserveMessagingProviderIdentity } from "./messaging-provider-identity.js";
import { reserveMessagingConnection } from "./messaging-provisioning.js";
import { Requires } from "./permission.guard.js";
import type { SecretProvisioningService } from "./secret-provisioning.service.js";
import type { AuthenticatedRequest } from "./types.js";

const path = "v1/messaging/connections/telegram/stage";
export const TELEGRAM_STAGE = Symbol("telegram-stage");

type Scope = Readonly<{ tenantId: string; connectionId: string }>;
type Binding = Scope &
  Readonly<{
    actorId: string;
    botId: string;
    claimId: string;
    stageId: string;
    version: number;
  }>;

export type TelegramStageLifecycle = {
  writer: Pick<SecretProvisioningService, "storeMessagingCredential">;
  // Supply the connector's stageTelegramBot with server-owned transport only.
  stageTelegramBot(
    deps: TelegramStageWriter,
    scope: Scope,
    botToken: string,
  ): Promise<Readonly<{ stageId: string; botId: string }>>;
  // SQL only on this transaction. Acknowledge only a durable binding for
  // recovery, including loss of the sidecar response or expiry before adoption.
  retain(client: PoolClient, binding: Binding): Promise<true>;
};

// Register before HTTP observability when mounting. Even parser/guard
// failures must be uncached. A bot token can itself pass request-ID syntax.
export function registerTelegramStageBoundary(adapter: FastifyAdapter) {
  const instance = adapter.getInstance();
  instance.addHook("onRoute", (route) => {
    // Bound parsing even for malformed input. Allow JSON escapes for the
    // token plus the fixed request fields.
    if (route.url === "/" + path) route.bodyLimit = 32 * 1024;
  });
  instance.addHook("onRequest", async (request, reply) => {
    if (request.routeOptions.url !== "/" + path) return;
    reply.header("Cache-Control", "no-store");
    request.headers["x-request-id"] = randomUUID();
    delete request.headers.tracestate;
    if (
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
        request.headers["content-type"] ?? "",
      )
    )
      return reply.code(415).send({ statusCode: 415 });
  });
}

const unavailable = () => new ConflictException("Telegram setup unavailable");
const requestKeys = Object.keys(TelegramStageRequest.shape);

function parseBody(body: unknown) {
  const invalid = () => new BadRequestException("Invalid Telegram setup");
  if (
    !body ||
    typeof body !== "object" ||
    Object.getPrototypeOf(body) !== Object.prototype ||
    Reflect.ownKeys(body).length !== requestKeys.length ||
    !requestKeys.every((key) => {
      const property = Object.getOwnPropertyDescriptor(body, key);
      return property?.enumerable && "value" in property;
    })
  )
    throw invalid();
  const parsed = TelegramStageRequest.safeParse(body);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

// Deliberately absent from AppModule until the shared lifecycle can reconcile
// an interrupted reservation and a pending claim without replaying a write.
@Controller(path)
export class TelegramStageController {
  constructor(
    private readonly db: DatabaseService,
    @Optional()
    @Inject(TELEGRAM_STAGE)
    private readonly lifecycle?: TelegramStageLifecycle,
  ) {}

  @Post()
  @Requires("connection:write")
  @Header("Cache-Control", "no-store")
  async stage(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const lifecycle = this.lifecycle;
    if (
      typeof lifecycle?.stageTelegramBot !== "function" ||
      typeof lifecycle.retain !== "function" ||
      typeof lifecycle.writer?.storeMessagingCredential !== "function"
    )
      throw new ServiceUnavailableException("Telegram setup disabled");
    if (
      request.url.includes("?") ||
      Reflect.ownKeys(request.query as object).length ||
      Reflect.ownKeys(request.params as object).length
    )
      throw new BadRequestException("Invalid Telegram setup");
    const { connectionId, expectedVersion, botToken } = parseBody(body);
    const actor = Object.freeze({ ...request.principal });
    const requestId = request.id;
    const provider = "telegram";
    const { db } = this;
    try {
      const { tenantId, actorId, version } = await reserveMessagingConnection(
        db,
        actor,
        requestId,
        { connectionId, expectedVersion, provider },
      );
      const reservation = Object.freeze({
        connectionId,
        expectedVersion: version,
        provider,
      });
      const scope = Object.freeze({ tenantId, connectionId });
      let accepting = true;
      let staged: { stageId: string; botId: string } | undefined;

      const writer: TelegramStageWriter = {
        async stageCredentials(owner, material) {
          if (!accepting) throw unavailable();
          accepting = false;
          // The adapter deliberately hides these fields from enumeration.
          const { botId } = owner;
          const { accessToken, hmacKey } = material.primary;
          if (
            owner.tenantId !== tenantId ||
            owner.connectionId !== connectionId ||
            accessToken !== botToken ||
            !accessToken.startsWith(botId + ":") ||
            !TelegramStageCredential.safeParse({ accessToken, hmacKey }).success
          )
            throw unavailable();

          const receipt = await stageMessagingCredentials(
            db,
            lifecycle.writer,
            actor,
            requestId,
            reservation,
            { primary: { accessToken, hmacKey } },
            async (client, stage) => {
              // Inside withReservedMessagingConnection after getMe. A failed
              // commit, PENDING or CONFIRMED never authorizes a sidecar write.
              if (stage.version !== version || !isUUID(stage.stageId, "4"))
                throw unavailable();
              const claim = await reserveMessagingProviderIdentity(
                client,
                {
                  ...scope,
                  connectionVersion: String(version),
                  revisionId: null,
                },
                { provider, botId },
                { action: "BIND" },
              );
              if (claim.status !== "STARTED" || !isUUID(claim.claimId, "4"))
                throw unavailable();
              const binding = Object.freeze({
                ...scope,
                actorId,
                botId,
                claimId: claim.claimId,
                stageId: stage.stageId,
                version,
              });
              if ((await lifecycle.retain(client, binding)) !== true)
                throw unavailable();
            },
          );
          if (receipt.version !== version) throw unavailable();
          staged = { stageId: receipt.stageId, botId };
          return { stageId: receipt.stageId };
        },
      };
      try {
        const verified = await lifecycle.stageTelegramBot(
          writer,
          scope,
          botToken,
        );
        if (
          !staged ||
          verified.stageId !== staged.stageId ||
          verified.botId !== staged.botId
        )
          throw unavailable();
      } finally {
        accepting = false;
      }
      return { status: "pending" } as const;
    } catch (error) {
      if (error instanceof ForbiddenException) throw new ForbiddenException();
      // Provider errors, duplicate identities, storage failures and uncertain
      // commits must not disclose credentials or another workspace's claim.
      throw unavailable();
    }
  }
}
