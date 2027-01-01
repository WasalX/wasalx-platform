import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  reserveMessagingProviderIdentity as reserve,
  confirmMessagingProviderIdentity as confirm,
} from "../services/control-api/dist/messaging-provider-identity.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { accountIdentity } from "./messaging-account-fixture.mjs";
import { pollFor } from "./support/poll-for.mjs";

const bind = { action: "BIND" };
const unbind = (claimId) => ({ action: "UNBIND", claimId });
const telegram = { provider: "telegram", botId: "991824017" };
const slack = { provider: "slack", appId: "ASYNTH42", teamId: "TSYNTH18" };
const denied = (error) => {
  assert.equal(error.getStatus?.(), 409);
  assert.deepEqual(error.getResponse(), {
    message: "Messaging installation is unavailable",
    error: "Conflict",
    statusCode: 409,
  });
  assert.equal(error.cause, undefined);
  return true;
};

async function seed(admin, tenantId, provider, count = 1) {
  const channel = randomUUID();
  const adapter = randomUUID();
  return withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      `INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
       VALUES ($1,$2,$3,'Synthetic channel')`,
      [channel, tenantId, provider.toUpperCase()],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters
         (id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
       VALUES ($1,$2,$3,$4,'Synthetic adapter','{}')`,
      [adapter, tenantId, channel, provider],
    );
    const rows = await admin.query(
      `INSERT INTO messaging_connections
         (tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,version)
       SELECT $1,$2,$3,'Synthetic connection','secret://synthetic/setup',2 FROM generate_series(1,$4)
       RETURNING id`,
      [tenantId, channel, adapter, count],
    );
    return rows.rows.map(({ id }) => ({
      tenantId,
      connectionId: id,
      connectionVersion: "2",
      revisionId: null,
    }));
  });
}

async function advance(admin, binding, state, activate = false) {
  const { tenantId, connectionId } = binding;
  const revisionId = activate ? randomUUID() : binding.revisionId;
  return withFixtureTenant(admin, tenantId, async () => {
    if (activate)
      await admin.query(
        `INSERT INTO messaging_connection_revisions
         (id,tenant_id,connection_id,revision_no,state,capability_snapshot,activated_at)
       VALUES ($1,$2,$3,1,'ACTIVE','{}',now())`,
        [revisionId, tenantId, connectionId],
      );
    const row = await admin.query(
      `UPDATE messaging_connections SET state=$3,active_revision_id=$4,version=version+1
        WHERE tenant_id=$1 AND id=$2 RETURNING version::text`,
      [tenantId, connectionId, state, revisionId],
    );
    return { ...binding, revisionId, connectionVersion: row.rows[0].version };
  });
}

function authorized(client, actor, work) {
  return withFixtureTenant(client, actor.tenantId, async () => {
    await client.query(
      "SELECT set_config('app.actor_id',$1,true),set_config('app.request_id',$2,true)",
      [actor.memberId, randomUUID()],
    );
    return work(client);
  });
}

function waitForBlock(admin, blocker, waiting, message) {
  return pollFor(
    async () =>
      (
        await admin.query("SELECT $1=ANY(pg_blocking_pids($2)) AS blocked", [
          blocker.processID,
          waiting.processID,
        ])
      ).rows[0].blocked,
    message,
    3000,
    10,
  );
}

export async function verifyMessagingProviderIdentity(
  admin,
  app,
  appUrl,
  first,
  second,
) {
  const other = new Client({ connectionString: appUrl });
  await other.connect();
  try {
    const own = (fn) => authorized(app, first, fn);
    const peer = (fn) => authorized(other, second, fn);
    const [one, sibling] = await seed(admin, first.tenantId, "telegram", 2);
    const [two] = await seed(admin, second.tenantId, "telegram");
    const attempt = (binding, identity = telegram, intent = bind) =>
      own((c) => reserve(c, binding, identity, intent));
    const compete = () => peer((c) => reserve(c, two, telegram, bind));

    await assert.rejects(attempt({ ...one, connectionVersion: "1" }), denied);
    await assert.rejects(attempt({ ...one, revisionId: randomUUID() }), denied);
    await assert.rejects(attempt(one, slack), denied);
    await assert.rejects(
      attempt(one, { ...telegram, botId: "0" + telegram.botId }),
      denied,
    );
    await assert.rejects(attempt(two), denied);
    await assert.rejects(attempt({ ...two, tenantId: first.tenantId }), denied);
    await assert.rejects(
      withFixtureTenant(app, first.tenantId, () =>
        reserve(app, one, telegram, bind),
      ),
      denied,
    );

    // Force actual contention, independent of client scheduling or network timing.
    let loser;
    const initial = await own(async (c) => {
      const result = await reserve(c, one, telegram, bind);
      assert.equal(result.status, "STARTED");
      loser = compete().then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await waitForBlock(
        admin,
        app,
        other,
        "Other tenant must wait for the uncommitted installation",
      );
      return result;
    });
    denied((await loser).error);
    await assert.rejects(attempt(sibling), denied);
    await assert.rejects(
      attempt(one, { ...telegram, botId: "991824018" }),
      denied,
    );
    await assert.rejects(
      peer((c) => confirm(c, two, telegram, bind, initial.claimId)),
      denied,
    );
    for (const query of [
      "SELECT * FROM messaging_provider_identities WHERE id=$1",
      "UPDATE messaging_provider_identities SET confirmed=true WHERE id=$1",
      "DELETE FROM messaging_provider_identities WHERE id=$1",
      "INSERT INTO messaging_provider_identities(id) VALUES ($1)",
    ])
      await assert.rejects(
        peer((c) => c.query(query, [one.connectionId])),
        { code: "42501" },
      );
    await assert.rejects(
      admin.query("DELETE FROM messaging_connections WHERE id=$1", [
        one.connectionId,
      ]),
      { code: "55000" },
    );

    // Simulate losing the response, including a changed version before reconciliation.
    assert.deepEqual(await attempt(one), { ...initial, status: "PENDING" });
    await assert.rejects(
      attempt(one, telegram, unbind(initial.claimId)),
      denied,
    );
    const updated = await advance(admin, one, "PROVISIONING");
    const pending = await attempt(updated);
    assert.equal(pending.status, "PENDING");
    assert.notEqual(pending.claimId, initial.claimId);
    await assert.rejects(
      own((c) => confirm(c, updated, telegram, bind, initial.claimId)),
      denied,
    );
    await assert.rejects(compete(), denied);
    const complete = (binding, claimId) =>
      own((c) => confirm(c, binding, telegram, bind, claimId));
    assert.deepEqual(await complete(updated, pending.claimId), {
      ...pending,
      status: "CONFIRMED",
    });
    assert.deepEqual(
      await complete(updated, pending.claimId),
      await attempt(updated),
    );

    const active = await advance(admin, updated, "WORKING", true);
    await assert.rejects(attempt({ ...active, revisionId: null }), denied);
    await assert.rejects(
      attempt({ ...active, revisionId: randomUUID() }),
      denied,
    );
    const rotation = await attempt(active);
    assert.equal(rotation.status, "STARTED");
    assert.notEqual(rotation.claimId, pending.claimId);
    await assert.rejects(compete(), denied);
    await complete(active, rotation.claimId);
    const paused = await advance(admin, active, "PAUSED");
    await assert.rejects(attempt(paused), denied);
    await assert.rejects(compete(), denied);
    const release = unbind(rotation.claimId);
    await assert.rejects(
      attempt(paused, telegram, unbind(pending.claimId)),
      denied,
    );
    await assert.rejects(
      peer((c) => reserve(c, two, telegram, release)),
      denied,
    );
    await assert.rejects(attempt(active, telegram, release), denied);
    const scope = createHash("sha256")
      .update("REFERENCE\0" + paused.connectionId)
      .digest("hex");
    const tryHold = (c) =>
      c.query(
        `INSERT INTO privacy_legal_holds
           (tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
         SELECT $1,'REFERENCE',$2,$3,'Synthetic installation hold',$4
          WHERE pg_try_advisory_xact_lock(hashtextextended('privacy:'||$1::uuid::text,0))`,
        [first.tenantId, paused.connectionId, scope, first.memberId],
      );
    // Roll the synthetic hold back with each rejected transaction.
    const underHold = (operation) =>
      authorized(admin, first, async (c) => {
        assert.equal((await tryHold(c)).rowCount, 1);
        await assert.rejects(own(operation), denied);
        await c.query("SET LOCAL ROLE wasalx_app");
        return operation(c);
      });
    // SHARE permits SELECT FOR UPDATE but stops the UPDATE before its
    // statement trigger. A late lock lets the hold commit in this gap.
    const raceHold = async (operation) => {
      const locked = Promise.withResolvers();
      const [inserted, receipt] = await Promise.all([
        authorized(admin, first, async (c) => {
          await c.query(
            "LOCK TABLE messaging_provider_identities IN SHARE MODE",
          );
          locked.resolve();
          await waitForBlock(admin, admin, app, "Unbind must reach its write");
          return (await tryHold(c)).rowCount;
        }),
        locked.promise.then(operation),
      ]);
      assert.equal(inserted, 0, "A hold committed after the unbind hold check");
      return receipt;
    };
    await assert.rejects(
      underHold((c) => reserve(c, paused, telegram, release)),
      denied,
    );
    const removing = await raceHold(() => attempt(paused, telegram, release));
    assert.equal(removing.status, "STARTED");
    assert.deepEqual(await attempt(paused, telegram, release), {
      ...removing,
      status: "PENDING",
    });
    const finish = (binding, claimId = removing.claimId) =>
      own((c) => confirm(c, binding, telegram, release, claimId));
    await assert.rejects(
      underHold((c) => confirm(c, paused, telegram, release, removing.claimId)),
      denied,
    );
    await assert.rejects(finish(paused, randomUUID()), denied);
    await assert.rejects(
      peer((c) => confirm(c, two, telegram, release, removing.claimId)),
      denied,
    );
    await assert.rejects(compete(), denied);
    assert.equal((await raceHold(() => finish(paused))).status, "CONFIRMED");
    assert.equal((await finish(paused)).status, "CONFIRMED");
    const freed = await admin.query(
      "SELECT identity_digest FROM messaging_provider_identities WHERE id=$1",
      [one.connectionId],
    );
    assert.deepEqual(freed.rows, [{ identity_digest: null }]);

    const next = await compete();
    assert.equal(next.status, "STARTED");
    const resumed = await advance(admin, paused, "WORKING");
    await assert.rejects(attempt(resumed), denied);
    await peer((c) => confirm(c, two, telegram, bind, next.claimId));
    const transfer = unbind(next.claimId);
    const off = await peer((c) => reserve(c, two, telegram, transfer));
    await peer((c) => confirm(c, two, telegram, transfer, off.claimId));
    const reclaimed = await attempt(resumed);
    assert.equal(reclaimed.status, "STARTED");
    await complete(resumed, reclaimed.claimId);
    await assert.rejects(finish(resumed), denied);
    await assert.rejects(attempt(resumed, telegram, release), denied);
    await assert.rejects(compete(), denied);
    await admin.query("DELETE FROM messaging_connections WHERE id=$1", [
      two.connectionId,
    ]);
    assert.equal(
      (
        await admin.query(
          "SELECT FROM messaging_provider_identities WHERE id=$1",
          [two.connectionId],
        )
      ).rowCount,
      0,
    );

    const [install] = await seed(admin, first.tenantId, "slack");
    const [duplicate, differentApp, differentTeam] = await seed(
      admin,
      second.tenantId,
      "slack",
      3,
    );
    const concurrent = await Promise.all([
      attempt(install, slack),
      authorized(other, first, (c) => reserve(c, install, slack, bind)),
    ]);
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [
      "PENDING",
      "STARTED",
    ]);
    assert.equal(concurrent[0].claimId, concurrent[1].claimId);
    await assert.rejects(
      peer((c) => reserve(c, duplicate, slack, bind)),
      denied,
    );
    for (const [binding, identity] of [
      [differentApp, { ...slack, appId: "ASYNTH43" }],
      [differentTeam, { ...slack, teamId: "TSYNTH19" }],
    ])
      assert.equal(
        (await peer((c) => reserve(c, binding, identity, bind))).status,
        "STARTED",
      );
    for (const [provider, id, appId, otherId] of [
      ["x", "9876543210987654321", null, "9876543210987654322"],
      ["tiktok", "Open_One", "789123456", "open_One"],
    ]) {
      const [owner] = await seed(admin, first.tenantId, provider);
      const [rival, separate, alternate] = await seed(
        admin,
        second.tenantId,
        provider,
        3,
      );
      const verified = accountIdentity(owner, provider, id, appId);
      const competitor = accountIdentity(rival, provider, id, appId);
      const contend = () => peer((c) => reserve(c, rival, competitor, bind));
      await assert.rejects(attempt(owner, competitor), denied);
      await assert.rejects(attempt(owner, slack), denied);
      await assert.rejects(
        attempt(owner, { ...verified, registration: undefined }),
        denied,
      );

      // Distinct registrations for the same account contend on the global
      // key even before either tenant has received provider confirmation.
      let waiting;
      const claim = await own(async (c) => {
        const result = await reserve(c, owner, verified, bind);
        assert.equal(result.status, "STARTED");
        waiting = contend().then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
        await waitForBlock(
          admin,
          app,
          other,
          "Competing account must wait for commit",
        );
        return result;
      });
      denied((await waiting).error);
      assert.deepEqual(await attempt(owner, verified), {
        ...claim,
        status: "PENDING",
      });
      const mismatch = accountIdentity(owner, provider, otherId, appId);
      await assert.rejects(
        own((c) => confirm(c, owner, mismatch, bind, claim.claimId)),
        denied,
      );
      await assert.rejects(
        peer((c) => confirm(c, rival, competitor, bind, claim.claimId)),
        denied,
      );
      const distinct = accountIdentity(separate, provider, otherId, appId);
      assert.equal(
        (await peer((c) => reserve(c, separate, distinct, bind))).status,
        "STARTED",
      );
      if (provider === "tiktok") {
        const differentApp = "789123457";
        const wrongScope = accountIdentity(owner, provider, id, differentApp);
        await assert.rejects(
          own((c) => confirm(c, owner, wrongScope, bind, claim.claimId)),
          denied,
        );
        const unrelated = accountIdentity(
          alternate,
          provider,
          id,
          differentApp,
        );
        assert.equal(
          (await peer((c) => reserve(c, alternate, unrelated, bind))).status,
          "STARTED",
        );
      }
      assert.deepEqual(
        await own((c) => confirm(c, owner, verified, bind, claim.claimId)),
        { ...claim, status: "CONFIRMED" },
      );
      const live = await advance(admin, owner, "WORKING", true);
      const suspended = await advance(admin, live, "PAUSED");
      const removal = unbind(claim.claimId);
      await assert.rejects(attempt(live, verified, removal), denied);
      await assert.rejects(attempt(suspended, mismatch, removal), denied);
      await assert.rejects(contend(), denied);
      const releasing = await attempt(suspended, verified, removal);
      assert.equal(releasing.status, "STARTED");
      await assert.rejects(contend(), denied);
      await assert.rejects(
        own((c) => confirm(c, suspended, verified, removal, claim.claimId)),
        denied,
      );
      const released = await own((c) =>
        confirm(c, suspended, verified, removal, releasing.claimId),
      );
      assert.deepEqual(released, { ...releasing, status: "CONFIRMED" });
      const acquired = await contend();
      assert.equal(acquired.status, "STARTED");
      assert.notEqual(acquired.claimId, claim.claimId);
      assert.deepEqual(await attempt(suspended, verified, removal), released);
      assert.deepEqual(await contend(), { ...acquired, status: "PENDING" });
      const fence = await admin.query(
        "SELECT identity_digest,confirmed FROM messaging_provider_identities WHERE id=$1",
        [owner.connectionId],
      );
      assert.deepEqual(fence.rows, [
        { identity_digest: null, confirmed: true },
      ]);
      const events = await admin.query(
        "SELECT previous_value,new_value FROM audit_events WHERE target_type='messaging_provider_identities' AND target_id=$1",
        [owner.connectionId],
      );
      assert.equal(events.rowCount, 4);
      for (const event of events.rows) {
        assert.deepEqual(
          event.previous_value,
          event.new_value.operation === "INSERT" ? null : event.new_value,
        );
        assert.deepEqual(Object.keys(event.new_value).sort(), [
          "operation",
          "table",
        ]);
        assert.equal(event.new_value.table, "messaging_provider_identities");
        assert.ok(["INSERT", "UPDATE"].includes(event.new_value.operation));
      }
    }

    const ordinary = await seed(admin, first.tenantId, "custom_http", 2);
    assert.equal(ordinary.length, 2);
    await assert.rejects(attempt(ordinary[0], telegram), denied);

    const audit = await admin.query(
      `SELECT actor_id,previous_value,new_value FROM audit_events
        WHERE target_type='messaging_provider_identities' AND target_id=$1`,
      [install.connectionId],
    );
    assert.deepEqual(audit.rows, [
      {
        actor_id: first.memberId,
        previous_value: null,
        new_value: {
          table: "messaging_provider_identities",
          operation: "INSERT",
        },
      },
    ]);
    // Release both installations before the shared tenant's deletion test.
    await own((c) => confirm(c, install, slack, bind, concurrent[0].claimId));
    for (const [route, bot, owner] of [
      [install, slack, concurrent[0]],
      [resumed, telegram, reclaimed],
    ]) {
      const intent = unbind(owner.claimId);
      const { claimId, status } = await attempt(route, bot, intent);
      assert.equal(status, "STARTED");
      const done = await own((c) => confirm(c, route, bot, intent, claimId));
      assert.equal(done.status, "CONFIRMED");
    }
  } finally {
    await other.end();
  }
}
