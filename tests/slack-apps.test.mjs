import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSlackApps } from "../services/connector-worker/dist/packages/connectors/src/slack/apps.js";
import { slackSigning } from "../services/connector-worker/dist/services/connector-worker/src/slack-signing.js";
import { SidecarSecretResolver } from "../services/connector-worker/dist/services/connector-worker/src/secrets.js";

const context = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  actorId: "22222222-2222-4222-8222-222222222222",
  connectionId: "33333333-3333-4333-8333-333333333333",
  previous: null,
};
const stageId = "44444444-4444-4444-8444-444444444444";
const botReference = `secret://${context.tenantId}/connections/${context.connectionId}/slack/${stageId}`;
const botToken = "xoxb-synthetic-installation";
const clientSecret = "synthetic-client-value";
const signingKey = "synthetic-signing-key";
const sidecar = "https://sidecar.example";
const row = (appId, clientId) => ({
  appId,
  clientId,
  enabled: true,
  redirectUri: "https://portal.example/slack/callback",
  clientSecretReference: `secret://platform/slack/${appId}/client-secret`,
  signingSecretReference: `secret://platform/slack/${appId}/signing-secret`,
});
const first = { ...row("A1", "123.456"), scopes: ["chat:write", "im:read"] };
const second = row("A2", "123.789");
const disabled = { ...row("A3", "123.999"), enabled: false };

function reader(t) {
  const dir = mkdtempSync(join(tmpdir(), "slack-apps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "apps.json");
  return (apps, data = { schemaVersion: 1, apps }) => {
    writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
    return loadSlackApps(path);
  };
}

test("Slack validates every row, including disabled rows, without echoing input", (t) => {
  const read = reader(t);
  const invalid = /^Error: SLACK_APPS_FILE invalid at [\w.]+$/u;
  for (const raw of [
    clientSecret,
    { schemaVersion: 2, apps: [first] },
    { schemaVersion: 1, apps: [first], clientSecret },
  ])
    assert.throws(() => read([], raw), invalid);
  for (const change of [
    { enabled: "true" },
    { appId: "T123" },
    { clientId: "abc" },
    { clientSecret },
    { botToken },
    { clientSecretReference: first.signingSecretReference },
    { signingSecretReference: first.clientSecretReference },
    { clientSecretReference: second.clientSecretReference },
    { signingSecretReference: second.signingSecretReference },
    { signingSecretReference: botReference },
    { clientSecretReference: botReference },
    { enabled: false, signingSecretReference: signingKey },
    { scopes: ["chat:write", "users:read"] },
    { scopes: ["chat:write", "chat:write"] },
    { scopes: ["im:history"] },
    ...[
      "http://portal.example/callback",
      "https://user@portal.example/callback",
      "https://127.0.0.1/callback",
      "https://localhost/callback",
      "https://portal.example/../callback",
      "https://portal.example//other.example",
      "https://portal.example/%73ecret%3A%2F%2Fclient",
      first.redirectUri + "?next=elsewhere",
      first.redirectUri + "#fragment",
    ].map((redirectUri) => ({ redirectUri })),
  ])
    assert.throws(() => read([{ ...first, ...change }]), invalid);
  assert.throws(
    () => read([first, { ...first, enabled: false }]),
    /apps\.1\.appId/u,
  );
  assert.throws(
    () => read([first, { ...second, clientId: first.clientId }]),
    /apps\.1\.clientId/u,
  );
});

test("unavailable apps have no OAuth or signing authority and no implicit fallback", (t) => {
  const read = reader(t);
  const unavailable = { message: "SLACK_APP_UNAVAILABLE" };
  for (const apps of [
    loadSlackApps(""),
    read([]),
    read([disabled, { ...first, enabled: undefined }]),
  ]) {
    assert.equal(apps.signingReferences().size, 0);
    for (const id of [first.appId, disabled.appId])
      assert.throws(() => apps.oauth(id, {}), unavailable);
  }
  const apps = read([first, second, disabled]);
  for (const id of [undefined, disabled.appId, "A4", "a1", { ...first }])
    assert.throws(() => apps.oauth(id, {}), unavailable);
  assert.equal(JSON.stringify(apps), "{}");
});

test("SlackOAuthV2 binds the configured client, redirect, scopes and exact secret through staging", async (t) => {
  const apps = reader(t)([first, second]);
  const reads = [],
    requests = [],
    staged = [];
  let attempt;
  let credential = clientSecret;
  const deps = {
    now: () => 1710000000000,
    async issue(value) {
      attempt = value;
    },
    async consume({ stateHash }) {
      if (attempt?.stateHash !== stateHash) return null;
      const { expiresAt } = attempt;
      attempt = undefined;
      return expiresAt;
    },
    secrets: {
      async resolveHmac(...args) {
        reads.push(args);
        return credential;
      },
    },
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    async fetchImpl(url, { body, headers }) {
      requests.push([url.pathname, body.toString(), headers.authorization]);
      return Response.json(
        url.pathname.endsWith("access")
          ? {
              ok: true,
              token_type: "bot",
              access_token: botToken,
              scope: first.scopes.join(","),
              team: { id: "T1" },
              app_id: first.appId,
              bot_user_id: "U1",
            }
          : { ok: true, team_id: "T1", user_id: "U1", bot_id: "B1" },
      );
    },
    async stage(...args) {
      staged.push(args);
      return { stageId };
    },
  };
  const oauth = apps.oauth(first.appId, deps);
  const other = apps.oauth(second.appId, deps);
  assert.equal(JSON.stringify(oauth), "{}");
  for (const field of [
    "redirectUri",
    "clientSecretReference",
    "signingSecretReference",
    "appId",
    "scopes",
  ])
    await assert.rejects(oauth.start({ ...context, [field]: second[field] }), {
      code: "SLACK_OAUTH_STATE",
    });
  assert.equal(attempt, undefined);
  const otherStart = await other.start(context);
  assert.equal(
    new URL(otherStart.authorizationUrl).searchParams.get("scope"),
    "chat:write",
  );
  const start = await oauth.start(context);
  const params = new URL(start.authorizationUrl).searchParams;
  assert.equal(params.get("client_id"), first.clientId);
  assert.equal(params.get("redirect_uri"), first.redirectUri);
  assert.equal(params.get("scope"), first.scopes.join(","));
  const serialized = JSON.stringify({ start, attempt });
  for (const value of [
    clientSecret,
    signingKey,
    botToken,
    "secret://",
    "secret%3A%2F%2F",
  ])
    assert(!serialized.includes(value));
  const callback = new URLSearchParams({
    state: params.get("state"),
    code: "synthetic",
    redirect_uri: "https://other.example/callback",
    clientSecretReference: second.clientSecretReference,
  });
  await assert.rejects(other.completeAndStage(context, callback), {
    code: "SLACK_OAUTH_STATE",
  });
  assert.deepEqual(reads, []);
  const identity = { appId: first.appId, teamId: "T1", botUserId: "U1" };
  assert.deepEqual(await oauth.completeAndStage(context, callback), {
    ...identity,
    stageId,
  });
  const ref = first.clientSecretReference;
  assert.deepEqual(reads, [[ref, { kind: "exact", expectedReference: ref }]]);
  assert.deepEqual(requests, [
    [
      "/api/oauth.v2.access",
      new URLSearchParams({
        code: "synthetic",
        redirect_uri: first.redirectUri,
      }).toString(),
      "Basic " +
        Buffer.from(first.clientId + ":" + clientSecret).toString("base64"),
    ],
    ["/api/auth.test", "", "Bearer " + botToken],
  ]);
  assert.deepEqual(staged, [
    [identity, { primary: { accessToken: botToken } }],
  ]);
  for (credential of [botToken, first.signingSecretReference]) {
    const { authorizationUrl } = await oauth.start(context);
    callback.set("state", new URL(authorizationUrl).searchParams.get("state"));
    await assert.rejects(oauth.completeAndStage(context, callback), {
      code: "SLACK_OAUTH_EXCHANGE",
      message: "Slack installation failed. Restart authorization.",
    });
  }
  assert.equal(requests.length, 2);
});

test("worker grants only enabled signing slots through a separate exact resolver", async (t) => {
  const apps = reader(t)([first, second, disabled]);
  const reads = [];
  let record = { hmacKey: signingKey };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    reads.push([url.href, JSON.parse(init.body)]);
    return Response.json(record);
  });
  const signing = slackSigning(apps, sidecar, "synthetic");
  const { signal } = new AbortController();
  const ref = first.signingSecretReference;
  const denied = { message: "SLACK_SIGNING_CREDENTIAL" };
  apps.signingReferences().set(first.appId, second.signingSecretReference);
  assert.equal(signing.references.set, undefined);
  signing.references.forEach((_ref, _id, map) =>
    assert.equal(map, signing.references),
  );
  assert.deepEqual(
    [...signing.references],
    [
      [first.appId, ref],
      [second.appId, second.signingSecretReference],
    ],
  );
  assert.equal(JSON.stringify(signing).includes("secret://"), false);
  for (const value of [
    first.clientSecretReference,
    second.clientSecretReference,
    disabled.signingSecretReference,
    botReference,
    ref + "/other",
  ])
    await assert.rejects(signing.resolve(value, signal), denied);
  await assert.rejects(signing.resolve(ref, AbortSignal.abort()), denied);
  const general = new SidecarSecretResolver(sidecar, "synthetic");
  await assert.rejects(
    general.resolve(ref, { kind: "exact", expectedReference: ref }),
    /not in trusted worker configuration/u,
  );
  assert.deepEqual(reads, []);
  assert.equal(
    await signing.resolve(signing.references.get(first.appId), signal),
    signingKey,
  );
  assert.deepEqual(reads, [[sidecar + "/v1/resolve", { reference: ref }]]);
  record = { value: "synthetic-second-key" };
  assert.equal(
    await signing.resolve(signing.references.get(second.appId), signal),
    record.value,
  );
  for (record of [
    { accessToken: botToken },
    { hmacKey: botToken },
    { value: first.clientSecretReference },
    { hmacKey: signingKey, value: signingKey },
    { hmacKey: signingKey, accessToken: botToken },
    { value: "short" },
  ])
    await assert.rejects(signing.resolve(ref, signal), denied);
});
