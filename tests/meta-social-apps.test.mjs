import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMetaSocialApps as load } from "../packages/core/dist/meta-social-apps.js";
import {
  MetaSocialSetupAvailability,
  MetaSocialSetupSelection,
} from "../packages/core/dist/meta-social-setup.js";
import {
  metaSocialOAuthContext as bind,
  resolveMetaSocialAppSecret as resolve,
} from "../services/control-api/dist/meta-social-oauth-callback.js";
import { metaSocialWebhookResolver } from "../services/connector-worker/dist/services/connector-worker/src/meta-social-webhook-secrets.js";
import { SidecarSecretResolver } from "../services/connector-worker/dist/services/connector-worker/src/secrets.js";

const path = new URL("./fixtures/meta-social-apps.json", import.meta.url);
const file = JSON.parse(readFileSync(path, "utf8"));
const [login, page] = file.apps;
const direct = login.modes[0].identity;
const [linked, messenger] = page.modes.map(({ identity }) => identity);
const connection = {
  actorId: "30000000-0000-4000-8000-000000000003",
  tenantId: "10000000-0000-4000-8000-000000000001",
  connectionId: "20000000-0000-4000-8000-000000000002",
  expectedVersion: 2,
  provider: "instagram",
};
const accountId = "17840000000000001";
const pageId = "23456789123456701";
const target = { ...linked, accountId, pageId };
const privateValue = "synthetic-private-marker";
const credential = { message: "META_SOCIAL_CREDENTIAL" };
const unavailable = { message: "META_SOCIAL_UNAVAILABLE" };

function reader(t) {
  const dir = mkdtempSync(join(tmpdir(), "social-apps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "apps.json");
  return (data) => {
    writeFileSync(
      source,
      typeof data === "string" ? data : JSON.stringify(data),
    );
    return load(source);
  };
}

test("registration rejects malformed, duplicate, plaintext or wrong-purpose settings without echoing values", (t) => {
  const read = reader(t);
  const mode = login.modes[0];
  for (const data of [
    privateValue,
    { ...file, schemaVersion: 2 },
    { ...file, portalOrigin: "http://localhost" },
    { ...file, portalOrigin: "https://user@example.invalid" },
    { ...file, portalOrigin: file.portalOrigin + "/path" },
    { ...file, apps: [login, login] },
    { ...file, apps: [login, { ...page, modes: [mode] }] },
    ...[
      { appId: 123456 },
      { appId: "012345" },
      { graphVersion: "v0.0" },
      { appSecret: privateValue },
      { verifyTokenReference: privateValue },
      { secretReference: page.secretReference },
      { secretReference: login.verifyTokenReference },
      {
        secretReference: `secret://${connection.tenantId}/connections/${connection.connectionId}/meta`,
      },
      { verifyTokenReference: "secret://platform/meta-webhook" },
      ...[
        { enabled: "true" },
        { enabled: undefined },
        { identity: { ...direct, provider: "messenger" } },
        { callbackPath: "//other.invalid" },
        { callbackPath: "/oauth/../secret" },
        { callbackPath: "/callback?x" },
        { secretReference: privateValue },
      ].map((change) => ({ modes: [{ ...mode, ...change }] })),
    ].map((change) => ({ ...file, apps: [{ ...login, ...change }] })),
  ])
    assert.throws(
      () => read(data),
      /^Error: META_SOCIAL_APPS_FILE invalid at [\w.]+$/u,
    );
});

test("availability exposes enabled pairs only, with no WhatsApp fallback or disabled references", async (t) => {
  const read = reader(t);
  const apps = read({
    ...file,
    apps: [{ ...login, modes: [{ ...login.modes[0], enabled: false }] }, page],
  });
  assert.deepEqual(apps.availability, [linked, messenger]);
  assert(
    Object.isFrozen(apps.availability) && Object.isFrozen(apps.availability[0]),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(apps)), {
    availability: [linked, messenger],
  });
  assert.deepEqual(
    apps.trustedExactReferences(),
    new Set([page.secretReference, page.verifyTokenReference]),
  );
  const context = bind(load(path), connection, { ...direct, accountId });
  for (const disabled of [apps, load("")]) {
    assert.throws(
      () => bind(disabled, connection, { ...direct, accountId }),
      unavailable,
    );
    await assert.rejects(resolve(disabled, context, {}), unavailable);
    assert.throws(() => disabled.owner(context, "verifyToken"), unavailable);
  }
  assert.deepEqual(load("").availability, []);
  assert(
    !MetaSocialSetupAvailability.safeParse([{ ...linked, appId: page.appId }])
      .success,
  );
});

test("only explicit, mode-correct selection is admitted against the authorized connection", () => {
  const apps = load(path);
  for (const input of [
    { ...linked, accountId },
    { ...direct, accountId, pageId },
    { ...messenger, accountId, pageId },
    { ...target, accountId: Number(accountId) },
    { ...target, accountId: "00001" },
    { ...target, pageId: 1 },
    { ...target, pageId: " 12345" },
    { ...target, accountId: "1".repeat(33) },
    ...[
      "appId",
      "graphVersion",
      "callbackPath",
      "portalOrigin",
      "tenantId",
      "connectionId",
      "actorId",
      "expectedVersion",
      "secretReference",
      "verifyTokenReference",
      "secretRef",
      "appSecret",
      "enabled",
    ].map((key) => ({ ...target, [key]: privateValue })),
  ]) {
    assert(!MetaSocialSetupSelection.safeParse(input).success);
    assert.throws(() => bind(apps, connection, input), {
      message: "META_SOCIAL_CONTEXT",
    });
  }
  for (const change of [
    { actorId: "" },
    { tenantId: "" },
    { connectionId: "" },
    { expectedVersion: 0 },
    { provider: "messenger" },
  ])
    assert.throws(() => bind(apps, { ...connection, ...change }, target), {
      message: "META_SOCIAL_CONTEXT",
    });
  const context = bind(apps, connection, target);
  assert(Object.isFrozen(context));
  assert.deepEqual(context, {
    ...connection,
    ...target,
    appId: page.appId,
    graphVersion: page.graphVersion,
    portalOrigin: file.portalOrigin,
    callbackPath: page.modes[0].callbackPath,
  });
});

test("changed registrations and invalid grants fail before either resolver reads a secret", async () => {
  const apps = load(path);
  const context = bind(apps, connection, target);
  const grant = { ...context, state: "ACTIVE" };
  let calls = 0;
  const attempt = async () => {
    calls++;
    throw new Error(privateValue);
  };
  const api = { resolveHmac: attempt };
  const worker = metaSocialWebhookResolver(apps, { resolve: attempt });
  const { signal } = new AbortController();
  for (const change of [
    { appId: login.appId },
    { graphVersion: login.graphVersion },
    { authMode: "INSTAGRAM_LOGIN" },
  ]) {
    await assert.rejects(
      resolve(apps, { ...context, ...change }, api),
      /^Error: META_SOCIAL_(UNAVAILABLE|CONTEXT)$/u,
    );
    await assert.rejects(
      worker({ ...grant, ...change }, "appSecret", signal),
      credential,
    );
  }
  for (const change of [
    { portalOrigin: "https://other.invalid" },
    { callbackPath: "/other" },
  ])
    await assert.rejects(
      resolve(apps, { ...context, ...change }, api),
      unavailable,
    );
  await assert.rejects(
    worker({ ...grant, state: "REVOKED" }, "appSecret", signal),
    credential,
  );
  await assert.rejects(worker(grant, "accessToken", signal), credential);
  await assert.rejects(
    worker(grant, "verifyToken", AbortSignal.abort()),
    credential,
  );
  assert.equal(calls, 0);
  await assert.rejects(resolve(apps, context, api), credential);
  await assert.rejects(worker(grant, "verifyToken", signal), credential);
  assert.equal(calls, 2);
});

test("worker resolves the requested field through the exact sidecar allowlist for each active mode", async (t) => {
  const apps = load(path);
  const reads = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { reference } = JSON.parse(init.body);
    reads.push(reference);
    return Response.json(
      reference.endsWith("app-secret")
        ? { hmacKey: privateValue }
        : { value: "synthetic-verify-token" },
    );
  });
  const create = (refs) =>
    metaSocialWebhookResolver(
      apps,
      new SidecarSecretResolver(
        "https://sidecar.invalid",
        "synthetic",
        true,
        refs,
      ),
    );
  const worker = create(apps.trustedExactReferences());
  const { signal } = new AbortController();
  for (const app of file.apps)
    for (const { identity } of app.modes) {
      const grant = {
        ...identity,
        state: "ACTIVE",
        appId: app.appId,
        graphVersion: app.graphVersion,
        secretReference: "secret://tenant/token",
      };
      await assert.rejects(
        create([])(grant, "verifyToken", signal),
        credential,
      );
      assert.equal(
        await worker(grant, "verifyToken", signal),
        "synthetic-verify-token",
      );
      assert.equal(await worker(grant, "appSecret", signal), privateValue);
      assert.deepEqual(reads.splice(0), [
        app.verifyTokenReference,
        app.secretReference,
      ]);
    }
});
