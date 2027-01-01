import assert from "node:assert/strict";
import test from "node:test";
import { canScoped } from "../packages/core/src/tenant-permissions.ts";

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
