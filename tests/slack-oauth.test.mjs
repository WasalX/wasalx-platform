import assert from "node:assert/strict";
import { createHmac, hkdfSync } from "node:crypto";
import test from "node:test";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import {
  SlackOAuthV2,
  slackOAuthV2AuthorizeUrl,
} from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";

const context = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  actorId: "22222222-2222-4222-8222-222222222222",
  connectionId: "33333333-3333-4333-8333-333333333333",
  previous: null,
};
const app = {
  appId: "A12345",
  clientId: "12345.6789",
  clientSecretReference: "secret://platform/slack/oauth",
  redirectUri: "https://portal.example/oauth/slack/callback",
};
const workspace = { teamId: "T12345", botUserId: "U12345", appId: app.appId };
const clientSecret = "synthetic-client-secret";
const code = "synthetic-code";
const grant = {
  ok: true,
  access_token: "xoxb-synthetic-bot-token",
  token_type: "bot",
  scope: "chat:write",
  app_id: app.appId,
  team: { id: workspace.teamId, name: "synthetic-private-label" },
  bot_user_id: workspace.botUserId,
  authed_user: { id: "UINSTALLER" },
};
const identity = {
  ok: true,
  user_id: workspace.botUserId,
  team_id: workspace.teamId,
  bot_id: "BSYNTHETIC",
  user: "synthetic-private-name",
};

function fixture(overrides = {}, config = app) {
  const attempts = new Map();
  const requests = [];
  const reservations = [];
  const writes = [];
  const resolutions = [];
  const deps = {
    now: () => 1700000000000,
    async issue(attempt) {
      attempts.set(attempt.stateHash, attempt);
    },
    async consume({ stateHash }) {
      const attempt = attempts.get(stateHash);
      attempts.delete(stateHash);
      return attempt?.expiresAt ?? null;
    },
    secrets: {
      async resolveHmac(...args) {
        resolutions.push(args);
        return clientSecret;
      },
    },
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    async fetchImpl(url, init) {
      requests.push({ url: url.href, ...init });
      return Response.json(
        url.pathname === "/api/oauth.v2.access" ? grant : identity,
      );
    },
    async reserve(attempt, installation) {
      reservations.push({ attempt, installation });
      return true;
    },
    provisioning: {
      async storeBotActionCredential(...args) {
        writes.push(args);
      },
    },
    ...overrides,
  };
  const oauth = new SlackOAuthV2(config, deps);
  async function start(scope = context) {
    const { authorizationUrl } = await oauth.start(scope);
    const url = new URL(authorizationUrl);
    const state = url.searchParams.get("state");
    return { url, state, callback: new URLSearchParams({ code, state }) };
  }
  return {
    oauth,
    deps,
    attempts,
    requests,
    reservations,
    writes,
    resolutions,
    start,
  };
}

function assertAttemptHash(attempt, state, installation, scopes) {
  const key = hkdfSync(
    "sha256",
    state,
    app.clientSecretReference,
    "slack-oauth-v2",
    32,
  );
  const binding = {
    ...installation,
    appId: app.appId,
    clientId: app.clientId,
    redirectUri: app.redirectUri,
    scopes,
  };
  assert.equal(
    attempt.stateHash,
    createHmac("sha256", key).update(JSON.stringify(binding)).digest("hex"),
  );
}

test("initial Slack install uses only registered client credentials before auth.test and stages one owned version", async () => {
  const f = fixture();
  const { url, state, callback } = await f.start();
  assert.equal(
    url.origin + url.pathname,
    "https://slack.com/oauth/v2/authorize",
  );
  assert.match(state, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    scope: "chat:write",
    state,
  });
  const [attempt] = f.attempts.values();
  assert.match(attempt.stateHash, /^[a-f0-9]{64}$/u);
  assertAttemptHash(attempt, state, context, ["chat:write"]);
  assert.deepEqual(attempt, {
    ...context,
    stateHash: attempt.stateHash,
    expiresAt: f.deps.now() + 600000,
  });
  assert.equal(f.resolutions.length, 0);
  const result = await f.oauth.complete(context, callback);
  const prefix = `secret://${context.tenantId}/connections/${context.connectionId}/slack/`;
  assert.ok(result.secretReference.startsWith(prefix));
  assert.match(result.secretReference.slice(prefix.length), /^[0-9a-f-]{36}$/u);
  assert.deepEqual(result, {
    ...workspace,
    secretReference: result.secretReference,
  });
  assert.deepEqual(f.reservations, [
    {
      attempt: { ...context, stateHash: attempt.stateHash },
      installation: result,
    },
  ]);
  assert.deepEqual(f.writes, [[result.secretReference, grant.access_token]]);
  assert.deepEqual(f.resolutions, [
    [
      app.clientSecretReference,
      { kind: "exact", expectedReference: app.clientSecretReference },
    ],
  ]);
  assert.equal(f.requests.length, 2);
  const [exchange, verify] = f.requests;
  assert.equal(exchange.url, "https://slack.com/api/oauth.v2.access");
  assert.equal(
    exchange.headers.authorization,
    `Basic ${Buffer.from(app.clientId + ":" + clientSecret).toString("base64")}`,
  );
  assert.deepEqual(Object.fromEntries(exchange.body), {
    code,
    redirect_uri: app.redirectUri,
  });
  assert.equal(verify.url, "https://slack.com/api/auth.test");
  assert.equal(verify.headers.authorization, `Bearer ${grant.access_token}`);
  for (const request of f.requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
    assert.ok(request.dispatcher);
  }
});

// Captured from both previous implementations for this synthetic app and context.
for (const [version, stateHash] of [
  [
    "pre-HMAC",
    "f99217c6c1dcc101175baa493394703aebc30f896661fa6b0faa02456cb5fda0",
  ],
  [
    "full-registration HMAC",
    "84d6da7a42076d4e28a3dba560a111fd65c88c7fcbf29039917438283e0c930d",
  ],
]) {
  test(`an unexpired ${version} Slack attempt requires restarting authorization`, async () => {
    const f = fixture();
    const state = "A".repeat(43);
    await f.deps.issue({
      ...context,
      stateHash,
      expiresAt: f.deps.now() + 600000,
    });
    await assert.rejects(
      f.oauth.complete(context, new URLSearchParams({ code, state })),
      { code: "SLACK_OAUTH_STATE" },
    );
    assert.equal(f.resolutions.length, 0);
    assert.equal(f.requests.length, 0);
    assert.equal(f.writes.length, 0);
  });
}

test("Slack app registration and redirect reject untrusted inputs and non-messaging scopes", () => {
  for (const overrides of [
    { clientSecretReference: clientSecret },
    { clientSecretReference: "secret://platform/../credentials" },
    { redirectUri: "http://portal.example/" },
    { redirectUri: "https://user@portal.example/" },
    { redirectUri: app.redirectUri + "?next=external" },
    { redirectUri: app.redirectUri + "#fragment" },
    { clientId: "123:bad" },
    { appId: "T123" },
    { scopes: [] },
    { scopes: ["chat:write", "users:read"] },
    { scopes: ["chat:write", "chat:write"] },
    { scopes: ["im:history"] },
    { baseUrl: "https://other.example/" },
  ])
    assert.throws(() => fixture({}, { ...app, ...overrides }), {
      code: "SLACK_OAUTH_CONFIG",
    });
  assert.throws(() => slackOAuthV2AuthorizeUrl(app), {
    code: "SLACK_OAUTH_CONFIG",
  });
});

test("only the initiating tenant, actor, connection, registered app and revision context can claim state once", async () => {
  const f = fixture();
  const { callback, state } = await f.start();
  for (const key of ["tenantId", "actorId", "connectionId"]) {
    await assert.rejects(
      f.oauth.complete(
        { ...context, [key]: "99999999-9999-4999-8999-999999999999" },
        callback,
      ),
      { code: "SLACK_OAUTH_STATE" },
    );
  }
  await assert.rejects(
    f.oauth.complete({ ...context, previous: workspace }, callback),
    { code: "SLACK_OAUTH_STATE" },
  );
  for (const change of [
    { appId: "A999" },
    { clientId: "123.999" },
    { redirectUri: "https://other.example/" },
    { redirectUri: app.redirectUri + "/" },
    { clientSecretReference: "secret://other/app" },
    { clientSecretReference: app.clientSecretReference + "/v2" },
    { scopes: ["chat:write", "im:history"] },
  ]) {
    await assert.rejects(
      new SlackOAuthV2({ ...app, ...change }, f.deps).complete(
        context,
        callback,
      ),
      { code: "SLACK_OAUTH_STATE" },
    );
  }
  for (const query of [
    "",
    "state=bad",
    "state=" + "x".repeat(43),
    `state=${state}&state=${state}`,
  ]) {
    await assert.rejects(
      f.oauth.complete(context, new URLSearchParams(query)),
      { code: "SLACK_OAUTH_STATE" },
    );
  }
  assert.equal(f.resolutions.length, 0);
  const outcomes = await Promise.allSettled([
    f.oauth.complete(context, callback),
    f.oauth.complete(context, callback),
  ]);
  assert.deepEqual(outcomes.map((item) => item.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.equal(
    outcomes.find((item) => item.status === "rejected").reason.code,
    "SLACK_OAUTH_STATE",
  );
  assert.equal(f.writes.length, 1);
  assert.equal(f.requests.length, 2);
});

test("expired, denied, malformed and duplicate code callbacks cannot exchange or replay", async () => {
  const f = fixture();
  const { callback } = await f.start();
  const expiry = f.deps.now() + 600000;
  f.deps.now = () => expiry;
  await assert.rejects(f.oauth.complete(context, callback), {
    code: "SLACK_OAUTH_STATE",
  });
  for (const extra of [
    "error=private",
    "error=denied&code=x",
    "code=",
    "code=a&code=b",
    "code=a%0Ab",
    "code=" + "x".repeat(2049),
    "",
  ]) {
    const { state, callback } = await f.start();
    await assert.rejects(
      f.oauth.complete(context, new URLSearchParams(`state=${state}&${extra}`)),
      { code: "SLACK_OAUTH_CALLBACK" },
    );
    await assert.rejects(f.oauth.complete(context, callback), {
      code: "SLACK_OAUTH_STATE",
    });
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.resolutions.length, 0);
});

test("Slack rejects wrong grants and identity mismatches before reservation", async () => {
  for (const [badGrant, badIdentity] of [
    [{ ok: false, error: "private" }],
    [{ token_type: "user" }],
    [{ access_token: "xoxp-user-token-private" }],
    [{ team: null }],
    [{ team: { id: "E1234" } }],
    [{ app_id: "AOTHER" }],
    [{ bot_user_id: "B1234" }],
    [{ scope: "files:write" }],
    [{ scope: "chat:write,channels:history" }],
    [{ scope: "chat:write,chat:write" }],
    [{ authed_user: { access_token: "private" } }],
    [{ is_enterprise_install: true }],
    [{ refresh_token: "private" }],
    [{ expires_in: 3600 }],
    [{ error: "conflict" }],
    [{}, { error: "conflict" }],
    [{}, { app_id: "AOTHER" }],
    [{}, { team_id: "TOTHER" }],
    [{}, { user_id: "UOTHER" }],
    [{}, { bot_id: null }],
    [{}, { ok: false }],
  ]) {
    const f = fixture({
      fetchImpl: async (url) =>
        Response.json(
          url.pathname.endsWith("access")
            ? { ...grant, ...badGrant }
            : { ...identity, ...badIdentity },
        ),
    });
    await assert.rejects(
      f.oauth.complete(context, (await f.start()).callback),
      { code: /^SLACK_OAUTH_(EXCHANGE|IDENTITY)$/u },
    );
    assert.equal(f.reservations.length, 0);
    assert.equal(f.writes.length, 0);
  }
});

test("reconnect binds each previous identity field and the ordered scopes before exchange", async () => {
  const scopes = ["chat:write", "im:history"];
  const f = fixture({}, { ...app, scopes });
  const reconnect = {
    ...context,
    previous: {
      teamId: workspace.teamId,
      appId: app.appId,
      botUserId: workspace.botUserId,
    },
  };
  const { state, callback } = await f.start({
    ...context,
    previous: workspace,
  });
  const [attempt] = f.attempts.values();
  assertAttemptHash(attempt, state, reconnect, scopes);
  for (const change of [
    { teamId: "TOTHER" },
    { appId: "AOTHER" },
    { botUserId: "UOTHER" },
  ]) {
    await assert.rejects(
      f.oauth.complete(
        { ...context, previous: { ...workspace, ...change } },
        callback,
      ),
      { code: "SLACK_OAUTH_STATE" },
    );
  }
  const reordered = new SlackOAuthV2(
    { ...app, scopes: [...scopes].reverse() },
    f.deps,
  );
  await assert.rejects(reordered.complete(reconnect, callback), {
    code: "SLACK_OAUTH_STATE",
  });
  assert.equal(f.attempts.size, 1);
  assert.equal(f.resolutions.length, 0);
  assert.equal(f.requests.length, 0);
});

test("reconnect pins the original workspace and bot, grants exact configured scopes and writes fresh versions", async () => {
  const reconnect = { ...context, previous: workspace };
  const f = fixture(
    {
      fetchImpl: async (url) =>
        Response.json(
          url.pathname.endsWith("access")
            ? { ...grant, scope: "im:history,chat:write" }
            : identity,
        ),
    },
    { ...app, scopes: ["chat:write", "im:history"] },
  );
  for (let i = 0; i < 2; i++) {
    const { url, callback } = await f.start(reconnect);
    assert.equal(url.searchParams.get("team"), workspace.teamId);
    assert.equal(url.searchParams.get("scope"), "chat:write,im:history");
    await f.oauth.complete(reconnect, callback);
  }
  assert.notEqual(f.writes[0][0], f.writes[1][0]);
  for (const different of [{ teamId: "TOTHER" }, { botUserId: "UOTHER" }]) {
    const changed = { ...context, previous: { ...workspace, ...different } };
    await assert.rejects(
      f.oauth.complete(changed, (await f.start(changed)).callback),
      { code: "SLACK_OAUTH_IDENTITY" },
    );
  }
  assert.equal(f.writes.length, 2);
});

test("native fetch dispatches the Slack authorization code once on HTTP 421", async (t) => {
  const { calls, reply } = mockPoolDispatcher(
    t,
    "slack-api",
    "https://slack.com",
  );
  const path = "/api/oauth.v2.access";
  reply(path, 421, {});
  const f = fixture({ fetchImpl: fetch });
  const { callback } = await f.start();
  await assert.rejects(f.oauth.complete(context, callback), {
    code: "SLACK_OAUTH_EXCHANGE",
  });
  assert.deepEqual(calls, [["POST", path]]);
  assert.deepEqual(f.reservations, []);
  assert.deepEqual(f.writes, []);
});

test("DNS policy runs before secrets, HTTP failures are bounded and single-use", async () => {
  const f = fixture({
    resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  await assert.rejects(f.oauth.complete(context, (await f.start()).callback), {
    code: "SLACK_OAUTH_EXCHANGE",
  });
  assert.equal(f.resolutions.length, 0);
  assert.equal(f.requests.length, 0);
  for (const response of [
    Response.json(grant, { status: 429 }),
    Response.json(grant, { status: 500 }),
    new Response(JSON.stringify(grant)),
    Response.json({ ...grant, padding: "x".repeat(65536) }),
    new Response("invalid", {
      headers: { "content-type": "application/json" },
    }),
  ]) {
    let calls = 0;
    const testRun = fixture({
      fetchImpl: async () => {
        calls++;
        return response;
      },
    });
    const { callback } = await testRun.start();
    await assert.rejects(testRun.oauth.complete(context, callback), {
      code: "SLACK_OAUTH_EXCHANGE",
    });
    await assert.rejects(testRun.oauth.complete(context, callback), {
      code: "SLACK_OAUTH_STATE",
    });
    assert.equal(calls, 1);
    assert.equal(testRun.writes.length, 0);
  }
});

test("failures never propagate dependency messages, codes, tokens, state or personal data", async () => {
  let state;
  const fail = async () => {
    throw new Error(
      [state, clientSecret, code, grant.access_token, identity.user].join("/"),
    );
  };
  for (const [phase, overrides] of [
    ["STATE", { issue: fail }],
    ["STATE", { consume: fail }],
    ["EXCHANGE", { secrets: { resolveHmac: fail } }],
    ["EXCHANGE", { fetchImpl: fail }],
    [
      "IDENTITY",
      {
        fetchImpl: async (url) =>
          url.pathname.endsWith("access") ? Response.json(grant) : fail(),
      },
    ],
    ["STAGE", { reserve: fail }],
    ["STAGE", { reserve: async () => false }],
    ["STAGE", { provisioning: { storeBotActionCredential: fail } }],
  ]) {
    const f = fixture(overrides);
    await assert.rejects(
      async () => {
        const started = await f.start();
        state = started.state;
        await f.oauth.complete(context, started.callback);
      },
      (error) => {
        assert.equal(error.code, "SLACK_OAUTH_" + phase);
        assert.equal(error.retryable, false);
        if (phase === "STAGE") assert.equal(error.outcomeKnown, false);
        assert.equal(error.cause, undefined);
        for (const secret of [
          state,
          clientSecret,
          code,
          grant.access_token,
          identity.user,
        ].filter(Boolean))
          assert.equal(
            (error.stack + JSON.stringify(error)).includes(secret),
            false,
          );
        return true;
      },
    );
    assert.equal(f.writes.length, 0);
  }
});

test("a lost write acknowledgement leaves a reserved version for cleanup without replacing active credentials", async () => {
  const reconnect = { ...context, previous: workspace };
  const work = [];
  const f = fixture({
    async reserve(_, installation) {
      work.push(["reserve", installation.secretReference]);
      return true;
    },
    provisioning: {
      async storeBotActionCredential(reference) {
        work.push(["write", reference]);
        throw new Error("acknowledgement lost");
      },
    },
  });
  const { callback } = await f.start(reconnect);
  await assert.rejects(f.oauth.complete(reconnect, callback), {
    code: "SLACK_OAUTH_STAGE",
    outcomeKnown: false,
  });
  await assert.rejects(f.oauth.complete(reconnect, callback), {
    code: "SLACK_OAUTH_STATE",
  });
  const reference = work[0][1];
  assert.deepEqual(work, [
    ["reserve", reference],
    ["write", reference],
  ]);
});
