import assert from "node:assert/strict";
import test from "node:test";
import { WebChatActivationController } from "../services/control-api/dist/web-chat-activation.controller.js";

const body = {
  connectionId: "10000000-0000-4000-8000-000000000001",
  expectedVersion: 1,
  allowedOrigins: ["https://shop.example.test"],
  allowAnonymous: true,
  publicBrand: { name: "Public shop" },
};
const request = { principal: { role: "tenant_admin" }, id: "setup" };
const status = (code) => (error) => error.getStatus?.() === code;

test("new installations require an explicit public name before reservation in either visitor mode", async () => {
  const controller = new WebChatActivationController({}, {});
  for (const allowAnonymous of [false, true]) {
    const setup = { ...body, allowAnonymous };
    delete setup.publicBrand;
    await assert.rejects(controller.activate(request, setup), status(400));
    for (const publicBrand of [{ welcome: "Welcome" }, { name: "  " }, null])
      await assert.rejects(
        controller.activate(request, { ...setup, publicBrand }),
        status(400),
      );
  }
});

test("activation accepts only an explicit visitor policy and a staged connection", async () => {
  const controller = new WebChatActivationController({}, {});
  for (const change of [
    { allowedOrigins: [] },
    { allowedOrigins: ["https://*.example.test"] },
    { allowedOrigins: ["http://shop.example.test"] },
    { allowedOrigins: ["https://shop.example.test/path"] },
    { allowedOrigins: [...body.allowedOrigins, "null"] },
    { allowedOrigins: Array(256).fill("https://" + "a".repeat(300)) },
    { allowAnonymous: undefined },
    { allowAnonymous: "true" },
    { sessionTtlSeconds: 86401 },
    { publicBrand: { name: "Example", hmacKey: "injected" } },
    { expectedVersion: 0 },
    { connectionId: "not-a-uuid" },
    { provider: "web-chat" },
    { tenantId: body.connectionId },
    { secretReference: "secret://foreign" },
    { siteSigningKey: "injected", allowAnonymous: false },
    { hmacKey: "injected" },
    { widgetId: "injected" },
    { capabilitySnapshot: {} },
  ]) {
    await assert.rejects(
      controller.activate(request, { ...body, ...change }),
      (error) =>
        status(400)(error) && !JSON.stringify(error).includes("injected"),
    );
  }
  await assert.rejects(
    controller.activate(
      { ...request, query: { allowAnonymous: "true" } },
      body,
    ),
    status(400),
  );
});

test("activation requires connection write access, a current role and recent MFA before staging secrets", async () => {
  const controller = new WebChatActivationController({}, {});
  for (const role of ["supervisor", "agent", "platform_admin"])
    await assert.rejects(
      controller.activate({ ...request, principal: { role } }, body),
      status(403),
    );

  for (const role of [null, "tenant_owner", "tenant_admin"]) {
    const db = {
      withTenant: (_, run) =>
        run({
          async query(sql) {
            if (sql.includes("lock_current_operator_principal"))
              return { rows: [{ role }] };
            if (sql.includes("FROM tenant_memberships"))
              return { rows: [{ id: "membership" }] };
            assert.match(sql, /privileged_reauth_minutes/u);
            return { rows: [{ privileged_reauth_minutes: 5 }] };
          },
        }),
    };
    await assert.rejects(
      new WebChatActivationController(db, {}).activate(request, {
        ...body,
        allowAnonymous: false,
      }),
      status(403),
    );
  }
});
