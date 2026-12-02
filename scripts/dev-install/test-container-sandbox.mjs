import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { oneShotServiceNames } from "../release/installer-stack.mjs";
import {
  assertSandbox,
  profiles,
  render,
  verifySignIn,
  verifyStack,
} from "./container-stack.mjs";

const binary = process.env.WASALX_TEST_COMPOSE;
const compose = (args) =>
  execFileSync(binary ?? "docker", binary ? args : ["compose", ...args], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
const model = () =>
  JSON.parse(
    compose([
      "-f",
      "compose.yaml",
      "-f",
      "compose.full.yaml",
      ...profiles.flatMap((profile) => ["--profile", profile]),
      "config",
      "--no-interpolate",
      "--no-env-resolution",
      "--format",
      "json",
    ]),
  );

function admitted() {
  return render(model(), {
    repository: process.cwd(),
    catalog: JSON.parse(readFileSync("release/installer-images.json", "utf8")),
    smoke: readFileSync("scripts/release/docker-smoke-http.mjs", "utf8"),
  });
}

test("the full DEV Compose model meets the receiving sandbox rules", () => {
  const result = admitted();
  assert.equal(result.products.migrate, result.products["control-api"]);
  assert.equal(
    result.model.services["keycloak-bootstrap"].environment
      .WASALX_KEYCLOAK_BOOTSTRAP_MODE,
    "preserve-existing",
  );
  assert.ok(result.model.services["dev-assets"]);
  const tunnel = result.model.services["dev-tunnel"];
  assert.equal(result.products["dev-tunnel"], "production-cloudflared");
  assert.deepEqual(tunnel.command, [
    "tunnel",
    "--metrics",
    "127.0.0.1:2000",
    "run",
  ]);
  assert.deepEqual(tunnel.environment, {
    TUNNEL_TOKEN: "${WASALX_DEV_TUNNEL_TOKEN:?Required DEV setting}",
  });
  assert.equal(tunnel.ports, undefined);
  assert.deepEqual(Object.keys(tunnel.networks), ["edge"]);
  assert.equal(
    result.model.services["public-webhook-preflight"].depends_on["dev-tunnel"]
      .condition,
    "service_started",
  );
  assert.doesNotThrow(() => assertSandbox(result.model));
  const badPort = structuredClone(result.model);
  badPort.services.postgres.ports[0].host_ip = "0.0.0.0";
  assert.throws(() => assertSandbox(badPort), /non-loopback port/u);
  for (const [field, value] of Object.entries({
    userns_mode: "host",
    uts: "host",
    cgroup: "host",
    security_opt: ["seccomp:unconfined"],
    sysctls: { "net.ipv4.ip_forward": 1 },
  })) {
    const unsafe = structuredClone(result.model);
    unsafe.services.portal[field] = value;
    assert.throws(
      () => assertSandbox(unsafe),
      /forbidden property|unsafe security option/u,
      field,
    );
  }
});

test("published DEV services declare limits and health checks", () => {
  const { model } = admitted(); // The renderer rejects missing memory limits.
  const oneShots = [
    "dev-assets",
    "full-qualification-seed",
    "keycloak-bootstrap",
    "migrate",
    "minio-bootstrap",
    "public-webhook-preflight",
    "runtime-role-bootstrap",
    "zammad-activation",
    "zammad-init",
    "zammad-package",
    "zammad-runtime-bootstrap",
  ];
  assert.deepEqual(
    oneShotServiceNames(model, Object.keys(model.services)),
    oneShots,
  );
  for (const [name, service] of Object.entries(model.services)) {
    const cpus = Number(service.cpus);
    assert.ok(cpus > 0 && cpus <= 2, name + " needs a CPU limit up to 2");
    if (oneShots.includes(name)) continue;
    const [mode, command] = service.healthcheck?.test ?? [];
    assert.ok(
      !service.healthcheck?.disable &&
        (mode === "CMD" || mode === "CMD-SHELL") &&
        command?.trim(),
      name + " needs an enabled Compose health check",
    );
  }
});

test("shared Compose files require no DEV-only setting", () => {
  for (const file of ["compose.yaml", "compose.full.yaml"])
    assert.deepEqual(
      readFileSync(file, "utf8").match(/\$\{WASALX_DEV_[A-Z0-9_]*:\?/gu) ?? [],
      [],
      file,
    );
});

test("Compose 2.40.3 starts a container with an admitted file-subpath mount and reports its exact image", () => {
  assert.equal(
    compose(["version", "--short"]).trim().replace(/^v/u, ""),
    "2.40.3",
  );
  const { model } = admitted();
  const seed = model.services["dev-assets"];
  const mount = model.services.postgres.volumes.find(
    (volume) => volume.source === "dev-assets",
  );
  const temp = mkdtempSync(join(tmpdir(), "wasalx-compose-fixture-"));
  const file = join(temp, "compose.json");
  const probe =
    "require('node:fs').accessSync(" + JSON.stringify(mount.target) + ")";
  delete seed.cgroup_parent;
  const fixture = {
    volumes: { "dev-assets": {} },
    networks: { core: {} },
    services: {
      "dev-assets": seed,
      proof: {
        image: seed.image,
        entrypoint: ["node", "-e"],
        command: [probe + "; setInterval(()=>{}, 1000);"],
        healthcheck: { test: ["CMD", "node", "-e", probe], interval: "1s" },
        volumes: [mount],
        depends_on: {
          "dev-assets": { condition: "service_completed_successfully" },
        },
      },
    },
  };
  writeFileSync(file, JSON.stringify(fixture));
  const args = ["-p", "wasalx-dev-compose-fixture", "-f", file];
  try {
    compose([...args, "up", "-d", "--wait", "--wait-timeout", "15"]);
    const output = compose([...args, "ps"]);
    console.log(output);
    assert.equal(verifyStack({ model: fixture, output }), true);
  } finally {
    try {
      compose([...args, "down", "-v"]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

const access = parseEnv(
  [
    "WASALX_DEV_REVIEW_ORIGIN_SUFFIX=.example.test",
    "WASALX_DEV_REVIEW_IDENTITY_ORIGIN=https://dev.example.test:8446",
    "WASALX_DEV_REVIEW_PORTAL_PUBLIC_ORIGIN=https://dev.example.test:8445",
    "WASALX_DEV_REVIEW_PORTAL_COOKIE_SECURE=true",
    "WASALX_DEV_REVIEW_VINEXT_TRUSTED_HOSTS=dev.example.test:8445",
    "WASALX_DEV_REVIEW_OIDC_ISSUER=https://dev.example.test:8446/realms/wasalx",
    "WASALX_DEV_REVIEW_OIDC_AUTHORIZATION_ENDPOINT=https://dev.example.test:8446/realms/wasalx/protocol/openid-connect/auth",
    "WASALX_DEV_REVIEW_OIDC_REDIRECT_URI=https://dev.example.test:8445/auth/callback",
    "WASALX_DEV_REVIEW_OIDC_INVITATION_REDIRECT_URI=https://dev.example.test:8445/invitations/callback",
    "WASALX_DEV_REVIEW_PLATFORM_OPERATOR_OIDC_ISSUER=https://dev.example.test:8446/realms/wasalx-platform",
    "WASALX_DEV_REVIEW_PLATFORM_OPERATOR_OIDC_AUTHORIZATION_ENDPOINT=https://dev.example.test:8446/realms/wasalx-platform/protocol/openid-connect/auth",
    "WASALX_DEV_REVIEW_PLATFORM_OPERATOR_OIDC_REDIRECT_URI=https://dev.example.test:8445/platform/auth/callback",
  ].join("\n"),
);

test("DEV health rejects discovery from the wrong issuer before accepting the redirect", async () => {
  await assert.rejects(
    verifySignIn(access, async () =>
      Response.json({ issuer: "https://other.example.test/realms/wasalx" }),
    ),
    /issuer does not match/u,
  );
  const transaction = "a".repeat(43);
  const expected = new URL(
    access.WASALX_DEV_REVIEW_OIDC_AUTHORIZATION_ENDPOINT,
  );
  expected.search = new URLSearchParams({
    client_id: "wasalx-portal",
    response_type: "code",
    redirect_uri: access.WASALX_DEV_REVIEW_OIDC_REDIRECT_URI,
    code_challenge_method: "S256",
    code_challenge: transaction,
    nonce: transaction,
    state: transaction,
  }).toString();
  const evidence = await verifySignIn(access, async (url) =>
    url.pathname.endsWith("openid-configuration")
      ? Response.json({ issuer: access.WASALX_DEV_REVIEW_OIDC_ISSUER })
      : new Response(null, {
          status: 307,
          headers: {
            location: expected.href,
            "set-cookie":
              "__Host-wasalx_oidc_" +
              transaction +
              "=fixture; Secure; HttpOnly; Path=/; SameSite=Lax",
          },
        }),
  );
  assert.equal(evidence.pkce, "S256");
});
