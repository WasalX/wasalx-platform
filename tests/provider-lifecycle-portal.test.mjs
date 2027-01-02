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
const reference = (id) =>
  `secret://${tenant}/connections/${connectionId}/custom_http/${id}`;
const tokenRef = reference("00000000-0000-4000-8000-00000000000e");
const webhookSecretRef = reference("00000000-0000-4000-8000-00000000000f");
const definition = {
  identity: { id: "synthetic", name: "Synthetic" },
  channelKind: "CHAT",
  capabilities: { receipts: true },
  auth: { scheme: "BEARER", token: tokenRef },
  outbound: { method: "POST", url: "https://provider.example.test/messages" },
  inbound: {
    path: "/events",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Time",
    hmacAlgorithm: "SHA256",
  },
  mappings: {},
};
const cursor = "9007199254740993";
const configuration = { definition, webhookSecretRef };
const create = { expectedVersion: 2, expectedDefinitionNo: "0", configuration };
const draft = { ...create, expectedDefinitionNo: cursor };
const publish = {
  expectedVersion: 2,
  expectedDefinitionNo: cursor,
  revisionId,
};
const summary = {
  connectionId,
  version: 2,
  state: "WORKING",
  activeRevisionId: other,
};
const row = { revisionId, revisionNo: cursor, published: false };
const published = { ...summary, ...row, published: true };
const created = {
  ...summary,
  state: "PROVISIONING",
  activeRevisionId: null,
  ...row,
  revisionNo: "1",
};
const drafted = { ...summary, ...row, revisionNo: "9007199254740994" };
const empty = { ...summary, revisions: [], nextBefore: null };
function withDefinition(changes) {
  return {
    ...draft,
    configuration: {
      ...configuration,
      definition: { ...definition, ...changes },
    },
  };
}
let calls, upstream;
beforeEach((t) => {
  upstream = () => Response.json(published);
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

test("definition writes preserve parent versions and increment only new definition numbers", async () => {
  for (const [action, body, result] of [
    ["create", create, created],
    ["draft", draft, drafted],
    ["publish", publish, published],
    [
      "publish",
      { ...publish, expectedDefinitionNo: "1" },
      { ...created, published: true },
    ],
    ["draft", draft, { ...drafted, state: "PAUSED" }],
  ]) {
    upstream = () =>
      Response.json(result, { headers: { "set-cookie": "private" } });
    await invoke(action, body, 200, result);
    forwarded(action, body);
  }
});

test("all schemes pass distinct scoped selectors without reading credentials", async () => {
  upstream = () => Response.json(drafted);
  for (const auth of [
    { scheme: "BEARER", token: tokenRef },
    { scheme: "API_KEY_HEADER", key: tokenRef, header: "X-Key" },
    { scheme: "BASIC", username: reference(other), password: tokenRef },
    {
      scheme: "HMAC",
      secret: tokenRef,
      algorithm: "SHA256",
      signatureHeader: "X-Auth",
    },
    {
      scheme: "OAUTH2_CLIENT_CREDENTIALS",
      clientId: reference(other),
      clientSecret: tokenRef,
      tokenUrl: "https://provider.example.test/oauth",
    },
  ]) {
    const body = withDefinition({ auth });
    await invoke("draft", body, 200, drafted);
    forwarded("draft", body);
  }
});

test("history preserves bigint cursors, the parent summary and empty pages", async () => {
  for (const [query, result] of [
    ["", empty],
    ["?limit=1", { ...empty, revisions: [row], nextBefore: cursor }],
    [
      "?limit=100&before=" + cursor,
      {
        ...empty,
        revisions: [
          { revisionId, revisionNo: "2", published: true },
          { revisionId: tenant, revisionNo: "1", published: true },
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
    ["publish", publish],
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
    await invoke("publish", publish, 403, "FORBIDDEN", { headers });
  assert.deepEqual(calls, []);
});

test("rejects unexpected paths, methods, parameters, envelope fields and credential bindings locally", async () => {
  const invalid = (action, body, options) =>
    invoke(action, body, 400, "INVALID_REQUEST", options);
  const invalidPublish = (patch) =>
    invalid("publish", { ...publish, ...patch });
  for (const action of [
    "test-ping",
    "delete",
    "constructor",
    "__proto__",
    "../draft",
    "publish?x",
    "publish%2Frotate",
    "revisions",
  ])
    await invalid(action, publish);
  await invalid("publish");
  for (const id of [
    "bad",
    connectionId.toUpperCase(),
    connectionId + "/pause",
    connectionId.replace("-4", "-9"),
  ]) {
    await invalid("publish", publish, { id });
    await invalidPublish({ revisionId: id });
  }
  const max = Number.MAX_SAFE_INTEGER;
  const overflow = "9223372036854775808";
  for (const query of [
    "?before=0",
    "?before=01",
    "?before=" + overflow,
    "?before=1&before=2",
    "?limit=1&limit=1",
    "?limit=1.5",
    "?limit=101",
    "?limit=0",
    "?limit=",
    "?tenantId=other",
  ])
    await invalid("revisions", undefined, { query });
  await invalid("publish", publish, { query: "?limit=1" });
  for (const expectedVersion of ["1", 0, -1, 1.5, max, max + 1])
    await invalidPublish({ expectedVersion });
  const numbers = [
    undefined,
    null,
    0,
    1,
    "",
    "01",
    "+1",
    "-1",
    "1.0",
    "1e2",
    overflow,
  ];
  for (const expectedDefinitionNo of numbers) {
    for (const [action, body] of Object.entries({ create, draft, publish }))
      await invalid(action, { ...body, expectedDefinitionNo });
  }
  for (const [action, body] of [
    ["pause", { expectedVersion: 1 }],
    ["rotate", { expectedVersion: 1, field: "token", reference: tokenRef }],
    ["activate", { expectedVersion: 1, revisionId }],
    ["rollback", { expectedVersion: 1, revisionId }],
    ["publish", "{"],
    ["publish", null],
    ["publish", []],
    ["publish", draft],
    ["publish", { ...publish, expectedDefinitionNo: "0" }],
    ["publish", { ...publish, tenantId: other }],
    ["publish", { ...publish, action: "activate" }],
    ["create", draft],
    ["draft", create],
  ])
    await invalid(action, body);
  const invalidConfig = (patch) =>
    invalid("create", {
      ...create,
      configuration: { ...configuration, ...patch },
    });
  await invalidConfig({ schemaVersion: 1 });
  await invalidConfig({ webhookSecretRef: tokenRef });
  const invalidAuth = (auth) => invalid("draft", withDefinition({ auth }));
  const basic = { scheme: "BASIC", password: tokenRef };
  await invalidAuth(basic);
  await invalidAuth({ ...basic, username: tokenRef });
  await invalidAuth({ ...definition.auth, key: reference(other) });
  for (const patch of [
    { body: { ref: tokenRef } },
    { headers: { Authorization: "private" } },
    { body: [{ password: "private" }] },
    { url: "https://provider.example.test/?api_key=private" },
  ]) {
    const outbound = { ...definition.outbound, ...patch };
    await invalid("draft", withDefinition({ outbound }));
  }
  const outbound = [{ source: "/text", target: "/auth", default: "private" }];
  await invalid("draft", withDefinition({ mappings: { outbound } }));
  for (const token of [
    "private",
    tokenRef.replace(tenant, other),
    tokenRef.replace(tenant, tenant.toUpperCase()),
    tokenRef.replace(connectionId, other),
    tokenRef.replace(connectionId, connectionId.toUpperCase()),
    tokenRef.replace("custom_http", "sms"),
    tokenRef.replace("/custom_http/", "/custom_http/token/"),
    tokenRef.replace("-4000-8000-00000000000e", "-1000-8000-00000000000e"),
    tokenRef.slice(0, -1) + "E",
    tokenRef + "/extra",
    `secret://tenants/${tenant}/custom-http/${connectionId}/token/${other}`,
  ]) {
    await invalidAuth({ scheme: "BEARER", token });
    await invalidConfig({ webhookSecretRef: token });
  }
  const padded = (size) => JSON.stringify(publish).padEnd(size);
  await invoke("publish", padded(65_537), 413, "PAYLOAD_TOO_LARGE");
  await invoke("publish", publish, 413, "PAYLOAD_TOO_LARGE", {
    headers: { "content-length": "65537" },
  });
  assert.deepEqual(calls, []);
  await invoke("publish", padded(65_536), 200, published);
  forwarded("publish", publish);
});

test("rejects unrelated, inconsistent or overbroad success payloads", async () => {
  for (const patch of [
    { connectionId: other },
    { version: 1 },
    { version: 3 },
    { state: "PROVISIONING" },
    { revisionId: tenant },
    { activeRevisionId: null },
    { revisionId: "private" },
    { revisionNo: "9007199254740992" },
    { revisionNo: 1 },
    { published: false },
    { configuration },
    { reference: tokenRef },
  ]) {
    upstream = () => Response.json({ ...published, ...patch });
    await invoke("publish", publish, 502, "INVALID_RESPONSE");
  }
  for (const [action, body, result] of [
    ["draft", draft, { ...drafted, revisionNo: cursor }],
    ["draft", draft, { ...drafted, published: true }],
    ["create", create, { ...created, revisionNo: "01" }],
    ["create", create, { ...created, published: true }],
  ]) {
    upstream = () => Response.json(result);
    await invoke(action, body, 502, "INVALID_RESPONSE");
  }
  for (const patch of [
    { ...empty, configuration },
    { version: 0 },
    { state: "OTHER" },
    { connectionId: other },
    { revisions: [{ ...row, reference: tokenRef }] },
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
  for (const second of [
    { ...row, revisionNo: "1" },
    { ...row, revisionId: tenant },
  ]) {
    upstream = () => Response.json({ ...empty, revisions: [row, second] });
    await invoke("revisions", undefined, 502, "INVALID_RESPONSE");
  }
  upstream = () => Response.json({ ...empty, revisions: [row] });
  await invoke("revisions", undefined, 502, "INVALID_RESPONSE", {
    query: "?before=" + cursor,
  });
  for (const invalid of [
    new Response("private"),
    Response.json(published, { status: 201 }),
    new Response(JSON.stringify(published).padEnd(65_537), {
      headers: { "content-type": "application/json" },
    }),
  ]) {
    upstream = () => invalid;
    await invoke("publish", publish, 502, "INVALID_RESPONSE");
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
        { message: tokenRef, code: "private", configuration },
        { status },
      );
    await invoke("draft", draft, status, code);
    forwarded("draft", draft);
  }
  upstream = () => new Response("private", { status: 409 });
  await invoke("revisions", undefined, 409, "VERSION_CONFLICT");
  upstream = () => new Response("private", { status: 500 });
  await invoke("publish", publish, 503, "SERVICE_UNAVAILABLE");
  upstream = () => {
    throw new Error(tokenRef);
  };
  await invoke("publish", publish, 503, "SERVICE_UNAVAILABLE");
  for (const log of logs) assert.equal(log.mock.callCount(), 0);
});
