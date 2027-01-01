import assert from "node:assert/strict";
import test from "node:test";
import { SlackOAuthV2 } from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";

const app = {
  appId: "ASYNTHETIC",
  clientId: "123.456",
  clientSecretReference: "secret://platform/slack/oauth",
  redirectUri: "https://portal.example/slack/callback",
};
const installation = {
  appId: app.appId,
  teamId: "TWORKSPACE",
  botUserId: "UBOT",
};
const context = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  actorId: "22222222-2222-4222-8222-222222222222",
  connectionId: "33333333-3333-4333-8333-333333333333",
  previous: null,
};
const accessToken = "xoxb-synthetic-stage-token";
const stageId = "44444444-4444-4444-8444-444444444444";

async function setup({ previous = null, grant, auth, receipt } = {}) {
  const scope = { ...context, previous };
  const calls = [];
  let issued;
  const deps = {
    now: () => 1700000000000,
    async issue(attempt) {
      issued = attempt;
    },
    async consume({ stateHash }) {
      if (issued?.stateHash !== stateHash) return null;
      const { expiresAt } = issued;
      issued = undefined;
      return expiresAt;
    },
    secrets: { resolveHmac: async () => "synthetic-client-secret" },
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    async fetchImpl(url) {
      calls.push(url.pathname);
      return Response.json(
        url.pathname.endsWith("access")
          ? {
              ok: true,
              token_type: "bot",
              access_token: accessToken,
              scope: "chat:write",
              team: { id: installation.teamId, name: "private" },
              app_id: installation.appId,
              bot_user_id: installation.botUserId,
              ...grant,
            }
          : {
              ok: true,
              team_id: installation.teamId,
              user_id: installation.botUserId,
              bot_id: "BSYNTHETIC",
              ...auth,
            },
      );
    },
    async stage(...args) {
      calls.push(structuredClone(args));
      // A callback cannot alter the returned identity or append secrets.
      Object.assign(args[0], { teamId: "TOTHER", accessToken });
      return receipt ? receipt() : { stageId };
    },
  };
  const oauth = new SlackOAuthV2(app, deps);
  const { authorizationUrl } = await oauth.start(scope);
  const state = new URL(authorizationUrl).searchParams.get("state");
  const callback = new URLSearchParams({ state, code: "synthetic-code" });
  const complete = () => oauth.completeAndStage(scope, callback);
  return { calls, deps, scope, callback, complete };
}

const exchange = "/api/oauth.v2.access";
const verify = "/api/auth.test";
const handoff = [installation, { primary: { accessToken } }];

test("Slack stages only the verified identity and bot credential once on install and reconnect", async () => {
  for (const previous of [null, installation]) {
    const { calls, complete } = await setup({ previous });
    assert.deepEqual(await complete(), { ...installation, stageId });
    await assert.rejects(complete(), { code: "SLACK_OAUTH_STATE" });
    assert.deepEqual(calls, [exchange, verify, handoff]);
  }
});

test("choosing the wrong completion method fails before consuming or exchanging", async () => {
  const { calls, deps, scope, callback, complete } = await setup();
  const { stage, ...common } = deps;
  const direct = new SlackOAuthV2(app, {
    ...common,
    async reserve() {
      calls.push("reserve");
      return true;
    },
    provisioning: { storeBotActionCredential: async () => calls.push("write") },
  });
  await assert.rejects(direct.completeAndStage(scope, callback), {
    code: "SLACK_OAUTH_CONFIG",
  });
  const staged = new SlackOAuthV2(app, { ...common, stage });
  await assert.rejects(staged.complete(scope, callback), {
    code: "SLACK_OAUTH_CONFIG",
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(await complete(), { ...installation, stageId });
});

test("a changed registration cannot claim the attempt and denial consumes it", async () => {
  const { calls, deps, scope, callback, complete } = await setup();
  const other = new SlackOAuthV2({ ...app, clientId: "123.789" }, deps);
  await assert.rejects(other.completeAndStage(scope, callback), {
    code: "SLACK_OAUTH_STATE",
  });
  callback.set("error", "access_denied");
  await assert.rejects(complete(), { code: "SLACK_OAUTH_CALLBACK" });
  callback.delete("error");
  await assert.rejects(complete(), { code: "SLACK_OAUTH_STATE" });
  assert.deepEqual(calls, []);
});

test("Slack never stages invalid grants, changed installations or unverified bots", async () => {
  for (const [overrides, phase, expected] of [
    [{ grant: { scope: "files:read" } }, "EXCHANGE", [exchange]],
    [{ grant: { app_id: "AOTHER" } }, "IDENTITY", [exchange]],
    [
      { previous: { ...installation, teamId: "TOTHER" } },
      "IDENTITY",
      [exchange],
    ],
    [{ auth: { user_id: "UOTHER" } }, "IDENTITY", [exchange, verify]],
  ]) {
    const { calls, complete } = await setup(overrides);
    await assert.rejects(complete(), { code: "SLACK_OAUTH_" + phase });
    assert.deepEqual(calls, expected);
  }
});

test("ambiguous or malformed stage receipts stay redacted and never retry", async () => {
  for (const receipt of [
    () => {
      throw new Error(accessToken);
    },
    () => null,
    () => ({ stageId: accessToken }),
    () => ({ stageId: "44444444-4444-1444-8444-444444444444" }),
    () => ({ stageId, accessToken }),
  ]) {
    const { calls, complete } = await setup({ receipt });
    await assert.rejects(complete(), (error) => {
      assert.equal(error.code, "SLACK_OAUTH_STAGE");
      assert.equal(error.retryable, false);
      assert.equal(error.outcomeKnown, false);
      assert.equal(error.cause, undefined);
      assert.ok(!(error.stack + JSON.stringify(error)).includes(accessToken));
      return true;
    });
    await assert.rejects(complete(), { code: "SLACK_OAUTH_STATE" });
    assert.deepEqual(calls, [exchange, verify, handoff]);
  }
});
