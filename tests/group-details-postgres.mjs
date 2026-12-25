import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  GroupWorkspaceController,
  ZammadGroupWorkspaceController,
} from "../services/control-api/dist/group-workspace.controller.js";

/** The owner, tags and note of a group, on real tables as the application role. Everything rolls back. */
export async function verifyGroupDetails(adminUrl) {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  const scope = (tenantId) =>
    client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  const withTenant = async (tenantId, operation) => {
    await client.query("SAVEPOINT request");
    try {
      await scope(tenantId);
      await client.query("SET LOCAL ROLE wasalx_app");
      const result = await operation(client);
      await client.query("RESET ROLE");
      return result;
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT request");
      throw error;
    }
  };
  const rows = (tenantId, sql, values) =>
    withTenant(
      tenantId,
      async () => (await client.query(sql, values ?? [])).rows,
    );
  const refused = (promise, status) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.getStatus?.(), status, error.message);
      return true;
    });
  const database = { withTenant, rows };
  const controller = new GroupWorkspaceController(database);
  const seed = async () => {
    const [tenantId, connectionId, groupId, otherGroupId, admin, member] =
      Array.from({ length: 6 }, () => randomUUID());
    await scope(tenantId);
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$2,'ACTIVE')",
      [tenantId, `group-details-${tenantId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO tenant_settings (tenant_id,group_workspace_enabled) VALUES ($1,true)
       ON CONFLICT (tenant_id) DO UPDATE SET group_workspace_enabled=true`,
      [tenantId],
    );
    for (const [id, role, name] of [
      [admin, "tenant_owner", "Group Admin"],
      [member, "agent", "Group Member"],
    ]) {
      await client.query(
        "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$1::uuid::text,$2,$3)",
        [id, `${id}@example.test`, name],
      );
      await client.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role,state) VALUES ($1,$2,$3,'ACTIVE')",
        [tenantId, id, role],
      );
    }
    await client.query(
      "INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference) VALUES ($1,$2,'Details number','WAHA','GOWS','WORKING',$3)",
      [
        connectionId,
        tenantId,
        `secret://${tenantId}/connections/${connectionId}/waha`,
      ],
    );
    for (const [id, name, visibility] of [
      [groupId, "Branches", "ALL_AGENTS"],
      [otherGroupId, "Private branch", "RESTRICTED"],
    ]) {
      await client.query(
        "INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name) VALUES ($1,$2,$3,$4,$5)",
        [id, tenantId, connectionId, `${id}@g.us`, name],
      );
      await client.query(
        "INSERT INTO group_workspace_settings (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by) VALUES ($1,$2,true,now(),30,$3,$4)",
        [tenantId, id, visibility, admin],
      );
    }
    const as = (role, userId = admin) => ({
      id: "group-details",
      principal: { tenantId, userId, role },
    });
    return { tenantId, groupId, otherGroupId, admin, member, as };
  };

  try {
    await client.query("BEGIN");
    const here = await seed();
    const there = await seed();
    const owner = here.as("tenant_owner");
    const read = async (request = owner) =>
      (await controller.group(request, here.groupId)).details;
    const save = (body, request = owner) =>
      controller.updateDetails(request, here.groupId, {
        ownerUserId: here.member,
        tags: ["VIP", "شريك"],
        note: "Call the branch first\r\nthen write",
        expectedVersion: 0,
        ...body,
      });

    assert.deepEqual(await read(), {
      version: 0,
      owner: null,
      tags: [],
      note: null,
    });
    const saved = await save();
    assert.deepEqual(saved, {
      version: 1,
      owner: { id: here.member, name: "Group Member" },
      tags: ["VIP", "شريك"],
      note: "Call the branch first\nthen write",
    });
    assert.deepEqual(await read(), saved);
    assert.deepEqual(await save(), saved, "The same request changes nothing");
    await refused(save({ note: "Older form" }), 409);
    await refused(save({ note: "Newer than saved", expectedVersion: 7 }), 409);

    // Only an active member of this workspace can own the group.
    const change = { note: "Second note", expectedVersion: 1 };
    await refused(save({ ...change, ownerUserId: there.member }), 400);
    await refused(save({ ...change, ownerUserId: randomUUID() }), 400);
    for (const invalid of [
      { ownerUserId: "someone" },
      { tags: "VIP" },
      { tags: ["VIP", "VIP"] },
      { tags: [" "] },
      { tags: ["a".repeat(251)] },
      { tags: Array.from({ length: 51 }, (_, index) => `tag ${index}`) },
      { note: "a".repeat(501) },
      { note: "a\u0000b" },
    ])
      await refused(save({ ...change, ...invalid }), 400);
    const second = await save(change);
    assert.equal(second.version, 2);

    // The audit names the owner and tags, and says that the note changed without its text.
    const audit = await rows(
      here.tenantId,
      "SELECT actor_id,previous_value,new_value FROM audit_events WHERE action='group_workspace.details_updated' AND target_id=$1 ORDER BY (new_value->>'version')::int",
      [here.groupId],
    );
    assert.equal(audit.length, 2);
    assert.equal(audit[0].actor_id, here.admin);
    assert.deepEqual(audit[1].new_value, {
      owner_user_id: here.member,
      tags: ["VIP", "شريك"],
      version: 2,
      note_changed: true,
    });
    assert.doesNotMatch(JSON.stringify(audit), /branch first|Second note/u);

    // Another workspace can neither read nor change the group.
    const foreign = there.as("tenant_owner", there.admin);
    await refused(controller.group(foreign, here.groupId), 404);
    await refused(save({ expectedVersion: 2 }, foreign), 404);
    assert.deepEqual(
      await rows(there.tenantId, "SELECT * FROM group_details"),
      [],
    );
    await assert.rejects(
      withTenant(there.tenantId, () =>
        client.query(
          "INSERT INTO group_details (tenant_id,whatsapp_group_id) VALUES ($1,$2)",
          [there.tenantId, here.groupId],
        ),
      ),
      { code: "23503" },
    );

    // The setup shows them to people who can change groups. Everyone else reads them in Inbox.
    for (const role of ["supervisor", "agent", "auditor"])
      assert.equal(await read(here.as(role)), undefined, role);
    await controller.updateDetails(owner, here.otherGroupId, {
      ownerUserId: null,
      tags: ["Hidden"],
      note: "Hidden note",
      expectedVersion: 0,
    });
    const inbox = new ZammadGroupWorkspaceController(database, {
      verify: async () => ({
        tenantId: here.tenantId,
        instanceId: randomUUID(),
        userId: "77",
        groupIds: [],
        groupAdmin: false,
      }),
    });
    const listed = await inbox.groups("synthetic");
    assert.deepEqual(
      listed.items.map((item) => [item.id, item.details]),
      [
        [
          here.groupId,
          {
            owner: "Group Member",
            tags: ["VIP", "شريك"],
            note: "Second note",
          },
        ],
      ],
    );
    const chats = await inbox.conversations("synthetic", { limit: 10 });
    assert.deepEqual(
      chats.items.map((item) => [item.id, item.tags]),
      [[here.groupId, ["VIP", "شريك"]]],
    );

    // Leaving or being suspended clears the owner, and an open form cannot put the person back.
    const membership = (sql) =>
      withTenant(here.tenantId, () =>
        client.query(`${sql} WHERE tenant_id=$1 AND user_id=$2`, [
          here.tenantId,
          here.member,
        ]),
      );
    const setState = (state) =>
      membership(
        `UPDATE tenant_memberships SET state='${state}',version=version+1`,
      );
    await setState("SUSPENDED");
    assert.deepEqual(await read(), { ...second, version: 3, owner: null });
    await refused(save({ expectedVersion: 3 }), 400);
    await setState("ACTIVE");
    await refused(save({ expectedVersion: 2 }), 409);
    assert.equal((await save({ expectedVersion: 3 })).owner.id, here.member);
    await membership("DELETE FROM tenant_memberships");
    const left = await read();
    assert.deepEqual(
      [left.version, left.owner, left.tags.length],
      [5, null, 2],
    );
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
}
