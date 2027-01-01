import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { SecretCleanupRepository } from "../services/control-api/dist/secret-cleanup.repository.js";
import { deleteMetaSocialStages } from "../services/control-api/dist/secret-cleanup.service.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { reserveMetaSocialSetup } from "../services/control-api/dist/meta-social-setup.js";
import { metaCredentialRotationReference } from "../services/control-api/dist/connection-secret-reference.js";

export async function verifyMetaSocialSetup({ db, owner, other, stage, claim, admin, cleanupUrl }) {
  const marker = "synthetic-sidecar-value";
  const appId = "110000001",
    pageId = "220000002",
    accountId = "330000003";
  const linked = {
    provider: "instagram",
    authMode: "PAGE_OAUTH",
    appId,
    accountId,
    pageId,
  };
  const messenger = {
    provider: "messenger",
    authMode: "PAGE_OAUTH",
    appId,
    accountId: pageId,
  };
  const direct = {
    provider: "instagram",
    authMode: "INSTAGRAM_LOGIN",
    appId,
    accountId,
  };
  const conflict = (error) => error.code === "23505";
  const setupRows = (tenant, id) =>
    db.rows(tenant, "SELECT * FROM meta_social_setups WHERE connection_id=$1", [id]);

  async function create(actor, target, scenario = "ok") {
    const staged = await stage(actor, target.provider);
    const receipt = await claim(actor, staged);
    const { tenantId, connectionId, actorId } = receipt;
    const ref = metaCredentialRotationReference(tenantId, connectionId, randomUUID());
    const attempt = {
      ...target,
      tenantId,
      connectionId,
      actorId,
      expectedVersion: staged.version,
      graphVersion: "v24.0",
    };
    const binding = {
      ...target,
      secretReference: ref,
      pageId: target.provider === "messenger" ? target.accountId : target.pageId,
    };
    const settings = { ...attempt, secretRef: ref };
    let loseAck = false;
    const deps = {
      actor,
      requestId: randomUUID(),
      db: {
        async withTenant(tenant, work) {
          const value = await db.withTenant(tenant, work);
          if (loseAck) {
            loseAck = false;
            throw new Error("commit acknowledgement lost");
          }
          return value;
        },
      },
      provisioning: {
        async storeMetaCredential(reference, value) {
          assert.equal(reference, ref);
          assert.equal(value.accessToken, marker);
          // A second pool client must already see the committed staging record.
          const [row] = await setupRows(tenantId, connectionId);
          assert.equal(row.phase, "STAGED");
          assert.equal(row.secret_reference, ref);
          for (const raw of [marker, appId, pageId, accountId]) assert(!JSON.stringify(row).includes(raw));
          if (scenario === "write") throw new Error("write acknowledgement lost");
        },
      },
      credentials: {
        async resolveAccessToken(reference, scope) {
          assert.deepEqual(scope, { tenantId, connectionId });
          assert.equal(reference, ref);
          return marker;
        },
      },
      async activate(client, locked, verified, config) {
        assert.deepEqual(locked, receipt);
        assert.deepEqual(verified, binding);
        assert.deepEqual(config, settings);
        await client.query(
          `UPDATE messaging_connections SET secret_reference=$3,version=version+1
          WHERE tenant_id=$1 AND id=$2`,
          [tenantId, connectionId, ref],
        );
        loseAck = scenario === "commit";
        return scenario !== "rollback";
      },
    };
    const reservation = reserveMetaSocialSetup(deps, attempt, receipt);
    const store = () => reservation.secrets.storeMetaCredential(ref, { accessToken: marker });
    if (scenario === "write") await assert.rejects(store(), /write acknowledgement/);
    else await store();
    return {
      ref,
      connectionId,
      tenantId,
      rows: () => setupRows(tenantId, connectionId),
      claim: () => reservation.claim(binding),
      activate: () => reservation.activate(binding, settings),
      resolve: () => reservation.secrets.resolveToken(ref),
      abort: reservation.abort,
      post: reservation.secrets.withPageWrite,
      replay: () =>
        reserveMetaSocialSetup(deps, attempt, receipt).secrets.storeMetaCredential(ref, {
          accessToken: marker,
        }),
    };
  }

  const previous = process.env.SECRET_CLEANUP_DATABASE_URL;
  process.env.SECRET_CLEANUP_DATABASE_URL = cleanupUrl;
  const repository = new SecretCleanupRepository();
  if (previous === undefined) delete process.env.SECRET_CLEANUP_DATABASE_URL;
  else process.env.SECRET_CLEANUP_DATABASE_URL = previous;
  const late = await create(owner, direct);
  await late.abort();
  const claimed = await repository.claimMetaSocialCleanup(25);
  const pending = claimed.filter((row) => row.secret_reference === late.ref);
  assert.equal(pending.length, 1);
  const a = await create(owner, linked, "commit");
  const b = await create(other, messenger);
  assert.deepEqual(await setupRows(other.tenantId, a.connectionId), []);
  await assert.rejects(a.replay(), conflict);
  await assert.rejects(a.resolve(), /META_SOCIAL_SETUP/);
  // Race distinct providers from different workspaces on one Page.
  const results = await Promise.allSettled([a.claim(), b.claim()]);
  assert.deepEqual(
    results.filter((r) => r.status === "fulfilled").map((r) => r.value),
    [true],
  );
  assert.equal(results.find((r) => r.status === "rejected").reason.code, "23505");
  if (results[1].status === "fulfilled") {
    await b.abort();
    assert.equal(await a.claim(), true);
  }
  assert.equal(await a.claim(), false);
  assert.equal(await a.resolve(), marker);
  const peer = await create(owner, messenger);
  await assert.rejects(peer.claim(), conflict);
  const sameAccount = await create(other, direct);
  await assert.rejects(sameAccount.claim(), conflict);
  await sameAccount.abort();
  await a.post(async () => assert.equal((await a.rows())[0].phase, "WRITING"));
  await assert.rejects(a.activate(), /commit acknowledgement/);
  await a.abort();
  assert.equal((await a.rows())[0].phase, "ADOPTED");
  const foreign = await create(other, messenger);
  await assert.rejects(foreign.claim(), conflict);
  await foreign.abort();
  await b.abort();
  assert.equal(await peer.claim(), true);
  assert.equal(await peer.activate(), true);
  await peer.abort();
  assert.equal((await peer.rows())[0].phase, "ADOPTED");
  const independent = await create(other, { ...linked, appId: "440000004" }, "rollback");
  assert.equal(await independent.claim(), true);
  await assert.rejects(independent.activate(), /META_SOCIAL_SETUP/);
  assert.deepEqual(
    await db.rows(other.tenantId, "SELECT secret_reference,version FROM messaging_connections WHERE id=$1", [
      independent.connectionId,
    ]),
    [{ secret_reference: null, version: "2" }],
  );
  await independent.abort();

  const stale = await create(owner, { ...direct, accountId: "550000005" });
  assert.equal(await stale.claim(), true);
  await db.rows(owner.tenantId, "UPDATE messaging_connections SET version=version+1 WHERE id=$1", [
    stale.connectionId,
  ]);
  for (const op of [stale.resolve, stale.activate])
    await assert.rejects(op(), (e) => e.getStatus?.() === 409);
  await stale.abort();
  const write = await create(owner, direct, "write");
  await write.abort();
  assert.equal((await write.rows())[0].phase, "STAGED");
  const uncertain = await create(owner, { ...linked, appId: "770000007" });
  assert.equal(await uncertain.claim(), true);
  await assert.rejects(
    uncertain.post(async () => {
      throw new Error("POST timed out");
    }),
    /timed out/,
  );
  await uncertain.abort();
  const contender = await create(owner, { ...messenger, appId: "770000007" });
  await assert.rejects(contender.claim(), conflict);
  const orphan = await create(owner, { ...direct, accountId: "660000006" });
  await withFixtureTenant(admin, owner.tenantId, () =>
    admin.query(
      "UPDATE meta_social_setups SET expires_at=now()-interval '1 minute' WHERE tenant_id=$1 AND connection_id IN ($2,$3,$4)",
      [owner.tenantId, orphan.connectionId, write.connectionId, uncertain.connectionId],
    ),
  );
  assert.equal(await orphan.claim(), false);
  const sql = "SELECT * FROM app.claim_meta_social_cleanup(25)";
  await assert.rejects(db.rows(owner.tenantId, sql), (e) => e.code === "42501");
  const cleanup = new Client({ connectionString: cleanupUrl });
  await cleanup.connect();
  try {
    const hold = randomUUID();
    await withFixtureTenant(admin, owner.tenantId, () =>
      admin.query(
        `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
       VALUES ($1,$2,'PARTICIPANT',$3,$4,'Synthetic setup hold',$5)`,
        [
          hold,
          owner.tenantId,
          accountId,
          createHash("sha256")
            .update("PARTICIPANT\0" + accountId)
            .digest("hex"),
          owner.userId,
        ],
      ),
    );
    // Replay the already claimed batch with a hold committed before deletion.
    repository.claimMetaSocialCleanup = async () => pending;
    let deleted = 0;
    const drain = () =>
      deleteMetaSocialStages(repository, {
        async deleteSecret(ref) {
          assert.equal(ref, late.ref);
          const lock = await admin.query(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired",
            ["privacy:" + owner.tenantId],
          );
          assert.equal(lock.rows[0].acquired, false);
          deleted++;
        },
      });
    await drain();
    assert.equal(deleted, 0);
    assert.equal((await late.rows())[0].phase, "CLEANING");
    await cleanup.query("BEGIN");
    const held = await cleanup.query(sql);
    assert(!held.rows.some((row) => row.tenant_id === owner.tenantId));
    await cleanup.query("ROLLBACK");
    await withFixtureTenant(admin, owner.tenantId, () =>
      admin.query(
        "UPDATE privacy_legal_holds SET state='RELEASED',released_at=clock_timestamp(),released_by=$2 WHERE id=$1",
        [hold, owner.userId],
      ),
    );
    await drain();
    assert.equal(deleted, 1);
    assert.equal((await late.rows())[0].phase, "CLEANED");
    const rows = (await cleanup.query(sql)).rows;
    const refs = rows.map((row) => row.secret_reference);
    assert(!refs.includes(uncertain.ref));
    assert.equal((await uncertain.rows())[0].phase, "WRITING");
    await assert.rejects(contender.claim(), conflict);
    await contender.abort();
    assert(!refs.includes(a.ref) && !refs.includes(peer.ref));
    for (const entry of [b, foreign, sameAccount, independent, write, orphan, stale]) {
      assert(refs.includes(entry.ref));
      const [row] = await entry.rows();
      assert.equal(row.phase, "CLEANING");
      await cleanup.query("SELECT app.finish_meta_social_cleanup($1)", [row.id]);
      const [clean] = await entry.rows();
      assert.equal(clean.phase, "CLEANED");
      for (const field of ["account_key", "page_key", "secret_reference"]) assert.equal(clean[field], null);
    }
    await assert.rejects(orphan.replay(), conflict);
  } finally {
    await Promise.all([cleanup.end(), repository.onModuleDestroy()]);
  }
  const audit = await db.rows(
    owner.tenantId,
    `SELECT previous_value,new_value FROM audit_events
    WHERE target_type='meta_social_setups' AND target_id=$1`,
    [(await a.rows())[0].id],
  );
  assert.equal(audit.length, 5);
  for (const raw of [marker, a.ref, accountId, pageId, appId]) assert(!JSON.stringify(audit).includes(raw));
}
