import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { loadMetaSocialApps } from "../packages/core/dist/meta-social-apps.js";
import { metaSocialModes } from "../packages/core/dist/meta-social-setup.js";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { createMetaSocialHealth } from "../services/control-api/dist/meta-social-health.js";
import { protocol } from "../services/control-api/dist/meta-social-oauth.config.js";
import { metaSocialClaimKey } from "../services/control-api/dist/meta-social-setup.js";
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
const now = 1800000000;
const tenantId = "10000000-0000-4000-8000-000000000001";
const connectionId = "20000000-0000-4000-8000-000000000002";
const revisionId = "30000000-0000-4000-8000-000000000003";
const portal = { tenantId, userId: "40000000-0000-4000-8000-000000000004" };
const owner = {
  ...portal,
  subject: marker,
  email: "owner@example.invalid",
  role: "tenant_owner",
  authenticatedAt: now,
  authenticationMethods: ["mfa"],
};
const denied = { status: "UNAVAILABLE" };
const failed = { status: "PROBE_FAILED" };
beforeEach((t) => t.mock.timers.enable({ apis: ["Date"], now: now * 1000 }));

function fixture(t, mode = metaSocialModes.linked) {
  const { provider, authMode } = mode;
  const { appId, graphVersion } = apps.registration(mode);
  const direct = authMode === "INSTAGRAM_LOGIN";
  const page = direct ? null : pageId;
  const accountId = provider === "messenger" ? pageId : instagramId;
  const secretReference = `secret://${tenantId}/connections/${connectionId}/meta/rotations/${"a".repeat(64)}`;
  const expiresAt = provider === "messenger" ? null : now + 600;
  const claim = {
    id: "claim",
    revisionId,
    issuedAt: now - 60,
    account_key: metaSocialClaimKey(appId, provider, accountId),
    page_key: page && metaSocialClaimKey(appId, page),
  };
  const grant = {
    ...mode,
    appId,
    graphVersion,
    accountId,
    pageId: page,
    secretReference,
    expiresAt,
    channel: provider.toUpperCase(),
    capabilities: providerCapabilities[provider],
    configuration: {
      tenantId,
      connectionId,
      graphVersion,
      authMode,
      accountId,
      secretRef: secretReference,
      ...(page && provider === "instagram" ? { pageId } : {}),
    },
  };
  const state = {
    claim,
    grant,
    role: owner.role,
    apps,
    route: "1",
    catalog: "1",
    membership: "1",
  };
  const input = { provider, connectionId, expectedVersion: 3 };
  const verified = {
    status: "VERIFIED",
    subscribed: true,
    routeActive: true,
    expiresAt,
  };
  const replies = graph({ ...mode, appId }).slice(direct ? -3 : -4, -2);
  replies.push({
    data: [{ id: appId, subscribed_fields: protocol(mode).fields.split(",") }],
  });
  const events = [];
  let locked = false;
  const catalog = { channel_id: "c", adapter_id: "a", channel_version: "1" };
  const db = {
    async withTenant(id, work) {
      assert.equal(id, tenantId);
      events.push("begin");
      locked = true;
      try {
        return await work({
          getTransactionStatus: () => "T",
          async query(sql, args) {
            if (!sql.startsWith("SELECT")) events.push("write");
            if (sql.includes("lock_current_operator"))
              return { rows: [{ role: state.role }] };
            if (sql.includes("FROM tenant_memberships"))
              return { rows: [{ id: state.membership }] };
            if (sql.includes("privileged_reauth"))
              return { rows: [{ privileged_reauth_minutes: 5 }] };
            if (sql.includes("set_config")) return {};
            if (sql.includes("FOR SHARE OF t,a"))
              return { rows: [{ ...catalog, adapter_version: state.catalog }] };
            if (sql.includes("JOIN meta_social_setups")) {
              const match = [tenantId, connectionId, 3, "c", "a", provider];
              return {
                rows:
                  args.every((v, i) => v === match[i]) && state.claim
                    ? [{ ...state.claim }]
                    : [],
              };
            }
            assert(sql.includes("FROM meta_social_grants"));
            return { rows: state.grant ? [structuredClone(state.grant)] : [] };
          },
        });
      } finally {
        locked = false;
        events.push("end");
      }
    },
  };
  const deps = {
    db,
    apps: () => state.apps,
    async inspectMessagingWebhookRoute(client, binding) {
      assert(locked);
      state.onInspect?.();
      if (!state.route) return null;
      return {
        context: { ...binding, routeId: revisionId, routeVersion: state.route },
        routeTokenHash: "b".repeat(64),
      };
    },
    credentials: {
      async resolveAccessToken(ref, scope) {
        events.push("token");
        assert(!locked);
        assert.equal(ref, secretReference);
        assert.deepEqual(scope, { tenantId, connectionId });
        return marker;
      },
    },
    secrets: {
      async resolveHmac(ref, scope) {
        events.push("app");
        assert(!locked);
        assert.deepEqual(
          scope,
          apps.owner({ ...mode, appId, graphVersion }, "appSecret"),
        );
        assert.equal(ref, scope.expectedReference);
        return marker;
      },
    },
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert(!locked);
    assert.equal(init.method, "GET");
    assert.equal(
      url.hostname,
      direct ? "graph.instagram.com" : "graph.facebook.com",
    );
    assert(url.pathname.startsWith("/" + graphVersion + "/"));
    events.push(url.pathname.split("/").at(-1));
    state.onGraph?.(init);
    return Response.json(replies.shift());
  });
  const check = (request = input, actor = owner, caller = portal) =>
    createMetaSocialHealth(deps, actor, "health").check(caller, request);
  return { state, check, input, verified, replies, events, deps };
}

for (const mode of Object.values(metaSocialModes)) {
  const label = mode.provider + " " + mode.authMode;
  test(
    label + " uses only pinned reads outside the two authorized transactions",
    async (t) => {
      const { check, verified, events, replies } = fixture(t, mode);
      assert.deepEqual(await check(), verified);
      assert.equal(replies.length, 0);
      assert.deepEqual(events, [
        "begin",
        "end",
        "token",
        ...(mode.authMode === "PAGE_OAUTH" ? ["app", "debug_token"] : []),
        "me",
        "subscribed_apps",
        "begin",
        "end",
      ]);
    },
  );
  test(label + " never repairs a missing subscription", async (t) => {
    const { check, verified, replies, events } = fixture(t, mode);
    replies.at(-1).data = [];
    assert.deepEqual(await check(), { ...verified, subscribed: false });
    assert(!events.includes("write"));
  });
  test(
    label + " rejects provider identity drift and hides diagnostics",
    async (t) => {
      const { check, replies } = fixture(t, mode);
      replies.at(-2)[mode.authMode === "PAGE_OAUTH" ? "id" : "user_id"] = other;
      assert.deepEqual(await check(), failed);
      assert.equal(replies.length, 1);
    },
  );
  test(label + " cannot read stale or foreign credentials", async (t) => {
    const { check, state, events } = fixture(t, mode);
    const original = state.grant;
    for (const patch of [
      { appId: other },
      { graphVersion: "v99.0" },
      { capabilities: {} },
      {
        secretReference: original.secretReference.replace(tenantId, revisionId),
      },
      { expiresAt: now },
    ]) {
      state.grant = { ...original, ...patch };
      assert.deepEqual(await check(), denied);
    }
    state.grant = null;
    assert.deepEqual(await check(), denied);
    assert(!events.includes("token"));
  });
}

test("subscription does not prove route ownership, and Graph can shorten expiry", async (t) => {
  const { check, state, verified, replies } = fixture(t);
  state.route = null;
  replies[0].data.data_access_expires_at = now + 30;
  assert.deepEqual(await check(), {
    ...verified,
    routeActive: false,
    expiresAt: now + 30,
  });
});

test("no credential access without the exact actor, MFA, version and adopted account", async (t) => {
  const { check, state, events, input } = fixture(t);
  for (const key of ["tenantId", "userId"]) {
    const caller = { ...portal, [key]: revisionId };
    assert.deepEqual(await check(input, owner, caller), denied);
  }
  for (const change of [
    { role: "agent" },
    { authenticationMethods: [] },
    { authenticatedAt: now - 301 },
  ])
    assert.deepEqual(await check(input, { ...owner, ...change }), denied);
  for (const change of [
    { expectedVersion: 2 },
    { provider: "messenger" },
    { tenantId },
    { accountId: other },
    { connectionId: revisionId },
  ])
    assert.deepEqual(await check({ ...input, ...change }), denied);
  state.claim.account_key = "bad";
  assert.deepEqual(await check(), denied);
  state.claim = null;
  assert.deepEqual(await check(), denied);
  assert(!events.includes("token"));
});

for (const field of [
  "role",
  "membership",
  "claim",
  "catalog",
  "grant",
  "apps",
  "route",
  "expiry",
]) {
  test("rejects " + field + " changes during Graph reads", async (t) => {
    const { check, state, events } = fixture(t);
    state.onGraph = () => {
      if (field === "expiry") t.mock.timers.tick(301000);
      else if (field === "claim") state.claim.revisionId = portal.userId;
      else if (field === "grant") state.grant.expiresAt++;
      else if (field === "apps")
        state.onInspect = () => (state.apps = loadMetaSocialApps(""));
      else state[field] = "2";
    };
    assert.deepEqual(await check(), denied);
    assert(events.includes("subscribed_apps"));
    assert.equal(events.filter((e) => e === "begin").length, 2);
  });
}

test("redacts timeout failures after checking current authorization", async (t) => {
  const { check, state, events } = fixture(t);
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  state.onGraph = ({ signal }) => {
    controller.abort(new Error(marker));
    signal.throwIfAborted();
  };
  assert.deepEqual(await check(), failed);
  assert.deepEqual(events.slice(-3), ["debug_token", "begin", "end"]);
});

test("authorization loss masks even a private credential failure", async (t) => {
  const { check, state, deps } = fixture(t);
  deps.credentials.resolveAccessToken = async () => {
    state.role = null;
    throw new Error(marker);
  };
  assert.deepEqual(await check(), denied);
});
