import assert from "node:assert/strict";
import dns from "node:dns/promises";
import test from "node:test";
import { Agent } from "undici";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { CustomProviderPingController } from "../services/control-api/dist/custom-provider-ping.controller.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import {
  RateLimitGuard,
  RateLimitService,
} from "../services/control-api/dist/rate-limit.js";

const handler = CustomProviderPingController.prototype.testPing;
const admin = {
  role: "tenant_admin",
  tenantId: "abcde123-4567-4890-abcd-123456789abc",
  userId: "one",
};
const context = (principal) => ({
  getClass: () => CustomProviderPingController,
  getHandler: () => handler,
  switchToHttp: () => ({
    getRequest: () => ({ principal }),
    getResponse: () => ({ header() {} }),
  }),
});

test("only tenant owners and admins can test draft providers", () => {
  const permissions = new PermissionGuard(new Reflector());
  assert.equal(
    Reflect.getMetadata("path", CustomProviderPingController),
    "v1/custom-providers",
  );
  assert.equal(Reflect.getMetadata("path", handler), "test-ping");
  assert.equal(Reflect.getMetadata("__httpCode__", handler), 200);
  for (const role of ["tenant_admin", "tenant_owner"])
    assert.equal(permissions.canActivate(context({ ...admin, role })), true);
  for (const role of ["agent", "auditor", "supervisor"])
    assert.throws(
      () => permissions.canActivate(context({ ...admin, role })),
      (e) => e.getStatus() === 403,
    );
  assert.throws(
    () => permissions.canActivate(context(undefined)),
    (e) => e.getStatus() === 403,
  );
});

test("ping quota is strict, workspace-wide and cannot be spent by unauthorized members", async () => {
  const counts = new Map();
  let offline = false;
  class Limits extends RateLimitService {
    connect() {
      return {
        async eval(_script, _keys, key) {
          if (offline) throw new Error("offline");
          counts.set(key, (counts.get(key) ?? 0) + 1);
          return [counts.get(key), 42];
        },
      };
    }
  }
  const limits = new Limits();
  limits.onModuleInit();
  const guard = new RateLimitGuard(limits, new Reflector());
  const check = (principal) => guard.canActivate(context(principal));
  await check({ ...admin, role: "agent" });
  for (let i = 0; i < limits.providerPingsPerMinute; i++) await check(admin);
  await assert.rejects(
    check({ ...admin, userId: "two" }),
    (e) => e.getStatus() === 429,
  );
  await assert.rejects(
    check({ ...admin, tenantId: admin.tenantId.toUpperCase(), userId: "two" }),
    (e) => e.getStatus() === 429,
  );
  assert.equal(
    await check({ ...admin, tenantId: "abcde123-4567-4890-abcd-123456789abd" }),
    true,
  );
  offline = true;
  await assert.rejects(check(admin), (e) => e.getStatus() === 503);
});

test("the API accepts only a URL and audits redacted results under the authenticated tenant", async (t) => {
  const calls = [];
  t.mock.method(dns.Resolver.prototype, "resolve4", async () => [
    "93.184.216.34",
  ]);
  t.mock.method(dns.Resolver.prototype, "resolve6", async () => {
    throw Object.assign(new Error(), { code: "ENODATA" });
  });
  t.mock.method(
    Agent.prototype,
    "request",
    async ({ origin, path, method, headers }) => {
      calls.push([origin, path, method, headers]);
      return { statusCode: 401, body: "secret" };
    },
  );
  const events = [];
  const controller = new CustomProviderPingController({
    withTenant: async (tenant, run) => {
      assert.equal(tenant, admin.tenantId);
      return run({
        query: async (sql, params) => {
          assert.match(sql, /INSERT INTO audit_events/);
          events.push(params);
        },
      });
    },
  });
  const request = {
    principal: admin,
    id: "trace",
    headers: { authorization: "Bearer secret" },
  };
  const url = "https://provider.example.test/send?token=secret";
  for (const body of [
    null,
    [],
    {},
    { url: 1 },
    { url: "" },
    { url: "x".repeat(2049) },
    { url, method: "POST" },
    { url, headers: {} },
    { url, tenantId: "other" },
    { url, auth: {} },
  ])
    await assert.rejects(
      controller.testPing(request, body),
      (e) => e.getStatus() === 400,
    );
  assert.deepEqual(calls, []);
  assert.deepEqual(events, []);
  for (const [target, code, status] of [
    [url, "REACHABLE", 401],
    ["https://127.0.0.1", "PRIVATE_ADDRESS", null],
  ]) {
    const result = await controller.testPing(request, { url: target });
    assert.deepEqual(result, { status, code, latencyMs: result.latencyMs });
    assert.deepEqual(events.shift(), [
      admin.tenantId,
      admin.userId,
      "connection.custom_provider.test_ping",
      "custom_provider_draft",
      admin.tenantId,
      null,
      result,
      request.id,
      request.id,
      null,
      null,
      status ? "SUCCESS" : "FAILED",
      status ? null : code,
      "control_api",
      null,
    ]);
  }
  assert.deepEqual(calls, [
    ["https://93.184.216.34", "/", "HEAD", { host: "provider.example.test" }],
  ]);
});
