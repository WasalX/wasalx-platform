import assert from "node:assert/strict";
import test from "node:test";
import { authorizationScopes, can, canScoped, tenantPermissions, tenantRoles, type ScopedPrincipal } from "../packages/core/src/tenant-permissions.ts";

test("built-in roles remain tenant-wide compatibility defaults", () => {
  assert.equal(canScoped({ role: "tenant_admin" }, "team:write"), true);
  assert.equal(
    canScoped({ role: "tenant_admin" }, "settings:write", {
      kind: "MAILBOX",
      id: "m1",
    }),
    false,
  );
});
test("custom grants cannot cross team or mailbox scope", () => {
  const principal = {
    role: "agent" as const,
    scopedCapabilities: [
      {
        scope: "TEAM" as const,
        scopeId: "t1",
        permissions: ["team:write" as const],
      },
    ],
  };
  assert.equal(
    canScoped(principal, "team:write", { kind: "TEAM", id: "t1" }),
    true,
  );
  assert.equal(
    canScoped(principal, "team:write", { kind: "TEAM", id: "t2" }),
    false,
  );
  assert.equal(
    canScoped(principal, "team:write", { kind: "MAILBOX", id: "t1" }),
    false,
  );
});
test("malformed scope rows fail closed", () => {
  const principal = {
    role: "agent" as const,
    scopedCapabilities: [
      {
        scope: "TEAM" as const,
        scopeId: null,
        permissions: ["settings:write" as const],
      },
    ],
  };
  assert.equal(
    canScoped(principal, "settings:write", { kind: "TEAM", id: "t1" }),
    false,
  );
});
test("delegated administrators cannot cross their assigned team or tenant boundary", () => {
  const principal = {
    role: "agent" as const,
    scopedCapabilities: [
      {
        scope: "TEAM" as const,
        scopeId: "tenant-a-team",
        permissions: ["team:write" as const],
      },
    ],
  };
  assert.equal(
    canScoped(principal, "team:write", { kind: "TEAM", id: "tenant-a-team" }),
    true,
  );
  assert.equal(
    canScoped(principal, "team:write", { kind: "TEAM", id: "tenant-b-team" }),
    false,
  );
  assert.equal(
    canScoped(principal, "team:write", { kind: "TENANT", id: null }),
    false,
  );
  assert.equal(
    canScoped(principal, "team:write", {
      kind: "MAILBOX",
      id: "tenant-a-mailbox",
    }),
    false,
  );
});
test("custom grants never make an agent a tenant-wide administrator", () => {
  const principal = {
    role: "agent" as const,
    scopedCapabilities: [
      {
        scope: "TEAM" as const,
        scopeId: "team-1",
        permissions: ["team:write" as const],
      },
    ],
  };
  assert.equal(canScoped(principal, "settings:write"), false);
  assert.equal(canScoped(principal, "billing:write"), false);
});

test("built-in permissions keep their exact matrix on every valid scope", () => {
  for (const role of tenantRoles) {
    for (const permission of tenantPermissions) {
      for (const kind of authorizationScopes) {
        const id = kind === "TENANT" ? null : "a";
        assert.equal(canScoped({ role }, permission, { kind, id }), can(role, permission));
      }
    }
  }
});

test("explicit tenant and mailbox grants match only their own targets", () => {
  const principal = {
    role: "agent",
    scopedCapabilities: [
      { scope: "TENANT", scopeId: null, permissions: ["team:invite"] },
      { scope: "MAILBOX", scopeId: "a", permissions: ["settings:write"] },
    ],
  } as const;
  assert.equal(canScoped(principal, "team:invite"), true);
  assert.equal(canScoped(principal, "team:invite", { kind: "TEAM", id: "a" }), false);
  assert.equal(canScoped(principal, "settings:write", { kind: "MAILBOX", id: "a" }), true);
  assert.equal(canScoped(principal, "settings:write", { kind: "MAILBOX", id: "b" }), false);
  assert.equal(canScoped(principal, "settings:write"), false);
});

test("malformed grants, invalid roles and invalid targets never authorize", () => {
  const grant = { scope: "TEAM", scopeId: "a", permissions: ["team:write"] };
  const target = { kind: "TEAM", id: "a" } as const;
  for (const scopedCapabilities of [
    {}, [null], [false], [{}], [{ ...grant, scope: "OTHER" }],
    ...[null, "team:write", [], ["team:write", null], ["team:write", "billing:write"],
      ["team:write", "team:write"], Object.assign(Array(2), { 0: "team:write" })].map(permissions => [{ ...grant, permissions }]),
  ]) {
    assert.equal(canScoped({ role: "agent", scopedCapabilities } as ScopedPrincipal, "team:write", target), false);
  }
  for (const id of ["", " a", "a ", "x".repeat(129), "a\nb", "a\u0000b", "a\u202eb", null, ["a"]]) {
    assert.equal(canScoped({ role: "tenant_owner" }, "team:write", { ...target, id } as typeof target), false);
  }
  assert.equal(canScoped({ role: "tenant_owner" }, "team:write", { kind: "TENANT", id: "a" }), false);
  assert.equal(canScoped({ role: "invalid" } as unknown as ScopedPrincipal, "team:write"), false);
});
