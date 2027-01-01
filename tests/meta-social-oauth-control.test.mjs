import assert from "node:assert/strict";
import test from "node:test";
import { loadMetaSocialApps } from "../packages/core/dist/meta-social-apps.js";
import { metaSocialModes } from "../packages/core/dist/meta-social-setup.js";
import { stageMessagingConnection } from "../services/control-api/dist/messaging-provisioning.js";
import { createMetaSocialOAuthControl } from "../services/control-api/dist/meta-social-oauth-control.js";
import {
  graph,
  instagramId,
  marker,
  other,
  pageId,
} from "./support/meta-social-graph.mjs";

const apps = loadMetaSocialApps(
  new URL("./fixtures/meta-social-apps.json", import.meta.url),
);
const now = 1_800_000_000_000;
const portal = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  userId: "20000000-0000-4000-8000-000000000002",
};
const owner = {
  ...portal,
  role: "tenant_owner",
  email: "owner@example.invalid",
  subject: "synthetic",
  authenticatedAt: now / 1000,
  authenticationMethods: ["mfa"],
};
const direct = { ...metaSocialModes.direct, accountId: instagramId };
const linked = { ...metaSocialModes.linked, accountId: instagramId, pageId };
const messenger = { ...metaSocialModes.messenger, accountId: pageId };
const revisionId = "30000000-0000-4000-8000-000000000003";
const routeToken = "R".repeat(43);
const stateError = { message: "META_SOCIAL_STATE" };
const unavailable = { message: "META_SOCIAL_UNAVAILABLE" };

// Exercise the real stage, authorization, callback, reservation and publication.
// Only SQL, the two shared SQL ports, secret storage and Graph are simulated.
async function fixture(t, selection = direct) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { provider } = selection;
  const app = apps.registration(selection);
  const cutoff = new Date(now + 123_456);
  const replies = graph({ ...selection, ...app });
  const events = [];
  const policy = {
    role: owner.role,
    membership: "initial",
    channel_id: "channel",
    adapter_id: "adapter",
    channel_version: "1",
    adapter_version: "1",
    apps,
    fail: "",
  };
  let active,
    committed = {};
  const db = {
    async withTenant(tenantId, work) {
      assert.equal(tenantId, portal.tenantId);
      assert(!active);
      const draft = structuredClone(committed);
      const client = {
        getTransactionStatus: () => "T",
        async query(sql, args) {
          assert.equal(active.client, client);
          assert(!JSON.stringify(args).includes(marker));
          if (sql.includes("lock_current_operator_principal")) {
            const { userId, subject, email, role } = owner;
            const current = args.every(
              (v, i) => v === [userId, subject, email, role][i],
            );
            return { rows: [{ role: current ? policy.role : null }] };
          }
          if (sql.includes("FROM tenant_memberships"))
            return { rows: [{ id: policy.membership }] };
          if (sql.includes("privileged_reauth_minutes"))
            return { rows: [{ privileged_reauth_minutes: 5 }] };
          if (sql.includes("set_config('app.actor_id'")) {
            active.requestId = args[1];
            return {};
          }
          if (sql.includes("FOR SHARE OF t,a"))
            return { rows: [{ ...policy, request_id: active.requestId }] };
          if (sql.includes("INSERT INTO messaging_connections")) {
            draft.stage = args.slice(0, 5);
            draft.version = 1;
            return { rows: [{ version: "1" }] };
          }
          if (sql.includes("provisioning_binding_sha256=$5")) {
            policy.onLock?.();
            const allowed =
              draft.stage.every((v, i) => v === args[i]) &&
              args[5] === draft.version;
            active.locked = allowed && args[5];
            return { rowCount: Number(allowed) };
          }
          if (sql.includes("UPDATE messaging_connections c SET version")) {
            assert.equal(active.locked, 1);
            assert(committed.consumed);
            events.push("reserve");
            return { rows: [{ version: String(++draft.version) }] };
          }
          if (sql.includes("INSERT INTO meta_social_setups")) {
            assert.equal(active.locked, 2);
            draft.ref = args[4];
            return { rowCount: 1, rows: [{ write_before: cutoff }] };
          }
          if (sql.includes("INSERT INTO messaging_connection_revisions"))
            return { rows: [{ id: revisionId }] };
          if (
            sql.includes("UPDATE messaging_connections SET state='WORKING'")
          ) {
            assert.equal(active.locked, 2);
            return { rows: [{ version: String(++draft.version) }] };
          }
          if (sql.includes("INSERT INTO meta_social_grants")) {
            draft.grant = args;
            active.grant = true;
          }
          if (sql.includes("SET phase='ADOPTED'")) {
            assert(active.route);
            events.push("adopt");
            if (policy.fail === "adoption") return { rowCount: 0 };
            draft.adopted = true;
          }
          if (sql.includes("SET phase='DISCARD'")) events.push("abort");
          return { rowCount: 1 };
        },
      };
      active = { client, draft };
      try {
        const result = await work(client);
        if (active.route && policy.fail === "commit")
          throw new Error(routeToken);
        committed = draft;
        if (active.spent) policy.afterConsume?.();
        if (active.route && policy.fail === "ack") throw new Error(routeToken);
        return result;
      } finally {
        active = undefined;
      }
    },
  };
  const stage = await stageMessagingConnection(db, owner, "stage", {
    provider,
    name: "Synthetic",
  });
  const { connectionId } = stage;
  const setup = { connectionId, expectedVersion: stage.version, selection };
  const deps = {
    db,
    apps: () => policy.apps,
    async recordAttempt(client, actor, requestId, id, binding, hash, action) {
      assert.equal(client, active.client);
      assert.equal(active.locked, 1);
      assert.equal(requestId, active.requestId);
      assert.deepEqual(actor, owner);
      assert.equal(id, connectionId);
      assert.equal(binding, committed.stage[4]);
      assert.match(hash, /^[a-f0-9]{64}$/u);
      const { draft } = active;
      if ("expiresAt" in action) {
        assert.equal(requestId, "start");
        assert.deepEqual(action, { expiresAt: now + 600000 });
        events.push("issue");
        draft.hash = hash;
        return policy.fail === "issue" ? null : action.expiresAt;
      }
      assert.equal(requestId, "complete");
      assert.deepEqual(action, {});
      events.push("consume");
      if (draft.consumed || draft.hash !== hash) return null;
      draft.consumed = true;
      active.spent = true;
      return now + 600000;
    },
    secrets: {
      async resolveHmac(ref, scope) {
        assert(!active);
        assert.equal(committed.version, 2);
        assert.equal(
          ref,
          "secret://platform/meta-social/" + app.appId + "/app-secret",
        );
        assert.deepEqual(scope, { kind: "exact", expectedReference: ref });
        events.push("secret");
        return marker;
      },
    },
    provisioning: {
      async storeMessagingCredential(ref, value, writeBefore) {
        assert.equal(writeBefore, cutoff.toISOString());
        await this.storeMetaCredential(ref, value);
      },
      async storeMetaCredential(ref, value) {
        assert(!active);
        assert.equal(ref, committed.ref);
        assert.deepEqual(value, { accessToken: marker });
        events.push("store");
      },
    },
    credentials: {
      async resolveAccessToken(ref, scope) {
        assert(!active);
        assert.equal(ref, committed.ref);
        assert.deepEqual(scope, { tenantId: portal.tenantId, connectionId });
        return marker;
      },
    },
    async issueMessagingWebhookRoute(client, binding) {
      assert.equal(client, active.client);
      assert(active.grant);
      assert.deepEqual(binding, {
        tenantId: portal.tenantId,
        connectionId,
        revisionId,
        connectionVersion: "3",
        provider,
        channelType: provider.toUpperCase(),
      });
      events.push("route");
      active.route = true;
      return Object.defineProperty({ context: binding }, "routeToken", {
        value: routeToken,
        enumerable: policy.fail === "enumerable",
      });
    },
    async onCommitted(registration) {
      events.push("handoff");
      assert(!active);
      assert(committed.adopted);
      assert.equal(registration.routeToken, routeToken);
      assert(!JSON.stringify(registration).includes(routeToken));
      if (policy.fail === "handoff") throw new Error(routeToken);
    },
  };
  t.mock.method(globalThis, "fetch", async () => {
    assert(!active);
    assert(committed.consumed);
    assert.equal(committed.version, 2);
    events.push("graph");
    return Response.json(replies.shift());
  });
  const service = (requestId, principal = owner) =>
    createMetaSocialOAuthControl(deps, principal, requestId);
  const start = async (input = setup, principal = owner, actor = portal) => {
    const url = new URL(await service("start", principal).start(actor, input));
    assert.equal(url.searchParams.get("client_id"), app.appId);
    assert.equal(
      url.searchParams.get("redirect_uri"),
      app.portalOrigin + app.callbackPath,
    );
    return new URLSearchParams({
      state: url.searchParams.get("state"),
      code: "synthetic-code",
    });
  };
  const complete = (query, input = setup, principal = owner, actor = portal) =>
    service("complete", principal).complete(actor, input, query);
  return {
    start,
    complete,
    setup,
    policy,
    events,
    replies,
    read: () => committed,
  };
}

for (const selection of [direct, linked, messenger]) {
  test(`${selection.provider} ${selection.authMode} spends the locked stage before Graph and releases registration after commit`, async (t) => {
    const { start, complete, read, replies, events, setup } = await fixture(
      t,
      selection,
    );
    const query = await start();
    assert.deepEqual(events, ["issue"]);
    assert.equal(await complete(query), undefined);
    assert.equal(replies.length, 0);
    assert.deepEqual(events.slice(0, 5), [
      "issue",
      "consume",
      "reserve",
      "secret",
      "graph",
    ]);
    assert.deepEqual(events.slice(-3), ["route", "adopt", "handoff"]);
    const { grant, ref } = read();
    assert.deepEqual(grant.slice(0, 13), [
      portal.tenantId,
      revisionId,
      setup.connectionId,
      "3",
      "1",
      "1",
      selection.provider,
      selection.authMode,
      apps.registration(selection).appId,
      selection.accountId,
      selection === direct ? undefined : pageId,
      apps.registration(selection).graphVersion,
      ref,
    ]);
    const count = events.length;
    await assert.rejects(complete(query), stateError);
    assert.equal(events.length, count);
    assert.equal(events.filter((e) => e === "reserve").length, 1);
  });
}

test("both legs reject identity or setup overrides and require a staged v1 receipt", async (t) => {
  const { start, complete, setup, events } = await fixture(t);
  const query = await start();
  for (const input of [
    { ...setup, actorId: portal.userId },
    { ...setup, expectedVersion: 2 },
    { ...setup, connectionId: "bad" },
    { ...setup, selection: { ...direct, appId: other } },
    { ...setup, selection: { ...direct, pageId } },
    { ...setup, selection: { ...direct, callbackPath: "/other" } },
  ]) {
    await assert.rejects(start(input), unavailable);
    await assert.rejects(complete(query, input), unavailable);
  }
  for (const actor of [
    { ...portal, tenantId: revisionId },
    { ...portal, userId: revisionId },
  ]) {
    await assert.rejects(start(setup, owner, actor), unavailable);
    await assert.rejects(complete(query, setup, owner, actor), unavailable);
  }
  assert.deepEqual(events, ["issue"]);
});

test("issue and consume reauthorize current principal, MFA, locked membership and catalog before recording", async (t) => {
  const { start, complete, setup, policy, events } = await fixture(t);
  const query = await start();
  for (const change of [
    { subject: "replaced" },
    { authenticationMethods: [] },
    { authenticatedAt: now / 1000 - 301 },
  ]) {
    const stale = { ...owner, ...change };
    await assert.rejects(start(setup, stale), stateError);
    await assert.rejects(complete(query, setup, stale), stateError);
  }
  for (const key of [
    "membership",
    "channel_version",
    "adapter_version",
    "role",
  ]) {
    const original = policy[key];
    policy[key] = "changed";
    await assert.rejects(start(), stateError);
    await assert.rejects(complete(query), stateError);
    policy[key] = original;
  }
  assert.deepEqual(events, ["issue"]);
  await complete(query);
});

test("a changed account, Page, or server registration cannot spend the original attempt", async (t) => {
  const { start, complete, setup, policy, read, events } = await fixture(
    t,
    linked,
  );
  const query = await start();
  for (const selection of [
    { ...linked, accountId: other },
    { ...linked, pageId: other },
    direct,
  ])
    await assert.rejects(complete(query, { ...setup, selection }), stateError);
  for (const change of [
    { appId: other },
    { graphVersion: "v99.0" },
    { callbackPath: "/other" },
  ]) {
    policy.apps = {
      ...apps,
      registration: (mode) => ({ ...apps.registration(mode), ...change }),
    };
    await assert.rejects(complete(query), stateError);
  }
  assert(!read().consumed);
  assert(!events.includes("reserve"));
  policy.apps = apps;
  await complete(query);
});

test("a registration change while waiting for the stage lock rejects either leg", async (t) => {
  const { start, complete, policy, events } = await fixture(t);
  const disable = () => {
    policy.apps = loadMetaSocialApps("");
  };
  policy.onLock = disable;
  await assert.rejects(start(), stateError);
  policy.apps = apps;
  policy.onLock = undefined;
  const query = await start();
  policy.onLock = disable;
  await assert.rejects(complete(query), stateError);
  assert.deepEqual(events, ["issue"]);
});

test("membership replacement after consumption prevents reservation and exchange", async (t) => {
  const { start, complete, policy, read, events } = await fixture(t);
  const query = await start();
  policy.afterConsume = () => {
    policy.membership = "replacement";
  };
  await assert.rejects(complete(query), { message: "META_SOCIAL_RESERVATION" });
  assert.equal(read().version, 1);
  assert(read().consumed);
  policy.membership = "initial";
  await assert.rejects(complete(query), stateError);
  assert.deepEqual(events, ["issue", "consume", "consume"]);
});

test("failed issue rolls back and a denial burns state while leaving the stage unreserved", async (t) => {
  const { start, complete, policy, read, events } = await fixture(t);
  policy.fail = "issue";
  await assert.rejects(start(), stateError);
  assert(!read().hash);
  policy.fail = "";
  const query = await start();
  const denied = new URLSearchParams({
    state: query.get("state"),
    error: "access_denied",
  });
  await assert.rejects(complete(denied), { message: "META_SOCIAL_CALLBACK" });
  assert(read().consumed);
  await assert.rejects(complete(query), stateError);
  assert.deepEqual(events, ["issue", "issue", "consume", "consume"]);
});

for (const fail of ["adoption", "commit", "ack", "enumerable", "handoff"]) {
  test(`registration and provider details stay private on ${fail} failure`, async (t) => {
    const { start, complete, policy, read, events } = await fixture(t);
    policy.fail = fail;
    const query = await start();
    const handoff = fail === "handoff";
    await assert.rejects(complete(query), {
      message: handoff ? "META_SOCIAL_HANDOFF" : "META_SOCIAL_ACTIVATION",
    });
    assert(events.includes("route"));
    assert.equal(events.includes("handoff"), handoff);
    assert.equal(events.includes("abort"), !handoff);
    assert.equal(Boolean(read().grant), handoff || fail === "ack");
    await assert.rejects(complete(query), stateError);
    assert.equal(events.filter((e) => e === "reserve").length, 1);
  });
}
