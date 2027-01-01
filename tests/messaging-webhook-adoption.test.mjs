import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import {
  bindRoute,
  preissueMessagingWebhookRoute as preissue,
  withMessagingWebhookAdoption,
} from "../services/control-api/dist/messaging-webhook-routes.js";

const hash = (v) => createHash("sha256").update(v).digest("hex");
const now = 1800000000;
function setup(provider = "x") {
  const actor = {
    tenantId: randomUUID(),
    userId: randomUUID(),
    role: "tenant_owner",
    authenticatedAt: now,
    authenticationMethods: ["mfa"],
  };
  const { tenantId } = actor;
  const request = randomUUID(),
    claimId = randomUUID(),
    connectionId = randomUUID();
  const reservation = { provider, connectionId, expectedVersion: 2 };
  const binding = {
    tenantId,
    connectionId,
    provider,
    channelType: provider.toUpperCase(),
    connectionVersion: "3",
    revisionId: randomUUID(),
  };
  const context = { ...binding, routeId: randomUUID(), routeVersion: "1" };
  const x = provider === "x";
  const linkedId = "76543";
  const oauth = {
    provider,
    registrationVersion: 2,
    registrationDigest: "b".repeat(64),
    approvalId: randomUUID(),
    primaryId: randomUUID(),
    expiresAtMs: now * 1000 + 60000,
    ...(x
      ? {
          accountId: linkedId,
          mode: "confidential",
          clientId: "synthetic",
          scopes: ["dm.read", "tweet.read", "users.read"],
        }
      : {
          businessId: linkedId,
          appId: "12",
          refreshId: randomUUID(),
          hasAdvancedAccess: true,
          refreshTokenExpiresAtMs: now * 1000 + 90000,
          scope:
            "message.list.manage,message.list.read,message.list.send,user.account.type",
        }),
  };
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  const refs = Object.freeze({
    primary: prefix + oauth.primaryId,
    ...(!x && { refresh: prefix + oauth.refreshId }),
  });
  const configuration = {
    oauth,
    claimId,
    subscriptionDigest: "c".repeat(64),
    routeTokenHash: hash(randomUUID()),
  };
  const state = {
    transaction: "123",
    owned: true,
    active: true,
    inserted: [],
    queries: [],
    pinned: configuration.routeTokenHash,
  };
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, params) {
      state.queries.push(params);
      const rows = (...rows) => ({ rows, rowCount: rows.length });
      if (sql.includes("lock_current_operator_principal"))
        return rows({ role: actor.role });
      if (sql.includes("FROM tenant_memberships"))
        return rows({ id: randomUUID() });
      if (sql.includes("privileged_reauth_minutes"))
        return rows({ privileged_reauth_minutes: 10 });
      if (sql.includes("set_config")) return rows({});
      if (sql.includes("FROM messaging_provider_adapters"))
        return rows({ channel_id: randomUUID(), adapter_id: randomUUID() });
      if (sql.includes("pg_current_xact_id()"))
        return rows({ id: state.transaction });
      if (sql.includes("lock_current_active_tenant"))
        return rows({ active: state.active });
      if (sql.includes("SELECT r.configuration")) {
        assert.deepEqual(params.slice(0, 7), [
          tenantId,
          connectionId,
          binding.revisionId,
          "3",
          refs.primary,
          actor.userId,
          request,
        ]);
        return params[7] === state.transaction
          ? rows({ configuration, linkedId })
          : rows();
      }
      if (sql.includes("FROM messaging_connections"))
        return rows({ id: connectionId });
      if (sql.includes("SELECT id,route_token_hash"))
        return state.inserted.length
          ? rows({ id: context.routeId, route_token_hash: state.inserted[0] })
          : rows();
      if (sql.includes("lock_confirmed_messaging_identity")) {
        assert.deepEqual(params, [
          tenantId,
          connectionId,
          "2",
          provider,
          hash(
            JSON.stringify(
              x ? [provider, linkedId] : [provider, oauth.appId, linkedId],
            ),
          ),
          claimId,
        ]);
        return rows({ owned: state.owned });
      }
      if (sql.includes("transition_preissued_messaging_route")) {
        const [, , , , , digest, consume] = params;
        assert.deepEqual(params.slice(0, 5), [
          tenantId,
          connectionId,
          "2",
          provider,
          claimId,
        ]);
        if (consume ? state.pinned !== digest : !!state.pinned)
          return rows({ matched: null });
        state.pinned = consume ? undefined : digest;
        return rows({ matched: true });
      }
      if (sql.includes("INSERT INTO messaging_webhook_routes")) {
        state.inserted.push(params.at(-1));
        return rows({ id: context.routeId });
      }
      assert.match(sql, /resolve_active_messaging_webhook_route/u);
      assert.deepEqual(params, [provider, configuration.routeTokenHash]);
      return rows({ ...context });
    },
  };
  const db = { withTenant: (_, work) => work(client) };
  const adopt = withMessagingWebhookAdoption(
    (_db, _actor, _request, _reservation, _stage, activate) =>
      activate(client, refs),
  );
  const publish = (work) =>
    adopt(db, actor, request, reservation, randomUUID(), work);
  const issue = () => preissue(db, actor, request, reservation, claimId);
  return { binding, client, state, context, publish, configuration, issue };
}

test("preissue releases a hidden one-time credential after the pending installation is locked", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const { state, issue } = setup();
  state.pinned = undefined;
  const result = await issue();
  assert.match(result.routeToken, /^[\w-]{43}$/u);
  assert.equal(hash(result.routeToken), result.routeTokenHash);
  assert.equal(state.pinned, result.routeTokenHash);
  assert.deepEqual({ ...result }, {});
  assert.equal(JSON.stringify(result), "{}");
  assert.ok(Object.isFrozen(result));
  assert.ok(!inspect(result).includes(result.routeToken));
  assert.ok(!JSON.stringify(state.queries).includes(result.routeToken));
  await assert.rejects(issue(), /binding is not current/u);
  assert.deepEqual(state.inserted, []);
});

for (const provider of ["x", "tiktok"])
  test(`${provider} binds once in the credential callback and rejects pooled client reuse`, async () => {
    const { binding, client, state, publish, configuration } = setup(provider);
    const { routeTokenHash } = configuration;
    const bind = () => bindRoute(client, binding, routeTokenHash);
    assert.equal(await bind(), false);
    await publish(async () => {
      assert.equal(
        await bindRoute({ ...client }, binding, routeTokenHash),
        false,
      );
      assert.equal(await bind(), true);
      assert.equal(await bind(), false);
    });
    assert.equal(await bind(), false);
    assert.deepEqual(state.inserted, [routeTokenHash]);
  });

test("only strict optional handoff destinations survive binding as separate revision metadata", async () => {
  for (const provider of ["x", "tiktok"]) {
    const { binding, client, publish, configuration } = setup(provider);
    const { routeTokenHash } = configuration;
    const bind = () => bindRoute(client, binding, routeTokenHash);
    await publish(async () => {
      for (const invalid of [
        null,
        {},
        { groupId: 1 },
        { groupId: "0" },
        { groupId: "01" },
        { groupId: "12345678901" },
        { groupId: "1", extra: true },
      ]) {
        configuration.zammadHandoff = invalid;
        assert.equal(await bind(), false);
      }
      const handoff = { groupId: provider === "x" ? "1" : "9999999999" };
      configuration.oauth.zammadHandoff = handoff;
      assert.equal(await bind(), false);
      delete configuration.oauth.zammadHandoff;
      configuration.zammadHandoff = handoff;
      configuration.extra = true;
      assert.equal(await bind(), false);
      delete configuration.extra;
      assert.equal(await bind(), true);
      assert.deepEqual(configuration.zammadHandoff, handoff);
      assert.equal("zammadHandoff" in configuration.oauth, false);
    });
  }
});

test("wrong transaction, route, workspace, revision, unpublished evidence or claim cannot consume the pin", async () => {
  const { binding, client, state, publish, configuration } = setup();
  const { routeTokenHash } = configuration;
  await assert.rejects(
    publish(async () => {
      const bind = (changes = {}, digest = routeTokenHash) =>
        bindRoute(client, { ...binding, ...changes }, digest);
      for (const mismatch of [
        { tenantId: randomUUID() },
        { connectionId: randomUUID() },
        { channelType: "TIKTOK" },
        { connectionVersion: 3 },
        { revisionId: "not-a-revision" },
        { provider: "tiktok" },
      ])
        assert.equal(await bind(mismatch), false);
      for (const hash of ["raw-token", "A".repeat(64), "d".repeat(64)])
        assert.equal(await bind({}, hash), false);
      state.active = false;
      assert.equal(await bind(), false);
      state.active = true;
      state.owned = false;
      assert.equal(await bind(), false);
      state.owned = true;
      for (const change of [
        { subscriptionDigest: null },
        { claimId: "bad" },
        { oauth: { ...configuration.oauth, registrationVersion: 3 } },
        { oauth: { ...configuration.oauth, primaryId: randomUUID() } },
        { oauth: { ...configuration.oauth, accountId: "998" } },
      ]) {
        const old = { ...configuration };
        Object.assign(configuration, change);
        assert.equal(await bind(), false);
        Object.assign(configuration, old);
      }
      configuration.routeTokenHash = "e".repeat(64);
      assert.equal(await bind({}, configuration.routeTokenHash), false);
      configuration.routeTokenHash = routeTokenHash;
      state.transaction = "124";
      assert.equal(await bind(), false);
    }),
    /binding is not current/u,
  );
  assert.equal(state.pinned, routeTokenHash);
  assert.deepEqual(state.inserted, []);
});

test("a changed identity or non-initial route version after insertion aborts adoption", async () => {
  for (const change of [
    { routeVersion: "2" },
    { routeId: "bad" },
    { tenantId: randomUUID() },
  ]) {
    const { binding, context, configuration, publish } = setup();
    Object.assign(context, change);
    await assert.rejects(
      publish((c) => bindRoute(c, binding, configuration.routeTokenHash)),
      /binding is not current/u,
    );
  }
});
