import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createFeatureFlagRegistry,
  createFeatureFlagStore,
  DEFAULT_FEATURE_FLAGS_ENV_VAR,
  DEFAULT_FEATURE_KILL_SWITCHES_ENV_VAR,
  evaluateFeatureFlag,
  FeatureFlagError,
  isValidFeatureFlagKey,
  parseFeatureFlagConfig,
  parseFeatureFlagOverrides,
  parseFeatureFlagsFromEnv,
  parseFeatureKillSwitches,
} from "../packages/core/dist/feature-flags.js";

const sampleDefinitions = [
  {
    key: "routing.v2",
    description: "Enable next-generation tenant routing evaluation",
    owner: "platform",
  },
  {
    key: "handoff.auto-assign",
    description: "Automatically assign eligible handoff cases",
    defaultEnabled: true,
    owner: "support",
  },
  {
    key: "billing_preview",
    description: "Expose billing preview diagnostics",
  },
];

test("feature flag registry defaults fail-closed and rejects malformed or duplicate rows", () => {
  const registry = createFeatureFlagRegistry(sampleDefinitions);
  assert.deepEqual(registry.keys(), [
    "routing.v2",
    "handoff.auto-assign",
    "billing_preview",
  ]);
  assert.equal(registry.get("routing.v2")?.defaultEnabled, false);
  assert.equal(registry.get("handoff.auto-assign")?.defaultEnabled, true);
  assert.equal(registry.get("billing_preview")?.defaultEnabled, false);
  assert.equal(registry.has("missing.flag"), false);

  assert.throws(
    () => createFeatureFlagRegistry("not-an-array"),
    (error) =>
      error instanceof FeatureFlagError && error.code === "INVALID_REGISTRY",
  );
  assert.throws(
    () =>
      createFeatureFlagRegistry([
        { key: "routing.v2", description: "First" },
        { key: "routing.v2", description: "Duplicate" },
      ]),
    (error) =>
      error instanceof FeatureFlagError &&
      error.code === "DUPLICATE_FLAG_KEY" &&
      error.flagKey === "routing.v2",
  );
  for (const badRow of [
    null,
    "routing.v2",
    { key: "", description: "Empty key" },
    { key: "Routing.V2", description: "Uppercase rejected" },
    { key: "bad key", description: "Whitespace rejected" },
    { key: "__proto__", description: "Forbidden key" },
    { key: "routing.v2", description: "   " },
    { key: "routing.v2", description: "Valid", defaultEnabled: "true" },
    { key: "routing.v2", description: "Valid", owner: "" },
    { key: "routing.v2", description: "Valid", extraField: true },
  ]) {
    assert.throws(
      () => createFeatureFlagRegistry([badRow]),
      (error) => error instanceof FeatureFlagError,
    );
  }
});

test("feature flag key validator enforces strict lowercase identifier syntax", () => {
  for (const valid of ["a", "routing.v2", "handoff-auto_assign", "a1.b2-c3"]) {
    assert.equal(isValidFeatureFlagKey(valid), true);
  }
  for (const invalid of [
    "",
    "A",
    "1flag",
    "flag..double",
    "flag.",
    "flag with spaces",
    "__proto__",
    "constructor",
    "prototype",
    "a".repeat(129),
    null,
    42,
  ]) {
    assert.equal(isValidFeatureFlagKey(invalid), false);
  }
});

test("unknown keys fail closed at runtime and config parsers reject unknown or malformed inputs loudly", () => {
  const registry = createFeatureFlagRegistry(sampleDefinitions);
  const emptyConfig = parseFeatureFlagConfig(registry, {});

  assert.deepEqual(evaluateFeatureFlag(registry, emptyConfig, "routing.v2"), {
    key: "routing.v2",
    enabled: false,
    source: "default",
    killed: false,
  });
  assert.deepEqual(
    evaluateFeatureFlag(registry, emptyConfig, "unregistered.flag"),
    {
      key: "unregistered.flag",
      enabled: false,
      source: "unknown",
      killed: false,
    },
  );

  // Unknown flag key in overrides or kill switches fails loudly.
  assert.throws(
    () => parseFeatureFlagOverrides(registry, '{"unknown.flag":true}'),
    (error) =>
      error instanceof FeatureFlagError &&
      error.code === "UNKNOWN_FLAG_KEY" &&
      error.flagKey === "unknown.flag",
  );
  assert.throws(
    () => parseFeatureKillSwitches(registry, '["unknown.flag"]'),
    (error) =>
      error instanceof FeatureFlagError &&
      error.code === "UNKNOWN_FLAG_KEY" &&
      error.flagKey === "unknown.flag",
  );

  // Malformed JSON, non-object/non-array shapes, non-boolean values, and oversized payloads fail loudly.
  for (const badFlags of [
    "{not-json",
    "[]",
    "true",
    "null",
    '{"routing.v2":"true"}',
    '{"routing.v2":1}',
    '{"routing.v2":null}',
    `{"routing.v2":true,"pad":"${"x".repeat(17_000)}"}`,
  ]) {
    assert.throws(
      () => parseFeatureFlagOverrides(registry, badFlags),
      (error) => error instanceof FeatureFlagError,
    );
  }

  for (const badKills of [
    "{not-json",
    "{}",
    "true",
    "[123]",
    '["BadKey"]',
    `["${"a".repeat(17_000)}"]`,
  ]) {
    assert.throws(
      () => parseFeatureKillSwitches(registry, badKills),
      (error) => error instanceof FeatureFlagError,
    );
  }
});

test("runtime store toggles flags without rebuild, enforces kill switches, and rolls back failed updates", () => {
  const registry = createFeatureFlagRegistry(sampleDefinitions);
  const store = createFeatureFlagStore(registry);

  assert.equal(store.isEnabled("routing.v2"), false);
  assert.equal(store.isEnabled("handoff.auto-assign"), true);
  assert.equal(store.isEnabled("unregistered.flag"), false);

  // Toggle on via env without rebuild.
  store.updateFromEnv({
    [DEFAULT_FEATURE_FLAGS_ENV_VAR]: JSON.stringify({
      "routing.v2": true,
      "handoff.auto-assign": false,
    }),
  });
  assert.deepEqual(store.evaluate("routing.v2"), {
    key: "routing.v2",
    enabled: true,
    source: "override",
    killed: false,
  });
  assert.deepEqual(store.evaluate("handoff.auto-assign"), {
    key: "handoff.auto-assign",
    enabled: false,
    source: "override",
    killed: false,
  });

  // Kill switch overrides both defaultEnabled=true and runtime override=true.
  store.updateFromEnv({
    [DEFAULT_FEATURE_FLAGS_ENV_VAR]: JSON.stringify({
      "routing.v2": true,
      "handoff.auto-assign": true,
    }),
    [DEFAULT_FEATURE_KILL_SWITCHES_ENV_VAR]: JSON.stringify([
      "routing.v2",
      "handoff.auto-assign",
    ]),
  });
  assert.deepEqual(store.evaluate("routing.v2"), {
    key: "routing.v2",
    enabled: false,
    source: "kill_switch",
    killed: true,
  });
  assert.deepEqual(store.evaluate("handoff.auto-assign"), {
    key: "handoff.auto-assign",
    enabled: false,
    source: "kill_switch",
    killed: true,
  });

  // Failed update leaves previous valid state intact.
  assert.throws(
    () => store.update({ flags: '{"routing.v2":"invalid"}' }),
    (error) =>
      error instanceof FeatureFlagError && error.code === "INVALID_FLAG_VALUE",
  );
  assert.equal(store.evaluate("routing.v2").source, "kill_switch");
  assert.equal(store.isEnabled("routing.v2"), false);

  // Snapshot returns audit-friendly readback of every registered flag.
  assert.deepEqual(store.snapshot(), [
    { key: "routing.v2", enabled: false, source: "kill_switch", killed: true },
    {
      key: "handoff.auto-assign",
      enabled: false,
      source: "kill_switch",
      killed: true,
    },
    {
      key: "billing_preview",
      enabled: false,
      source: "default",
      killed: false,
    },
  ]);

  // Empty env variables resolve cleanly to defaults.
  const parsedEmpty = parseFeatureFlagsFromEnv(registry, {
    [DEFAULT_FEATURE_FLAGS_ENV_VAR]: "   ",
    [DEFAULT_FEATURE_KILL_SWITCHES_ENV_VAR]: "",
  });
  assert.equal(parsedEmpty.overrides.size, 0);
  assert.equal(parsedEmpty.killSwitches.size, 0);
});

test("@wasalx/core exports ./feature-flags as an explicit subpath without barrel re-export", () => {
  const pkg = JSON.parse(
    readFileSync(
      new URL("../packages/core/package.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(pkg.exports["./feature-flags"], {
    types: "./dist/feature-flags.d.ts",
    default: "./dist/feature-flags.js",
  });
  assert.equal(pkg.exports["."], undefined);
});
