import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  APP_GUARD,
  NestFactory,
} from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { AuthGuard } from "../services/control-api/dist/auth.guard.js";
import { AuthService } from "../services/control-api/dist/auth.service.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import { ScopedRbacController } from "../services/control-api/dist/scoped-rbac.controller.js";

export async function verifyScopedRbac(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const tenant = randomUUID(),
    other = randomUUID();
  const delegate = randomUUID(),
    member = randomUUID(),
    manager = randomUUID(),
    foreign = randomUUID();
  const writer = randomUUID(),
    invite = randomUUID(),
    settings = randomUUID(),
    foreignRole = randomUUID();
  const teamB = randomUUID(),
    mailbox = randomUUID(),
    foreignBinding = randomUUID();
  const originalUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  const database = new DatabaseService();
  if (originalUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalUrl;

  // Only the identity provider is stubbed. Membership, active grants and RLS use the runtime connection.
  const auth = Object.assign(Object.create(AuthService.prototype), {
    database,
    verify: async (subject) => ({
      subject,
      authenticationMethods: ["mfa"],
      authenticatedAt: Math.floor(Date.now() / 1000),
    }),
  });
  class HttpModule {}
  Module({
    controllers: [ScopedRbacController],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: AuthService, useValue: auth },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: PermissionGuard },
    ],
  })(HttpModule);
  const app = await NestFactory.create(HttpModule, new FastifyAdapter(), {
    logger: false,
  });
  await admin.connect();
  try {
    await app.init();
    for (const id of [tenant, other]) {
      await admin.query(
        "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic', $2,'ACTIVE')",
        [id, "rbac-" + id],
      );
      await admin.query(
        "INSERT INTO tenant_settings(tenant_id) VALUES($1) ON CONFLICT DO NOTHING",
        [id],
      );
    }
    for (const id of [delegate, member, manager, foreign]) {
      await admin.query(
        "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Synthetic')",
        [id, id, id + "@example.test"],
      );
      await admin.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,$3,'ACTIVE')",
        [
          id === foreign ? other : tenant,
          id,
          id === manager ? "tenant_admin" : "agent",
        ],
      );
    }
    for (const [id, permissions] of [
      [writer, ["team:write", "team:invite"]],
      [invite, ["team:invite"]],
      [settings, ["settings:write"]],
      [foreignRole, ["team:invite"]],
    ]) {
      const owner = id === foreignRole ? foreign : manager;
      await admin.query(
        "INSERT INTO custom_roles(id,tenant_id,name,permissions,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$5)",
        [id, id === foreignRole ? other : tenant, id, permissions, owner],
      );
    }
    const grant = randomUUID();
    for (const [id, user, role, scope, scopeId] of [
      [grant, delegate, writer, "TEAM", "a"],
      [teamB, member, invite, "TEAM", "b"],
      [mailbox, member, settings, "MAILBOX", "a"],
      [foreignBinding, foreign, foreignRole, "TEAM", "a"],
    ]) {
      await admin.query(
        "INSERT INTO scoped_role_bindings(id,tenant_id,user_id,role_id,scope,scope_id,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$3,$3)",
        [id, user === foreign ? other : tenant, user, role, scope, scopeId],
      );
    }
    const body = {
      scope: "TEAM",
      scope_id: "a",
      user_id: member,
      role_id: invite,
    };
    const send = (
      method,
      path,
      payload,
      actor = delegate,
      workspace = tenant,
    ) =>
      app.inject({
        method,
        url: "/v1/authorization/" + path,
        payload,
        headers: {
          authorization: "Bearer " + actor,
          "x-wasalx-tenant-id": workspace,
        },
      });
    for (const [table, id] of [
      ["custom_roles", writer],
      ["scoped_role_bindings", grant],
    ]) {
      await assert.rejects(
        admin.query(`UPDATE ${table} SET updated_by=$1 WHERE id=$2`, [
          foreign,
          id,
        ]),
        { code: "23503" },
      );
    }
    assert.equal((await send("GET", "roles")).statusCode, 403);
    assert.deepEqual(
      (
        await admin.query(
          "SELECT action, outcome, failure_code FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND target_type='authorization'",
          [tenant, delegate],
        )
      ).rows,
      [
        {
          action: "permission.denied",
          outcome: "DENIED",
          failure_code: "permission_denied",
        },
      ],
    );
    const made = await send(
      "POST",
      "roles",
      {
        name: "Synthetic reader",
        permissions: ["team:read"],
      },
      manager,
    );
    assert.equal(made.statusCode, 201);
    const catalog = await send("GET", "roles", undefined, manager);
    assert.equal(catalog.statusCode, 200);
    assert.deepEqual(
      catalog
        .json()
        .items.map((row) => row.id)
        .sort(),
      [writer, invite, settings, made.json().id].sort(),
    );
    const create = await send("POST", "bindings", body);
    // A built-in tenant admin has team:write but lacks settings:write on this mailbox.
    const steal = await send(
      "PATCH",
      "bindings/" + mailbox,
      { ...body, user_id: manager },
      manager,
    );
    assert.deepEqual(
      { teamCreate: create.statusCode, mailboxTakeover: steal.statusCode },
      { teamCreate: 201, mailboxTakeover: 403 },
      create.body + " " + steal.body,
    );
    assert.deepEqual(
      (
        await admin.query(
          "SELECT action, target_id, outcome, failure_code, new_value FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND target_type='authorization' AND target_id=$3",
          [tenant, manager, mailbox],
        )
      ).rows,
      [
        {
          action: "authorization.binding_denied",
          target_id: mailbox,
          outcome: "DENIED",
          failure_code: "scope_delegation_denied",
          new_value: {
            target_type: "scoped_role_binding",
            reason: "persisted_scope",
            scope: "MAILBOX",
          },
        },
      ],
    );
    const roleEscalation = await send(
      "POST",
      "roles",
      {
        name: "Escalated Role Secret",
        permissions: ["settings:write"],
      },
      manager,
    );
    assert.equal(roleEscalation.statusCode, 403, roleEscalation.body);
    assert.deepEqual(
      (
        await admin.query(
          "SELECT action, target_id, outcome, failure_code, new_value FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND target_type='authorization' AND action='authorization.role_denied'",
          [tenant, manager],
        )
      ).rows,
      [
        {
          action: "authorization.role_denied",
          target_id: tenant,
          outcome: "DENIED",
          failure_code: "capability_escalation_denied",
          new_value: {
            target_type: "custom_role",
            scope: "TENANT",
            permissions: ["settings:write"],
          },
        },
      ],
    );
    const { id } = create.json();
    assert.ok(id);
    const path = "bindings/" + id;
    const changed = { ...body, user_id: manager };
    for (const [method, route, payload, actor, workspace] of [
      ["PATCH", "bindings/" + teamB, changed],
      ["POST", "bindings/" + teamB + "/revoke", body],
      ["PATCH", path, { ...changed, scope_id: "b" }],
      ["POST", "bindings", { ...body, scope: "MAILBOX" }],
      ["POST", "bindings", { ...body, scope: "TENANT" }],
      ["POST", "roles", { name: "Elevated", permissions: ["team:write"] }],
      ["POST", "bindings", { ...body, role_id: settings }],
      ["PATCH", path, { ...changed, role_id: settings }],
      ["POST", "bindings", { ...body, role_id: foreignRole }],
      ["POST", "bindings", { ...body, user_id: foreign }],
      ["POST", "bindings", body, member],
      ["POST", "bindings", body, delegate, other],
      ["POST", "bindings/" + foreignBinding + "/revoke", {}],
      ["PATCH", path, { ...changed, expected_revision: 2 }],
    ]) {
      const response = await send(method, route, payload, actor, workspace);
      assert.equal(
        response.statusCode,
        403,
        method +
          " " +
          route +
          " " +
          JSON.stringify(payload) +
          " " +
          response.body,
      );
    }
    const crossTenant = await send(
      "PATCH",
      "bindings/" + foreignBinding,
      changed,
    );
    assert.equal(crossTenant.statusCode, 404);
    assert.deepEqual(
      (
        await admin.query(
          "SELECT action, target_id, outcome, failure_code, new_value FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND target_type='authorization' AND target_id=$3",
          [tenant, delegate, teamB],
        )
      ).rows,
      [
        {
          action: "authorization.binding_denied",
          target_id: teamB,
          outcome: "DENIED",
          failure_code: "scope_delegation_denied",
          new_value: {
            target_type: "scoped_role_binding",
            reason: "persisted_scope",
            scope: "TEAM",
          },
        },
      ],
    );
    const capabilityDenials = (
      await admin.query(
        "SELECT action, target_id, outcome, failure_code, new_value FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND target_type='authorization' AND failure_code='capability_escalation_denied' AND new_value->>'role_id'=$3 ORDER BY created_at, id",
        [tenant, delegate, settings],
      )
    ).rows;
    assert.deepEqual(capabilityDenials, [
      {
        action: "authorization.binding_denied",
        target_id: tenant,
        outcome: "DENIED",
        failure_code: "capability_escalation_denied",
        new_value: {
          target_type: "scoped_role_binding",
          scope: "TEAM",
          role_id: settings,
          user_id: member,
        },
      },
      {
        action: "authorization.binding_denied",
        target_id: id,
        outcome: "DENIED",
        failure_code: "capability_escalation_denied",
        new_value: {
          target_type: "scoped_role_binding",
          scope: "TEAM",
          role_id: settings,
          user_id: manager,
        },
      },
    ]);
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1 AND target_type='authorization' AND (new_value::text ILIKE '%Escalated Role Secret%' OR new_value::text ILIKE '%@example.test%')",
          [tenant],
        )
      ).rows[0].count,
      0,
    );
    const updated = await send("PATCH", path, changed);
    assert.equal(updated.statusCode, 200, updated.body);
    assert.deepEqual(updated.json(), { ...changed, id, revision: 2 });
    const revoked = await send("POST", path + "/revoke", {});
    assert.equal(revoked.statusCode, 201, revoked.body);
    assert.deepEqual(revoked.json(), { ...changed, id, revision: 3 });
    assert.deepEqual(
      (
        await admin.query(
          "SELECT action,previous_value->>'user_id' AS before,new_value->>'user_id' AS after FROM audit_events WHERE tenant_id=$1 AND target_type='scoped_role_binding' AND actor_id=$2 ORDER BY new_value->>'revision'",
          [tenant, delegate],
        )
      ).rows,
      [
        {
          action: "authorization.binding_created",
          before: null,
          after: member,
        },
        {
          action: "authorization.binding_updated",
          before: member,
          after: manager,
        },
        {
          action: "authorization.binding_revoked",
          before: manager,
          after: manager,
        },
      ],
    );
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM scoped_role_bindings WHERE id=ANY($1) AND revision=1 AND state='ACTIVE'",
          [[teamB, mailbox, foreignBinding]],
        )
      ).rows[0].count,
      3,
    );
    await admin.query(
      "UPDATE scoped_role_bindings SET state='REVOKED' WHERE id=$1",
      [grant],
    );
    assert.equal((await send("POST", "bindings", body)).statusCode, 403);

    // Departed or disabled creators must not make custom roles or bindings irrevocable,
    // while active membership remains strictly enforced on updated_by, modified created_by, and inserts.
    const departedCreator = randomUUID();
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,'Synthetic')",
      [departedCreator, departedCreator, departedCreator + "@example.test"],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,'tenant_admin','ACTIVE')",
      [tenant, departedCreator],
    );
    const createdByDeparted = await send(
      "POST",
      "roles",
      { name: "Departed creator role", permissions: ["team:read"] },
      departedCreator,
    );
    assert.equal(createdByDeparted.statusCode, 201, createdByDeparted.body);
    const departedRoleId = createdByDeparted.json().id;
    const bindingByDeparted = await send(
      "POST",
      "bindings",
      {
        scope: "TEAM",
        scope_id: "c",
        user_id: member,
        role_id: departedRoleId,
      },
      departedCreator,
    );
    assert.equal(bindingByDeparted.statusCode, 201, bindingByDeparted.body);
    const departedBindingId = bindingByDeparted.json().id;

    await admin.query(
      "UPDATE tenant_memberships SET state='SUSPENDED' WHERE tenant_id=$1 AND user_id=$2",
      [tenant, departedCreator],
    );
    const updatedAfterSuspend = await send(
      "PATCH",
      "roles/" + departedRoleId,
      {
        name: "Updated after suspend",
        permissions: ["team:read", "team:invite"],
        expected_revision: 1,
      },
      manager,
    );
    assert.equal(updatedAfterSuspend.statusCode, 200, updatedAfterSuspend.body);
    assert.equal(updatedAfterSuspend.json().revision, 2);
    const updatedBindingAfterSuspend = await send(
      "PATCH",
      "bindings/" + departedBindingId,
      {
        scope: "TEAM",
        scope_id: "c",
        user_id: manager,
        role_id: departedRoleId,
        expected_revision: 1,
      },
      manager,
    );
    assert.equal(
      updatedBindingAfterSuspend.statusCode,
      200,
      updatedBindingAfterSuspend.body,
    );
    assert.equal(updatedBindingAfterSuspend.json().revision, 2);

    await admin.query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
      [tenant, departedCreator],
    );
    const revokedBindingAfterRemoval = await send(
      "POST",
      "bindings/" + departedBindingId + "/revoke",
      { expected_revision: 2 },
      manager,
    );
    assert.equal(
      revokedBindingAfterRemoval.statusCode,
      201,
      revokedBindingAfterRemoval.body,
    );
    assert.equal(revokedBindingAfterRemoval.json().revision, 3);
    const revokedRoleAfterRemoval = await send(
      "POST",
      "roles/" + departedRoleId + "/revoke",
      { expected_revision: 2 },
      manager,
    );
    assert.equal(
      revokedRoleAfterRemoval.statusCode,
      201,
      revokedRoleAfterRemoval.body,
    );
    assert.equal(revokedRoleAfterRemoval.json().revision, 3);

    for (const [table, rowId, existingRowId] of [
      ["custom_roles", departedRoleId, writer],
      ["scoped_role_bindings", departedBindingId, grant],
    ]) {
      await assert.rejects(
        admin.query(`UPDATE ${table} SET updated_by=$1 WHERE id=$2`, [
          departedCreator,
          rowId,
        ]),
        { code: "23503" },
      );
      await assert.rejects(
        admin.query(`UPDATE ${table} SET created_by=$1 WHERE id=$2`, [
          foreign,
          rowId,
        ]),
        { code: "23503" },
      );
      await assert.rejects(
        admin.query(`UPDATE ${table} SET created_by=$1 WHERE id=$2`, [
          departedCreator,
          existingRowId,
        ]),
        { code: "23503" },
      );
    }
    await assert.rejects(
      admin.query(
        "INSERT INTO custom_roles(tenant_id,name,permissions,created_by,updated_by) VALUES($1,$2,$3,$4,$5)",
        [
          tenant,
          "Inactive creator insert",
          ["team:read"],
          departedCreator,
          manager,
        ],
      ),
      { code: "23503" },
    );
    await assert.rejects(
      admin.query(
        "INSERT INTO scoped_role_bindings(tenant_id,user_id,role_id,scope,scope_id,created_by,updated_by) VALUES($1,$2,$3,'TEAM','d',$4,$5)",
        [tenant, member, invite, departedCreator, manager],
      ),
      { code: "23503" },
    );
  } finally {
    await app.close();
    await admin.end();
  }
}
