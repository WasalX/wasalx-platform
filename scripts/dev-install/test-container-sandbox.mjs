import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { assertSandbox, render } from "./container-stack.mjs";

test("the full DEV Compose model meets the receiving sandbox rules", () => {
  const repository = process.cwd();
  const projectRoot = resolve(repository, "test-dev-project");
  const assets = resolve(projectRoot, "kit");
  const cgroup = "sandbox.slice";
  const model = JSON.parse(
    execFileSync(
      "docker",
      [
        "compose",
        "-f",
        "compose.yaml",
        "-f",
        "compose.full.yaml",
        "--profile",
        "full",
        "--profile",
        "runtime-workers",
        "config",
        "--no-interpolate",
        "--no-env-resolution",
        "--format",
        "json",
      ],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
    ),
  );
  const limits = Object.fromEntries(
    Object.keys(model.services).map((name) => [name, 1024 ** 3]),
  );
  const catalog = JSON.parse(
    readFileSync("release/installer-images.json", "utf8"),
  );
  const smoke = readFileSync("scripts/release/docker-smoke-http.mjs", "utf8");
  const result = render(model, {
    repository,
    projectRoot,
    assets,
    cgroup,
    limits,
    catalog,
    smoke,
  });
  assert.ok(result.sourcePaths.includes("compose.full.yaml"));
  assert.equal(result.products.migrate, result.products["control-api"]);
  assert.equal(
    result.model.services["keycloak-bootstrap"].environment
      .WASALX_KEYCLOAK_BOOTSTRAP_MODE,
    "preserve-existing",
  );
  for (const [name, service] of Object.entries(result.model.services)) {
    assert.ok(service.image.includes("@sha256:"), name);
    assert.equal(service.mem_limit, limits[name]);
    assert.equal(service.cgroup_parent, cgroup);
  }
  assert.doesNotThrow(() => assertSandbox(result.model, projectRoot, cgroup));
  result.model.services.postgres.ports[0].host_ip = "0.0.0.0";
  assert.throws(
    () => assertSandbox(result.model, projectRoot, cgroup),
    /non-loopback port/u,
  );
});
