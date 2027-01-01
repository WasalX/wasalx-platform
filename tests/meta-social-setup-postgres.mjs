import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { mock } from "node:test";
import { loadMetaSocialApps } from "../packages/core/dist/meta-social-apps.js";
import { createMetaSocialActivation } from "../services/control-api/dist/meta-social-activation.js";
import { createMetaSocialHealth } from "../services/control-api/dist/meta-social-health.js";
import { protocol } from "../services/control-api/dist/meta-social-oauth.config.js";
import { SecretCleanupRepository } from "../services/control-api/dist/secret-cleanup.repository.js";
import { deleteMetaSocialStages } from "../services/control-api/dist/secret-cleanup.service.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { reserveMetaSocialSetup } from "../services/control-api/dist/meta-social-setup.js";
import { metaCredentialRotationReference as rotation } from "../services/control-api/dist/connection-secret-reference.js";

export async function verifyMetaSocialSetup(fixture) {
  const { db, owner, other, stage, claim, admin, cleanupUrl } = fixture;
  const tenant = owner.tenantId;
  const writeAsOwner = (sql, args) =>
    withFixtureTenant(admin, tenant, () => admin.query(sql, args));
  const marker = "synthetic-sidecar-value";
  const appId = "110000001",
    pageId = "220000002",
    accountId = "330000003";
  const instagram = { provider: "instagram", appId, accountId };
  const direct = { ...instagram, authMode: "INSTAGRAM_LOGIN" };
  const page = { appId, authMode: "PAGE_OAUTH" };
  const linked = { ...instagram, ...page, pageId };
  const messenger = { ...page, provider: "messenger", accountId: pageId };
  const conflict = (error) => error.code === "23505";
  const setupSql = "SELECT * FROM meta_social_setups WHERE connection_id=$1";
  const setupRows = (scope, id) => db.rows(scope, setupSql, [id]);

  async function create(actor, target, scenario = "ok") {
    const staged = await stage(actor, target.provider);
    const receipt = await claim(actor, staged);
    const { tenantId, connectionId, actorId } = receipt;
    const ref = rotation(tenantId, connectionId, randomUUID());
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
      pageId:
        target.provider === "messenger" ? target.accountId : target.pageId,
    };
    const settings = { ...attempt, secretRef: ref };
    let loseAck = false;
    let writes = 0;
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
        async storeMessagingCredential(reference, value, writeBefore) {
          writes++;
          assert.equal(reference, ref);
          assert.equal(value.accessToken, marker);
          // A second pool client must already see the committed staging record.
          const rows = await setupRows(tenantId, connectionId);
          assert.equal(rows.length, 1);
          const [row] = rows;
          assert.equal(row.phase, "STAGED");
          assert.equal(row.secret_reference, ref);
          assert.equal(
            writeBefore,
            new Date(row.expires_at.getTime() - 60_000).toISOString(),
          );
          for (const raw of [marker, appId, pageId, accountId])
            assert(!JSON.stringify(row).includes(raw));
          if (scenario === "write")
            throw new Error("write acknowledgement lost");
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
        if (scenario === "health") {
          const { accountId, authMode } = target;
          return createMetaSocialActivation(async () => true)(
            client,
            locked,
            {
              ...verified,
              issuedAt: 1700000000,
              expiresAt: 4070908800,
              scopes: protocol(target).scopes.split(","),
            },
            {
              tenantId,
              connectionId,
              accountId,
              authMode,
              graphVersion: attempt.graphVersion,
              secretRef: ref,
            },
          );
        }
        await client.query(
          `UPDATE messaging_connections SET secret_reference=$3,version=version+1
          WHERE tenant_id=$1 AND id=$2`,
          [tenantId, connectionId, ref],
        );
        loseAck = scenario === "commit";
        return scenario !== "rollback";
      },
    };
    const reserve = () => reserveMetaSocialSetup(deps, attempt, receipt);
    const reservation = reserve();
    const store = ({ secrets }) =>
      secrets.storeMetaCredential(ref, { accessToken: marker });
    const stagedWrite = store(reservation);
    if (scenario === "write") {
      await assert.rejects(stagedWrite, /write acknowledgement/);
      await assert.rejects(store(reservation), /META_SOCIAL_SETUP/);
      await assert.rejects(store(reserve()), conflict);
      assert.equal(await reservation.claim(binding), false);
    } else await stagedWrite;
    assert.equal(writes, 1);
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
      replay: () => store(reserve()),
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
  const winners = results.filter((r) => r.status === "fulfilled");
  const loser = results.find((r) => r.status === "rejected");
  assert.deepEqual(
    winners.map((r) => r.value),
    [true],
  );
  assert.equal(loser.reason.code, "23505");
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
  const anotherApp = { ...linked, appId: "440000004" };
  const independent = await create(other, anotherApp, "rollback");
  assert.equal(await independent.claim(), true);
  await assert.rejects(independent.activate(), /META_SOCIAL_SETUP/);
  assert.deepEqual(
    await db.rows(
      other.tenantId,
      "SELECT secret_reference,version FROM messaging_connections WHERE id=$1",
      [independent.connectionId],
    ),
    [{ secret_reference: null, version: "2" }],
  );
  await independent.abort();

  const stale = await create(owner, { ...direct, accountId: "550000005" });
  assert.equal(await stale.claim(), true);
  await db.rows(
    tenant,
    "UPDATE messaging_connections SET version=version+1 WHERE id=$1",
    [stale.connectionId],
  );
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
  const apps = loadMetaSocialApps(
    new URL("./fixtures/meta-social-apps.json", import.meta.url),
  );
  const active = await create(
    owner,
    { ...direct, appId: apps.registration(direct).appId },
    "health",
  );
  assert.equal(await active.claim(), true);
  assert.equal(await active.activate(), true);
  let reads = 0;
  const health = (actor, row, expectedVersion = 3) =>
    createMetaSocialHealth(
      {
        db,
        apps: () => apps,
        inspectMessagingWebhookRoute: async () => null,
        credentials: {
          async resolveAccessToken(ref) {
            reads++;
            assert.equal(ref, active.ref);
            return marker;
          },
        },
      },
      actor,
      randomUUID(),
    ).check(actor, {
      provider: "instagram",
      connectionId: row.connectionId,
      expectedVersion,
    });
  const unavailable = { status: "UNAVAILABLE" };
  assert.deepEqual(await health(other, active), unavailable);
  assert.deepEqual(await health(owner, active, 2), unavailable);
  assert.deepEqual(await health(owner, uncertain, 2), unavailable);
  assert.equal((await uncertain.rows())[0].phase, "WRITING");
  assert.equal(reads, 0);
  let revoke = false,
    changed = 0;
  const probe = mock.method(globalThis, "fetch", async (url) => {
    if (url.pathname.endsWith("/me"))
      return Response.json({ id: "12345678", user_id: accountId });
    if (revoke) {
      // A second transaction must acquire the parent immediately during Graph I/O.
      changed = await db.withTenant(tenant, async (client) => {
        const args = [active.connectionId];
        await client.query(
          "SELECT id FROM messaging_connections WHERE id=$1 FOR UPDATE NOWAIT",
          args,
        );
        return (
          await client.query(
            "UPDATE messaging_connections SET state='REVOKED',version=version+1 WHERE id=$1",
            args,
          )
        ).rowCount;
      });
    }
    return Response.json({ data: [] });
  });
  try {
    assert.deepEqual(await health(owner, active), {
      status: "VERIFIED",
      subscribed: false,
      routeActive: false,
      expiresAt: 4070908800,
    });
    revoke = true;
    assert.deepEqual(await health(owner, active), unavailable);
    assert.equal(changed, 1);
    assert.equal(reads, 2);
  } finally {
    probe.mock.restore();
  }
  const contender = await create(owner, { ...messenger, appId: "770000007" });
  await assert.rejects(contender.claim(), conflict);
  const orphan = await create(owner, { ...direct, accountId: "660000006" });
  const expired = [orphan, write, uncertain].map((row) => row.connectionId);
  await writeAsOwner(
    "UPDATE meta_social_setups SET expires_at=now()-interval '1 minute' WHERE tenant_id=$1 AND connection_id=ANY($2::uuid[])",
    [tenant, expired],
  );
  assert.equal(await orphan.claim(), false);
  const sql = "SELECT * FROM app.claim_meta_social_cleanup(25)";
  await assert.rejects(db.rows(tenant, sql), (e) => e.code === "42501");
  const cleanup = new Client({ connectionString: cleanupUrl });
  await cleanup.connect();
  try {
    const hold = randomUUID();
    const digest = createHash("sha256")
      .update("PARTICIPANT\0" + accountId)
      .digest("hex");
    await writeAsOwner(
      `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
       VALUES ($1,$2,'PARTICIPANT',$3,$4,'Synthetic setup hold',$5)`,
      [hold, tenant, accountId, digest, owner.userId],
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
            ["privacy:" + tenant],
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
    assert(!held.rows.some((row) => row.tenant_id === tenant));
    await cleanup.query("ROLLBACK");
    await writeAsOwner(
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=clock_timestamp(),released_by=$2 WHERE id=$1",
      [hold, owner.userId],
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
    const aborted = [b, foreign, sameAccount, independent, stale];
    for (const entry of [...aborted, write, orphan]) {
      assert(refs.includes(entry.ref));
      const [row] = await entry.rows();
      assert.equal(row.phase, "CLEANING");
      await cleanup.query("SELECT app.finish_meta_social_cleanup($1)", [
        row.id,
      ]);
      const [clean] = await entry.rows();
      assert.equal(clean.phase, "CLEANED");
      for (const field of ["account_key", "page_key", "secret_reference"])
        assert.equal(clean[field], null);
    }
    await assert.rejects(orphan.replay(), conflict);
  } finally {
    await Promise.all([cleanup.end(), repository.onModuleDestroy()]);
  }
  const audit = await db.rows(
    tenant,
    `SELECT previous_value,new_value FROM audit_events
    WHERE target_type='meta_social_setups' AND target_id=$1`,
    [(await a.rows())[0].id],
  );
  assert.equal(audit.length, 5);
  for (const raw of [marker, a.ref, accountId, pageId, appId])
    assert(!JSON.stringify(audit).includes(raw));
}
