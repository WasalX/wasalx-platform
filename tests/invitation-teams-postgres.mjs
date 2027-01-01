import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { NativeMembershipService } from "../services/control-api/dist/native-membership.service.js";
import { TenantAdministrationController } from "../services/control-api/dist/tenant-administration.controller.js";

const REPLY = ["read", "create", "change", "overview"];

/** The teams an invitation names, on real tables as the application role. Everything rolls back. */
export async function verifyInvitationTeams(adminUrl) {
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
  const waiting = async () =>
    (
      await withTenant("", () =>
        client.query(
          "SELECT app.pending_invitation_team_tenants() AS tenant_id",
        ),
      )
    ).rows.map((row) => row.tenant_id);
  const database = {
    withTenant,
    rows: (tenantId, sql, values) =>
      withTenant(
        tenantId,
        async () => (await client.query(sql, values ?? [])).rows,
      ),
    pendingNativeMembershipTenants: async () => [],
    pendingInvitationTeamTenants: waiting,
  };

  // The help desk: it answers for a person's account, and once for each invitation.
  const receipts = new Map();
  const accounts = new Map();
  const calls = [];
  let help = "current";
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (_url, { body }) => {
    const sent = JSON.parse(body);
    if (sent.action === "APPLY" && !accounts.has(sent.user_id))
      accounts.set(sent.user_id, String(12 + accounts.size));
    if (sent.action === "APPLY")
      return Response.json({
        state: "READY",
        native_user_id: accounts.get(sent.user_id),
        revision: sent.revision,
      });
    calls.push(sent);
    if (help === "older") return new Response("{}", { status: 400 });
    const receipt = receipts.get(sent.invitation_id) ?? (() => {
      const requested_team_ids = sent.teams.map((team) => team.team_id).sort();
      const partial = help === "partial";
      const applied_team_ids = partial ? requested_team_ids.filter((id) => id !== "9") : requested_team_ids;
      const missing_team_ids = partial ? requested_team_ids.filter((id) => id === "9") : [];
      return {
        state: missing_team_ids.length ? "PARTIAL" : "APPLIED",
        requested_team_ids,
        applied_team_ids,
        missing_team_ids,
        team_ids: applied_team_ids,
      };
    })();
    receipts.set(sent.invitation_id, receipt);
    if (help === "lost") throw new Error("connection lost after send");
    return Response.json(receipt);
  };
  const service = new NativeMembershipService(database, {
    resolveCredentials: async () => ({
      jwtSecret: "synthetic-signing-secret",
      apiToken: "synthetic-token",
    }),
  });

  let token;
  const controller = new TenantAdministrationController(
    database,
    {
      issue: () => {
        token = randomBytes(32).toString("base64url");
        return {
          tokenHash: createHash("sha256").update(token).digest("hex"),
          ciphertext: Buffer.alloc(256, 1),
          keyVersion: "v1",
        };
      },
    },
    {},
    { observe: async () => new Map(), wake: () => {} },
  );
  const seed = async () => {
    const [tenantId, ownerId] = [randomUUID(), randomUUID()];
    await scope(tenantId);
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$2,'ACTIVE')",
      [tenantId, `invited-teams-${tenantId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO tenant_settings (tenant_id,native_membership_sync_enabled) VALUES ($1,true)
       ON CONFLICT (tenant_id) DO UPDATE SET native_membership_sync_enabled=true`,
      [tenantId],
    );
    await client.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$1::uuid::text,$2,'Owner')",
      [ownerId, `${ownerId}@example.test`],
    );
    await client.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role,state) VALUES ($1,$2,'tenant_owner','ACTIVE')",
      [tenantId, ownerId],
    );
    await client.query(
      `INSERT INTO zammad_instances (id,tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
       VALUES (gen_random_uuid(),$1,'https://native.invalid','7.1.3','WORKING','fixture://teams',$2,$2,$3,$4)`,
      [
        tenantId,
        `invited-teams-${tenantId}`,
        `secret://tenants/${tenantId}/zammad/service`,
        `secret://tenants/${tenantId}/zammad/privacy`,
      ],
    );
    return {
      id: "request-invited-teams",
      principal: {
        tenantId,
        userId: ownerId,
        role: "tenant_owner",
        authenticatedAt: Math.floor(Date.now() / 1000),
        authenticationMethods: ["mfa"],
      },
    };
  };
  const invite = (request, email, body = {}) =>
    controller.invite(request, randomUUID(), {
      email,
      role: "agent",
      teams: [{ team_id: "3", access: REPLY }],
      ...body,
    });
  const accept = async (email) =>
    (
      await withTenant("", () =>
        client.query(
          "SELECT * FROM app.accept_tenant_invitation($1,$2,$3,$4)",
          [
            createHash("sha256").update(token).digest("hex"),
            `subject-${email}`,
            email,
            "Invited Person",
          ],
        ),
      )
    ).rows[0];
  const stored = async (id) =>
    (
      await client.query(
        "SELECT teams,teams_result,teams_attempted_at IS NOT NULL AS tried,teams_applied_at IS NOT NULL AS given FROM tenant_invitations WHERE id=$1",
        [id],
      )
    ).rows[0];
  const later = () =>
    client.query(
      "UPDATE tenant_invitations SET teams_attempted_at=teams_attempted_at-interval '6 minutes'",
    );
  const audits = async (tenantId) =>
    (
      await client.query(
        "SELECT actor_type,new_value FROM audit_events WHERE tenant_id=$1 AND action='team.invitation_teams_given'",
        [tenantId],
      )
    ).rows;

  try {
    await client.query("BEGIN");
    const [mine, other] = [await seed(), await seed()];
    const { tenantId } = mine.principal;

    // The choice is kept with the invitation and shown only to its own workspace.
    const teams = [
      { team_id: "3", access: ["overview", "read"] },
      { team_id: "9", access: ["full"] },
    ];
    const first = await invite(mine, "first@example.test", { teams });
    const kept = [
      { team_id: "3", access: ["read", "overview"] },
      { team_id: "9", access: ["full"] },
    ];
    assert.deepEqual(await stored(first.id), {
      teams: kept,
      teams_result: null,
      tried: false,
      given: false,
    });
    const list = await controller.team(mine);
    assert.deepEqual(list.invitations[0].teams, kept);
    assert.equal(list.capabilities.can_invite_to_teams, true);
    assert.deepEqual((await controller.team(other)).invitations, []);
    assert.deepEqual(
      await database.rows(
        other.principal.tenantId,
        "SELECT id FROM tenant_invitations",
      ),
      [],
    );
    // The application may settle a choice but never rewrite it.
    await assert.rejects(
      database.rows(tenantId, "UPDATE tenant_invitations SET teams='[]'"),
      { code: "42501" },
    );
    await client.query("SAVEPOINT refused");
    await assert.rejects(
      client.query("UPDATE tenant_invitations SET role='auditor' WHERE id=$1", [
        first.id,
      ]),
      { code: "23514" },
    );
    await client.query("ROLLBACK TO SAVEPOINT refused");

    // Nothing happens before the person accepts and their help desk account exists.
    await service.syncTenant(tenantId);
    assert.deepEqual([calls.length, await waiting()], [0, []]);
    const person = await accept("first@example.test");
    assert.deepEqual(await waiting(), [], "no help desk account yet");
    await service.giveInvitedTeams(tenantId);
    assert.equal(calls.length, 0);

    // A lost answer is asked again, not sooner than five minutes, and settles from the receipt.
    help = "lost";
    await service.syncTenant(tenantId);
    assert.deepEqual(
      [calls.length, (await stored(first.id)).given, await waiting()],
      [1, false, []],
    );
    await service.giveInvitedTeams(other.principal.tenantId);
    await service.giveInvitedTeams(tenantId);
    assert.equal(calls.length, 1);
    await later();
    assert.deepEqual(await waiting(), [tenantId]);
    // An older help desk refuses the request and changes nothing.
    help = "older";
    await service.drain();
    assert.deepEqual([calls.length, await audits(tenantId)], [2, []]);
    await later();
    help = "current";
    await service.drain();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], calls[0], "the same request every time");
    assert.deepEqual(calls[2].teams, kept);
    assert.deepEqual(
      [calls[2].user_id, calls[2].native_user_id, calls[2].invitation_id],
      [person.user_id, accounts.get(person.user_id), first.id],
    );
    assert.deepEqual((await stored(first.id)).teams_result, {
      state: "APPLIED",
      requested_team_ids: ["3", "9"],
      applied_team_ids: ["3", "9"],
      missing_team_ids: [],
      teams: kept,
      member_id: person.user_id,
    });
    assert.deepEqual(await audits(tenantId), [
      {
        actor_type: "SYSTEM",
        new_value: {
          state: "APPLIED",
          member_id: person.user_id,
          requested_team_ids: ["3", "9"],
          applied_team_ids: ["3", "9"],
          missing_team_ids: [],
          teams: kept,
        },
      },
    ]);

    // Given once: neither time nor a new role brings it back.
    await later();
    await client.query(
      "UPDATE tenant_memberships SET role='supervisor' WHERE tenant_id=$1 AND user_id=$2",
      [tenantId, person.user_id],
    );
    await service.syncTenant(tenantId);
    assert.deepEqual([calls.length, await waiting()], [3, []]);
    assert.equal((await audits(tenantId)).length, 1);

    // A role without teams, or a suspended person, waits. After 30 days nothing is given.
    const late = await seed();
    const second = await invite(late, "second@example.test");
    const joined = await accept("second@example.test");
    const change = (column, value) =>
      client.query(
        `UPDATE tenant_memberships SET ${column}=$3 WHERE tenant_id=$1 AND user_id=$2`,
        [late.principal.tenantId, joined.user_id, value],
      );
    await change("role", "tenant_admin");
    await service.syncTenant(late.principal.tenantId);
    await change("role", "agent");
    await change("state", "SUSPENDED");
    await service.syncTenant(late.principal.tenantId);
    assert.deepEqual([calls.length, await waiting()], [3, []]);
    await change("state", "ACTIVE");
    await client.query("SAVEPOINT old");
    await client.query(
      "UPDATE tenant_invitations SET accepted_at=accepted_at-interval '31 days' WHERE id=$1",
      [second.id],
    );
    await service.syncTenant(late.principal.tenantId);
    assert.equal(calls.length, 3);
    await client.query("ROLLBACK TO SAVEPOINT old");

    // Someone who left and was invited again gets the new choice, never the old one.
    await client.query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
      [late.principal.tenantId, joined.user_id],
    );
    await client.query(
      "UPDATE tenant_invitations SET accepted_at=accepted_at-interval '1 day' WHERE id=$1",
      [second.id],
    );
    const again = await invite(late, "second@example.test", {
      teams: [{ team_id: "5", access: ["full"] }],
    });
    await accept("second@example.test");
    await service.syncTenant(late.principal.tenantId);
    assert.deepEqual(
      calls.slice(3).map((call) => [call.invitation_id, call.teams]),
      [[again.id, [{ team_id: "5", access: ["full"] }]]],
    );
    await later();
    assert.deepEqual(await waiting(), []);

    // An invitation without teams never reaches the help desk.
    await invite(late, "third@example.test", { teams: undefined });
    await accept("third@example.test");
    await service.syncTenant(late.principal.tenantId);
    assert.equal(calls.length, 4);

    // A reduced remote grant is durable and remains retryable instead of being
    // marked applied as if every requested team had been granted.
    const partial = await invite(late, "partial@example.test", {
      teams: [{ team_id: "3", access: REPLY }, { team_id: "9", access: REPLY }],
    });
    await accept("partial@example.test");
    help = "partial";
    await service.syncTenant(late.principal.tenantId);
    const partialStored = await stored(partial.id);
    assert.equal(partialStored.teams_result.state, "PARTIAL");
    assert.equal(partialStored.given, false);
    assert.deepEqual(partialStored.teams_result.missing_team_ids, ["9"]);

    // Exercise the real app role and the normal invitation path. All synthetic
    // memberships, jobs, tokens and revisions roll back with this fixture.
    const members = new TenantAdministrationController(
      database, {}, {}, { wake() {} }, {}, { enabled: true },
    );
    const email = "lifecycle@example.test";
    const subject = `subject-${email}`;
    const enroll = async (workspace) => {
      await invite(workspace, email, { teams: undefined });
      const { user_id } = await accept(email);
      const [member] = await database.rows(workspace.principal.tenantId,
        "SELECT id,version FROM tenant_memberships WHERE user_id=$1", [user_id]);
      return member;
    };
    const job = async () => (await database.rows("",
      `SELECT revision::text,state,attempts,logout_required,claim_token,last_outcome
         FROM identity_offboarding_jobs WHERE subject=$1`, [subject]))[0];
    const a = await enroll(mine);
    const b = await enroll(other);
    const changeState = (workspace, member, state) =>
      members.updateMember(workspace, member.id, { role: "agent", state, expectedVersion: Number(member.version) });
    const suspended = await changeState(mine, a, "SUSPENDED");
    assert.equal(await job(), undefined, "the other tenant is invisible to the caller but still active");
    await changeState(other, b, "SUSPENDED");
    assert.deepEqual(await job(), {
      revision: "1", state: "PENDING", attempts: 0, logout_required: true, claim_token: null, last_outcome: null,
    });
    const lease = async () => (await database.rows("",
      `UPDATE identity_offboarding_jobs SET state='PROCESSING', attempts=attempts+1,
              claim_token=gen_random_uuid(),lease_until=now()+interval '5 minutes'
        WHERE subject=$1 RETURNING claim_token`, [subject]))[0].claim_token;
    const stale = await lease();
    const restored = await changeState(mine, suspended, "ACTIVE");
    assert.deepEqual(await job(), {
      revision: "2", state: "PENDING", attempts: 0, logout_required: true, claim_token: null, last_outcome: null,
    });
    const run = (token, apply) =>
      DatabaseService.prototype.withIdentityOffboarding.call(database, subject, token, apply);
    assert.equal(await run(stale, () => assert.fail("lost claim dispatched")), false);
    const current = await lease();
    assert.equal(await run(current, (intent, connection) => {
      assert.equal(intent.active, true);
      assert.equal(intent.logout_required, true);
      return DatabaseService.prototype.completeIdentityOffboarding.call(
        database, subject, current, "ACTIVE", connection);
    }), true);
    await members.removeMember(mine, restored.id, { expectedVersion: restored.version });
    const last = await lease();
    assert.equal(await run(last, (intent, connection) => {
      assert.equal(intent.active, false);
      assert.equal(intent.revision, "3");
      return DatabaseService.prototype.completeIdentityOffboarding.call(
        database, subject, last, "DISABLED", connection);
    }), true);
    await enroll(mine);
    assert.deepEqual(await job(), {
      revision: "4", state: "PENDING", attempts: 0, logout_required: false, claim_token: null, last_outcome: "DISABLED",
    });
    return { invitationTeams: "PASS" };
  } finally {
    globalThis.fetch = fetchBefore;
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}
