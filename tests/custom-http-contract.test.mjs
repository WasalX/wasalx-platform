import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import test from "node:test";
import { build } from "vite";
import {
  hasCredentialFields,
  hasCredentialQueryParameter,
} from "../packages/core/src/client-routing.ts";
import * as schema from "../services/connector-worker/dist/packages/core/src/custom-http.js";
import * as pointer from "../services/connector-worker/dist/packages/core/src/custom-http-pointer.js";
import * as connectorSchema from "../services/connector-worker/dist/packages/connectors/src/custom-http/schema.js";
import * as connectorPointer from "../services/connector-worker/dist/packages/connectors/src/custom-http/pointer.js";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";

test("connector paths expose the same schema and pointer implementations", () => {
  assert.deepEqual({ ...connectorSchema }, { ...schema });
  assert.deepEqual({ ...connectorPointer }, { ...pointer });
  assert.deepEqual(pointer.decodePointer("/a~1b/~0"), ["a/b", "~"]);
  assert.equal(pointer.decodePointer("/constructor"), undefined);
});

test("the wizard can bundle both import paths without Node built-ins", async () => {
  await build({
    configFile: false,
    logLevel: "error",
    plugins: [
      {
        name: "reject-node-builtins",
        enforce: "pre",
        resolveId(id) {
          assert.ok(!isBuiltin(id), id);
        },
      },
    ],
    build: {
      write: false,
      minify: false,
      lib: {
        formats: ["es"],
        entry: {
          shared: "packages/core/src/custom-http.ts",
          routing: "packages/core/src/client-routing.ts",
          schema: "packages/connectors/src/custom-http/schema.ts",
          pointer: "packages/connectors/src/custom-http/pointer.ts",
        },
      },
    },
  });
});

test("bindings validate secret references and only persisted configurations carry version 1", () => {
  const draft = {
    definition: customHttpPresets.genericRestWebhookChat,
    webhookSecretRef: "secret://example/webhook",
  };
  const versioned = { ...draft, schemaVersion: 1 };
  assert.deepEqual(schema.customHttpBindingSchema.parse(draft), draft);
  assert.deepEqual(
    schema.customHttpConfigurationSchema.parse(versioned),
    versioned,
  );
  assert.throws(() => schema.customHttpBindingSchema.parse(versioned));
  assert.throws(() => schema.customHttpConfigurationSchema.parse(draft));
  assert.throws(() =>
    schema.customHttpConfigurationSchema.parse({ ...draft, schemaVersion: 2 }),
  );
  assert.throws(() =>
    schema.customHttpBindingSchema.parse({
      ...draft,
      webhookSecretRef: "literal",
    }),
  );
});

test("primary credentials come first without changing required auth fields or error order", () => {
  const auth = schema.customProviderDefinitionSchema.shape.auth;
  for (const [scheme, credentials, required, settings] of [
    ["BEARER", ["token"], ["token"], {}],
    ["API_KEY_HEADER", ["key"], ["key", "header"], { header: "X-Key" }],
    ["BASIC", ["password", "username"], ["username", "password"], {}],
    [
      "HMAC",
      ["secret"],
      ["secret", "algorithm", "signatureHeader"],
      { algorithm: "SHA256", signatureHeader: "X-Signature" },
    ],
    [
      "OAUTH2_CLIENT_CREDENTIALS",
      ["clientSecret", "clientId"],
      ["tokenUrl", "clientId", "clientSecret"],
      { tokenUrl: "https://example.invalid/token" },
    ],
  ]) {
    assert.deepEqual(schema.customHttpCredentialFields[scheme], credentials);
    assert.deepEqual(
      auth.safeParse({ scheme }).error.issues.map((issue) => issue.path[0]),
      required,
    );
    const input = { scheme, ...settings };
    for (const field of credentials) input[field] = "secret://example/" + field;
    assert.deepEqual(auth.parse(input), input);
    for (const field of credentials)
      assert.throws(() => auth.parse({ ...input, [field]: "literal" }));
  }
});

test("template keys and URL query names share credential detection", () => {
  for (const [field, expected] of [
    ["Ｘ-ＡＰＩ＿Ｋｅｙ", true],
    ["client.Secret", true],
    ["sig", true],
    ["monkey", false],
    ["messageId", false],
  ]) {
    const url = new URL("https://example.invalid/?page=1");
    url.searchParams.append(field, "value");
    assert.equal(hasCredentialFields(["page", field]), expected);
    assert.equal(hasCredentialQueryParameter(url), expected);
  }
});
