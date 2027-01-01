import assert from "node:assert/strict";
import test from "node:test";
import { changeCustomHttpProvider } from "../services/control-api/dist/custom-http-lifecycle.js";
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
const refuses = (input) =>
  assert.throws(
    () => parse(input),
    (error) =>
      error.getStatus?.() === 400 &&
      !/secret:\/\/|sentinel/iu.test(JSON.stringify(error)),
  );

test("draft input matches the adapter binding while persisted revisions require a version", () => {
  const input = provider();
  const binding = customHttpBindingSchema.parse(input);
  assert.deepEqual(Object.keys(binding).sort(), Object.keys(input).sort());
  assert.throws(
    () => parseConfig(tenant, connection, binding),
    (error) => error.getStatus?.() === 400,
  );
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

test("media is advertised only when the rendered body carries the URL", () => {
  const { definition } = parse(provider());
  definition.capabilities.media = true;
  const media = () => customHttpCapabilities(definition).media;
  assert.equal(media(), false);
  definition.mappings.outbound.push({
    source: "/media/url",
    target: "/photo.url",
  });
  assert.equal(media(), false);
  definition.outbound.body.photo = "{{/payload/photo.url}}";
  assert.equal(media(), true);
  definition.capabilities.media = false;
  assert.equal(media(), false);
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
    const input = provider();
    input.definition.auth = auth;
    const parsed = parse(input);
    assert.equal(primaryReference(parsed), reference(field));
    assert.equal(parsed.definition.identity.version, "1.0.0");
    assert.equal(parsed.webhookSecretRef, reference("webhook"));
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
    const input = provider();
    input.definition.auth.token = token;
    refuses(input);
  }
  for (const target of [
    "/api_key",
    "/X~1API~1Key",
    "/nested/Password/value",
    "/Cookie",
  ]) {
    const input = provider();
    input.definition.mappings.outbound = [
      { source: "/text", target, default: "sentinel" },
    ];
    refuses(input);
  }
  for (const change of [
    (c) => (c.schemaVersion = 2),
    (c) => (c.webhookSecretRef = reference("token")),
    (c) =>
      (c.webhookSecretRef = reference("webhook").replace(tenant, connection)),
    (c) => (c.definition.auth.key = reference("key")),
    (c) => delete c.definition.inbound.timestampHeader,
    (c) => (c.definition.inbound.signatureHeader = "x-time"),
    (c) => (c.definition.outbound.headers = { Authorization: "sentinel" }),
    (c) => (c.definition.outbound.headers = { "X-Api-Key": "sentinel" }),
    (c) =>
      (c.definition.outbound.body = { nested: { access_token: "sentinel" } }),
    (c) => (c.definition.outbound.url += "?api%5Fkey=sentinel"),
    (c) => (c.definition.outbound.body = { nested: reference("webhook") }),
    (c) =>
      (c.definition.mappings.inbound = [
        { source: "/x", target: "/text", default: { password: "sentinel" } },
      ]),
    (c) => (c.definition.outbound.body = Array(65).fill("x")),
    (c) =>
      (c.definition.outbound.headers = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => ["X-" + i, "x".repeat(2000)]),
      )),
  ]) {
    const input = provider();
    change(input);
    refuses(input);
  }
});

test("reject unauthorized and malformed mutations before opening the tenant transaction", async () => {
  const db = {
    withTenant: () => assert.fail("invalid request reached the database"),
  };
  const change = (role, extra = {}) =>
    changeCustomHttpProvider(db, { role, tenantId: tenant }, "test", {
      connectionId: connection,
      expectedVersion: 1,
      action: "pause",
      ...extra,
    });
  for (const role of ["agent", "supervisor", "auditor", "unknown"]) {
    await assert.rejects(change(role), (error) => error.getStatus?.() === 403);
  }
  for (const expectedVersion of [0, 1.5, "1", Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(
      change("tenant_admin", { expectedVersion }),
      (error) => error.getStatus?.() === 409,
    );
  }
  await assert.rejects(
    change("tenant_owner", { connectionId: "sentinel" }),
    (error) =>
      error.getStatus?.() === 400 &&
      !JSON.stringify(error).includes("sentinel"),
  );
});
