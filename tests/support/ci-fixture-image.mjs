import assert from "node:assert/strict";

export function fixtureImage(name, fallback, env = process.env) {
  const image = env[name];
  if (env.GITHUB_ACTIONS === "true" || env.CI === "true") {
    assert.ok(image?.trim(), name + " is required in CI");
  }
  return image ?? fallback;
}
