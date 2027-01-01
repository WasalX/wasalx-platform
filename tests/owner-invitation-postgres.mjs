import assert from "node:assert/strict";
import { Client } from "pg";

/** A workspace's first owner is invited by email. Everything rolls back. */
export async function verifyOwnerInvitation(adminUrl, spec) {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  const as = async (role, sql, values) => {
    await client.query(`SET LOCAL ROLE ${role}`);
    const { rows } = await client.query(sql, values);
    await client.query("RESET ROLE");
    return rows;
  };
  const refused = async (code, role, sql, values) => {
    await client.query("SAVEPOINT refused");
    await assert.rejects(as(role, sql, values), (error) => error.code === code);
    await client.query("ROLLBACK TO SAVEPOINT refused");
  };
  const operator = "wasalx_provisioning_client";
  const create =
    "SELECT app.operator_create_tenant_inviting_owner($1,$2,$3,$4,90,$5,$6,$7,$8,$9,$10,$11,'v1',30) AS result";
  const request = (key, hash, token) => [
    key,
    hash.repeat(64),
    "Synthetic owner invitation",
    "synthetic-owner-invitation",
    spec,
    "First.Owner@example.invalid",
    "First Owner",
    "postgres-operator",
    key,
    token.repeat(64),
    Buffer.alloc(256, 1),
  ];
  const resend =
    "SELECT app.operator_resend_owner_invitation($1,$2,$3,'postgres-operator',$2,$4,$5,'v1',7)";
  const resendValues = (tenant, key, token) => [
    tenant,
    key,
    "9".repeat(64),
    token.repeat(64),
    Buffer.alloc(256, 2),
  ];
  const status = async (tenant) =>
    (
      await as(
        operator,
        "SELECT app.operator_owner_invitation($1,'postgres-operator','owner-status') AS result",
        [tenant],
      )
    )[0].result;
  const claim = async (tenant) => {
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    const jobs = await as(
      "wasalx_invitation_mailer",
      "SELECT id,recipient_email,action FROM app.claim_invitation_email_jobs(gen_random_uuid(),10)",
    );
    await client.query("SELECT set_config('app.tenant_id','',true)");
    return jobs.map(({ recipient_email, action }) => ({
      recipient_email,
      action,
    }));
  };
  try {
    await client.query("BEGIN");
    const values = request("owner-invitation-create", "a", "b");
    await refused("42501", "wasalx_app", create, values);
    const [{ result: created }] = await as(operator, create, values);
    const tenant = created.tenant_id;
    assert.equal(created.duplicate, false);
    assert.deepEqual((await as(operator, create, values))[0].result, {
      ...created,
      duplicate: true,
    });
    await refused(
      "23505",
      operator,
      create,
      request("owner-invitation-create", "c", "d"),
    );
    assert.deepEqual(
      (
        await client.query(
          "SELECT 1 FROM tenant_memberships WHERE tenant_id=$1",
          [tenant],
        )
      ).rows,
      [],
    );

    // Nothing is sent or resent while setup runs.
    assert.deepEqual(await claim(tenant), []);
    await refused(
      "55000",
      operator,
      resend,
      resendValues(tenant, "owner-resend-early", "e"),
    );
    const waiting = await status(tenant);
    assert.deepEqual(
      [
        waiting.email,
        waiting.state,
        waiting.delivery_state,
        waiting.workspace_active,
      ],
      ["first.owner@example.invalid", "PENDING", "PENDING", false],
    );

    await client.query("UPDATE tenants SET state='ACTIVE' WHERE id=$1", [
      tenant,
    ]);
    assert.deepEqual(await claim(tenant), [
      { recipient_email: "first.owner@example.invalid", action: "INVITE" },
    ]);
    await refused(
      "55000",
      operator,
      resend,
      resendValues(tenant, "owner-resend-sending", "e"),
    );
    await client.query(
      "UPDATE tenant_invitation_email_outbox SET state='FAILED_TERMINAL',lease_id=NULL,lease_expires_at=NULL WHERE tenant_id=$1",
      [tenant],
    );
    await client.query(
      "UPDATE tenant_invitations SET expires_at=now()-interval '1 minute' WHERE tenant_id=$1",
      [tenant],
    );
    assert.equal((await status(tenant)).state, "EXPIRED");
    for (let attempt = 0; attempt < 2; attempt += 1)
      await as(operator, resend, resendValues(tenant, "owner-resend", "e"));
    assert.deepEqual(await claim(tenant), [
      { recipient_email: "first.owner@example.invalid", action: "RESEND" },
    ]);

    const accept =
      "SELECT membership_role FROM app.accept_tenant_invitation($1,'reserved-owner-subject','first.owner@example.invalid','First Owner')";
    await refused("P0002", "wasalx_app", accept, ["b".repeat(64)]);
    assert.deepEqual(await as("wasalx_app", accept, ["e".repeat(64)]), [
      { membership_role: "tenant_owner" },
    ]);
    assert.equal((await status(tenant)).state, "ACCEPTED");
    await refused(
      "55000",
      operator,
      resend,
      resendValues(tenant, "owner-resend-late", "f"),
    );
    await refused(
      "P0002",
      operator,
      resend,
      resendValues(
        "10000000-0000-4000-8000-000000000001",
        "owner-resend-other",
        "f",
      ),
    );

    const { rows: audits } = await client.query(
      "SELECT action,new_value::text AS value FROM audit_events WHERE tenant_id=$1 ORDER BY action",
      [tenant],
    );
    assert.deepEqual(
      audits.map(({ action }) => action),
      [
        "policy.configuration_updated",
        "team.invitation_accepted",
        "team.invitation_created",
        "team.invitation_resent",
        "tenant.provisioning_created",
      ],
    );
    assert.ok(audits.every(({ value }) => !value.includes("first.owner")));
    assert.equal(
      (
        await client.query(
          "SELECT 1 FROM platform_operations_audit_events WHERE target_id=$1 AND action='tenant.owner_invitation_resent'",
          [tenant],
        )
      ).rows.length,
      1,
    );
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
}
