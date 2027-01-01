import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import fastify from "../services/control-api/node_modules/fastify/fastify.js";
import {
  LimitsInvitationEmail,
  RateLimitGuard,
  RateLimitService,
  clientNetwork,
  isPublicAddress,
  registerPublicRateLimit,
  RateLimitUnavailableException,
  trustedProxies,
} from "../services/control-api/dist/rate-limit.js";

function memoryRedis() {
  const counts = new Map();
  return {
    counts,
    disconnect() {},
    async eval(_script, _keys, key, _window, increment) {
      if (increment) counts.set(key, (counts.get(key) ?? 0) + 1);
      return [counts.get(key) ?? 0, 42];
    },
  };
}

function service(environment, redis) {
  const previous = Object.fromEntries(
    Object.keys(environment).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, environment);
  try {
    class TestService extends RateLimitService {
      connect() {
        return redis;
      }
    }
    const limits = new TestService();
    limits.onModuleInit();
    return limits;
  } finally {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

function request(principal, handler = () => undefined, apiKey = undefined) {
  const headers = {};
  return {
    headers,
    context: {
      getHandler: () => handler,
      getClass: () => class {},
      switchToHttp: () => ({
        getRequest: () => ({ principal, apiKey }),
        getResponse: () => ({
          header: (name, value) => {
            headers[name] = value;
          },
        }),
      }),
    },
  };
}

const member = (userId, tenantId = "tenant-a") => ({ tenantId, userId });

test("one member's limit does not affect a colleague or the same person in another workspace", async () => {
  const guard = new RateLimitGuard(
    service({ RATE_LIMIT_MEMBER_PER_MINUTE: "60" }, memoryRedis()),
    new Reflector(),
  );
  for (let index = 0; index < 60; index += 1)
    assert.equal(await guard.canActivate(request(member("one")).context), true);
  const limited = request(member("one"));
  await assert.rejects(
    () => guard.canActivate(limited.context),
    (error) =>
      error.getStatus() === 429 && error.getResponse().code === "RATE_LIMITED",
  );
  assert.equal(limited.headers["retry-after"], "42");
  assert.equal(await guard.canActivate(request(member("two")).context), true);
  assert.equal(
    await guard.canActivate(request(member("one", "tenant-b")).context),
    true,
  );
});

test("each API key has its own limit", async () => {
  const guard = new RateLimitGuard(
    service({ RATE_LIMIT_MEMBER_PER_MINUTE: "60" }, memoryRedis()),
    new Reflector(),
  );
  const call = (id) =>
    request(undefined, undefined, { id, tenantId: "tenant-a" });
  for (let index = 0; index < 60; index += 1)
    assert.equal(await guard.canActivate(call("key-1").context), true);
  const limited = call("key-1");
  await assert.rejects(
    guard.canActivate(limited.context),
    (error) => error.getStatus() === 429,
  );
  assert.equal(limited.headers["retry-after"], "42");
  assert.equal(await guard.canActivate(call("key-2").context), true);
  assert.equal(await guard.canActivate(request(member("key-1")).context), true);
});

test("an API key override wins over the workspace member limit", async () => {
  const guard = new RateLimitGuard(
    service({ RATE_LIMIT_MEMBER_PER_MINUTE: "60" }, memoryRedis()),
    new Reflector(),
  );
  const call = request(undefined, undefined, {
    id: "key-override",
    tenantId: "tenant-a",
    rateLimitPerMinute: 2,
  });
  assert.equal(await guard.canActivate(call.context), true);
  assert.equal(await guard.canActivate(call.context), true);
  await assert.rejects(
    () => guard.canActivate(call.context),
    (error) => error.getStatus() === 429,
  );
});

test("only quota denials count against the key and Redis outages emit dependency failure telemetry", async () => {
  const redis = memoryRedis();
  const usage = [];
  const denials = [];
  const logs = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    logs.push(String(chunk));
    return originalWrite(chunk, ...rest);
  };
  try {
    const guard = new RateLimitGuard(service({}, redis), new Reflector(), {
      async recordApiKeyUsage(...args) {
        usage.push(args);
      },
      async recordPlatformSecurityAudit(event) {
        denials.push(event.action);
      },
    });
    const call = request(undefined, undefined, {
      tenantId: "tenant-a",
      id: "key-a",
      rateLimitPerMinute: 1,
    });
    assert.equal(await guard.canActivate(call.context), true);
    await assert.rejects(
      guard.canActivate(call.context),
      (error) =>
        error.getStatus() === 429 && error.getResponse().code === "RATE_LIMITED",
    );
    assert.equal(call.headers["retry-after"], "42");
    assert.deepEqual(usage, [["tenant-a", "key-a", "quota"]]);
    assert.deepEqual(denials, ["rate_limit.denied"]);

    redis.eval = async () => {
      throw new Error("offline");
    };
    await assert.rejects(
      guard.canActivate(call.context),
      (error) =>
        error instanceof RateLimitUnavailableException &&
        error.getStatus() === 503 &&
        error.getResponse().code === "RATE_LIMIT_UNAVAILABLE",
    );
    assert.equal(call.headers["retry-after"], "5");
    assert.deepEqual(usage, [["tenant-a", "key-a", "quota"]]);
    assert.deepEqual(denials, ["rate_limit.denied"]);
    const unavailableLog = logs
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "rate_limit.store_unavailable");
    assert.ok(unavailableLog, "Redis outage must emit rate_limit.store_unavailable log");
    assert.equal(unavailableLog.dependency, "redis");
    assert.equal(unavailableLog.outcome, "rejected");
  } finally {
    process.stderr.write = originalWrite;
  }
});

test("invitation email is limited for the whole workspace", async () => {
  const guard = new RateLimitGuard(
    service({ RATE_LIMIT_INVITATIONS_PER_HOUR: "1" }, memoryRedis()),
    new Reflector(),
  );
  class Controller {
    invite() {}
  }
  LimitsInvitationEmail()(
    Controller.prototype,
    "invite",
    Object.getOwnPropertyDescriptor(Controller.prototype, "invite"),
  );
  const invite = Controller.prototype.invite;
  assert.equal(
    await guard.canActivate(request(member("one"), invite).context),
    true,
  );
  await assert.rejects(
    () => guard.canActivate(request(member("two"), invite).context),
    (error) => error.getStatus() === 429,
  );
  assert.equal(await guard.canActivate(request(member("two")).context), true);
  assert.equal(
    await guard.canActivate(request(member("one", "tenant-b"), invite).context),
    true,
  );
});

test("limits still apply on each replica while Redis is unavailable", async () => {
  const limits = service(
    {},
    {
      disconnect() {},
      eval: async () => {
        throw new Error("down");
      },
    },
  );
  await limits.spend("member:x", 1, 60);
  await assert.rejects(
    () => limits.spend("member:x", 1, 60),
    (error) => error.getStatus() === 429,
  );
});

test("critical boundaries fail closed when Redis is unavailable", async () => {
  const limits = service({}, {
    disconnect() {},
    eval: async () => { throw new Error("down"); },
  });
  await assert.rejects(
    () => limits.spend("api-key:tenant:key", 10, 60, "strict"),
    (error) => error instanceof RateLimitUnavailableException &&
      error.getStatus() === 503 && error.getResponse().code === "RATE_LIMIT_UNAVAILABLE",
  );
  await assert.rejects(
    () => limits.publicClientBlocked("8.8.8.8"),
    (error) => error.getStatus() === 503,
  );
});

test("public requests receive an explicit outage response instead of bypassing throttling", async () => {
  const limits = service({}, {
    disconnect() {},
    eval: async () => { throw new Error("down"); },
  });
  const app = fastify({ trustProxy: trustedProxies() });
  registerPublicRateLimit({
    get: () => limits,
    getHttpAdapter: () => ({ getInstance: () => app }),
  });
  app.get("/ok", async () => "ok");
  try {
    const response = await app.inject({
      url: "/ok",
      remoteAddress: "8.8.8.8",
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, "RATE_LIMIT_UNAVAILABLE");
    assert.equal(response.headers["retry-after"], "5");
  } finally {
    await app.close();
  }
});

test("invalid limit settings stop startup", () => {
  assert.throws(
    () => service({ RATE_LIMIT_WEB_CHAT_PER_MINUTE: "0" }, memoryRedis()),
    /RATE_LIMIT_WEB_CHAT_PER_MINUTE/u,
  );
  assert.throws(
    () => service({ RATE_LIMIT_MEMBER_PER_MINUTE: "0" }, memoryRedis()),
    /RATE_LIMIT_MEMBER_PER_MINUTE/u,
  );
});

test("public callers are blocked by rejected requests only, and cannot choose their address", async () => {
  const limits = service(
    { RATE_LIMIT_PUBLIC_FAILURES_PER_MINUTE: "10" },
    memoryRedis(),
  );
  const app = fastify({ trustProxy: trustedProxies() });
  const denials = [];
  const database = { async recordPlatformSecurityAudit(event) { denials.push(event); } };
  registerPublicRateLimit({
    get: (token) => token === DatabaseService ? database : limits,
    getHttpAdapter: () => ({ getInstance: () => app }),
  });
  app.get("/ok", async () => "ok");
  app.get("/rejected", async (_request, reply) => reply.code(401).send("no"));
  const call = (url, forwarded) =>
    app.inject({
      url,
      remoteAddress: "10.0.0.5",
      headers: forwarded ? { "x-forwarded-for": forwarded } : {},
    });
  try {
    for (let index = 0; index < 30; index += 1)
      assert.equal((await call("/ok", "8.8.8.8")).statusCode, 200);
    // The front entry is client-controlled; only the proxy's own entry counts.
    for (let index = 0; index < 10; index += 1)
      assert.equal(
        (await call("/rejected", `1.1.1.${index}, 8.8.8.8`)).statusCode,
        401,
      );
    const blocked = await call("/ok", "8.8.8.8");
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers["retry-after"], "42");
    assert.equal(blocked.json().code, "RATE_LIMITED");
    assert.equal(denials.length, 1);
    assert.equal(denials[0].action, "rate_limit.public_denied");
    assert.equal(denials[0].metadata.outcome, "DENIED");
    assert.equal(denials[0].metadata.clientIp, "8.8.8.0/24");
    assert.equal(denials[0].targetId, undefined);
    assert.equal((await call("/ok", "8.8.4.4")).statusCode, 200);
    // The portal, WAHA and Zammad share private addresses across workspaces.
    for (let index = 0; index < 20; index += 1)
      assert.equal((await call("/rejected")).statusCode, 401);
    assert.equal((await call("/ok")).statusCode, 200);
  } finally {
    await app.close();
  }
});

test("addresses are classified and grouped by network", () => {
  for (const address of [
    "10.1.2.3",
    "172.31.0.1",
    "192.168.1.1",
    "127.0.0.1",
    "::1",
    "fd00::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "",
    undefined,
  ])
    assert.equal(isPublicAddress(address), false, String(address));
  for (const address of [
    "8.8.8.8",
    "172.32.0.1",
    "2606:4700::1",
    "::ffff:8.8.8.8",
  ])
    assert.equal(isPublicAddress(address), true, address);
  assert.equal(clientNetwork("2606:4700:1:2:3:4:5:6"), "2606:4700:1:2::/64");
  assert.equal(clientNetwork("2606:4700::9"), "2606:4700:0:0::/64");
  assert.equal(clientNetwork("::ffff:8.8.8.8"), "8.8.8.8");
});
