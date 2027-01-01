import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import {
  adoptMessagingCredentials,
  registerTelegramWebhook,
} from "../services/control-api/dist/messaging-credentials.js";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const denied = (e) => e.getStatus?.() === 409;
const now = Date.parse("2027-01-01T00:00:00Z");
const result = (...rows) => ({ rows, rowCount: rows.length });
function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const actor = {
    userId: randomUUID(),
    tenantId: randomUUID(),
    role: "tenant_owner",
    authenticationMethods: ["mfa"],
    authenticatedAt: now / 1000,
  };
  const scope = {
    tenantId: actor.tenantId,
    actorId: actor.userId,
    connectionId: randomUUID(),
    claimId: randomUUID(),
    stageId: randomUUID(),
    version: 2,
    botId: "1234789",
  };
  const { tenantId, connectionId, botId, claimId, stageId } = scope;
  const revision = randomUUID(),
    credential = randomUUID();
  const reference = `secret://${tenantId}/connections/${connectionId}/telegram/${credential}`;
  const row = {
    tenant_id: tenantId,
    connection_id: connectionId,
    provider: "telegram",
    credential_ids: [credential],
    fields: ["primary"],
    state: "READY",
    write_before: new Date(now + 3600000),
    secret_reference: reference,
    route_id: null,
    route_token_sha256: null,
  };
  const live = {
    pending: "PENDING",
    confirmed: "CONFIRMED",
    resolved: true,
    membership: randomUUID(),
  };
  const log = [];
  let transaction = false,
    binding;
  const client = {
    getTransactionStatus: () => (transaction ? "T" : "I"),
    async query(sql, args) {
      assert.ok(transaction);
      log.push(args);
      if (sql.includes("lock_current_operator_principal"))
        return result({ role: actor.role });
      if (sql.includes("FROM tenant_memberships"))
        return result({ id: live.membership });
      if (sql.includes("privileged_reauth_minutes"))
        return result({ privileged_reauth_minutes: 5 });
      if (sql.includes("set_config")) return result({});
      if (sql.includes("FOR SHARE OF t,a"))
        return result({
          adapter_id: "app",
          adapter_version: "1",
          channel_id: "channel",
          channel_version: "1",
        });
      if (sql.includes("SELECT id FROM messaging_connections")) {
        if (args[1] === connectionId && args[5] === 2) binding ??= args[4];
        return args[1] === connectionId && args[4] === binding && args[5] === 2
          ? result({})
          : result();
      }
      if (sql.includes("WHERE NOT EXISTS")) return result({});
      if (sql.includes("transition_messaging_identity")) {
        if (args[5] !== digest(JSON.stringify(["telegram", botId])))
          return result();
        assert.deepEqual(args, [
          tenantId,
          connectionId,
          "2",
          null,
          "telegram",
          args[5],
          "BIND",
          null,
          args[8] ? claimId : null,
        ]);
        if (live.pending === "AMBIGUOUS") {
          const pending = { claimId, status: "PENDING" };
          return result(pending, pending);
        }
        return result({
          claimId,
          status: args[8] ? live.confirmed : live.pending,
        });
      }
      if (sql.includes("claim_telegram_registration")) {
        if (args[4] !== stageId || row.route_id || row.state !== "READY")
          return result();
        assert.deepEqual(args.slice(0, 6), [
          tenantId,
          connectionId,
          2,
          binding,
          stageId,
          claimId,
        ]);
        row.route_token_sha256 = args[6];
        row.route_id = randomUUID();
        return result(row);
      }
      if (sql.includes("AS write_before")) {
        assert.deepEqual(args, [
          tenantId,
          connectionId,
          2,
          "telegram",
          binding,
          stageId,
          "READY",
        ]);
        return row.state === "READY" ? result(row) : result();
      }
      if (sql.includes("INSERT INTO messaging_connection_revisions")) {
        assert.deepEqual(args, [
          tenantId,
          connectionId,
          args[2],
          actor.userId,
          2,
          botId,
          reference,
        ]);
        row.configuration = args[2];
        return result({});
      }
      if (sql.includes("AS revision_id"))
        return result({
          revision_id: revision,
          version: "3",
          channel_key: "TELEGRAM",
        });
      if (sql.includes("SET state=")) {
        assert.deepEqual(args, [stageId, "BOUND"]);
        row.state = "BOUND";
        return result({});
      }
      if (sql.includes("INSERT INTO messaging_webhook_routes")) {
        assert.deepEqual(args, [tenantId, stageId, revision, "TELEGRAM"]);
        return result({});
      }
      if (sql.includes("lock_current_active_tenant")) return result({});
      if (sql.includes("FOR SHARE OF c,r,s")) return result(row);
      if (sql.includes("resolve_active_messaging_webhook_route")) {
        assert.deepEqual(args, [
          tenantId,
          connectionId,
          "3",
          revision,
          "telegram",
          "TELEGRAM",
          row.route_id,
          row.route_token_sha256,
        ]);
        return live.resolved ? result({}) : result();
      }
      assert.fail(sql);
    },
  };
  const db = {
    async withTenant(tenant, work) {
      assert.equal(tenant, tenantId);
      assert.equal(transaction, false);
      transaction = true;
      const before = structuredClone(row);
      try {
        await work(client);
        if (live.commitFailed) throw new Error("commit failed");
      } catch (error) {
        delete row.configuration;
        Object.assign(row, before);
        throw error;
      } finally {
        transaction = false;
      }
    },
  };
  const run = (register, input = scope, handoff) =>
    registerTelegramWebhook(db, actor, "req", input, handoff, register);
  return { actor, db, scope, reference, row, log, live, run, client };
}

test("Telegram dispatch sees only the committed registration claim and adoption pins its revision", async (t) => {
  const { run, scope, row, log, client, reference } = fixture(t);
  const { tenantId, connectionId, botId, stageId } = scope;
  const handoff = { groupId: "73" };
  let token;
  const registered = await run(
    async (claim) => {
      assert.equal(client.getTransactionStatus(), "I");
      assert.ok(Object.isFrozen(claim));
      token = claim.routeToken;
      assert.match(token, /^[\w-]{43}$/u);
      assert.equal(row.route_token_sha256, digest(token));
      assert.deepEqual(
        { ...claim },
        {
          operation: "register",
          tenantId,
          connectionId,
          botId,
          secretReference: reference,
        },
      );
      assert.ok(
        !inspect(claim).includes(token) &&
          !JSON.stringify(claim).includes(token),
      );
      scope.botId = "19";
      handoff.groupId = "46";
      return { registered: true };
    },
    scope,
    handoff,
  );
  assert.equal(registered, undefined);
  assert.equal(row.state, "BOUND");
  assert.deepEqual(row.configuration, {
    stageId,
    installation: { botId },
    zammadHandoff: { groupId: "73" },
  });
  assert.ok(!JSON.stringify(log).includes(token));
});

test("scope overrides, a missing pending claim, stale stages and malformed handoff fail before dispatch", async (t) => {
  const { run, scope, live, row } = fixture(t);
  let calls = 0;
  const callback = async () => {
    calls++;
    return { registered: true };
  };
  for (const change of [
    { tenantId: randomUUID() },
    { actorId: randomUUID() },
    { connectionId: randomUUID() },
    { claimId: randomUUID() },
    { stageId: randomUUID() },
    { botId: "54321" },
    { version: 3 },
    { routeToken: "a".repeat(43) },
  ])
    await assert.rejects(run(callback, { ...scope, ...change }), denied);
  for (const handoff of [{ groupId: "0" }, { groupId: "1", routeToken: "x" }])
    await assert.rejects(run(callback, scope, handoff), denied);
  for (const status of ["STARTED", "CONFIRMED", "AMBIGUOUS"]) {
    live.pending = status;
    await assert.rejects(run(callback), denied);
  }
  live.pending = "PENDING";
  row.state = "WRITING";
  await assert.rejects(run(callback), denied);
  row.state = "READY";
  live.commitFailed = true;
  await assert.rejects(run(callback), /commit failed/);
  assert.equal(calls, 0);
  assert.equal(row.route_id, null);
});

for (const fault of [
  "lost",
  "unconfirmed",
  "membership",
  "digest",
  "reference",
  "route",
  "claim",
  "ambiguous",
]) {
  test(`registration stays spent after ${fault} and cannot be adopted with a bare digest`, async (t) => {
    const { run, scope, live, row, actor, db } = fixture(t);
    let token,
      calls = 0;
    const callback = async (claim) => {
      calls++;
      token = claim.routeToken;
      if (fault === "lost") throw new Error("provider URL /" + token);
      if (fault === "unconfirmed") return { registered: false };
      if (fault === "membership") live.membership = randomUUID();
      if (fault === "digest") row.route_token_sha256 = digest("replacement");
      if (fault === "reference") row.credential_ids = [randomUUID()];
      if (fault === "route") row.route_id = randomUUID();
      if (fault === "claim") live.confirmed = "PENDING";
      if (fault === "ambiguous") live.resolved = false;
      return { registered: true };
    };
    await assert.rejects(
      run(callback),
      (e) => denied(e) && !inspect(e).includes(token),
    );
    await assert.rejects(run(callback), denied);
    assert.equal(calls, 1);
    assert.equal(row.state, "READY");
    assert.equal(row.configuration, undefined);
    const reservation = {
      connectionId: scope.connectionId,
      expectedVersion: 2,
      provider: "telegram",
    };
    await assert.rejects(
      adoptMessagingCredentials(
        db,
        actor,
        "req",
        reservation,
        scope.stageId,
        assert.fail,
        row.route_token_sha256,
      ),
      denied,
    );
  });
}
