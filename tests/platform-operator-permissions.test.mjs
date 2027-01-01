import assert from "node:assert/strict";
import test from "node:test";
import { RequestMethod } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import {
  permissionsForPlatformRoles,
  platformPermissions,
  platformRoles,
} from "../packages/core/dist/platform-permissions.js";
import { AppModule } from "../services/control-api/dist/app.module.js";
import {
  PLATFORM_ANY_OPERATOR,
  PLATFORM_OPERATOR_ROUTE,
  PLATFORM_PERMISSION,
  PlatformOperatorGuard,
  isNamedPlatformOwner,
} from "../services/control-api/dist/platform-operator-auth.js";
import { PlatformWahaOutboundSafetyController } from "../services/control-api/dist/waha-outbound-safety.controller.js";
import { WorkspaceClosureController } from "../services/control-api/dist/workspace-closure.controller.js";
import { PlatformOperatorsController } from "../services/control-api/dist/platform-operators.controller.js";

const reflector = new Reflector();

/** Every operator route in the running application, with what it asks for. */
function operatorRoutes() {
  return Reflect.getMetadata("controllers", AppModule).flatMap((controller) =>
    Object.getOwnPropertyNames(controller.prototype)
      .map((name) => ({
        controller,
        name,
        handler: controller.prototype[name],
      }))
      .filter(
        ({ name, handler }) =>
          name !== "constructor" &&
          typeof handler === "function" &&
          Reflect.hasMetadata("path", handler),
      )
      .filter(({ handler }) =>
        reflector.getAllAndOverride(PLATFORM_OPERATOR_ROUTE, [
          handler,
          controller,
        ]),
      )
      .map((route) => ({
        ...route,
        label: `${controller.name}.${route.name}`,
        method: Reflect.getMetadata("method", route.handler),
        permission: Reflect.getMetadata(PLATFORM_PERMISSION, route.handler),
        anyOperator:
          Reflect.getMetadata(PLATFORM_ANY_OPERATOR, route.handler) === true,
      })),
  );
}

function open(roles, controller, name, method) {
  const guard = new PlatformOperatorGuard(
    { authenticate: async () => ({ subject: "operator" }) },
    reflector,
    {
      recordPlatformSecurityAudit: async () => {},
      resolveOperatorRoles: async () => {
        if (roles === null) throw new Error("database unavailable");
        return roles;
      },
    },
  );
  return guard.canActivate({
    getClass: () => controller,
    getHandler: () => controller.prototype[name],
    switchToHttp: () => ({
      getRequest: () => ({
        method,
        headers: { authorization: "Bearer synthetic" },
      }),
    }),
  });
}

test("every operator route that changes something names a known permission", () => {
  const routes = operatorRoutes();
  assert.ok(routes.length > 20);
  for (const { label, method, permission } of routes) {
    if (method !== RequestMethod.GET || permission !== undefined) {
      assert.ok(
        platformPermissions.includes(permission),
        `${label} needs @RequiresPlatform`,
      );
    }
  }
  assert.deepEqual(
    routes.filter(({ anyOperator }) => anyOperator).map(({ label }) => label),
    ["PlatformOperatorsController.me"],
  );
});

test("each role opens only its own work, and no role opens nothing", () => {
  assert.deepEqual(
    [...permissionsForPlatformRoles(["platform_owner"])].sort(),
    [...platformPermissions].sort(),
  );
  assert.deepEqual(permissionsForPlatformRoles([]), []);
  assert.deepEqual(permissionsForPlatformRoles(["unknown"]), []);
  for (const role of platformRoles) {
    const permissions = permissionsForPlatformRoles([role]);
    assert.ok(permissions.includes("platform:read"));
    if (role !== "platform_owner") {
      assert.ok(
        !permissions.includes("operators:manage"),
        `${role} cannot hand out roles`,
      );
    }
  }
});

test("the guard refuses a missing permission and unavailable roles", async () => {
  const status = (expected) => (error) => error.getStatus() === expected;
  assert.equal(
    await open(["platform_owner"], WorkspaceClosureController, "close", "POST"),
    true,
  );
  await assert.rejects(
    open(["support"], WorkspaceClosureController, "close", "POST"),
    status(403),
  );
  await assert.rejects(
    open(["viewer"], PlatformWahaOutboundSafetyController, "change", "PATCH"),
    status(403),
  );
  assert.equal(
    await open(
      ["viewer"],
      PlatformWahaOutboundSafetyController,
      "settings",
      "GET",
    ),
    true,
  );
  await assert.rejects(
    open([], PlatformWahaOutboundSafetyController, "settings", "GET"),
    status(403),
  );
  assert.equal(await open([], PlatformOperatorsController, "me", "GET"), true);
  await assert.rejects(
    open(null, PlatformOperatorsController, "me", "GET"),
    status(503),
  );
});

test("only the named operator with a verified email can become the first owner", () => {
  const identity = { email: "Owner@example.test", emailVerified: true };
  assert.equal(isNamedPlatformOwner(identity, " owner@example.test "), true);
  assert.equal(
    isNamedPlatformOwner(
      { ...identity, emailVerified: false },
      "owner@example.test",
    ),
    false,
  );
  assert.equal(isNamedPlatformOwner(identity, "other@example.test"), false);
  assert.equal(isNamedPlatformOwner(identity, ""), false);
  assert.equal(
    isNamedPlatformOwner({ email: "", emailVerified: true }, " "),
    false,
  );
});

test("only a permission denial carries the verified operator subject", async () => {
  const events = [];
  const resolutions = new Map();
  const identity = {
    subject: "issuer|verified",
    email: "private@example.test",
    displayName: "Private profile",
  };
  const guard = new PlatformOperatorGuard(
    {
      authenticate: async (token) => {
        if (token !== "Bearer valid") throw new Error("Rejected token");
        return identity;
      },
    },
    reflector,
    {
      resolveOperatorRoles: async (operator, namedOwner, requestId) => {
        const roles = [];
        resolutions.set(requestId, roles);
        return roles;
      },
      recordPlatformSecurityAudit: async (event, roles) =>
        events.push({ event, roles }),
    },
  );
  const attempt = (id, headers) =>
    guard.canActivate({
      getClass: () => PlatformOperatorsController,
      getHandler: () => PlatformOperatorsController.prototype.list,
      switchToHttp: () => ({
        getRequest: () => ({
          id,
          method: "GET",
          headers: { "x-operator-subject": "forged", ...headers },
          platformOperator: { subject: "forged" },
        }),
      }),
    });

  await assert.rejects(
    attempt("forbidden", {
      authorization: "Bearer valid",
      "x-wasalx-tenant-id": "forged",
    }),
    (error) => error.getStatus() === 401,
  );
  await assert.rejects(
    attempt("rejected", { authorization: "Bearer forged" }),
    /Rejected token/u,
  );
  for (const id of ["first", "returning"]) {
    await assert.rejects(
      attempt(id, { authorization: "Bearer valid" }),
      (error) => error.getStatus() === 403,
    );
  }
  assert.deepEqual([...resolutions.keys()], ["first", "returning"]);
  // The repository binds the receipt to this exact array, including for empty roles.
  for (const { event, roles } of events)
    assert.equal(roles, resolutions.get(event.requestId));
  assert.deepEqual(
    events.map(({ event: { requestId, action, actorId, metadata } }) => [
      requestId,
      action,
      actorId,
      metadata.outcome,
    ]),
    [
      ["forbidden", "operator.tenant_header_forbidden", "anonymous", "DENIED"],
      ["rejected", "operator.claims_rejected", "anonymous", "DENIED"],
      ["first", "operator.permission_denied", identity.subject, "DENIED"],
      ["returning", "operator.permission_denied", identity.subject, "DENIED"],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(events),
    /private@example|Private profile|Bearer|forged/u,
  );
});
