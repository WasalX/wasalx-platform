import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { messagingConnectionProvider } from "../packages/core/dist/messaging-connection.js";
import { channelCapabilitiesForProvider } from "../packages/core/dist/messaging-contract.js";
import { MessagingConnectionsController } from "../services/control-api/dist/messaging-connections.controller.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";

const denied = (error) => error.getStatus() === 403;
const invalid = (error) => error.getStatus() === 400;
const controller = new MessagingConnectionsController({
  withTenant() {
    assert.fail("Invalid input must not reach the database");
  },
});

test("catalog is limited to adapters with delegated credential ownership", () => {
  for (const provider of ["waha", "meta"]) {
    const adapter = messagingConnectionProvider(provider);
    assert.equal(adapter.provider, provider);
    assert.equal(adapter.channelType, "WHATSAPP");
    assert.deepEqual(
      adapter.capabilities,
      channelCapabilitiesForProvider(provider),
    );
    assert.deepEqual(adapter.parseConfiguration({}), {});
    assert.throws(() =>
      adapter.parseConfiguration({ secretReference: "secret://foreign" }),
    );
    adapter.capabilities.authModes.length = 0;
    assert.deepEqual(
      messagingConnectionProvider(provider).capabilities,
      channelCapabilitiesForProvider(provider),
    );
  }
  for (const provider of [
    "WAHA",
    "meta ",
    "__proto__",
    "constructor",
    "custom",
    "slack",
    "telegram",
  ])
    assert.equal(messagingConnectionProvider(provider), undefined);
});

test("only administrators can onboard or activate, and reading requires membership", () => {
  const guard = new PermissionGuard(new Reflector());
  for (const name of ["onboard", "activate", "list"]) {
    const allow = (principal) =>
      guard.canActivate({
        getClass: () => MessagingConnectionsController,
        getHandler: () => MessagingConnectionsController.prototype[name],
        switchToHttp: () => ({ getRequest: () => ({ principal }) }),
      });
    assert.throws(() => allow(undefined), denied);
    for (const role of ["tenant_owner", "tenant_admin"])
      assert.equal(allow({ role }), true);
    for (const role of ["supervisor", "agent", "auditor"]) {
      if (name === "list") assert.equal(allow({ role }), true);
      else assert.throws(() => allow({ role }), denied);
    }
  }
});

test("onboarding rejects client scope, schema, capabilities, secrets and unknown settings", async () => {
  const base = {
    provider: "meta",
    legacyConnectionId: randomUUID(),
    configuration: {},
  };
  for (const change of [
    { tenantId: randomUUID() },
    { provider: "META" },
    { provider: "custom" },
    { providerAdapterId: randomUUID() },
    { legacyConnectionId: "bad" },
    { capabilities: { text: true } },
    { configurationSchema: {} },
    { secretReference: "secret://foreign" },
    { configuration: { token: "synthetic" } },
    { configuration: { providerSessionId: randomUUID() } },
    { configuration: null },
    { configuration: [] },
  ])
    await assert.rejects(
      controller.onboard({}, { ...base, ...change }),
      invalid,
    );
});

test("activation cannot override the path, revision or optimistic version", async () => {
  const valid = { revisionId: randomUUID(), expectedVersion: 1 };
  await assert.rejects(controller.activate({}, "bad", valid), invalid);
  for (const change of [
    { connectionId: randomUUID() },
    { revisionId: "bad" },
    { tenantId: randomUUID() },
    { configuration: {} },
    { expectedVersion: 0 },
    { expectedVersion: 1.5 },
    { expectedVersion: "1" },
    { expectedVersion: 2 ** 53 },
  ])
    await assert.rejects(
      controller.activate({}, randomUUID(), { ...valid, ...change }),
      invalid,
    );
});
