import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";

export async function verifyMessagingRevisionPublication(adminUrl) {
  const client = new Client({ connectionString: adminUrl });
  const query = (sql, args) => client.query(sql, args);
  const write = async (sql, args) => {
    const result = await query(sql, args);
    assert.equal(result.rowCount, 1);
    return result.rows[0]?.id;
  };
  const tenant = randomUUID();
  const other = randomUUID();
  const scope = (id) =>
    query("SELECT set_config('app.tenant_id',$1,true)", [id]);
  const seed = async (id) => {
    await scope(id);
    await write(
      "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic tenant',$2,'ACTIVE')",
      [id, `publication-${id}`],
    );
    const channel = await write(
      `INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
       VALUES ($1,'SYNTHETIC','Synthetic channel') RETURNING id`,
      [id],
    );
    const adapter = await write(
      `INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       VALUES ($1,$2,'synthetic','Synthetic adapter','{}') RETURNING id`,
      [id, channel],
    );
    return () =>
      write(
        `INSERT INTO messaging_connections(tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
       VALUES ($1,$2,$3,'Synthetic line','secret://synthetic/line') RETURNING id`,
        [id, channel, adapter],
      );
  };
  const draft = (connection, number, published = false, owner = tenant) =>
    write(
      `INSERT INTO messaging_connection_revisions(tenant_id,connection_id,revision_no,capability_snapshot,published_at)
       VALUES ($1,$2,$3,'{}',CASE WHEN $4 THEN now() END) RETURNING id`,
      [owner, connection, number, published],
    );
  const point = (connection, revision) =>
    write(
      "UPDATE messaging_connections SET active_revision_id=$2,version=version+1 WHERE id=$1",
      [connection, revision],
    );
  const activate = (id) =>
    write(
      "UPDATE messaging_connection_revisions SET state='ACTIVE',activated_at=now() WHERE id=$1",
      [id],
    );
  const retire = (id) =>
    write(
      "UPDATE messaging_connection_revisions SET state='RETIRED',activated_at=NULL WHERE id=$1",
      [id],
    );
  const publish = (id) =>
    write(
      "UPDATE messaging_connection_revisions SET published_at=now() WHERE id=$1",
      [id],
    );

  // Force the same pending constraint events as COMMIT without retaining fixtures.
  const validate = async () => {
    await query("SET CONSTRAINTS ALL IMMEDIATE");
    await query("SET CONSTRAINTS ALL DEFERRED");
  };
  const reject = async (action, code = "23514", prepare) => {
    await query("SAVEPOINT invalid_write");
    if (prepare) await prepare();
    await assert.rejects(action, { code });
    await query("ROLLBACK TO SAVEPOINT invalid_write");
    await query("RELEASE SAVEPOINT invalid_write");
  };
  const rejectAtCommit = (prepare) => reject(validate, "23514", prepare);

  await client.connect();
  try {
    await query("BEGIN");
    const foreignLine = await (await seed(other))();
    const foreign = await draft(foreignLine, 1, true, other);
    const connection = await seed(tenant);
    const line = await connection();
    const sibling = await connection();
    const generic = await connection();
    await query("SET LOCAL ROLE wasalx_app");
    const first = await draft(line, 1);
    const siblingDraft = await draft(sibling, 1, true);
    await publish(first);
    await validate();
    await rejectAtCommit(() => point(line, first));
    await rejectAtCommit(() => activate(first));
    await rejectAtCommit(async () => {
      await write(
        `INSERT INTO messaging_connection_revisions
           (tenant_id,connection_id,revision_no,capability_snapshot,published_at,state,activated_at)
         VALUES ($1,$2,2,'{}',now(),'ACTIVE',now())`,
        [tenant, sibling],
      );
    });
    await reject(() => point(line, foreign), "23503");
    assert.equal(
      (
        await query(
          "SELECT id FROM messaging_connection_revisions WHERE id=$1",
          [foreign],
        )
      ).rowCount,
      0,
    );
    await point(line, first);
    await activate(first);
    await validate();
    await rejectAtCommit(() => point(sibling, first));
    await rejectAtCommit(() =>
      write(
        `INSERT INTO messaging_connections
           (tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,active_revision_id)
         SELECT tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,active_revision_id
           FROM messaging_connections WHERE id=$1`,
        [line],
      ),
    );
    await rejectAtCommit(() => point(line, null));
    await reject(() => retire(first));
    await reject(
      () =>
        write("DELETE FROM messaging_connection_revisions WHERE id=$1", [
          first,
        ]),
      "42501",
    );
    for (const assignment of [
      "id=gen_random_uuid()",
      "configuration='{\"changed\":true}'",
      "capability_snapshot='{\"changed\":true}'",
      "activated_at=activated_at+interval '1 second'",
      "published_at=NULL",
      "published_at=published_at+interval '1 second'",
    ]) {
      await reject(() =>
        write(
          `UPDATE messaging_connection_revisions SET ${assignment} WHERE id=$1`,
          [first],
        ),
      );
    }

    const second = await draft(line, 2);
    await reject(async () => {
      await point(line, second);
      await retire(first);
    });
    await publish(second);
    await validate();
    await reject(() => retire(second));
    await reject(async () => {
      await point(line, siblingDraft);
      await retire(first);
    });
    await rejectAtCommit(() => point(line, second));
    const beginReplacement = async () => {
      await point(line, second);
      await retire(first);
    };
    await rejectAtCommit(beginReplacement);
    await rejectAtCommit(async () => {
      await beginReplacement();
      await point(line, null);
    });
    await rejectAtCommit(async () => {
      await beginReplacement();
      await scope(other);
    });
    await rejectAtCommit(async () => {
      await beginReplacement();
      const third = await draft(line, 3, true);
      await point(line, third);
      await activate(third);
    });

    const revisions = async () =>
      (
        await query(
          `SELECT r.id,r.state,r.activated_at IS NOT NULL AS activated,
                r.published_at IS NOT NULL AS published,c.active_revision_id=r.id AS selected
           FROM messaging_connections c JOIN messaging_connection_revisions r
             ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
          WHERE c.id=$1 ORDER BY r.revision_no`,
          [line],
        )
      ).rows;
    const active = (id) => ({
      id,
      state: "ACTIVE",
      activated: true,
      published: true,
      selected: true,
    });
    assert.deepEqual(await revisions(), [
      active(first),
      {
        id: second,
        state: "DRAFT",
        activated: false,
        published: true,
        selected: false,
      },
    ]);
    await beginReplacement();
    await activate(second);
    await validate();
    assert.deepEqual(await revisions(), [
      {
        id: first,
        state: "RETIRED",
        activated: false,
        published: true,
        selected: false,
      },
      active(second),
    ]);
    await reject(() =>
      write(
        "UPDATE messaging_connection_revisions SET state='DRAFT' WHERE id=$1",
        [first],
      ),
    );

    // Rotation appends an already published draft. Generic onboarding activates
    // an unmarked revision first, and it retains the original retirement guard.
    const rotated = await draft(line, 3, true);
    await point(line, rotated);
    await retire(second);
    await activate(rotated);
    await validate();
    assert.deepEqual((await revisions()).at(-1), active(rotated));
    const legacy = await draft(generic, 1);
    await activate(legacy);
    await validate();
    await point(generic, legacy);
    await validate();
    await reject(() => publish(legacy));
    const next = await draft(generic, 2, true);
    await reject(async () => {
      await point(generic, next);
      await retire(legacy);
    });

    // An admitted privacy job can unlink and remove a published active revision
    // only after the tenant's legal hold is released.
    await query("RESET ROLE");
    const actor = randomUUID();
    await write(
      `INSERT INTO users(id,oidc_subject,email,display_name)
       VALUES ($1,$2,$3,'Synthetic operator')`,
      [actor, `operator-${actor}`, `${actor}@example.invalid`],
    );
    await write(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'tenant_admin')",
      [tenant, actor],
    );
    const hold = await write(
      `INSERT INTO privacy_legal_holds(tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
       VALUES ($1::uuid,'TENANT',$1::text,$2,'Synthetic hold',$3) RETURNING id`,
      [
        tenant,
        createHash("sha256").update(`TENANT\0${tenant}`).digest("hex"),
        actor,
      ],
    );
    const job = randomUUID();
    await write(
      `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,
         state,stage,attempts,lease_id,lease_expires_at,fencing_token)
       VALUES ($1::uuid,$2::uuid,'DELETE','TENANT',$2::text,'DELETE_TICKETS',$1::text,
         'RUNNING','DISCOVER',1,gen_random_uuid(),clock_timestamp()+interval '10 minutes',1)`,
      [job, tenant],
    );
    await write(
      `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256,state)
       VALUES ($1,$2,'MESSAGING_CONNECTION_REVISION',$3,$4,'PENDING')`,
      [
        tenant,
        job,
        rotated,
        createHash("sha256").update(rotated).digest("hex"),
      ],
    );
    await write("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [job]);
    await query("SET LOCAL ROLE wasalx_app");
    await point(line, null);
    const remove = () =>
      write("DELETE FROM messaging_connection_revisions WHERE id=$1", [
        rotated,
      ]);
    await reject(remove, "55000");
    await query("RESET ROLE");
    await write(
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=$2 WHERE id=$1",
      [hold, actor],
    );
    await query("SET LOCAL ROLE wasalx_app");
    await remove();
    await validate();
    return { replaced: true, incompleteRejected: true, privacyDeletion: true };
  } finally {
    await query("ROLLBACK");
    await client.end();
  }
}
