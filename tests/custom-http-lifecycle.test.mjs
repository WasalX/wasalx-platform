import assert from "node:assert/strict";
import test from "node:test";
import { changeCustomHttpProvider as apply } from "../services/control-api/dist/custom-http-lifecycle.js";
import {
  customHttpBindingSchema,
  customHttpCapabilities,
} from "../packages/core/dist/custom-http.js";
import {
  parseCustomHttpConfiguration as parseConfig,
  primaryReference,
} from "../services/control-api/dist/custom-http-configuration.js";
import * as fixture from "./helpers/custom-http-lifecycle.mjs";

const { tenant, connection, reference, provider, expectedCapabilities } =
  fixture;

const parse = (input) =>
  parseConfig(tenant, connection, { schemaVersion: 1, ...input });
const status = (code) => (error) =>
  error.getStatus?.() === code &&
  !/secret:\/\/|sentinel/iu.test(JSON.stringify(error));
const refuses = (input) => assert.throws(() => parse(input), status(400));

test("persisted revisions require a version even with a valid adapter binding", () => {
  const binding = customHttpBindingSchema.parse(provider());
  assert.throws(() => parseConfig(tenant, connection, binding), status(400));
  assert.equal(parse(binding).schemaVersion, 1);
});

test("capabilities match the complete adapter projection including receipt policy", () => {
  for (const receipts of [true, false]) {
    const { definition } = parse(provider());
    definition.capabilities.receipts = receipts;
    assert.deepEqual(
      customHttpCapabilities(definition),
      expectedCapabilities(receipts),
    );
  }
});

test("configuration binds the required credential slots and independent webhook signer", () => {
  for (const [scheme, field, extra = {}] of [
    ["BEARER", "token"],
    ["API_KEY_HEADER", "key", { header: "X-Api-Key" }],
    ["BASIC", "password", { username: reference("username") }],
    ["HMAC", "secret", { algorithm: "SHA512", signatureHeader: "X-Hmac" }],
    [
      "OAUTH2_CLIENT_CREDENTIALS",
      "clientSecret",
      {
        clientId: reference("clientId"),
        tokenUrl: "https://example.invalid/oauth",
      },
    ],
  ]) {
    const auth = { scheme, [field]: reference(field), ...extra };
    const input = provider(true, auth);
    const parsed = parse(input);
    assert.equal(primaryReference(parsed), reference(field));
    assert.equal(parsed.definition.identity.version, "1.0.0");
    assert.equal(parsed.webhookSecretRef, reference("webhook"));
    refuses(customHttpBindingSchema.parse(provider(false, auth)));
    refuses({ ...input, webhookSecretRef: auth[field] });
    for (const key of ["signatureHeader", "timestampHeader", "hmacAlgorithm"]) {
      const incomplete = structuredClone(input);
      delete incomplete.definition.inbound[key];
      refuses(incomplete);
    }
    for (const [key, value] of Object.entries(auth)) {
      if (value !== reference(key)) continue;
      input.definition.auth = { ...auth, [key]: reference("webhook") };
      refuses(input);
    }
  }
});

test("raw, misplaced, foreign, ambiguous and unversioned bindings fail without reflecting values", () => {
  for (const token of [
    "sentinel",
    reference("token").replace(tenant, tenant.toUpperCase()),
    reference("token").replace(tenant, connection),
    reference("token").replace(connection, tenant),
    reference("token") + "/../sentinel",
    reference("password"),
    "secret://twilio/token",
  ]) {
    refuses(provider(true, { scheme: "BEARER", token }));
  }
  const targets = ["/api_key", "/X~1API~1Key", "/Password/x", "/Cookie"];
  for (const target of targets) {
    const input = provider();
    input.definition.mappings.outbound = [
      { source: "/text", target, default: "sentinel" },
    ];
    refuses(input);
  }
  for (const change of [
    (c) => (c.schemaVersion = 2),
    (c) => delete c.webhookSecretRef,
    (c) =>
      (c.webhookSecretRef = reference("webhook").replace(tenant, connection)),
    (_, d) => (d.auth.key = reference("key")),
    (_, d) => (d.inbound.signatureHeader = "x-time"),
    (_, d) => (d.outbound.headers = { Authorization: "sentinel" }),
    (_, d) => (d.outbound.headers = { "X-Api-Key": "sentinel" }),
    (_, d) => (d.outbound.body = { nested: { access_token: "sentinel" } }),
    (_, d) => (d.outbound.url += "?api%5Fkey=sentinel"),
    (_, d) => (d.outbound.body = { nested: reference("webhook") }),
    (_, d) =>
      (d.mappings.inbound = [
        { source: "/x", target: "/text", default: { password: "sentinel" } },
      ]),
    (_, d) => (d.outbound.body = Array(65).fill("x")),
    (_, d) =>
      (d.outbound.headers = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => ["X-" + i, "x".repeat(2000)]),
      )),
  ]) {
    const input = provider();
    change(input, input.definition);
    refuses(input);
  }
});

test("reject unauthorized and malformed mutations before opening the tenant transaction", async () => {
  const db = {
    withTenant: () => assert.fail("invalid request reached the database"),
  };
  const change = (role, code, extra = {}) => {
    const actor = { role, tenantId: tenant };
    const input = {
      connectionId: connection,
      expectedVersion: 1,
      action: "pause",
      ...extra,
    };
    return assert.rejects(apply(db, actor, "test", input), status(code));
  };
  for (const role of ["agent", "supervisor", "auditor", "unknown"])
    await change(role, 403);
  for (const expectedVersion of [0, 1.5, "1", Number.MAX_SAFE_INTEGER])
    await change("tenant_admin", 409, { expectedVersion });
  await change("tenant_owner", 400, { connectionId: "sentinel" });
});
