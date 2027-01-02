import { isIP } from "node:net";
import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { validatedRedisUrl } from "@wasalx/core/redis-security";
import {
  recordAuthorizationAnomaly,
  recordMetric,
  recordStructuredLog,
} from "@wasalx/observability";
import type { FastifyReply } from "fastify";
import { Redis } from "ioredis";
import type { ApiKeyRequest } from "./api-key.js";
import { can } from "./rbac.js";
import { DatabaseService } from "./database.service.js";
import type { AuthenticatedRequest } from "./types.js";
import { recordSecurityEventBestEffort } from "./audit.js";

type Counter = { count: number; retryAfterSeconds: number };
export type RateLimitRedis = Pick<Redis, "eval" | "disconnect">;
export type RateLimitMode = "degraded" | "strict";

const RATE_LIMIT = "wasalx:rate-limit";
const MINUTE = 60;
const HOUR = 3_600;
const MAX_LOCAL_COUNTERS = 10_000;
const CLIENT_FAILURES = new Set([400, 401, 403, 404, 413, 415]);
// ARGV[2]=0 reads the counter without spending from it.
const COUNT_SCRIPT = `
local count = tonumber(redis.call('get',KEYS[1]) or '0')
if ARGV[2] == '1' then
 count = redis.call('incr',KEYS[1])
 if count == 1 then redis.call('expire',KEYS[1],ARGV[1]) end
end
return {count, redis.call('ttl',KEYS[1])}`;

/** Limits how often one workspace may send invitation email, on top of the per-member request limit. */
export const LimitsInvitationEmail = () =>
  SetMetadata(RATE_LIMIT, "invitation-email");

export const LimitsProviderPing = () =>
  SetMetadata(RATE_LIMIT, "custom-provider-ping");

@Injectable()
export class RateLimitService implements OnModuleInit, OnModuleDestroy {
  readonly memberPerMinute = boundedInteger(
    "RATE_LIMIT_MEMBER_PER_MINUTE",
    1_200,
    60,
    100_000,
  );
  readonly providerPingsPerMinute = boundedInteger(
    "RATE_LIMIT_PROVIDER_PINGS_PER_MINUTE",
    10,
    1,
    60,
  );
  readonly invitationsPerHour = boundedInteger(
    "RATE_LIMIT_INVITATIONS_PER_HOUR",
    200,
    1,
    10_000,
  );
  readonly webChatPerMinute = boundedInteger(
    "RATE_LIMIT_WEB_CHAT_PER_MINUTE",
    60,
    1,
    10_000,
  );
  readonly publicFailuresPerMinute = boundedInteger(
    "RATE_LIMIT_PUBLIC_FAILURES_PER_MINUTE",
    120,
    10,
    10_000,
  );
  private readonly local = new Map<
    string,
    { count: number; expiresAt: number }
  >();
  private redis?: RateLimitRedis;
  private lastWarningAt = 0;

  onModuleInit() {
    this.redis = this.connect();
  }

  protected connect(): RateLimitRedis {
    const url = process.env.REDIS_URL;
    if (!url) throw new Error("REDIS_URL is required");
    const redis = new Redis(validatedRedisUrl(url), {
      commandTimeout: 500,
      connectTimeout: 2_000,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
    });
    redis.on("error", () => undefined);
    return redis;
  }

  /** Adds one to the counter and rejects with 429 once the window's limit is passed. */
  async spend(key: string, limit: number, windowSeconds: number, mode: RateLimitMode = "degraded") {
    const { count, retryAfterSeconds } = await this.counter(
      key,
      windowSeconds,
      true,
      mode,
    );
    if (count > limit) throw new RateLimitedException(retryAfterSeconds);
  }

  async publicClientBlocked(address: string) {
    const { count, retryAfterSeconds } = await this.counter(
      `public:${clientNetwork(address)}`,
      MINUTE,
      false,
      "strict",
    );
    return count >= this.publicFailuresPerMinute ? retryAfterSeconds : 0;
  }

  async recordPublicFailure(address: string) {
    await this.counter(`public:${clientNetwork(address)}`, MINUTE, true, "strict");
  }

  onModuleDestroy() {
    this.redis?.disconnect();
  }

  private async counter(
    name: string,
    windowSeconds: number,
    increment: boolean,
    mode: RateLimitMode,
  ): Promise<Counter> {
    const key = `wasalx:rate:${name}`;
    try {
      if (!this.redis) throw new Error("The rate limit store is not connected");
      const [count, ttl] = (await this.redis.eval(
        COUNT_SCRIPT,
        1,
        key,
        windowSeconds,
        increment ? 1 : 0,
      )) as [number, number];
      return {
        count: Number(count),
        retryAfterSeconds: Math.max(1, Number(ttl)),
      };
    } catch {
      this.warnUnavailable(mode === "strict" ? "rejected" : "degraded");
      if (mode === "strict") throw new RateLimitUnavailableException();
      recordMetric("wasalx_rate_limit_degraded_total", 1, { component: "control_api" });
      return this.localCounter(key, windowSeconds, increment);
    }
  }

  private localCounter(
    key: string,
    windowSeconds: number,
    increment: boolean,
  ): Counter {
    const now = Date.now();
    let entry = this.local.get(key);
    if (!entry || entry.expiresAt <= now) {
      if (!increment) return { count: 0, retryAfterSeconds: 1 };
      if (this.local.size >= MAX_LOCAL_COUNTERS) {
        for (const [candidate, value] of this.local)
          if (value.expiresAt <= now) this.local.delete(candidate);
        if (this.local.size >= MAX_LOCAL_COUNTERS)
          this.local.delete(this.local.keys().next().value!);
      }
      entry = { count: 0, expiresAt: now + windowSeconds * 1_000 };
      this.local.set(key, entry);
    }
    if (increment) entry.count += 1;
    return {
      count: entry.count,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((entry.expiresAt - now) / 1_000),
      ),
    };
  }

  private warnUnavailable(outcome: "rejected" | "degraded" = "rejected") {
    recordMetric("wasalx_rate_limit_store_unavailable_total", 1, {
      component: "control_api",
      dependency: "redis",
      outcome,
    });
    const now = Date.now();
    if (now - this.lastWarningAt < 60_000) return;
    this.lastWarningAt = now;
    recordStructuredLog("warn", "rate_limit.store_unavailable", {
      component: "control_api",
      dependency: "redis",
      outcome,
    });
  }
}

/** Runs after AuthGuard, so the limit follows the verified member or API key and not an address they share. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly limits: RateLimitService,
    private readonly reflector: Reflector,
    @Optional() private readonly database?: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Partial<AuthenticatedRequest & ApiKeyRequest>>();
    const { principal, apiKey } = request;
    if (!principal && !apiKey) return true;
    // UUID case is immaterial to PostgreSQL but changes a Redis counter key.
    const tenantId = (apiKey?.tenantId ?? principal!.tenantId).toLowerCase();
    try {
      await this.limits.spend(
        apiKey
          ? `api-key:${tenantId}:${apiKey.id}`
          : `member:${tenantId}:${principal!.userId}`,
        apiKey?.rateLimitPerMinute ?? this.limits.memberPerMinute,
        MINUTE,
        apiKey ? "strict" : "degraded",
      );
      const limit = this.reflector.getAllAndOverride<string>(RATE_LIMIT, [
        context.getHandler(),
        context.getClass(),
      ]);
      // PermissionGuard runs next. A non-admin must not exhaust the shared quota.
      if (limit === "custom-provider-ping" && principal && can(principal.role, "connection:write"))
        await this.limits.spend(
          `custom-provider-ping:${tenantId}`,
          this.limits.providerPingsPerMinute,
          MINUTE,
          "strict",
        );
      if (limit === "invitation-email")
        await this.limits.spend(
          `invitation:${tenantId}`,
          this.limits.invitationsPerHour,
          HOUR,
          "strict",
        );
    } catch (error) {
      if (error instanceof RateLimitedException) {
        recordAuthorizationAnomaly("tenant_api", "rate_limited");
        if (this.database) await recordSecurityEventBestEffort(this.database, request, {
          tenantId,
          actorType: apiKey ? "API_KEY" : "USER",
          actorId: apiKey?.id ?? principal!.userId,
          action: "rate_limit.denied",
          targetType: "rate_limit",
          targetId: apiKey ? `api_key:${apiKey.id}` : `member:${principal!.userId}`,
          metadata: { outcome: "DENIED", failureCode: "rate_limited" },
        });
        context
          .switchToHttp()
          .getResponse<FastifyReply>()
          .header("retry-after", String(error.retryAfterSeconds));
        if (apiKey && this.database)
          void this.database.recordApiKeyUsage(apiKey.tenantId, apiKey.id, "quota").catch(() => undefined);
      }
      // warnUnavailable records the Redis outage telemetry; http-observability counts API key errors.
      // Never attribute a dependency outage to the customer's quota_exceeded_count.
      if (error instanceof RateLimitUnavailableException)
        context
          .switchToHttp()
          .getResponse<FastifyReply>()
          .header("retry-after", String(error.retryAfterSeconds));
      throw error;
    }
    return true;
  }
}

export class RateLimitUnavailableException extends HttpException {
  readonly retryAfterSeconds = 5;
  constructor() {
    super({
      statusCode: 503,
      error: "Service Unavailable",
      code: "RATE_LIMIT_UNAVAILABLE",
      message: "Request throttling is temporarily unavailable. Try again shortly.",
      retryAfterSeconds: 5,
    }, 503);
  }
}

/**
 * Blocks an internet address after repeated rejected requests, before its body is read.
 * Accepted requests never count. Private addresses (portal, WAHA, Zammad) are exempt because
 * many workspaces share them, so a wrong proxy hop count disables this limit and locks nobody out.
 */
export function registerPublicRateLimit(app: NestFastifyApplication) {
  const limits = app.get(RateLimitService);
  const database = app.get(DatabaseService);
  const instance = app.getHttpAdapter().getInstance();
  instance.addHook("onRequest", async (request, reply) => {
    if (!isPublicAddress(request.ip)) return;
    let retryAfter: number;
    try {
      retryAfter = await limits.publicClientBlocked(request.ip);
    } catch (error) {
      if (!(error instanceof RateLimitUnavailableException)) throw error;
      return reply
        .code(503)
        .header("retry-after", String(error.retryAfterSeconds))
        .send(error.getResponse());
    }
    if (!retryAfter) return;
    await recordSecurityEventBestEffort(database, request, {
      actorType: "SYSTEM", actorId: "public-rate-limit", action: "rate_limit.public_denied",
      // The denial writer derives the target from the redacted network prefix.
      targetType: "rate_limit",
      metadata: { outcome: "DENIED", failureCode: "rate_limited" },
    });
    return reply
      .code(429)
      .header("retry-after", String(retryAfter))
      .send(rateLimitBody(retryAfter));
  });
  instance.addHook("onResponse", async (request, reply) => {
    if (CLIENT_FAILURES.has(reply.statusCode) && isPublicAddress(request.ip))
      await limits.recordPublicFailure(request.ip).catch(() => undefined);
  });
}

/** Counts proxies from our side, because a client can put any address at the front of X-Forwarded-For. */
export function trustedProxies() {
  const hops = boundedInteger("TRUSTED_PROXY_HOPS", 1, 1, 5);
  return (_address: string, hop: number) => hop < hops;
}

export function isPublicAddress(value: string | undefined) {
  const address = value?.toLowerCase().replace(/^::ffff:(?=\d+\.)/u, "") ?? "";
  const family = isIP(address);
  if (family === 6) {
    // Global unicast only, which leaves out loopback, link-local and unique local addresses.
    const first = Number.parseInt(address, 16);
    return first >= 0x2000 && first <= 0x3fff;
  }
  if (family !== 4) return false;
  const [a = 0, b = 0] = address.split(".").map(Number);
  // Same private and carrier-grade ranges as the worker's outbound address check.
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** One IPv6 customer usually controls a whole /64, so count that network as one client. */
export function clientNetwork(value: string) {
  const address = value.toLowerCase().replace(/^::ffff:(?=\d+\.)/u, "");
  if (isIP(address) !== 6) return address;
  const [head = "", tail] = address.split("%", 1)[0]!.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
          ...right,
        ];
  return `${groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

function rateLimitBody(retryAfterSeconds: number) {
  return {
    statusCode: 429,
    error: "Too Many Requests",
    code: "RATE_LIMITED",
    message: "Too many requests. Wait a moment, then try again.",
    retryAfterSeconds,
  };
}

export class RateLimitedException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(rateLimitBody(retryAfterSeconds), 429);
  }
}

function boundedInteger(
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new Error(
      `${name} must be a whole number from ${minimum} to ${maximum}`,
    );
  return value;
}
