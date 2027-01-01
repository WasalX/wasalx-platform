import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  base,
  mockProviderPortal,
  origin,
} from "./helpers/provider-portal.mjs";

const route =
  await import("../app/api/custom-providers/[connectionId]/[action]/route.ts");
const tenant = "00000000-0000-4000-8000-00000000000a";
const connectionId = "00000000-0000-4000-8000-00000000000b";
const revisionId = "00000000-0000-4000-8000-00000000000c";
const other = "00000000-0000-4000-8000-00000000000d";
const admin = {
  tenantId: tenant.toUpperCase(),
  userId: "operator",
  role: "tenant_admin",
  csrfToken: "fixture",
  accessToken: "synthetic",
};
const reference = (field) =>
  `secret://tenants/${tenant}/custom-http/${connectionId}/${field}/${other}`;
const definition = {
  identity: { id: "synthetic", name: "Synthetic" },
  channelKind: "CHAT",
  capabilities: { receipts: true },
  auth: { scheme: "BEARER", token: reference("token") },
  outbound: { method: "POST", url: "https://provider.example.test/messages" },
  inbound: {
    path: "/events",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Time",
    hmacAlgorithm: "SHA256",
  },
  mappings: {},
};
const pause = { expectedVersion: 1 };
const configuration = { definition, webhookSecretRef: reference("webhook") };
const draft = { ...pause, configuration };
const revision = { ...pause, revisionId };
const rotate = { ...pause, field: "token", reference: reference("token") };
const summary = {
  connectionId,
  version: 2,
  state: "WORKING",
  activeRevisionId: revisionId,
};
const active = { ...summary, revisionId };
const paused = { ...active, state: "PAUSED" };
const empty = { ...summary, revisions: [], nextBefore: null };
const cursor = "9007199254740993";
const row = {
  revisionId: other,
  revisionNo: cursor,
  state: "DRAFT",
  published: false,
};
let calls, upstream;
beforeEach((t) => {
  upstream = () => Response.json(paused);
  calls = mockProviderPortal(t, admin, () => upstream());
});

async function invoke(
  action,
  body,
  status,
  expected,
  { id = connectionId, headers, query = "" } = {},
) {
  const method = body === undefined ? "GET" : "POST";
  const request = new Request(
    `${origin}/api/custom-providers/${id}/${action}${query}`,
    {
      method,
      headers: {
        origin,
        cookie: "wasalx_session=request",
        "content-type": "application/json",
        "x-wasalx-csrf": admin.csrfToken,
        authorization: "untrusted",
        "x-wasalx-tenant-id": "other",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
  );
  const response = await route[method](request, {
    params: Promise.resolve({ connectionId: id, action }),
  });
  assert.equal(response.status, status, action);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(
    await response.json(),
    status === 200 ? expected : { code: expected },
  );
}

function forwarded(action, body) {
  assert.equal(calls.length, 1);
  const { endpoint, init } = calls.pop();
  assert.equal(
    endpoint,
    `${base}/v1/custom-providers/${connectionId}/${action}`,
  );
  assert.equal(init.method, body ? "POST" : "GET");
  assert.deepEqual(init.body && JSON.parse(init.body), body);
  assert.equal(
    init.headers.get("content-type"),
    body ? "application/json" : null,
  );
  assert.equal(init.headers.get("authorization"), "Bearer synthetic");
  assert.equal(init.headers.get("x-wasalx-tenant-id"), admin.tenantId);
  assert.equal(init.headers.get("cookie"), null);
  assert.equal(init.headers.get("x-wasalx-csrf"), null);
  assert.equal(init.redirect, "error");
  assert.equal(init.cache, "no-store");
  assert.ok(init.signal instanceof AbortSignal);
}

test("all seven commands send only their validated input and return a versioned receipt", async () => {
  const created = { ...active, state: "PROVISIONING", activeRevisionId: null };
  for (const [action, body, result] of [
    ["create", draft, created],
    ["draft", draft, { ...active, activeRevisionId: other }],
    ["publish", revision, created],
    ["activate", revision, active],
    ["pause", pause, paused],
    ["rollback", { ...revision, revisionId: other }, active],
    ...[
      "token",
      "key",
      "secret",
      "password",
      "username",
      "clientId",
      "clientSecret",
      "webhook",
    ].map((field) => [
      "rotate",
      { ...rotate, field, reference: reference(field) },
      paused,
    ]),
  ]) {
    upstream = () =>
      Response.json(result, { headers: { "set-cookie": "private" } });
    await invoke(action, body, 200, result);
    forwarded(action, body);
  }
});

test("history preserves bigint cursors, the active revision and empty pages", async () => {
  for (const [query, result] of [
    ["", empty],
    ["?limit=1", { ...empty, revisions: [row], nextBefore: cursor }],
    [
      "?limit=100&before=" + cursor,
      {
        ...empty,
        revisions: [
          { revisionId, revisionNo: "2", state: "ACTIVE", published: true },
          {
            revisionId: other,
            revisionNo: "1",
            state: "RETIRED",
            published: true,
          },
        ],
      },
    ],
    ["?before=9223372036854775807", empty],
  ]) {
    upstream = () => Response.json(result);
    await invoke("revisions", undefined, 200, result, { query });
    forwarded("revisions" + query);
  }
});

test("both methods require a real workspace, write permission and matching user and tenant", async () => {
  const sessions = globalThis.providerSessions;
  for (const [action, body] of [
    ["pause", pause],
    ["revisions", undefined],
  ]) {
    await invoke(action, body, 401, "UNAUTHENTICATED", {
      headers: { cookie: "" },
    });
    await invoke(action, body, 401, "UNAUTHENTICATED", {
      headers: { "x-wasalx-shell-tenant-id": other },
    });
    for (const role of ["agent", "auditor", "supervisor"]) {
      sessions.request = { ...admin, role };
      await invoke(action, body, 403, "FORBIDDEN");
    }
    sessions.request = admin;
    for (const change of [{ userId: other }, { tenantId: other }]) {
      sessions.bridge = { ...admin, ...change };
      await invoke(action, body, 403, "FORBIDDEN");
    }
    sessions.bridge = admin;
    process.env.PORTAL_DATA_BACKEND = "fixture";
    await invoke(action, body, 503, "SERVICE_UNAVAILABLE");
    process.env.PORTAL_DATA_BACKEND = "control-plane";
  }
  for (const headers of [
    { origin: base },
    { "x-wasalx-csrf": "" },
    { "content-type": "text/plain" },
  ])
    await invoke("pause", pause, 403, "FORBIDDEN", { headers });
  assert.deepEqual(calls, []);
});

test("rejects unexpected paths, methods, parameters, envelope fields and credential bindings locally", async () => {
  for (const action of [
    "test-ping",
    "delete",
    "constructor",
    "__proto__",
    "../pause",
    "pause?x",
    "pause%2Frotate",
    "revisions",
  ])
    await invoke(action, pause, 400, "INVALID_REQUEST");
  await invoke("pause", undefined, 400, "INVALID_REQUEST");
  for (const id of [
    "bad",
    connectionId.toUpperCase(),
    connectionId + "/pause",
    connectionId.replace("-4", "-9"),
  ]) {
    await invoke("pause", pause, 400, "INVALID_REQUEST", { id });
    await invoke(
      "publish",
      { ...revision, revisionId: id },
      400,
      "INVALID_REQUEST",
    );
  }
  for (const query of [
    "?before=0",
    "?before=01",
    "?before=9223372036854775808",
    "?before=1&before=2",
    "?limit=1&limit=1",
    "?limit=1.5",
    "?limit=101",
    "?limit=0",
    "?limit=",
    "?tenantId=other",
  ])
    await invoke("revisions", undefined, 400, "INVALID_REQUEST", { query });
  await invoke("pause", pause, 400, "INVALID_REQUEST", { query: "?limit=1" });
  for (const expectedVersion of [
    "1",
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    await invoke("pause", { expectedVersion }, 400, "INVALID_REQUEST");
  for (const [action, body] of [
    ["pause", "{"],
    ["pause", null],
    ["pause", []],
    ["pause", revision],
    ["activate", pause],
    ["rollback", { ...revision, tenantId: other }],
    ["publish", { ...revision, action: "activate" }],
    [
      "create",
      { ...draft, configuration: { ...configuration, schemaVersion: 1 } },
    ],
    [
      "draft",
      {
        ...draft,
        configuration: { ...configuration, webhookSecretRef: reference("key") },
      },
    ],
    ["rotate", { ...rotate, field: "header" }],
    ["rotate", { ...rotate, reference: reference("key") }],
    ["rotate", { ...rotate, secret: "private" }],
  ])
    await invoke(action, body, 400, "INVALID_REQUEST");
  for (const token of [
    "private",
    reference("token").replace(tenant, other),
    reference("token").replace(connectionId, other),
    reference("token") + "/extra",
  ]) {
    await invoke(
      "rotate",
      { ...rotate, reference: token },
      400,
      "INVALID_REQUEST",
    );
    await invoke(
      "draft",
      {
        ...draft,
        configuration: {
          ...configuration,
          definition: { ...definition, auth: { scheme: "BEARER", token } },
        },
      },
      400,
      "INVALID_REQUEST",
    );
  }
  await invoke(
    "pause",
    JSON.stringify(pause).padEnd(65_537),
    413,
    "PAYLOAD_TOO_LARGE",
  );
  await invoke("pause", pause, 413, "PAYLOAD_TOO_LARGE", {
    headers: { "content-length": "65537" },
  });
  assert.deepEqual(calls, []);
  await invoke("pause", JSON.stringify(pause).padEnd(65_536), 200, paused);
  forwarded("pause", pause);
});

test("rejects unrelated, inconsistent or overbroad success payloads", async () => {
  for (const patch of [
    { connectionId: other },
    { version: 1 },
    { version: 3 },
    { state: "WORKING" },
    { revisionId: other },
    { activeRevisionId: null },
    { revisionId: "private" },
    { configuration },
    { reference: rotate.reference },
  ]) {
    upstream = () => Response.json({ ...paused, ...patch });
    await invoke("pause", pause, 502, "INVALID_RESPONSE");
  }
  upstream = () => Response.json(active);
  await invoke(
    "activate",
    { ...revision, revisionId: other },
    502,
    "INVALID_RESPONSE",
  );
  await invoke("rollback", revision, 502, "INVALID_RESPONSE");
  for (const patch of [
    { ...empty, configuration },
    { version: 0 },
    { state: "OTHER" },
    { connectionId: other },
    { revisions: [{ ...row, reference: rotate.reference }] },
    { revisions: [{ ...row, revisionNo: 1 }] },
    { revisions: [{ ...row, revisionNo: "9223372036854775808" }] },
    { revisions: [{ ...row, state: "ACTIVE" }] },
    { revisions: [{ ...row, published: "false" }] },
    { revisions: [row, row] },
    { nextBefore: "private" },
    { nextBefore: cursor },
    { revisions: [row], nextBefore: "2" },
  ]) {
    upstream = () => Response.json({ ...empty, ...patch });
    await invoke("revisions", undefined, 502, "INVALID_RESPONSE", {
      query: "?limit=1",
    });
  }
  upstream = () => Response.json({ ...empty, revisions: [row] });
  await invoke("revisions", undefined, 502, "INVALID_RESPONSE", {
    query: "?before=" + cursor,
  });
  for (const invalid of [
    new Response("private"),
    Response.json(paused, { status: 201 }),
    new Response(JSON.stringify(paused).padEnd(65_537), {
      headers: { "content-type": "application/json" },
    }),
  ]) {
    upstream = () => invalid;
    await invoke("pause", pause, 502, "INVALID_RESPONSE");
  }
});

test("upstream errors expose only stable codes and conflicts are never retried", async (t) => {
  const logs = ["log", "error", "warn"].map((name) =>
    t.mock.method(console, name, () => {}),
  );
  for (const [status, code] of [
    [400, "INVALID_REQUEST"],
    [401, "UNAUTHENTICATED"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
    [409, "VERSION_CONFLICT"],
    [413, "PAYLOAD_TOO_LARGE"],
    [429, "RATE_LIMITED"],
    [503, "SERVICE_UNAVAILABLE"],
  ]) {
    upstream = () =>
      Response.json(
        { message: reference("token"), code: "private", configuration },
        { status },
      );
    await invoke("rotate", rotate, status, code);
    forwarded("rotate", rotate);
  }
  upstream = () => new Response("private", { status: 409 });
  await invoke("revisions", undefined, 409, "VERSION_CONFLICT");
  upstream = () => new Response("private", { status: 500 });
  await invoke("pause", pause, 503, "SERVICE_UNAVAILABLE");
  upstream = () => {
    throw new Error(reference("token"));
  };
  await invoke("pause", pause, 503, "SERVICE_UNAVAILABLE");
  for (const log of logs) assert.equal(log.mock.callCount(), 0);
});
