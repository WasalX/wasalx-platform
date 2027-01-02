import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { Client } from "pg";
import { Controller, Module, Post, Req } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { APP_GUARD, NestFactory } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { AuthGuard } from "../services/control-api/dist/auth.guard.js";
import { AuthService } from "../services/control-api/dist/auth.service.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { PermissionGuard, Requires, RequiresBindingDelegation } from "../services/control-api/dist/permission.guard.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

function insertRole(
  client,
  tenant,
  creator,
  {
    id = randomUUID(),
    name = id,
    permissions = ["team:read"],
    updater = creator,
  } = {},
) {
  return client.query(
    `INSERT INTO custom_roles(id,tenant_id,name,permissions,created_by,updated_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [id, tenant, name, permissions, creator, updater],
  );
}

function insertBinding(
  client,
  tenant,
  creator,
  { user, role, scope = "TENANT", scopeId = null, updater = creator },
) {
  return client.query(
    `INSERT INTO scoped_role_bindings(tenant_id,user_id,role_id,scope,scope_id,created_by,updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [tenant, user, role, scope, scopeId, creator, updater],
  );
}

async function addMember(admin, tenant, role) {
  const id = randomUUID();
  await admin.query(
    "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Synthetic')",
    [id, id, id + "@example.test"],
  );
  await admin.query(
    "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,$3,'ACTIVE')",
    [tenant, id, role],
  );
  return id;
}

async function seedWorkspace(admin, tenant, seed) {
  return withFixtureTenant(admin, tenant, async () => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic',$2,'ACTIVE')",
      [tenant, "rbac-" + tenant],
    );
    return seed();
  });
}

// The HTTP scenarios can start with the same grants in two fresh workspaces.
export async function seedScopedRbac(admin) {
  const tenant = randomUUID(),
    other = randomUUID();
  const local = await seedWorkspace(admin, tenant, async () => {
    const manager = await addMember(admin, tenant, "tenant_admin");
    const delegate = await addMember(admin, tenant, "agent");
    const member = await addMember(admin, tenant, "agent");
    const writer = randomUUID(),
      invite = randomUUID(),
      settings = randomUUID();
    for (const [id, permissions] of [
      [writer, ["team:write", "team:invite"]],
      [invite, ["team:invite"]],
      [settings, ["settings:write"]],
    ]) {
      await insertRole(admin, tenant, manager, { id, permissions });
    }
    const grants = {};
    for (const [key, user, role, scope, scopeId] of [
      ["grant", delegate, writer, "TEAM", "a"],
      ["teamB", member, invite, "TEAM", "b"],
      ["mailbox", member, settings, "MAILBOX", "a"],
    ]) {
      const {
        rows: [binding],
      } = await insertBinding(admin, tenant, user, {
        user,
        role,
        scope,
        scopeId,
      });
      grants[key] = binding.id;
    }
    return {
      tenant,
      manager,
      delegate,
      member,
      writer,
      invite,
      settings,
      ...grants,
    };
  });
  return seedWorkspace(admin, other, async () => {
    const foreign = await addMember(admin, other, "agent");
    const foreignRole = randomUUID();
    await insertRole(admin, other, foreign, {
      id: foreignRole,
      permissions: ["team:invite"],
    });
    const {
      rows: [binding],
    } = await insertBinding(admin, other, foreign, {
      user: foreign,
      role: foreignRole,
      scope: "TEAM",
      scopeId: "a",
    });
    return {
      ...local,
      other,
      foreign,
      foreignRole,
      foreignBinding: binding.id,
    };
  });
}

async function verifyIsolation(app, f) {
  const { tenant, other, foreign, foreignRole, foreignBinding, manager } = f;
  for (const [table, localId, otherId] of [
    ["custom_roles", f.writer, foreignRole],
    ["scoped_role_bindings", f.grant, foreignBinding],
  ]) {
    const privileges = await app.query(
      "SELECT has_table_privilege('wasalx_provisioner',$1::text,'SELECT,INSERT,UPDATE,DELETE') AS provisioner",
      [table],
    );
    assert.deepEqual(privileges.rows, [{ provisioner: false }]);
    const read = () =>
      app.query(`SELECT id FROM ${table} WHERE id IN ($1,$2)`, [
        localId,
        otherId,
      ]);
    await assert.rejects(read, { code: "42501" });
    for (const [workspace, visible, hidden] of [
      [tenant, localId, otherId],
      [other, otherId, localId],
    ]) {
      await withFixtureTenant(app, workspace, async () => {
        assert.deepEqual((await read()).rows, [{ id: visible }]);
        const update = await app.query(
          `UPDATE ${table} SET revision=revision+1 WHERE id=$1`,
          [hidden],
        );
        assert.equal(update.rowCount, 0);
      });
    }
    await assert.rejects(
      withFixtureTenant(app, tenant, () =>
        app.query(`DELETE FROM ${table} WHERE id=$1`, [localId]),
      ),
      { code: "42501" },
    );
  }
  // Every foreign key and actor below is valid in the destination tenant.
  await assert.rejects(
    withFixtureTenant(app, tenant, () => insertRole(app, other, foreign)),
    { code: "42501" },
  );
  await assert.rejects(
    withFixtureTenant(app, tenant, () =>
      insertBinding(app, other, foreign, { user: foreign, role: foreignRole }),
    ),
    { code: "42501" },
  );
  for (const [user, role, column] of [
    [foreign, f.writer, "user_id"],
    [f.member, foreignRole, "role_id"],
  ]) {
    await assert.rejects(
      withFixtureTenant(app, tenant, () =>
        insertBinding(app, tenant, manager, { user, role }),
      ),
      {
        code: "23503",
        constraint: `scoped_role_bindings_tenant_id_${column}_fkey`,
      },
    );
  }
}

async function verifyConstraints(app, f) {
  const { tenant, manager, member, invite } = f;
  const bind = (scope, scopeId) =>
    withFixtureTenant(app, tenant, () =>
      insertBinding(app, tenant, manager, {
        user: member,
        role: invite,
        scope,
        scopeId,
      }),
    );
  await assert.rejects(
    withFixtureTenant(app, tenant, () =>
      insertRole(app, tenant, manager, { name: invite }),
    ),
    { code: "23505" },
  );
  await assert.rejects(
    withFixtureTenant(app, tenant, () =>
      insertRole(app, tenant, manager, {
        permissions: ["team:read", "unknown:write"],
      }),
    ),
    { code: "23514" },
  );
  for (const [scope, scopeId] of [
    ["TENANT", "b"],
    ["TEAM", null],
    ["MAILBOX", ""],
    ["TEAM", " a"],
    ["MAILBOX", "a".repeat(129)],
    ["UNKNOWN", "b"],
  ]) {
    await assert.rejects(bind(scope, scopeId), { code: "23514" });
  }
  await assert.rejects(bind("TEAM", "b"), { code: "23505" });
  await bind("MAILBOX", "b");
  const {
    rows: [first],
  } = await bind("TENANT", null);
  await assert.rejects(bind("TENANT", null), { code: "23505" });
  await withFixtureTenant(app, tenant, async () => {
    assert.equal(
      (
        await app.query(
          "UPDATE scoped_role_bindings SET state='REVOKED',updated_by=$1 WHERE id=$2",
          [manager, first.id],
        )
      ).rowCount,
      1,
    );
  });
  const {
    rows: [replacement],
  } = await bind("TENANT", null);
  assert.notEqual(replacement.id, first.id);
}

async function verifyActorGuards(admin, app, f) {
  const { tenant, manager, member, invite, foreign } = f;
  const queryTenant = (sql, values) =>
    withFixtureTenant(app, tenant, () => app.query(sql, values));
  const actorError = {
    code: "23503",
    message: "tenant actor must be an active member of its tenant",
  };
  const creator = await withFixtureTenant(admin, tenant, () =>
    addMember(admin, tenant, "tenant_admin"),
  );
  const {
    rows: [role],
  } = await withFixtureTenant(app, tenant, () =>
    insertRole(app, tenant, creator),
  );
  const {
    rows: [binding],
  } = await withFixtureTenant(app, tenant, () =>
    insertBinding(app, tenant, creator, { user: member, role: role.id }),
  );
  const family = randomUUID();
  await withFixtureTenant(admin, tenant, async () => {
    await admin.query(
      "INSERT INTO rule_families(id,tenant_id,name,created_by) VALUES($1,$2,'Existing guard',$3)",
      [family, tenant, creator],
    );
    assert.equal(
      (
        await admin.query(
          "UPDATE tenant_memberships SET state='SUSPENDED' WHERE tenant_id=$1 AND user_id=$2",
          [tenant, creator],
        )
      ).rowCount,
      1,
    );
  });
  // A shared-function exemption would also relax this unrelated table.
  await assert.rejects(
    withFixtureTenant(admin, tenant, () =>
      admin.query(
        "UPDATE rule_families SET created_by=created_by WHERE id=$1",
        [family],
      ),
    ),
    actorError,
  );

  const targets = [
    ["custom_roles", role.id, f.writer, "ARCHIVED"],
    ["scoped_role_bindings", binding.id, f.grant, "REVOKED"],
  ];
  for (const [table, id] of targets) {
    // Even a write omitting updated_by cannot retain a now-inactive updater.
    await assert.rejects(
      queryTenant(`UPDATE ${table} SET revision=revision+1 WHERE id=$1`, [id]),
      actorError,
    );
    const change =
      table === "custom_roles" ? "name='Updated role'" : "user_id=$1";
    const result = await queryTenant(
      `UPDATE ${table} SET ${change},revision=revision+1,updated_by=$1 WHERE id=$2
       RETURNING created_by,updated_by,revision::int`,
      [manager, id],
    );
    assert.deepEqual(result.rows, [
      { created_by: creator, updated_by: manager, revision: 2 },
    ]);
  }

  // Moving a row changes the context of its creator, even when the UUID is unchanged.
  for (const [sql, values] of [
    [
      "UPDATE custom_roles SET tenant_id=$1,updated_by=$2 WHERE id=$3",
      [f.other, foreign, role.id],
    ],
    [
      "UPDATE scoped_role_bindings SET tenant_id=$1,user_id=$2,updated_by=$2,role_id=$3 WHERE id=$4",
      [f.other, foreign, f.foreignRole, binding.id],
    ],
  ]) {
    await assert.rejects(
      withFixtureTenant(admin, tenant, () => admin.query(sql, values)),
      actorError,
    );
  }

  for (const state of ["SUSPENDED", "REMOVED"]) {
    if (state === "REMOVED") {
      const removal = await withFixtureTenant(admin, tenant, () =>
        admin.query(
          "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
          [tenant, creator],
        ),
      );
      assert.equal(removal.rowCount, 1);
    }
    for (const invalid of state === "SUSPENDED"
      ? [creator, foreign]
      : [creator]) {
      for (const [table, id, existing] of targets) {
        await assert.rejects(
          queryTenant(`UPDATE ${table} SET updated_by=$1 WHERE id=$2`, [
            invalid,
            id,
          ]),
          actorError,
        );
        await assert.rejects(
          queryTenant(`UPDATE ${table} SET created_by=$1 WHERE id=$2`, [
            invalid,
            existing,
          ]),
          actorError,
        );
      }
      for (const [createdBy, updater] of [
        [invalid, manager],
        [manager, invalid],
      ]) {
        await assert.rejects(
          withFixtureTenant(app, tenant, () =>
            insertRole(app, tenant, createdBy, { updater }),
          ),
          actorError,
        );
        await assert.rejects(
          withFixtureTenant(app, tenant, () =>
            insertBinding(app, tenant, createdBy, {
              user: member,
              role: invite,
              scope: "TEAM",
              scopeId: "c",
              updater,
            }),
          ),
          actorError,
        );
      }
    }
  }
  for (const [table, id, , state] of targets) {
    const result = await queryTenant(
      `UPDATE ${table} SET state=$1,updated_by=$2,revision=revision+1 WHERE id=$3
       RETURNING state,created_by,updated_by,revision::int`,
      [state, manager, id],
    );
    assert.deepEqual(result.rows, [
      { state, created_by: creator, updated_by: manager, revision: 3 },
    ]);
  }
}

export async function verifyScopedRbac(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  try {
    await Promise.all([admin.connect(), app.connect()]);
    const fixture = await seedScopedRbac(admin);
    await verifyIsolation(app, fixture);
    await verifyConstraints(app, fixture);
    await verifyActorGuards(admin, app, fixture);
    await verifyDelegation(admin, appUrl, fixture);
  } finally {
    await Promise.all([admin.end(), app.end()]);
  }
}

// Test-only handlers exercise real guards without exposing mutation endpoints.
class Probe {
  propose(request) { return request.principal.scopedCapabilities; }
  move() { return true; }
  stored() { return true; }
  ordinary() { return true; }
}
Controller("probe")(Probe);
Req()(Probe.prototype, "propose", 0);
for (const [method, path, policy] of [
  ["propose", "propose", RequiresBindingDelegation("requestedBinding")],
  ["move", "move/:id", RequiresBindingDelegation("updatedBinding")],
  ["stored", "stored/:id", RequiresBindingDelegation("storedBinding")],
  ["ordinary", "ordinary", Requires("team:write")],
]) {
  const descriptor = Object.getOwnPropertyDescriptor(Probe.prototype, method);
  Post(path)(Probe.prototype, method, descriptor);
  policy(Probe.prototype, method, descriptor);
}

async function verifyDelegation(admin, appUrl, f) {
  const previous = process.env.DATABASE_URL;
  let database;
  try {
    process.env.DATABASE_URL = appUrl;
    database = new DatabaseService();
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
  const now = 1_800_000_000;
  // Only signature verification is substituted. Membership, MFA policy,
  // permissions, RLS and denial writes all use the runtime connection.
  const auth = Object.assign(Object.create(AuthService.prototype), {
    database,
    verify: async token => {
      const [subject, method] = token.split(".");
      return {
        subject,
        authenticationMethods: [method === "stale" ? "mfa" : method],
        authenticatedAt: method === "stale" ? now - 3600 : now,
      };
    },
  });
  class HttpModule {}
  Module({
    controllers: [Probe],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: AuthService, useValue: auth },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: PermissionGuard },
    ],
  })(HttpModule);
  const app = await NestFactory.create(HttpModule, new FastifyAdapter(), { logger: false });
  const clock = mock.method(Date, "now", () => now * 1000);
  try {
    await app.init();
    const { tenant, member, delegate, manager, invite, settings } = f;
    const team = { scope: "TEAM", scope_id: "a", user_id: member, role_id: invite };
    const mailbox = { ...team, scope: "MAILBOX", role_id: settings };
    const send = async (status, path, payload = team, actor = delegate, method = "mfa", workspace = tenant) => {
      const response = await app.inject({
        method: "POST",
        url: "/probe/" + path,
        payload,
        headers: {
          authorization: "Bearer " + actor + "." + method,
          "x-wasalx-tenant-id": workspace,
        },
      });
      assert.equal(response.statusCode, status, path + " " + response.body);
      return response.json();
    };
    assert.deepEqual(await send(201, "propose"), [
      { scope: "TEAM", scopeId: "a", permissions: ["team:write", "team:invite"] },
    ]);
    await send(403, "propose?scope_id=a", {
      ...team, scope_id: "b", scopedCapabilities: [{ scope: "TEAM", scopeId: "b", permissions: ["team:write"] }],
    });
    const denials = workspace => withFixtureTenant(admin, workspace, async () =>
      (await admin.query(
        `SELECT action, outcome, failure_code, new_value FROM audit_events
          WHERE tenant_id=$1 AND actor_id=$2 AND target_type='authorization'`,
        [workspace, delegate],
      )).rows,
    );
    assert.deepEqual(await denials(tenant), [
      { action: "permission.denied", outcome: "DENIED", failure_code: "permission_denied", new_value: null },
    ]);
    assert.deepEqual(await denials(f.other), []);

    // The same verified user belongs to another workspace with no grant there.
    await withFixtureTenant(admin, f.other, () => admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,'agent','ACTIVE')",
      [f.other, delegate],
    ));
    await send(403, "propose", { ...team, user_id: f.foreign, role_id: f.foreignRole }, delegate, "mfa", f.other);
    assert.deepEqual(await denials(f.other), await denials(tenant));

    assert.equal((await send(403, "propose", team, delegate, "pwd")).code, "REAUTHENTICATION_REQUIRED");
    assert.equal((await send(403, "propose", team, delegate, "stale")).code, "REAUTHENTICATION_REQUIRED");
    await send(403, "propose", team, manager, "pwd");
    await send(403, "propose", { ...team, role_id: settings });
    await send(403, "propose", { ...team, role_id: f.foreignRole });
    await send(403, "propose", { ...team, user_id: f.foreign });
    await send(403, "propose", { ...team, scope: "TENANT", scope_id: null });
    await send(403, "propose", mailbox);
    await send(201, "propose", mailbox, member);
    await send(403, "propose", mailbox, manager);
    await send(201, "propose", team, manager);
    await send(403, "ordinary");
    await send(201, "ordinary", team, manager);
    await send(201, "stored/" + f.grant);
    await send(403, "stored/" + f.teamB);
    await send(403, "stored/" + f.foreignBinding, team, manager);
    await send(403, "stored/bad-id", team, manager);
    await send(403, "move/" + f.mailbox, team, manager);
    await send(403, "move/" + f.teamB);
    await send(403, "move/" + f.grant, { ...team, scope_id: "b" });
    await send(201, "move/" + f.grant);

    const tenantGrant = { ...team, scope: "TENANT", scope_id: null };
    await withFixtureTenant(admin, tenant, () => insertBinding(admin, tenant, manager, {
      user: delegate, role: f.writer,
    }));
    await send(201, "propose", tenantGrant);
    await send(403, "ordinary");
    await send(403, "propose", { ...team, scope_id: "b" });

    await withFixtureTenant(admin, tenant, () => admin.query(
      "UPDATE scoped_role_bindings SET state='REVOKED' WHERE tenant_id=$1 AND id=$2",
      [tenant, f.grant],
    ));
    await send(403, "propose");
    await send(403, "stored/" + f.grant, team, manager);
    await send(201, "propose", tenantGrant);
    await withFixtureTenant(admin, tenant, () => admin.query(
      "UPDATE custom_roles SET state='ARCHIVED' WHERE tenant_id=$1 AND id=$2",
      [tenant, f.writer],
    ));
    await send(403, "propose", tenantGrant);
  } finally {
    clock.mock.restore();
    await app.close();
  }
}
