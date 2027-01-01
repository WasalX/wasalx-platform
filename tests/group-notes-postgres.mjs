import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  addGroupNote,
  withGroupNotes,
} from "../services/control-api/dist/group-notes.js";
import { ZammadGroupWorkspaceController } from "../services/control-api/dist/group-workspace.controller.js";

/** Notes in a group chat, on real tables as the application role. Everything rolls back. */
export async function verifyGroupNotes(adminUrl) {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  const withTenant = async (tenantId, operation) => {
    await client.query("SAVEPOINT request");
    try {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenantId,
      ]);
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
  const database = { withTenant, rows };
  const refused = (promise, status) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.getStatus?.(), status, error.message);
      return true;
    });
  const at = (minutes) => new Date(Date.now() - minutes * 60_000);
  const seed = async () => {
    const [tenantId, connectionId, groupId, closedGroupId, writer, reader] =
      Array.from({ length: 6 }, () => randomUUID());
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      tenantId,
    ]);
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$2,'ACTIVE')",
      [tenantId, `group-notes-${tenantId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO tenant_settings (tenant_id,group_workspace_enabled) VALUES ($1,true)
       ON CONFLICT (tenant_id) DO UPDATE SET group_workspace_enabled=true`,
      [tenantId],
    );
    for (const [id, role] of [
      [writer, "agent"],
      [reader, "auditor"],
    ]) {
      await client.query(
        "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$1::uuid::text,$2,$3)",
        [id, `${id}@example.test`, `Synthetic ${role}`],
      );
      await client.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role,state) VALUES ($1,$2,$3,'ACTIVE')",
        [tenantId, id, role],
      );
    }
    await client.query(
      "INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference) VALUES ($1,$2,'Notes number','WAHA','GOWS','WORKING',$3)",
      [
        connectionId,
        tenantId,
        `secret://${tenantId}/connections/${connectionId}/waha`,
      ],
    );
    for (const [id, capture] of [
      [groupId, true],
      [closedGroupId, false],
    ]) {
      await client.query(
        "INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name) VALUES ($1,$2,$3,$4,'Branches')",
        [id, tenantId, connectionId, `${id}@g.us`],
      );
      await client.query(
        "INSERT INTO group_workspace_settings (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by) VALUES ($1,$2,$3,$4,30,'ALL_AGENTS',$5)",
        [tenantId, id, capture, at(600), writer],
      );
    }
    const say = async (minutes) => {
      const [event, id] = [randomUUID(), randomUUID()];
      await client.query(
        `INSERT INTO event_inbox (id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,processed_at)
         VALUES ($1,$2,$3,'WAHA',$1::uuid::text,'message','{}',repeat('0',64),'COMPLETE',now())`,
        [event, tenantId, connectionId],
      );
      await client.query(
        `INSERT INTO normalized_messages (id,tenant_id,connection_id,event_inbox_id,external_group_id,external_participant_id,
           external_message_id,participant_name,message_text,provider_timestamp,provider_metadata,history_captured_at)
         VALUES ($1,$2,$3,$4,$5,'12025550142@c.us',$1::uuid::text,'Synthetic sender',$6,$7,'{}',$7)`,
        [
          id,
          tenantId,
          connectionId,
          event,
          `${groupId}@g.us`,
          `Message ${minutes}`,
          at(minutes),
        ],
      );
      return id;
    };
    const request = (userId = writer) => ({
      id: "group-notes",
      principal: { tenantId, userId, role: "agent" },
    });
    return { tenantId, groupId, closedGroupId, writer, reader, say, request };
  };

  try {
    await client.query("BEGIN");
    const here = await seed();
    const there = await seed();
    const messages = [];
    for (const minutes of [50, 40, 30, 20, 10])
      messages.unshift(await here.say(minutes));
    let checked = 0;
    const write = (input, { request = here.request(), access } = {}) =>
      addGroupNote(
        database,
        request,
        {
          group_id: here.groupId,
          request_token: randomUUID(),
          text: "Ask the branch\r\nbefore noon",
          ...input,
        },
        access ?? (async () => checked++),
      );
    const inbox = new ZammadGroupWorkspaceController(database, {
      verify: async () => ({
        tenantId: here.tenantId,
        instanceId: randomUUID(),
        userId: "77",
        groupIds: [],
        groupAdmin: false,
      }),
    });
    const chats = async () =>
      (await inbox.conversations("synthetic", { limit: 10 })).items;

    // Every table of the database is counted, so a new way to send could not hide here.
    const tables = (
      await client.query(
        "SELECT quote_ident(relname) AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY 1",
      )
    ).rows;
    const counts = async () =>
      (
        await client.query(
          tables
            .map(
              ({ name }) =>
                `SELECT '${name}' AS name,count(*)::int AS count FROM ${name}`,
            )
            .join(" UNION ALL "),
        )
      ).rows;
    assert.ok(tables.some(({ name }) => name === "delivery_outbox"));
    const [before, chatsBefore] = [await counts(), await chats()];
    assert.equal(chatsBefore[0].unread_count, 5);
    const token = randomUUID();
    const { note } = await write({ request_token: token });
    assert.deepEqual(
      [note.id, note.author, note.text],
      [token, "Synthetic agent", "Ask the branch\nbefore noon"],
    );
    assert.equal(checked, 1);
    assert.deepEqual(await write({ request_token: token.toUpperCase() }), {
      note,
    });
    const after = new Map((await counts()).map((row) => [row.name, row.count]));
    assert.deepEqual(
      before
        .filter((row) => after.get(row.name) !== row.count)
        .map((row) => [row.name, after.get(row.name) - row.count])
        .sort(),
      [
        ["audit_events", 1],
        ["audit_target_events", 1],
        ["group_notes", 1],
      ],
      "A note adds only itself, one audit entry and its target lookup row, with no message, delivery, job or other event",
    );
    assert.deepEqual(
      await chats(),
      chatsBefore,
      "Unread, waiting time, preview and order stay as they were",
    );
    const audit = await rows(
      here.tenantId,
      `SELECT a.tenant_id,a.actor_type,a.actor_id,a.target_type,a.target_id,
              a.previous_value,a.new_value,a.outcome,
              p.id IS NOT NULL AND p.previous_value IS NOT DISTINCT FROM a.previous_value AS projected
         FROM audit_events a
         LEFT JOIN audit_target_events p
           USING (tenant_id,chain_seq,id,created_at,action,actor_type,actor_id,
                  target_type,target_id,new_value,request_id,outcome)
        WHERE a.action='group_workspace.note_added'`,
    );
    assert.deepEqual(audit, [
      {
        tenant_id: here.tenantId,
        actor_type: "USER",
        actor_id: here.writer,
        target_type: "whatsapp_group",
        target_id: here.groupId,
        previous_value: null,
        new_value: { note_id: token },
        outcome: "SUCCESS",
        projected: true,
      },
    ]);
    assert.deepEqual(
      await rows(
        here.tenantId,
        "SELECT id,whatsapp_group_id,author_user_id,body FROM group_notes",
      ),
      [
        {
          id: token,
          whatsapp_group_id: here.groupId,
          author_user_id: here.writer,
          body: note.text,
        },
      ],
    );

    // One request is one note: another text, group or writer cannot reuse it.
    await refused(write({ request_token: token, text: "Changed" }), 409);
    for (const invalid of [
      { text: " \n " },
      { text: "a".repeat(4097) },
      { text: "a\u0000b" },
      { text: 5 },
      { request_token: "1" },
      { group_id: "1" },
      { mentions: [] },
    ])
      await refused(write(invalid), 400);

    // The help desk decides who may open the group, and it is asked before anything is saved.
    const denied = Object.assign(new Error("denied"), {
      getStatus: () => 403,
    });
    await refused(write({}, { access: () => Promise.reject(denied) }), 403);
    await refused(write({}, { request: here.request(here.reader) }), 403);
    await refused(write({ group_id: here.closedGroupId }), 404);
    await refused(write({}, { request: there.request() }), 404);
    await withTenant(here.tenantId, () =>
      client.query(
        "UPDATE tenant_memberships SET state='SUSPENDED',version=version+1 WHERE tenant_id=$1 AND user_id=$2",
        [here.tenantId, here.writer],
      ),
    );
    await refused(write({}), 403);
    await withTenant(here.tenantId, () =>
      client.query(
        "UPDATE tenant_memberships SET state='ACTIVE',version=version+1 WHERE tenant_id=$1 AND user_id=$2",
        [here.tenantId, here.writer],
      ),
    );

    // Another workspace sees none, and cannot attach one to this group.
    assert.deepEqual(
      await rows(there.tenantId, "SELECT * FROM group_notes"),
      [],
    );
    await assert.rejects(
      rows(
        there.tenantId,
        "INSERT INTO group_notes (tenant_id,id,whatsapp_group_id,author_name,body) VALUES ($1,$2,$3,'x','x')",
        [there.tenantId, randomUUID(), here.groupId],
      ),
      { code: "23503" },
    );
    for (const change of [
      "UPDATE group_notes SET body='x'",
      "DELETE FROM group_notes",
    ])
      await assert.rejects(rows(here.tenantId, change), { code: "42501" });

    // Pages of messages stay the same; each note comes with the page that covers its time.
    const place = async (minutes, text = `Note ${minutes}`) =>
      client.query(
        "INSERT INTO group_notes (tenant_id,id,whatsapp_group_id,author_user_id,author_name,body,created_at) VALUES ($1,$2,$3,$4,'Synthetic agent',$5,$6)",
        [
          here.tenantId,
          randomUUID(),
          here.groupId,
          here.writer,
          text,
          at(minutes),
        ],
      );
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      here.tenantId,
    ]);
    for (const minutes of [700, 55, 45, 35, 25, 15]) await place(minutes);
    // The page as the help desk returns it.
    const native = async (beforeId, limit) => {
      const found = await inbox.messages(
        "synthetic",
        here.groupId,
        beforeId,
        String(limit + 1),
      );
      const items = found.slice(0, limit).map((item) => ({
        ...item,
        provider_timestamp: item.provider_timestamp.toISOString(),
      }));
      return {
        items,
        next_cursor: found.length > limit ? items.at(-1).id : null,
      };
    };
    const read = async (beforeId, limit = 2) =>
      withGroupNotes(
        database,
        here.request().principal,
        "GROUP_MESSAGES",
        { group_id: here.groupId, ...(beforeId ? { before: beforeId } : {}) },
        await native(beforeId, limit),
      );
    const seen = { messages: [], notes: [] };
    let cursor;
    do {
      const page = await read(cursor);
      seen.messages.push(...page.items.map((item) => item.id));
      seen.notes.push(page.notes.map((item) => item.text));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(seen.messages, messages);
    assert.deepEqual(seen.notes, [
      ["Ask the branch\nbefore noon", "Note 15"],
      ["Note 25", "Note 35"],
      ["Note 45", "Note 55"],
    ]);
    // A linked message shows only the notes around it.
    const around = async (index, items) =>
      (
        await withGroupNotes(
          database,
          here.request().principal,
          "GROUP_CONTEXT",
          { group_id: here.groupId, message_id: items[index].id },
          { items, next_cursor: items.at(-1).id },
        )
      ).notes.map((item) => item.text);
    const { items } = await native(undefined, 4);
    assert.equal((await around(1, items)).length, 4, "It reaches the end");
    const later = Array.from({ length: 9 }, () => ({
      ...items[1],
      id: randomUUID(),
    }));
    assert.deepEqual(
      await around(10, [items[1], ...later, items[2], items[3]]),
      ["Note 25", "Note 35"],
    );

    // Many notes in one page end it earlier, at a message, and nothing is skipped.
    for (let index = 0; index < 240; index++)
      await place((index % 2 ? 39 : 29) - index / 1000, `Many ${index}`);
    const all = { messages: [], notes: new Set() };
    cursor = undefined;
    do {
      const page = await read(cursor, 4);
      assert.ok(page.notes.length <= 200);
      all.messages.push(...page.items.map((item) => item.id));
      for (const item of page.notes) all.notes.add(item.text);
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(all.messages, messages);
    // With the six earlier notes; the one from before the history began stays hidden.
    assert.equal(all.notes.size, 240 + 6);

    // Without history there is no chat, so there are no notes either.
    await client.query(
      "UPDATE group_workspace_settings SET capture_enabled=false WHERE tenant_id=$1 AND whatsapp_group_id=$2",
      [here.tenantId, here.groupId],
    );
    const off = await withGroupNotes(
      database,
      here.request().principal,
      "GROUP_MESSAGES",
      { group_id: here.groupId },
      { items: [], next_cursor: null },
    );
    assert.deepEqual(off.notes, []);

    // The note and the writer's name stay when that person leaves; both go with the group.
    await withTenant(here.tenantId, () =>
      client.query(
        "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
        [here.tenantId, here.writer],
      ),
    );
    const left = () =>
      rows(
        here.tenantId,
        "SELECT author_user_id,author_name FROM group_notes WHERE id=$1",
        [token],
      );
    assert.deepEqual(await left(), [
      { author_user_id: null, author_name: "Synthetic agent" },
    ]);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
}
