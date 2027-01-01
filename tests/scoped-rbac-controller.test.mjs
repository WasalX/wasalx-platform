import assert from "node:assert/strict";
import test from "node:test";
import { ScopedRbacController } from "../services/control-api/dist/scoped-rbac.controller.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const actorId = "20000000-0000-4000-8000-000000000001";
const roleId = "30000000-0000-4000-8000-000000000001";
const bindingId = "40000000-0000-4000-8000-000000000001";
const request = (principal) => ({ id: "rbac-request-1", principal });
const principal = {
  subject: "subject-1",
  userId: actorId,
  tenantId,
  email: "operator@example.test",
  displayName: "Synthetic Operator",
  role: "tenant_admin",
  scopedCapabilities: [],
};

function databaseFor(query) {
  const calls = [];
  const transactions = [];
  let activeTransactions = 0;
  let maxConcurrentTransactions = 0;
  return {
    calls,
    transactions,
    get maxConcurrentTransactions() {
      return maxConcurrentTransactions;
    },
    withTenant: async (selectedTenant, operation) => {
      assert.equal(selectedTenant, tenantId);
      activeTransactions++;
      maxConcurrentTransactions = Math.max(
        maxConcurrentTransactions,
        activeTransactions,
      );
      const tx = { calls: [], rolledBack: false };
      transactions.push(tx);
      const client = {
        query: async (sql, values) => {
          const entry = { sql: String(sql), values };
          calls.push(entry);
          tx.calls.push(entry);
          return query(String(sql), values) ?? { rows: [] };
        },
      };
      try {
        return await operation(client);
      } catch (error) {
        tx.rolledBack = true;
        throw error;
      } finally {
        activeTransactions--;
      }
    },
    recordPlatformSecurityAudit: async () => {
      throw new Error("unexpected platform security audit for known tenant");
    },
    rows: async () => [],
  };
}

function auditCall(calls, action) {
  const call = calls.find(
    ({ sql, values }) =>
      sql.includes("INSERT INTO audit_events") && values?.includes(action),
  );
  assert.ok(call, `expected durable ${action} audit`);
  return call;
}

function denialAuditCalls(calls, action, failureCode) {
  return calls.filter(
    ({ sql, values }) =>
      sql.includes("INSERT INTO audit_events") &&
      values?.includes(action) &&
      values?.includes("authorization") &&
      values?.includes("DENIED") &&
      values?.includes(failureCode),
  );
}

test("successful role creation emits a tenant-bound redacted audit", async () => {
  const database = databaseFor((sql) =>
    sql.startsWith("INSERT INTO custom_roles")
      ? {
          rows: [
            {
              id: roleId,
              name: "Support",
              permissions: ["team:write"],
              revision: 1,
            },
          ],
        }
      : undefined,
  );
  const result = await new ScopedRbacController(database).createRole(
    request(principal),
    {
      name: "Support",
      permissions: ["team:write"],
    },
  );
  assert.equal(result.id, roleId);
  const audit = auditCall(database.calls, "authorization.role_created");
  assert.deepEqual(audit.values.slice(0, 5), [
    tenantId,
    actorId,
    "authorization.role_created",
    "custom_role",
    roleId,
  ]);
  assert.match(JSON.stringify(audit.values), /TENANT/u);
});

test("successful binding creation emits target and scope audit metadata", async () => {
  const database = databaseFor((sql) => {
    if (sql.startsWith("SELECT permissions FROM custom_roles"))
      return { rows: [{ permissions: ["team:write"] }] };
    if (sql.startsWith("INSERT INTO scoped_role_bindings"))
      return {
        rows: [
          {
            id: bindingId,
            user_id: actorId,
            role_id: roleId,
            scope: "TEAM",
            scope_id: "team-a",
            revision: 1,
          },
        ],
      };
    return undefined;
  });
  const result = await new ScopedRbacController(database).bind(
    request(principal),
    {
      role_id: roleId,
      user_id: actorId,
      scope: "TEAM",
      scope_id: "team-a",
    },
  );
  assert.equal(result.id, bindingId);
  const audit = auditCall(database.calls, "authorization.binding_created");
  assert.deepEqual(audit.values.slice(0, 5), [
    tenantId,
    actorId,
    "authorization.binding_created",
    "scoped_role_binding",
    bindingId,
  ]);
  assert.match(JSON.stringify(audit.values), /team-a/u);
});

test("successful role update and binding revoke each emit durable audits", async () => {
  const updatedRole = {
    id: roleId,
    name: "Support Updated",
    permissions: ["team:read"],
    revision: 2,
  };
  const revokedBinding = {
    id: bindingId,
    user_id: actorId,
    role_id: roleId,
    scope: "TEAM",
    scope_id: "team-a",
    revision: 2,
  };
  const database = databaseFor((sql) => {
    if (sql.startsWith("SELECT id,name,permissions,revision FROM custom_roles"))
      return {
        rows: [
          {
            id: roleId,
            name: "Support",
            permissions: ["team:write"],
            revision: 1,
          },
        ],
      };
    if (sql.startsWith("UPDATE custom_roles")) return { rows: [updatedRole] };
    if (sql.startsWith("SELECT id,user_id,role_id,scope,scope_id,revision"))
      return { rows: [{ ...revokedBinding, revision: 1 }] };
    if (sql.startsWith("UPDATE scoped_role_bindings"))
      return { rows: [revokedBinding] };
    return undefined;
  });
  const controller = new ScopedRbacController(database);
  assert.equal(
    (
      await controller.updateRole(request(principal), roleId, {
        name: updatedRole.name,
        permissions: updatedRole.permissions,
        expected_revision: 1,
      })
    ).revision,
    2,
  );
  assert.equal(
    (
      await controller.revokeBinding(request(principal), bindingId, {
        expected_revision: 1,
      })
    ).revision,
    2,
  );
  auditCall(database.calls, "authorization.role_updated");
  auditCall(database.calls, "authorization.binding_revoked");
});

test("a delegated administrator cannot mutate another team or tenant-wide scope", async () => {
  const delegated = {
    ...principal,
    role: "agent",
    scopedCapabilities: [
      { scope: "TEAM", scopeId: "team-a", permissions: ["team:write"] },
    ],
  };
  const database = databaseFor((sql) => {
    if (!sql.includes("INSERT INTO audit_events"))
      throw new Error(`cross-scope mutation reached the database: ${sql}`);
    return undefined;
  });
  const controller = new ScopedRbacController(database);
  await assert.rejects(
    () =>
      controller.bind(request(delegated), {
        role_id: roleId,
        user_id: actorId,
        scope: "TEAM",
        scope_id: "team-b",
      }),
    /Scope delegation is not allowed/u,
  );
  await assert.rejects(
    () =>
      controller.bind(request(delegated), {
        role_id: roleId,
        user_id: actorId,
        scope: "TENANT",
      }),
    /Scope delegation is not allowed/u,
  );
  const denials = denialAuditCalls(
    database.calls,
    "authorization.binding_denied",
    "scope_delegation_denied",
  );
  assert.equal(denials.length, 2);
  assert.equal(database.maxConcurrentTransactions, 1);
  assert.equal(
    database.calls.every(({ sql }) => sql.includes("INSERT INTO audit_events")),
    true,
  );
});

test("in-transaction persisted-scope denials record durable audits outside rolled-back transactions", async () => {
  const delegated = {
    ...principal,
    role: "agent",
    scopedCapabilities: [
      { scope: "TEAM", scopeId: "team-a", permissions: ["team:write"] },
    ],
  };
  const persistedTeamBBinding = {
    id: bindingId,
    user_id: actorId,
    role_id: roleId,
    scope: "TEAM",
    scope_id: "team-b",
    revision: 1,
  };
  const database = databaseFor((sql) => {
    if (sql.startsWith("SELECT id,user_id,role_id,scope,scope_id,revision"))
      return { rows: [persistedTeamBBinding] };
    return undefined;
  });
  const controller = new ScopedRbacController(database);
  await assert.rejects(
    () =>
      controller.updateBinding(request(delegated), bindingId, {
        role_id: roleId,
        user_id: actorId,
        scope: "TEAM",
        scope_id: "team-a",
      }),
    /Scope delegation is not allowed/u,
  );
  await assert.rejects(
    () => controller.revokeBinding(request(delegated), bindingId, {}),
    /Scope delegation is not allowed/u,
  );
  assert.equal(database.maxConcurrentTransactions, 1);
  assert.equal(database.transactions.length, 4);
  assert.equal(database.transactions[0].rolledBack, true);
  assert.equal(database.transactions[1].rolledBack, false);
  assert.equal(database.transactions[2].rolledBack, true);
  assert.equal(database.transactions[3].rolledBack, false);
  assert.equal(
    database.calls.some(({ sql }) =>
      sql.startsWith("UPDATE scoped_role_bindings"),
    ),
    false,
  );
  const denials = denialAuditCalls(
    database.calls,
    "authorization.binding_denied",
    "scope_delegation_denied",
  );
  assert.equal(denials.length, 2);
  for (const denial of denials) {
    assert.equal(denial.values[5], bindingId);
    assert.deepEqual(denial.values[6], {
      target_type: "scoped_role_binding",
      reason: "persisted_scope",
      scope: "TEAM",
    });
    assert.doesNotMatch(
      JSON.stringify(denial.values),
      /operator@example\.test|team-b/u,
    );
  }
});

test("capability escalation and non-tenant role denials record durable redacted audits", async () => {
  const persistedTeamABinding = {
    id: bindingId,
    user_id: actorId,
    role_id: roleId,
    scope: "TEAM",
    scope_id: "team-a",
    revision: 1,
  };
  const database = databaseFor((sql) => {
    if (sql.startsWith("SELECT id,user_id,role_id,scope,scope_id,revision"))
      return { rows: [persistedTeamABinding] };
    if (sql.startsWith("SELECT permissions FROM custom_roles"))
      return { rows: [{ permissions: ["settings:write"] }] };
    return undefined;
  });
  const controller = new ScopedRbacController(database);
  await assert.rejects(
    () =>
      controller.createRole(request(principal), {
        name: "Sensitive Role Name PII",
        permissions: ["settings:write"],
      }),
    /Cannot grant a capability you do not hold/u,
  );
  await assert.rejects(
    () =>
      controller.updateRole(request(principal), roleId, {
        name: "Sensitive Role Update PII",
        permissions: ["settings:write"],
      }),
    /Cannot grant a capability you do not hold/u,
  );
  await assert.rejects(
    () =>
      controller.bind(request(principal), {
        role_id: roleId,
        user_id: actorId,
        scope: "TEAM",
        scope_id: "team-a",
      }),
    /Cannot grant a capability you do not hold/u,
  );
  await assert.rejects(
    () =>
      controller.updateBinding(request(principal), bindingId, {
        role_id: roleId,
        user_id: actorId,
        scope: "TEAM",
        scope_id: "team-a",
      }),
    /Cannot grant a capability you do not hold/u,
  );
  const delegated = {
    ...principal,
    role: "agent",
    scopedCapabilities: [
      { scope: "TEAM", scopeId: "team-a", permissions: ["team:write"] },
    ],
  };
  await assert.rejects(
    () =>
      controller.createRole(request(delegated), {
        name: "Team Role",
        permissions: ["team:read"],
      }),
    /Tenant-wide role administration is required/u,
  );
  await assert.rejects(
    () =>
      controller.updateRole(request(delegated), roleId, {
        name: "Team Role",
        permissions: ["team:read"],
      }),
    /Tenant-wide role administration is required/u,
  );
  await assert.rejects(
    () => controller.revokeRole(request(delegated), roleId, {}),
    /Tenant-wide role administration is required/u,
  );
  assert.equal(database.maxConcurrentTransactions, 1);
  assert.equal(
    denialAuditCalls(
      database.calls,
      "authorization.role_denied",
      "capability_escalation_denied",
    ).length,
    2,
  );
  assert.equal(
    denialAuditCalls(
      database.calls,
      "authorization.binding_denied",
      "capability_escalation_denied",
    ).length,
    2,
  );
  assert.equal(
    denialAuditCalls(
      database.calls,
      "authorization.role_denied",
      "tenant_role_admin_required",
    ).length,
    3,
  );
  const allAuditPayloads = JSON.stringify(
    database.calls.filter(({ sql }) =>
      sql.includes("INSERT INTO audit_events"),
    ),
  );
  assert.doesNotMatch(
    allAuditPayloads,
    /Sensitive Role Name PII|Sensitive Role Update PII|operator@example\.test/u,
  );
});

test("a role from another tenant is denied before binding mutation", async () => {
  const database = databaseFor((sql) => {
    if (sql.startsWith("SELECT permissions FROM custom_roles"))
      return { rows: [] };
    return undefined;
  });
  await assert.rejects(
    () =>
      new ScopedRbacController(database).bind(request(principal), {
        role_id: "50000000-0000-4000-8000-000000000001",
        user_id: actorId,
        scope: "TEAM",
        scope_id: "team-a",
      }),
    /Cannot grant a capability you do not hold/u,
  );
  const roleLookup = database.calls.find(({ sql }) =>
    sql.startsWith("SELECT permissions FROM custom_roles"),
  );
  assert.match(roleLookup.sql, /tenant_id=\$1/u);
  assert.equal(roleLookup.values[0], tenantId);
  assert.equal(database.maxConcurrentTransactions, 1);
  assert.equal(
    denialAuditCalls(
      database.calls,
      "authorization.binding_denied",
      "capability_escalation_denied",
    ).length,
    1,
  );
});
