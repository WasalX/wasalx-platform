import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
  Agent,
  getGlobalDispatcher,
  MockAgent,
  setGlobalDispatcher,
} from "undici";
import * as slack from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";

const scope = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  connectionId: "22222222-2222-4222-8222-222222222222",
};
const installation = { ...scope, teamId: "T1", appId: "A1", botUserId: "U1" };
const revisionId = "33333333-3333-4333-8333-333333333333";
const reference = `secret://${scope.tenantId}/connections/${scope.connectionId}/slack/44444444-4444-4444-8444-444444444444`;
const target = {
  ...installation,
  revisionId,
  connectionVersion: "7",
  secretReference: reference,
};
const accessToken = "xoxb-synthetic-secret";
const credentialsFor = () => ({
  botToken: reference,
  signingSecret: "synthetic",
});

test("local Slack configuration alone cannot establish health", async () => {
  for (const config of [
    { installation },
    { connectionContextFor: () => scope },
  ]) {
    const adapter = new slack.SlackAdapter({ ...config, credentialsFor });
    assert.deepEqual(await adapter.getState(scope.connectionId), {
      state: "ACTION_REQUIRED",
    });
  }
});

const identity = {
  ok: true,
  team_id: "T1",
  user_id: "U1",
  bot_id: "B1",
  team: "private-workspace",
  user: "private-name",
};
const receipt = { ok: true, revoked: true, extra: "private-data" };
const disconnectClaim = {
  ...target,
  operation: "disconnect",
  authorized: true,
  status: "STARTED",
  exclusiveBot: true,
};
const healthClaim = { ...target, operation: "health", authorized: true };
const unknown = {
  token: "UNKNOWN",
  reason: "OUTCOME_UNKNOWN",
  unbind: "RECONCILIATION_REQUIRED",
};

function fixture({
  auth = () => Response.json(identity),
  revoke = () => Response.json(receipt),
  ...overrides
} = {}) {
  const requests = [];
  const deps = {
    withInstallationClaim: mock.fn(async (request, work) =>
      work(request.operation === "health" ? healthClaim : disconnectClaim),
    ),
    resolve: mock.fn(async () => ({ accessToken })),
    resolveDns: mock.fn(async () => [{ address: "1.1.1.1", family: 4 }]),
    async fetchImpl(url, init) {
      requests.push({ url: url.href, ...init });
      return url.pathname === "/api/auth.test" ? auth() : revoke();
    },
    ...overrides,
  };
  return {
    deps,
    requests,
    adapter: new slack.SlackAdapter({
      installation,
      credentialsFor,
      lifecycle: { revisionId, connectionVersion: "7", ...deps },
      resolveDns: deps.resolveDns,
      fetchImpl: deps.fetchImpl,
    }),
    health: (binding = target) => slack.checkSlackHealth(binding, deps),
    disconnect: (binding = target) => slack.disconnectSlackBot(binding, deps),
  };
}

test("adapter reports health only for this authorized OAuth installation", async () => {
  const { adapter, deps, requests } = fixture();
  assert.deepEqual(await adapter.getState(scope.connectionId), {
    state: "WORKING",
  });
  assert.deepEqual(deps.withInstallationClaim.mock.calls[0].arguments[0], {
    ...target,
    operation: "health",
  });
  assert.deepEqual(
    requests.map((r) => r.url),
    ["https://slack.com/api/auth.test"],
  );
  assert.deepEqual(await fixture().health(), {
    state: "WORKING",
    reason: "VERIFIED",
  });
  const rejected = fixture({
    auth: () => Response.json({ ok: false, error: "token_revoked" }),
  });
  assert.deepEqual(await rejected.adapter.getState(scope.connectionId), {
    state: "ACTION_REQUIRED",
  });
  const outage = fixture({
    auth: () => {
      throw Error(accessToken);
    },
  });
  assert.deepEqual(await outage.adapter.getState(scope.connectionId), {
    state: "DEGRADED",
  });
});

test("one exact resolution and verified bot, with revocation only after the exclusive claim", async () => {
  const { deps, requests, disconnect } = fixture();
  assert.deepEqual(await disconnect(), {
    token: "REVOKED",
    reason: "TOKEN_REVOKED",
    unbind: "RECONCILIATION_REQUIRED",
  });
  assert.equal(deps.withInstallationClaim.mock.callCount(), 1);
  const [request] = deps.withInstallationClaim.mock.calls[0].arguments;
  assert.equal(Object.isFrozen(request), true);
  assert.deepEqual(request, { ...target, operation: "disconnect" });
  assert.deepEqual(
    deps.resolve.mock.calls.map((c) => c.arguments),
    [[reference, { kind: "exact", expectedReference: reference }]],
  );
  assert.deepEqual(
    deps.resolveDns.mock.calls.map((c) => c.arguments),
    [["slack.com"]],
  );
  assert.deepEqual(
    requests.map((r) => [r.url, r.method]),
    [
      ["https://slack.com/api/auth.test", "POST"],
      ["https://slack.com/api/auth.revoke", "GET"],
    ],
  );
  for (const r of requests) {
    assert.equal(r.headers.authorization, `Bearer ${accessToken}`);
    assert.equal(r.body, undefined);
    assert.equal(r.cache, "no-store");
    assert.equal(r.redirect, "error");
    assert.equal(r.credentials, "omit");
    assert.ok(r.dispatcher);
    assert.ok(r.signal instanceof AbortSignal);
  }
});

test("foreign and noncanonical references, unversioned or injected targets stop before claim", async () => {
  const f = fixture();
  for (const patch of [
    { tenantId: revisionId },
    { connectionId: revisionId },
    { revisionId: null },
    { connectionVersion: "07" },
    { operation: "health" },
    { appId: "T1" },
    { botUserId: "B1" },
    { accessToken },
    ...[
      accessToken,
      reference + "/extra",
      reference.replace("slack", "telegram"),
      reference + "?x",
      reference.replace("4444-8444", "3444-8444"),
    ].map((secretReference) => ({ secretReference })),
  ]) {
    assert.deepEqual(await f.disconnect({ ...target, ...patch }), {
      token: "NOT_ATTEMPTED",
      reason: "INVALID_BINDING",
      unbind: "RECONCILIATION_REQUIRED",
    });
  }
  assert.equal(f.deps.withInstallationClaim.mock.callCount(), 0);
  assert.equal(f.deps.resolve.mock.callCount(), 0);
  assert.deepEqual(f.requests, []);
});

test("no claim, denial, stale or non-exclusive claims cannot read credentials or touch Slack", async () => {
  for (const patch of [
    null,
    { authorized: false },
    { exclusiveBot: false },
    { operation: "health" },
    { status: "PENDING" },
    { status: "CONFIRMED" },
    { connectionVersion: "8" },
    { revisionId: scope.connectionId },
    { connectionId: revisionId },
    { tenantId: revisionId },
    { teamId: "T2" },
    { appId: "A2" },
    { botUserId: "U2" },
    { secretReference: reference.replace(/4$/u, "5") },
  ]) {
    const f = fixture({
      withInstallationClaim: async (_, work) => {
        if (patch) await work({ ...disconnectClaim, ...patch });
      },
    });
    assert.deepEqual(await f.disconnect(), {
      token: "NOT_ATTEMPTED",
      reason: "CLAIM_REQUIRED",
      unbind: "RECONCILIATION_REQUIRED",
    });
    assert.equal(f.deps.resolve.mock.callCount(), 0);
    assert.equal(f.deps.resolveDns.mock.callCount(), 0);
    assert.deepEqual(f.requests, []);
  }
  const stale = fixture({
    withInstallationClaim: async (_, work) =>
      work({ ...healthClaim, revisionId: scope.tenantId }),
  });
  assert.deepEqual(await stale.health(), {
    state: "ACTION_REQUIRED",
    reason: "CLAIM_REQUIRED",
  });
  assert.deepEqual(stale.requests, []);
});

test("only one bot credential is accepted and DNS must validate before resolution", async () => {
  for (const data of [
    accessToken,
    {},
    { accessToken: "xoxp-synthetic-token" },
    { accessToken: reference },
    { accessToken, refreshToken: accessToken },
    { accessToken, token: accessToken },
  ]) {
    const f = fixture({ resolve: async () => data });
    assert.equal((await f.disconnect()).reason, "INVALID_CREDENTIAL");
    assert.deepEqual(f.requests, []);
  }
  const denied = fixture({
    resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  assert.equal((await denied.disconnect()).token, "NOT_ATTEMPTED");
  assert.equal(denied.deps.resolve.mock.callCount(), 0);
  assert.deepEqual(denied.requests, []);
});

test("failed or conflicting authentication never permits revocation or leaks provider data", async () => {
  for (const [patch, reason] of [
    [{ team_id: "T2" }, "IDENTITY_MISMATCH"],
    [{ user_id: "U2" }, "IDENTITY_MISMATCH"],
    [{ app_id: "A2" }, "IDENTITY_MISMATCH"],
    [{ bot_id: undefined }, "UNAVAILABLE"],
    [{ bot_id: "U1" }, "UNAVAILABLE"],
    [{ is_enterprise_install: true }, "UNAVAILABLE"],
    [{ error: accessToken }, "UNAVAILABLE"],
    [{ ok: false, error: "invalid_auth" }, "AUTH_REJECTED"],
    [{ ok: false, error: "token_revoked" }, "AUTH_REJECTED"],
    [{ ok: false, error: reference }, "UNAVAILABLE"],
  ]) {
    const f = fixture({ auth: () => Response.json({ ...identity, ...patch }) });
    assert.deepEqual(await f.disconnect(), {
      token: "NOT_ATTEMPTED",
      reason,
      unbind: "RECONCILIATION_REQUIRED",
    });
    assert.deepEqual(await f.health(), {
      state: reason === "UNAVAILABLE" ? "DEGRADED" : "ACTION_REQUIRED",
      reason,
    });
    assert.deepEqual(
      f.requests.map((r) => r.url),
      Array(2).fill("https://slack.com/api/auth.test"),
    );
  }
});

test("ambiguous or rejected revocation never confirms removal, retries or leaks", async () => {
  for (const revoke of [
    () => Response.json({ ok: true }),
    () => Response.json({ ok: true, revoked: false }),
    () => Response.json({ ...receipt, error: accessToken }),
    () => Response.json({ ok: false, error: "token_revoked" }),
    () => Response.json({ ...receipt, revoked: "true" }),
    () => Response.json(receipt, { status: 429 }),
    () => Response.json(receipt, { status: 503 }),
    () => Response.json(receipt, { status: 421 }),
    () => Response.json(receipt, { status: 206 }),
    () => Response.redirect("https://example.invalid"),
    () => new Response(JSON.stringify(receipt)),
    () => Response.json({ ...receipt, padding: "x".repeat(65536) }),
    () => Response.json(receipt, { headers: { "content-length": "1" } }),
    () =>
      new Response("{", { headers: { "content-type": "application/json" } }),
    () => {
      throw Error(accessToken);
    },
  ]) {
    const f = fixture({ revoke });
    assert.deepEqual(await f.disconnect(), unknown);
    assert.equal(f.requests.length, 2);
    assert.equal(f.deps.resolve.mock.callCount(), 1);
  }
});

test("late, duplicate and lost lifecycle acknowledgements fail closed", async () => {
  let late;
  const expired = fixture({
    withInstallationClaim: async (_, work) => {
      late = work;
    },
  });
  assert.equal((await expired.disconnect()).token, "NOT_ATTEMPTED");
  await assert.rejects(late(disconnectClaim));
  assert.deepEqual(expired.requests, []);
  for (const after of [
    (work) => work(disconnectClaim),
    () => {
      throw Error(reference);
    },
  ]) {
    const f = fixture({
      withInstallationClaim: async (_, work) => {
        await work(disconnectClaim);
        await after(work);
      },
    });
    assert.deepEqual(await f.disconnect(), unknown);
    assert.equal(f.requests.length, 2);
  }
  for (const key of ["withInstallationClaim", "resolve"]) {
    const f = fixture({
      [key]: () => {
        throw Error(accessToken);
      },
    });
    assert.deepEqual(await f.health(), {
      state: "DEGRADED",
      reason: "UNAVAILABLE",
    });
    assert.deepEqual(f.requests, []);
  }
});

test("one deadline prevents late mutations and marks a lost revoke response uncertain", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const stage of ["auth", "revoke"]) {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const f = fixture({
      timeoutMs: 1000,
      [stage]: () => {
        started.resolve();
        return pending.promise;
      },
    });
    const outcome = f.disconnect();
    await started.promise;
    t.mock.timers.tick(1000);
    assert.deepEqual(
      await outcome,
      stage === "auth"
        ? {
            token: "NOT_ATTEMPTED",
            reason: "UNAVAILABLE",
            unbind: "RECONCILIATION_REQUIRED",
          }
        : unknown,
    );
    assert.equal(f.requests.at(-1).signal.aborted, true);
    pending.resolve(Response.json(stage === "auth" ? identity : receipt));
    await f.deps.withInstallationClaim.mock.calls[0].result.catch((error) =>
      assert.equal(error.name, "AbortError"),
    );
    assert.equal(f.requests.length, stage === "auth" ? 1 : 2);
  }
});

for (const status of [421, 200]) {
  test(`native fetch keeps Slack requests pinned and revokes once on HTTP ${status}`, async (t) => {
    const previous = getGlobalDispatcher();
    const custom = new Agent({ connect: { timeout: 1000 } });
    // Keep the mock's own transport outside the prototype spy.
    const transport = new Agent();
    transport.dispatch = transport.dispatch.bind(transport);
    const mockAgent = new MockAgent({ agent: transport });
    mockAgent.disableNetConnect();
    t.after(async () => {
      setGlobalDispatcher(previous);
      await Promise.all([custom.close(), mockAgent.close()]);
    });
    const pool = mockAgent.get("https://slack.com");
    const json = { headers: { "content-type": "application/json" } };
    pool
      .intercept({ method: "POST", path: "/api/auth.test" })
      .reply(200, identity, json);
    const revoke = { method: "GET", path: "/api/auth.revoke" };
    if (status === 421) pool.intercept(revoke).reply(421, "misdirected");
    // A replay would appear to confirm revocation.
    pool.intercept(revoke).reply(200, receipt, json);
    const calls = [];
    t.mock.method(Agent.prototype, "dispatch", function (options, handler) {
      calls.push({
        path: options.path,
        global: this === custom,
        idempotent: options.idempotent,
      });
      return mockAgent.dispatch(options, handler);
    });
    setGlobalDispatcher(custom);
    const outcome = await fixture({ fetchImpl: undefined }).disconnect();
    assert.deepEqual(calls, [
      { path: "/api/auth.test", global: false, idempotent: false },
      { path: "/api/auth.revoke", global: false, idempotent: false },
    ]);
    assert.deepEqual(
      outcome,
      status === 421
        ? unknown
        : {
            token: "REVOKED",
            reason: "TOKEN_REVOKED",
            unbind: "RECONCILIATION_REQUIRED",
          },
    );
  });
}

test("the transport refuses automatic replay of Slack's mutating GET", async (t) => {
  const dispatch = t.mock.method(Agent.prototype, "dispatch", () => true);
  const f = fixture({
    fetchImpl: async (url, init) => {
      if (url.pathname === "/api/auth.test") return Response.json(identity);
      const options = {
        method: init.method,
        origin: url.origin,
        path: url.pathname,
      };
      init.dispatcher.dispatch(options, {});
      init.dispatcher.dispatch(options, {});
      return Response.json(receipt);
    },
  });
  assert.deepEqual(await f.disconnect(), unknown);
  assert.equal(dispatch.mock.callCount(), 1);
  assert.equal(dispatch.mock.calls[0].arguments[0].idempotent, false);
});
