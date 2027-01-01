import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { SignInHistoryService } from "../services/control-api/dist/sign-in-history.service.js";
import { OwnAccountController } from "../services/control-api/dist/own-account.controller.js";

const at = "2026-01-02T03:04:05.000Z";

/** A person manages their own name, devices and authenticators only. Everything rolls back. */
export async function verifyOwnAccount(adminUrl) {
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
  const refused = (promise, status, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.getStatus?.(), status, error.message);
      if (code) assert.equal(error.getResponse().code, code);
      return true;
    });

  const subject = randomUUID();
  const otp = (id) => ({ id, type: "otp", label: null, createdAt: at });
  let credentials = [
    { id: "password", type: "password", label: null, createdAt: at },
    otp("old"),
    otp("new"),
  ];
  let sessions = ["here", "office", "home"].map((id) => ({
    id,
    address: "203.0.113.9",
    startedAt: at,
    lastActiveAt: at,
  }));
  let renameFails = false;
  const names = [];
  const accounts = {
    enabled: true,
    credentials: async (who) => (assert.equal(who, subject), credentials),
    sessions: async (who) => (assert.equal(who, subject), sessions),
    endSession: async (id) => {
      sessions = sessions.filter((entry) => entry.id !== id);
    },
    removeCredential: async (who, id) => {
      assert.equal(who, subject);
      credentials = credentials.filter((entry) => entry.id !== id);
    },
    rename: async (who, name) => {
      if (renameFails) throw new Error("Synthetic identity provider failure");
      names.push([who, name]);
    },
  };
  const controller = new OwnAccountController({ withTenant }, accounts);

  try {
    await client.query("BEGIN");
    const tenants = [randomUUID(), randomUUID()];
    const userId = randomUUID();
    const colleague = randomUUID();
    await client.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,'own@example.test','Old Name'),($3,$3::uuid::text,'colleague@example.test','Colleague Name')",
      [userId, subject, colleague],
    );
    for (const [index, tenantId] of tenants.entries()) {
      await scope(tenantId);
      await client.query(
        "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$2,'ACTIVE')",
        [tenantId, `own-account-${index}`],
      );
      await client.query(
        "INSERT INTO tenant_settings (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
        [tenantId],
      );
      await client.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role,state) VALUES ($1,$2,'agent','ACTIVE'),($1,$3,'agent','ACTIVE')",
        [tenantId, userId, colleague],
      );
      await client.query(
        "DELETE FROM native_membership_projections WHERE tenant_id=$1",
        [tenantId],
      );
      // The help desk of the second workspace already has an account for this person.
      await client.query(
        "INSERT INTO native_membership_projections (tenant_id,user_id,oidc_subject,email,display_name,role,member_state,native_user_id,applied_revision,sync_state) " +
          "VALUES ($1,$2,$3,'own@example.test','Old Name','agent','ACTIVE',$4,$5,$6)",
        [
          tenantId,
          userId,
          subject,
          index ? "7" : null,
          index,
          index ? "READY" : "CONFLICT",
        ],
      );
    }
    const request = {
      id: "own-account-request",
      principal: {
        subject,
        userId,
        tenantId: tenants[0],
        email: "own@example.test",
        displayName: "Old Name",
        role: "agent",
        sessionId: "here",
        authenticatedAt: Math.floor(Date.now() / 1000),
        authenticationMethods: ["pwd", "mfa"],
      },
    };
    const as = (change) => ({
      ...request,
      principal: { ...request.principal, ...change },
    });

    const view = await controller.read(request);
    assert.equal(view.password_changed_at, at);
    assert.deepEqual(
      view.authenticators.map(({ id }) => id),
      ["old", "new"],
    );
    assert.deepEqual(
      view.sessions.map(({ id, current }) => [id, current]),
      [
        ["here", true],
        ["office", false],
        ["home", false],
      ],
    );

    // One name for every workspace, on the help desks that already know the person too.
    for (const name of ["", "Mononym", "New <Name>", `${"n".repeat(99)} name`])
      await refused(controller.rename(request, { name }), 400, "NAME_INVALID");
    assert.deepEqual(
      await controller.rename(request, { name: " New  Name " }),
      {
        name: "New Name",
      },
    );
    assert.deepEqual(names, [[subject, "New Name"]]);
    const stored = async () =>
      (
        await client.query("SELECT display_name FROM users WHERE id=ANY($1)", [
          [userId, colleague],
        ])
      ).rows
        .map((row) => row.display_name)
        .sort();
    assert.deepEqual(await stored(), ["Colleague Name", "New Name"]);
    const projections = [];
    for (const tenantId of tenants) {
      await scope(tenantId);
      const { rows } = await client.query(
        "SELECT display_name,revision::int,sync_state FROM native_membership_projections WHERE tenant_id=$1 AND user_id=$2",
        [tenantId, userId],
      );
      projections.push(...rows);
    }
    assert.deepEqual(projections, [
      { display_name: "New Name", revision: 1, sync_state: "CONFLICT" },
      { display_name: "New Name", revision: 2, sync_state: "PENDING" },
    ]);
    renameFails = true;
    await assert.rejects(
      controller.rename(request, { name: "Lost Name" }),
      /Synthetic identity provider failure/u,
    );
    renameFails = false;
    // Neither another person's row nor a workspace the person is not in.
    for (const principal of [{ userId: colleague }, { tenantId: randomUUID() }])
      await assert.rejects(
        controller.rename(as(principal), { name: "Other Name" }),
        (error) => error.code === "42501",
      );
    assert.deepEqual(await stored(), ["Colleague Name", "New Name"]);

    // Someone else's session and the current one are not in the list of devices to end.
    for (const id of ["here", "someone-else"])
      await refused(controller.endSessions(request, id), 404);
    await refused(
      controller.endSessions(as({ sessionId: undefined }), "others"),
      409,
      "ACCOUNT_UNAVAILABLE",
    );
    assert.equal(
      (await controller.endSessions(request, "office")).sessions.length,
      2,
    );
    assert.deepEqual(
      (await controller.endSessions(request, "others")).sessions.map(
        ({ id }) => id,
      ),
      ["here"],
    );

    await refused(
      controller.removeAuthenticator(
        as({ authenticationMethods: ["pwd"] }),
        "old",
      ),
      403,
      "REAUTHENTICATION_REQUIRED",
    );
    // A password is not an authenticator, and the last authenticator stays.
    await refused(controller.removeAuthenticator(request, "password"), 404);
    await controller.removeAuthenticator(request, "old");
    await refused(
      controller.removeAuthenticator(request, "new"),
      409,
      "LAST_AUTHENTICATOR",
    );

    await scope(tenants[0]);
    const { rows: audits } = await client.query(
      "SELECT action,actor_id,target_id,new_value FROM audit_events WHERE tenant_id=$1 AND action LIKE 'account.%' ORDER BY action,new_value->>'count'",
      [tenants[0]],
    );
    assert.deepEqual(
      audits.map(({ action, new_value }) => [action, new_value]),
      [
        ["account.authenticator_removed", null],
        ["account.name_changed", null],
        ["account.sessions_ended", { count: 1 }],
        ["account.sessions_ended", { count: 1 }],
      ],
    );
    assert.ok(
      audits.every(
        (row) => row.actor_id === userId && row.target_id === userId,
      ),
    );

    // What the person changed at the identity provider reaches every workspace they were in.
    await client.query("DELETE FROM sign_in_history_cursor");
    await scope(tenants[1]);
    await client.query(
      "UPDATE tenant_memberships SET created_at='2026-01-01' WHERE tenant_id=$1 AND user_id=$2",
      [tenants[1], userId],
    );
    await scope(tenants[0]);
    await client.query(
      "UPDATE tenant_memberships SET created_at='2025-01-01' WHERE tenant_id=$1 AND user_id=$2",
      [tenants[0], userId],
    );
    const change = (id, kind, changedAt, who = subject) => ({
      id,
      kind,
      at: changedAt,
      subject: who,
    });
    const changes = [
      change("event-1", "authenticator_added", "2025-12-01T00:00:00.000Z"),
      change("event-2", "password_changed", at),
      change("event-3", "password_changed", at, "someone-without-a-workspace"),
    ];
    const asRuntime = async (sql, values) => {
      await client.query("SET LOCAL ROLE wasalx_app");
      const { rows } = await client.query(sql, values);
      await client.query("RESET ROLE");
      return rows;
    };
    const requested = [];
    const history = new SignInHistoryService(
      {
        rows: (tenantId, sql, values) =>
          withTenant(
            tenantId,
            async (db) => (await db.query(sql, values)).rows,
          ),
        signInHistoryRecordedThrough: async () =>
          (
            await asRuntime(
              "SELECT recorded_through FROM sign_in_history_cursor",
            )
          )[0]?.recorded_through,
        recordSignInChanges: (batch) =>
          asRuntime("SELECT app.record_sign_in_changes($1::jsonb)", [
            JSON.stringify(batch),
          ]),
      },
      {
        changes: async (since, first) => {
          requested.push([since, first]);
          const page = changes.slice(first, first + 2);
          return { read: page.length, changes: page };
        },
      },
    );
    await history.record();
    await history.record();
    const overlapping = Date.parse(at) - 5 * 60_000;
    assert.deepEqual(requested, [
      [0, 0],
      [0, 2],
      [0, 3],
      [overlapping, 0],
      [overlapping, 2],
      [overlapping, 3],
    ]);
    const recorded = [];
    for (const tenantId of tenants) {
      await scope(tenantId);
      recorded.push(
        (
          await client.query(
            "SELECT action,actor_id,request_id,previous_value,new_value,created_at FROM audit_events WHERE tenant_id=$1 AND request_id LIKE 'event-%' ORDER BY created_at",
            [tenantId],
          )
        ).rows,
      );
    }
    const password = {
      action: "account.password_changed",
      actor_id: userId,
      request_id: "event-2",
      previous_value: null,
      new_value: null,
      created_at: new Date(at),
    };
    // The second workspace does not learn what happened before the person joined it.
    assert.deepEqual(recorded, [
      [
        {
          ...password,
          action: "account.authenticator_added",
          request_id: "event-1",
          created_at: new Date("2025-12-01T00:00:00.000Z"),
        },
        password,
      ],
      [password],
    ]);

    // Two workspaces share an account. Portal logins are account-wide, a
    // company login belongs only to the originating workspace.
    for (const tenantId of tenants) {
      await scope(tenantId);
      await client.query(
        `UPDATE tenant_memberships SET created_at='2025-01-01',state=$3
          WHERE tenant_id=$1 AND user_id=$2`,
        [tenantId, colleague, tenantId === tenants[0] ? "ACTIVE" : "SUSPENDED"],
      );
    }
    const login = (when, tenantId = null, who = subject) => ({
      ...change(randomUUID(), "signed_in", when, who),
      tenantId,
    });
    const beforeJoin = "2025-12-31T23:59:59.999Z";
    const later = "2026-01-02T03:05:00.000Z";
    const portal = login(at);
    const company = login(later, tenants[1]);
    const logins = [
      login(beforeJoin),
      portal,
      portal,
      login(at),
      login(at, null, colleague),
      login(at, null, randomUUID()),
      login(at, randomUUID()),
      company,
    ];
    changes.push(...logins);
    await history.record();
    const chains = async () => {
      const results = [];
      for (const tenantId of tenants) {
        await scope(tenantId);
        const [row] = await asRuntime(
          "SELECT app.verify_audit_chain($1) AS result",
          [tenantId],
        );
        assert.equal(row.result.valid, true);
        results.push(row.result);
      }
      return results;
    };
    const firstChains = await chains();
    await history.record();
    assert.deepEqual(await chains(), firstChains);
    assert.deepEqual(requested.at(-1), [
      Date.parse(later) - 5 * 60_000,
      changes.length,
    ]);

    const byTenant = [];
    for (const tenantId of tenants) {
      await scope(tenantId);
      const rows = await asRuntime(
        `SELECT id,actor_id,target_id,request_id,created_at,previous_value,new_value,
                client_ip,user_agent,trace_id,impersonator_subject,event_source
           FROM audit_events WHERE tenant_id=$1 AND action='account.signed_in'
          ORDER BY created_at DESC,id DESC`,
        [tenantId],
      );
      for (const { id, actor_id, created_at, ...metadata } of rows) {
        assert.ok(!logins.some((event) => event.id === id));
        assert.deepEqual(metadata, {
          target_id: actor_id,
          request_id: id,
          previous_value: null,
          new_value: null,
          client_ip: null,
          user_agent: null,
          trace_id: null,
          impersonator_subject: null,
          event_source: "identity_provider",
        });
        assert.ok(created_at instanceof Date);
      }
      byTenant.push(rows);
    }
    const [first, second] = byTenant;
    assert.deepEqual(
      first.map((row) => row.actor_id).sort(),
      [userId, userId, userId, colleague].sort(),
    );
    assert.deepEqual(
      first.map((row) => row.created_at.toISOString()),
      [at, at, at, beforeJoin],
    );
    assert.deepEqual(
      second.map((row) => row.actor_id),
      [userId, userId, userId],
    );
    assert.deepEqual(
      second.map((row) => row.created_at.toISOString()),
      [later, at, at],
    );
    assert.equal(new Set([...first, ...second].map((row) => row.id)).size, 7);

    // Neither unsuccessful nor unrelated audit entries can be used as logins or cursors.
    await scope(tenants[0]);
    const { rows: excluded } = await client.query(
      `INSERT INTO audit_events
         (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,outcome,event_source)
       VALUES ($1,'USER',$2,'account.signed_in','user',$2,'failed','FAILED','identity_provider'),
              ($1,'USER',$2,'account.signed_in','user',$2,'untrusted','SUCCESS','control_api'),
              ($1,'USER',$2,'account.signed_in','user',$3,'wrong-target','SUCCESS','identity_provider'),
              ($1,'USER',$2,'other','user',$2,'unrelated','SUCCESS','control_api')
       RETURNING id`,
      [tenants[0], userId, colleague],
    );
    const api = new OwnAccountController({ withTenant }, accounts, history);
    const page = (principal, cursor) =>
      api.signInHistory(as(principal), cursor, "1");
    for (const { id } of [
      ...excluded,
      ...second,
      first.find((row) => row.actor_id === colleague),
    ]) {
      assert.deepEqual(await page({}, id), { events: [], next_cursor: null });
    }
    for (const [index, tenantId] of tenants.entries()) {
      const own = byTenant[index].filter((row) => row.actor_id === userId);
      const expected = [
        ...audits.filter(() => index === 0).map(({ action }) => action),
        ...recorded[index].map(({ action }) => action),
        ...own.map(() => "account.signed_in"),
      ];
      const seen = [];
      let cursor;
      for (let i = 0; i < expected.length; i++) {
        const result = await page({ tenantId }, cursor);
        assert.equal(result.events.length, 1);
        const [event] = result.events;
        seen.push(event);
        cursor = result.next_cursor;
        assert.equal(cursor, i === expected.length - 1 ? null : event.id);
      }
      assert.equal(new Set(seen.map(({ id }) => id)).size, expected.length);
      assert.deepEqual(
        seen.map(({ action }) => action).sort(),
        expected.sort(),
      );
      assert.deepEqual(
        seen.filter(({ action }) => action === "account.signed_in"),
        own.map(({ id, created_at }) => ({
          id,
          action: "account.signed_in",
          created_at: created_at.toISOString(),
        })),
      );
    }
    await chains();
    await client.query("SAVEPOINT invalid");
    await assert.rejects(
      asRuntime("SELECT app.record_sign_in_changes($1::jsonb)", [
        JSON.stringify([change("event-4", "role_changed", at)]),
      ]),
      (error) => error.code === "22023",
    );
    await client.query("ROLLBACK TO SAVEPOINT invalid");
    for (const invalid of [
      change(randomUUID(), "signed_in", at),
      { ...portal, id: "invalid" },
    ]) {
      await assert.rejects(
        asRuntime("SELECT app.record_sign_in_changes($1::jsonb)", [
          JSON.stringify([invalid]),
        ]),
        (error) => error.code === "22023",
      );
      await client.query("ROLLBACK TO SAVEPOINT invalid");
    }
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
}
