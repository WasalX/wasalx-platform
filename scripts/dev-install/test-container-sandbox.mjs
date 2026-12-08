import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { budget } from "../../tests/helpers/test-budget.mjs";
import { parseEnv } from "node:util";
import { oneShotServiceNames } from "../release/installer-stack.mjs";
import {
  assetPruneModel,
  assertSandbox,
  profiles,
  verifySignIn,
  verifyStack,
} from "./container-stack.mjs";
import {
  admitted,
  compose,
  environmentMap,
  model,
} from "./test-compose-model.mjs";

test("the full DEV Compose model meets the receiving sandbox rules", () => {
  const result = JSON.parse(JSON.stringify(admitted()));
  assert.equal(result.products.migrate, result.products["control-api"]);
  assert.equal(
    environmentMap(result.model.services["keycloak-bootstrap"].environment)
      .WASALX_KEYCLOAK_BOOTSTRAP_MODE,
    "preserve-existing",
  );
  assert.equal(
    environmentMap(result.model.services["keycloak-bootstrap"].environment)
      .WASALX_PORTAL_PUBLIC_ORIGIN,
    environmentMap(result.model.services.keycloak.environment)
      .WASALX_PORTAL_PUBLIC_ORIGIN,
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
    "service_healthy",
  );
  const pending = new Set(Object.keys(result.model.services));
  while (pending.size) {
    const ready = [...pending].filter((name) =>
      Object.keys(result.model.services[name].depends_on ?? {}).every(
        (dependency) => !pending.has(dependency),
      ),
    );
    assert.ok(ready.length, "published DEV startup graph contains a cycle");
    for (const name of ready) pending.delete(name);
  }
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
  const unmountedVolume = structuredClone(result.model);
  unmountedVolume.volumes["unmounted-example"] = {};
  assert.throws(
    () => assertSandbox(unmountedVolume),
    /unmounted top-level volume/u,
  );
  const unsafeEnvironment = structuredClone(result.model);
  const environment = ["KEPT=example"];
  Object.defineProperty(environment, "DROPPED", { value: "example" });
  unsafeEnvironment.services.portal.environment = environment;
  assert.throws(
    () => assertSandbox(unsafeEnvironment),
    /portal\.environment has a non-index array property/u,
  );
  assert.equal(
    Object.hasOwn(result.model.volumes ?? {}, "waha-noweb-sessions"),
    false,
    "inactive profile volume waha-noweb-sessions must not be published in DEV",
  );
});

test("published DEV services explicitly mount every image-declared volume target", () => {
  const { model } = admitted();
  const declaredImageVolumes = [
    [/(?:^|\/)postgres(?::|@|$)/u, ["/var/lib/postgresql/data"]],
    [/(?:^|\/)minio(?::|@|$)/u, ["/data"]],
    [/(?:^|\/)jaeger(?::|@|$)/u, ["/tmp"]],
    [/(?:^|\/)alertmanager(?::|@|$)/u, ["/alertmanager"]],
    [/(?:^|\/)prometheus(?::|@|$)/u, ["/prometheus"]],
  ];
  const normalizeTarget = (target) => {
    const normalized = "/" + target.replace(/^\/+/u, "").replace(/\/+$/u, "");
    return normalized === "" ? "/" : normalized;
  };
  let checkedPostgresServices = 0;
  for (const [name, service] of Object.entries(model.services)) {
    const targets = new Set(
      (service.volumes ?? []).map((mount) => normalizeTarget(mount.target)),
    );
    for (const entry of service.tmpfs ?? []) {
      targets.add(entry.split(":")[0]);
    }
    for (const [imagePattern, requiredTargets] of declaredImageVolumes) {
      if (!imagePattern.test(service.image ?? "")) continue;
      if (requiredTargets.includes("/var/lib/postgresql/data")) {
        checkedPostgresServices += 1;
      }
      for (const requiredTarget of requiredTargets) {
        assert.ok(
          targets.has(requiredTarget),
          `${name} (${service.image}) must mount image volume ${requiredTarget} via volumes or tmpfs`,
        );
      }
    }
  }
  assert.ok(
    checkedPostgresServices >= 6,
    "expected at least 6 PostgreSQL-based services in the DEV Compose model",
  );
  const oneShots = new Set(
    oneShotServiceNames(model, Object.keys(model.services)),
  );
  for (const name of [
    "full-qualification-seed",
    "runtime-role-bootstrap",
    "zammad-activation",
  ]) {
    const service = model.services[name];
    assert.ok(oneShots.has(name), `${name} must remain a DEV one-shot service`);
    assert.equal(
      service.read_only,
      true,
      `${name} must use a read-only rootfs`,
    );
    assert.deepEqual(service.cap_drop, ["ALL"], `${name} must drop all caps`);
    assert.deepEqual(
      service.security_opt,
      ["no-new-privileges:true"],
      `${name} must forbid new privileges`,
    );
    const pgTmpfs = (service.tmpfs ?? []).find(
      (entry) => entry.split(":")[0] === "/var/lib/postgresql/data",
    );
    assert.ok(
      pgTmpfs,
      `${name} must mount /var/lib/postgresql/data via tmpfs to prevent anonymous volumes`,
    );
    assert.match(pgTmpfs, /\bnosuid\b/u, `${name} tmpfs must set nosuid`);
    assert.match(pgTmpfs, /\bnodev\b/u, `${name} tmpfs must set nodev`);
    assert.match(pgTmpfs, /\bnoexec\b/u, `${name} tmpfs must set noexec`);
  }
});

test("published DEV includes an isolated SMTP sink for the invitation mailer", () => {
  const { model } = JSON.parse(JSON.stringify(admitted()));
  const sink = model.services["alpha-smtp"];
  assert.ok(sink, "DEV must include alpha-smtp");
  assert.match(sink.image, /@sha256:[a-f0-9]{64}$/u);
  assert.equal(sink.ports, undefined);
  assert.deepEqual(Object.keys(sink.networks), ["invitation-smtp"]);
  assert.equal(model.networks["invitation-smtp"].internal, true);
  assert.deepEqual(
    Object.keys(model.services)
      .filter((name) =>
        Object.hasOwn(model.services[name].networks ?? {}, "invitation-smtp"),
      )
      .sort(),
    ["alpha-smtp", "invitation-mailer"],
  );
  assert.equal(sink.image, model.services["waha-gows"].image);
  for (const mount of sink.volumes) {
    assert.equal(mount.source, "dev-assets");
    assert.equal(mount.read_only, true);
  }
  const mailer = model.services["invitation-mailer"];
  const trust = model.services["invitation-smtp-trust"];
  const environment = environmentMap(mailer.environment);
  assert.deepEqual(sink.environment, {
    SMTP_USERNAME: "${WASALX_FULL_INVITATION_EMAIL_FROM:?Required DEV setting}",
    SMTP_PASSWORD:
      "${WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY:?Required DEV setting}",
    SMTP_RECIPIENTS:
      "${WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST:?Required DEV setting}",
    SMTP_CERT_PEM: "${WASALX_DEV_SMTP_CERT_PEM:?Required DEV setting}",
    SMTP_KEY_PEM: "${WASALX_DEV_SMTP_KEY_PEM:?Required DEV setting}",
  });
  assert.deepEqual(trust.environment, {
    SMTP_CA_PEM: "${WASALX_DEV_SMTP_CA_PEM:?Required DEV setting}",
  });
  assert.equal(
    environment.INVITATION_EMAIL_PROVIDER_URL,
    "${WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL:?Required DEV setting}",
  );
  assert.equal(
    environment.INVITATION_EMAIL_FROM,
    sink.environment.SMTP_USERNAME,
  );
  assert.equal(
    environment.INVITATION_EMAIL_TEMPLATE_ID,
    "${WASALX_FULL_INVITATION_EMAIL_TEMPLATE_ID:?Required DEV setting}",
  );
  assert.equal(
    environment.WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST,
    sink.environment.SMTP_RECIPIENTS,
  );
  assert.deepEqual(mailer.depends_on["alpha-smtp"], {
    condition: "service_healthy",
  });
  assert.deepEqual(mailer.depends_on["invitation-smtp-trust"], {
    condition: "service_completed_successfully",
  });
  assert.ok(trust.volumes[0]);
  const trustMount = mailer.volumes.find(
    (mount) => mount.source === "invitation-smtp-trust",
  );
  assert.deepEqual(trustMount, { ...trust.volumes[0], read_only: true });
  assert.equal(
    environment.INVITATION_EMAIL_PROVIDER_CA_FILE,
    trustMount.target + "/ca.pem",
  );
  assert.equal(Object.hasOwn(environment, "NODE_EXTRA_CA_CERTS"), false);
});

test("published DEV preserves ordered environment entries when applying overrides", () => {
  const source = model();
  source.services["invitation-mailer"].environment = [
    "KEPT=first=second",
    "INVITATION_EMAIL_PROVIDER_URL=original",
    "INVITATION_EMAIL_FROM",
    "INHERITED",
  ];
  const keycloakSmtpHost =
    "WASALX_KEYCLOAK_SMTP_HOST=${WASALX_FULL_KEYCLOAK_SMTP_HOST:-}";
  const keycloakPortalOrigin =
    "WASALX_PORTAL_PUBLIC_ORIGIN=${WASALX_DEV_REVIEW_PORTAL_PUBLIC_ORIGIN:-${PORTAL_PUBLIC_ORIGIN:-http://127.0.0.1:3000}}";
  source.services["keycloak-bootstrap"].environment = [
    keycloakSmtpHost,
    keycloakPortalOrigin,
    "WASALX_KEYCLOAK_BOOTSTRAP_MODE=reconcile",
  ];
  const { services } = JSON.parse(JSON.stringify(admitted(source))).model;
  assert.deepEqual(services["invitation-mailer"].environment, [
    "KEPT=first=second",
    "INVITATION_EMAIL_PROVIDER_URL=${WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL:?Required DEV setting}",
    "INVITATION_EMAIL_FROM=${WASALX_FULL_INVITATION_EMAIL_FROM:?Required DEV setting}",
    "INHERITED",
    "INVITATION_EMAIL_PROVIDER_CA_FILE=/run/invitation-smtp-trust/ca.pem",
    "INVITATION_EMAIL_TEMPLATE_ID=${WASALX_FULL_INVITATION_EMAIL_TEMPLATE_ID:?Required DEV setting}",
    "WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST=${WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST:?Required DEV setting}",
  ]);
  assert.deepEqual(services["keycloak-bootstrap"].environment, [
    keycloakSmtpHost,
    keycloakPortalOrigin,
    "WASALX_KEYCLOAK_BOOTSTRAP_MODE=preserve-existing",
    "KEYCLOAK_BASE_URL=${WASALX_DEV_KEYCLOAK_BOOTSTRAP_URL:?Required DEV setting}",
  ]);
});

test("published DEV services declare limits and health checks", () => {
  const { model } = admitted(); // The renderer rejects missing memory limits.
  const oneShots = [
    "dev-assets",
    "full-qualification-seed",
    "invitation-smtp-trust",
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
  const gaps = {
    healthcheck: [],
    cgroup: [],
    memory: [],
    cpu: [],
    nonLoopbackBind: [],
  };
  const services = Object.entries(model.services);
  let loopbackBinds = 0;
  for (const [name, service] of services) {
    const [mode, command] = service.healthcheck?.test ?? [];
    if (
      service.healthcheck?.disable ||
      (mode !== "CMD" && mode !== "CMD-SHELL") ||
      !command?.trim()
    )
      gaps.healthcheck.push(name);
    if (
      service.cgroup_parent !==
      "${WASALX_DEV_CGROUP_PARENT:?Required DEV setting}"
    )
      gaps.cgroup.push(name);
    if (!Number.isSafeInteger(service.mem_limit) || service.mem_limit <= 0)
      gaps.memory.push(name);
    const cpus = Number(service.cpus);
    if (!(cpus > 0 && cpus <= 2)) gaps.cpu.push(name);
    const ports = service.ports ?? [];
    if (ports.some((port) => port.host_ip !== "127.0.0.1"))
      gaps.nonLoopbackBind.push(name);
    loopbackBinds += ports.filter(
      (port) => port.host_ip === "127.0.0.1",
    ).length;
  }
  console.log(
    "DEV sandbox services:",
    services.length,
    JSON.stringify(
      Object.fromEntries(
        Object.entries(gaps).map(([kind, names]) => [kind, names.length]),
      ),
    ),
    "loopback binds:",
    loopbackBinds,
  );
  assert.ok(services.length > 0);
  assert.deepEqual(gaps.healthcheck, [], "missing enabled health checks");
  assert.deepEqual(gaps.cgroup, [], "missing configured cgroup parents");
  assert.deepEqual(gaps.memory, [], "missing memory limits");
  assert.deepEqual(gaps.cpu, [], "missing CPU limits up to 2");
  assert.deepEqual(gaps.nonLoopbackBind, [], "non-loopback port binds");
});

test("one-shot liveness rejects a missing or dead PID 1", () => {
  const { model } = admitted();
  const [mode, command] = model.services["dev-assets"].healthcheck.test;
  assert.equal(mode, "CMD-SHELL");
  const fromStdin = command.replaceAll("$$", "$").replace(" </proc/1/stat", "");
  for (const [input, expected] of [
    ["", 1],
    ["1 (task (main)) S 0\n", 0],
    ["1 (task (main)) Z 0\n", 1],
    ["1 (task (main)) X 0\n", 1],
  ]) {
    const result = spawnSync("/bin/sh", ["-c", fromStdin], {
      input,
      timeout: 1000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, JSON.stringify(input));
  }
});

test("Zammad scheduler health recognizes the Bundler process title", () => {
  const [mode, command] = model().services["zammad-scheduler"].healthcheck.test;
  assert.equal(mode, "CMD-SHELL");
  const fromStdin = command
    .replaceAll("$$", "$")
    .replace(" /proc/[0-9]*/cmdline", "");
  for (const [cmdline, expected] of [
    ["script/background-worker.rb start\0", 0],
    ["/opt/zammad/script/background-worker.rb start\0", 0],
    ["ruby\0script/background-worker.rb\0start\0", 0],
    ["ruby\0script/background-worker.rb.bak\0start\0", 1],
    ["script/background-worker.rb start-other\0", 1],
    ["/bin/bash\0/opt/zammad/bin/docker-entrypoint\0zammad-scheduler\0", 1],
    [`/bin/sh\0-c\0${command}\0`, 1],
  ]) {
    const result = spawnSync("/bin/sh", ["-c", fromStdin], {
      input: cmdline,
      timeout: 1000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, JSON.stringify(cmdline));
    if (expected === 1) {
      assert.equal(
        result.stderr.toString(),
        "Zammad scheduler process not found\n",
      );
    }
  }
});

test("nightly cleanup records the last failed health probe with redacted output", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wasalx-nightly-health-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const work = join(temp, "wasalx-nightly");
  mkdirSync(work);
  writeFileSync(join(work, "full.env"), "");
  writeFileSync(
    join(temp, "docker"),
    `#!/bin/sh
case "$1" in
  ps)
    case " $* " in
      *" --filter label=com.docker.compose.project=wasalx-nightly --filter health=starting --filter health=unhealthy "*)
        if [ -n "\${PRIMARY_HEALTH_FIXTURE:-}" ]; then echo primary-container-id; fi ;;
      *" --filter label=com.docker.compose.project=wasalx-dev-nightly-held --filter health=starting --filter health=unhealthy "*)
        if [ -n "\${HELD_HEALTH_FIXTURE:-}" ]; then echo held-container-id; fi ;;
      *" --filter health="*) exit 2 ;;
    esac ;;
  inspect)
    shift
    seen=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --type|--format) shift 2 ;;
        primary-container-id) printf '%s\\n' "$PRIMARY_HEALTH_FIXTURE"; seen=1; shift ;;
        held-container-id) printf '%s\\n' "$HELD_HEALTH_FIXTURE"; seen=1; shift ;;
        *) exit 2 ;;
      esac
    done
    [ "$seen" -eq 1 ] || exit 2 ;;
  compose) ;;
  container) exit 1 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const health = (status, output) => ({
    Status: status,
    Log: [
      { ExitCode: 1, Output: "older output" },
      { ExitCode: 1, Output: output },
    ],
  });
  const serialize = (rows) => rows.map((row) => JSON.stringify(row)).join("\n");
  const primaryFixture = serialize([
    [
      "zammad-scheduler",
      health("unhealthy", "Zammad scheduler process not found\n"),
    ],
    ["portal", health("starting", "private probe output")],
    ["minio", { Status: "starting", Log: [] }],
    ["redis", health("healthy", "OK")],
  ]);
  const expectedPrimary = [
    {
      service: "zammad-scheduler",
      health: "unhealthy",
      lastProbe: { exit: 1, output: "Zammad scheduler process not found" },
    },
    {
      service: "portal",
      health: "starting",
      lastProbe: { exit: 1, output: "[redacted]" },
    },
    { service: "minio", health: "starting", lastProbe: null },
  ];
  const runCleanup = (fixtures) => {
    execFileSync("bash", ["scripts/release/installer-nightly.sh", "cleanup"], {
      env: {
        ...process.env,
        PATH: `${temp}:${process.env.PATH}`,
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "github-hosted",
        RUNNER_TEMP: temp,
        ...fixtures,
      },
      timeout: 5_000,
    });
    assert.equal(readFileSync(join(work, "health.stderr"), "utf8"), "");
    return readFileSync(join(work, "diagnostics", "health.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };

  assert.deepEqual(
    runCleanup({
      PRIMARY_HEALTH_FIXTURE: primaryFixture,
      HELD_HEALTH_FIXTURE: "",
    }),
    expectedPrimary,
  );

  const heldFixture = serialize([
    ["control-api", health("unhealthy", "private held probe output")],
    ["postgres", health("healthy", "OK")],
  ]);
  assert.deepEqual(
    runCleanup({
      PRIMARY_HEALTH_FIXTURE: primaryFixture,
      HELD_HEALTH_FIXTURE: heldFixture,
    }),
    [
      ...expectedPrimary,
      {
        service: "control-api",
        health: "unhealthy",
        lastProbe: { exit: 1, output: "[redacted]" },
      },
    ],
  );
});

test("shared Compose files require no DEV-only setting", () => {
  const files = ["compose.yaml", "compose.full.yaml"];
  for (const file of files)
    assert.deepEqual(
      readFileSync(file, "utf8").match(/\$\{WASALX_DEV_[A-Z0-9_]*:\?/gu) ?? [],
      [],
      file,
    );

  // Keep the fixture independent of the variables requested by Compose.
  const example = parseEnv(readFileSync(".env.example", "utf8"));
  const env = {
    ...Object.fromEntries(
      Object.entries(example).filter(
        ([name]) => !name.startsWith("WASALX_DEV_"),
      ),
    ),
    WASALX_FULL_GRAFANA_ADMIN_PASSWORD: "synthetic",
    WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY: "synthetic",
    WASALX_FULL_INVITATION_PRIVATE_KEY_PEM_JSON: JSON.stringify("synthetic"),
    WASALX_FULL_ISOLATION_OWNER_PASSWORD: "synthetic",
    WASALX_FULL_KEYCLOAK_ADMIN_PASSWORD: "synthetic",
    WASALX_FULL_KEYCLOAK_DB_PASSWORD: "synthetic",
    WASALX_FULL_META_APP_SECRET: "synthetic",
    WASALX_FULL_MINIO_ROOT_PASSWORD: "synthetic",
    WASALX_FULL_MINIO_ROOT_USER: "synthetic",
    WASALX_FULL_PLATFORM_OPERATOR_PASSWORD: "synthetic",
    WASALX_FULL_PLATFORM_PORTAL_SESSION_SECRET: "synthetic",
    WASALX_FULL_PORTAL_SESSION_SECRET: "synthetic",
    WASALX_FULL_QUALIFICATION_OWNER_PASSWORD: "synthetic",
    WASALX_FULL_WAHA_API_KEY: "synthetic",
    WASALX_FULL_WAHA_DASHBOARD_PASSWORD: "synthetic",
    WASALX_FULL_WAHA_SWAGGER_PASSWORD: "synthetic",
    WASALX_FULL_ZAMMAD_AGENT_PASSWORD: "synthetic",
    WASALX_FULL_ZAMMAD_BOOTSTRAP_ADMIN_PASSWORD: "synthetic",
    WASALX_FULL_ZAMMAD_DB_PASSWORD: "synthetic",
    WASALX_INVITATION_TOKEN_PUBLIC_KEY: "synthetic",
    COMPOSE_DISABLE_ENV_FILE: "1",
    DOCKER_HOST: "tcp://127.0.0.1:0",
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  };
  const args = [
    "--project-name",
    "wasalx-shared-test",
    ...files.flatMap((file) => ["--file", file]),
    ...profiles.flatMap((profile) => ["--profile", profile]),
  ];
  const config = ["config", "--format", "json"];
  const options = { env, stdio: "pipe" };
  const { services } = JSON.parse(compose([...args, ...config], options));
  assert.ok(services.portal);
  assert.ok(services.keycloak);
  assert.equal(
    services["public-webhook-preflight"].environment.PUBLIC_WEBHOOK_BASE_URL,
    env.PUBLIC_WEBHOOK_BASE_URL,
  );

  assert.throws(
    () =>
      compose([...args, "--file", "-", ...config], {
        ...options,
        input: JSON.stringify({
          services: {
            portal: {
              environment: {
                UNPROVIDED_SHARED_SETTING:
                  "${UNPROVIDED_SHARED_SETTING:?Set the synthetic test setting}",
              },
            },
          },
        }),
      }),
    {
      status: 1,
      stderr: /required variable UNPROVIDED_SHARED_SETTING is missing a value/u,
    },
  );
});

const unknownWebhookRoute = {
  statusCode: 404,
  message: "Webhook route was not found",
  error: "Not Found",
};

function runProbe(args, preload, env = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(preload),
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, ...env }, timeout: 3000 },
  );
  assert.ifError(result.error);
  return result;
}

test("the webhook preflight distinguishes the API response from proxy 404s", async (t) => {
  const [, ...args] = model().services["public-webhook-preflight"].command;
  for (const [name, status, body, contentType, exitCode, errorClass] of [
    ["generic 404 text", 404, "synthetic response sentinel", "text/plain", 1],
    [
      "generic 404 JSON",
      404,
      JSON.stringify({ ...unknownWebhookRoute, message: "Not Found" }),
      "application/json",
      1,
    ],
    [
      "application unknown route",
      404,
      JSON.stringify(unknownWebhookRoute),
      "application/json",
      0,
    ],
    ["edge unavailable", 530, "synthetic response sentinel", "text/plain", 1],
    ["redirect refused", 302, null, "text/plain", 1, "redirect"],
  ]) {
    await t.test(name, () => {
      const preload = `
        globalThis.setTimeout = queueMicrotask;
        globalThis.fetch = async (url, { method, body, redirect }) => {
          if (url.href !== "https://webhook.example.test/webhooks/waha/" + "0".repeat(48) ||
              method !== "POST" || body !== "{}" || !["error", "manual"].includes(redirect)) {
            throw new Error("Unexpected synthetic WAHA request");
          }
          if (${status} === 302 && redirect === "error") throw new TypeError("unexpected redirect");
          return new Response(${JSON.stringify(body)}, { status: ${status}, headers: {
            "content-type": ${JSON.stringify(contentType)},
            location: "https://redirect.example.test/sentinel",
          } });
        };
      `;
      const result = runProbe(args, preload, {
        PUBLIC_WEBHOOK_BASE_URL: "https://webhook.example.test",
      });
      assert.equal(result.status, exitCode, result.stderr);
      const output = result.stdout + result.stderr;
      const attempts = output.trim().split("\n");
      assert.equal(attempts.length, exitCode === 0 ? 1 : 6, output);
      for (const [index, line] of attempts.entries()) {
        assert.deepEqual(JSON.parse(line), {
          attempt: index + 1,
          status,
          bodyMatched: exitCode === 0,
          ...(errorClass && { errorClass }),
        });
      }
      assert.doesNotMatch(output, /example\.test|sentinel/u);
    });
  }
});

test("the webhook preflight reports redacted transport failures", () => {
  const [, ...args] = model().services["public-webhook-preflight"].command;
  const preload = `
    globalThis.setTimeout = queueMicrotask;
    const codes = ["ENOTFOUND", "CERT_HAS_EXPIRED", "ECONNREFUSED",
      "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "PRIVATE_SENTINEL"];
    globalThis.fetch = async () => {
      throw new TypeError("https://webhook.example.test/private-sentinel", {
        cause: Object.assign(new Error("private-sentinel"), { code: codes.shift() }),
      });
    };
  `;
  const result = runProbe(args, preload, {
    PUBLIC_WEBHOOK_BASE_URL: "https://webhook.example.test",
  });
  assert.equal(result.status, 1);
  assert.deepEqual(
    result.stderr
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    ["dns", "tls", "connect", "timeout", "connect", "transport"].map(
      (errorClass, index) => ({ attempt: index + 1, errorClass }),
    ),
  );
  assert.equal(result.stdout, "");
});

test("the invitation mailer health check names failed readiness stages and fixed SMTP classes", async (t) => {
  const [mode, node, ...args] =
    model().services["invitation-mailer"].healthcheck.test;
  assert.equal(mode, "CMD");
  assert.equal(node, "node");
  const localArgs = args.map((arg) =>
    arg === "/app/healthcheck.mjs"
      ? "services/invitation-mailer/healthcheck.mjs"
      : arg,
  );
  for (const [name, fixture, exitCode, diagnostic] of [
    ["ready", "new Response('{}')", 0, ""],
    [
      "multiple failed stages",
      `Response.json({ database: true, secretSidecar: false, deliverySecrets: true,
        providerConnection: false, polling: false, private: "private-sentinel" }, { status: 503 })`,
      1,
      "Invitation mailer readiness HTTP 503, failed stages: secretSidecar, providerConnection, polling",
    ],
    [
      "SMTP authentication refused",
      `Response.json({ database: true, secretSidecar: true, deliverySecrets: true,
        providerConnection: false, providerConnectionError: "auth_refused", polling: true,
        message: "private-sentinel" }, { status: 503 })`,
      1,
      "Invitation mailer readiness HTTP 503, failed stages: providerConnection, provider error: auth_refused",
    ],
    [
      "SMTP CA unavailable",
      `Response.json({ providerConnection: false, providerConnectionError: "tls_ca_unavailable",
        message: "private-sentinel" }, { status: 503 })`,
      1,
      "Invitation mailer readiness HTTP 503, failed stages: providerConnection, provider error: tls_ca_unavailable",
    ],
    [
      "untrusted SMTP diagnostic",
      `Response.json({ providerConnection: false, providerConnectionError: "private-sentinel" }, { status: 503 })`,
      1,
      "Invitation mailer readiness HTTP 503, failed stages: providerConnection",
    ],
    [
      "malformed readiness response",
      `new Response("private-sentinel", { status: 503 })`,
      1,
      "Invitation mailer readiness HTTP 503, failed stages: unknown",
    ],
    [
      "unreachable endpoint",
      `Promise.reject(new Error("private-sentinel"))`,
      1,
      "Invitation mailer readiness request failed",
    ],
  ]) {
    await t.test(name, () => {
      const preload = `
        globalThis.fetch = async (url) => {
          if (String(url) !== "http://127.0.0.1:8085/readyz") throw new Error("wrong probe URL");
          return ${fixture};
        };
      `;
      const result = runProbe(localArgs, preload, { PORT: "8085" });
      assert.equal(result.status, exitCode);
      assert.equal(result.stderr.trim(), diagnostic);
      assert.equal(result.stdout, "");
    });
  }
});

test("Compose 2.40.3 waits for tunnel health before webhook preflight and verifies the admitted mount and images", budget(import.meta.url, "Compose 2.40.3 waits for tunnel health before webhook preflight and verifies the admitted mount and images"), () => {
  assert.equal(
    compose(["version", "--short"]).trim().replace(/^v/u, ""),
    "2.40.3",
  );
  const { model } = admitted();
  const seed = model.services["dev-assets"];
  const currentKey = seed.command[1];
  const previousKey = "a".repeat(64);
  const stale = "b".repeat(64);
  const makeSets = `
for (const name of ${JSON.stringify([previousKey, stale])}) {
  const directory = "/seed/" + name;
  fs.mkdirSync(directory);
  fs.writeFileSync(directory + "/fixture", name);
}`;
  seed.command[0] += makeSets;
  const preflight = model.services["public-webhook-preflight"];
  const mount = model.services.postgres.volumes.find(
    (volume) => volume.source === "dev-assets",
  );
  const temp = mkdtempSync(join(tmpdir(), "wasalx-compose-fixture-"));
  const project = basename(temp).toLowerCase();
  const file = join(temp, "compose.json");
  const probe =
    "require('node:fs').accessSync(" + JSON.stringify(mount.target) + ")";
  const tunnel = `
    let checks = 0;
    require("node:http").createServer((request, response) => {
      const ready = checks >= 2;
      if (request.url === "/ready") {
        checks++;
        console.log(checks < 2 ? "health starting" : "health ready");
        response.writeHead(checks < 2 ? 503 : 200).end();
        return;
      }
      console.log(ready ? "webhook ready" : "webhook premature");
      if (ready && request.method === "POST" &&
          request.url === "/webhooks/waha/" + "0".repeat(48)) {
        response.writeHead(404, { "content-type": "application/json" })
          .end(${JSON.stringify(JSON.stringify(unknownWebhookRoute))});
      } else {
        response.writeHead(404).end("Not Found");
      }
    }).listen(8080);
  `;
  delete seed.cgroup_parent;
  const fixture = {
    volumes: { "dev-assets": {} },
    networks: { core: {}, default: { internal: true } },
    services: {
      "dev-assets": seed,
      "dev-tunnel": {
        image: seed.image,
        entrypoint: ["node", "-e"],
        command: [tunnel],
        healthcheck: {
          test: [
            "CMD",
            "node",
            "-e",
            "fetch('http://127.0.0.1:8080/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))",
          ],
          interval: "1s",
          retries: 3,
        },
      },
      "public-webhook-preflight": {
        image: seed.image,
        command: preflight.command,
        healthcheck: preflight.healthcheck,
        environment: { PUBLIC_WEBHOOK_BASE_URL: "http://dev-tunnel:8080" },
        depends_on: { "dev-tunnel": preflight.depends_on["dev-tunnel"] },
      },
      proof: {
        image: seed.image,
        entrypoint: ["node", "-e"],
        command: [
          "require('node:child_process').execFileSync('/bin/sh', ['-ec', " +
            JSON.stringify(seed.healthcheck.test[1]) +
            "]); " +
            probe +
            "; setInterval(()=>{}, 1000);",
        ],
        healthcheck: { test: ["CMD", "node", "-e", probe], interval: "1s" },
        volumes: [mount],
        depends_on: {
          "dev-assets": { condition: "service_completed_successfully" },
          "public-webhook-preflight":
            model.services["waha-gows"].depends_on["public-webhook-preflight"],
        },
      },
    },
  };
  writeFileSync(file, JSON.stringify(fixture));
  const args = ["-p", project, "-f", file];
  try {
    compose([...args, "up", "-d", "--wait", "--wait-timeout", "15"]);
    const output = compose([...args, "ps", "--all"]);
    console.log(output);
    assert.equal(verifyStack({ model: fixture, output }), true);
    const logs = compose([...args, "logs", "--no-color", "dev-tunnel"]);
    assert.match(
      logs,
      /health starting[\s\S]*health ready[\s\S]*webhook ready/u,
    );
    assert.doesNotMatch(logs, /webhook premature/u);

    const pruneFile = join(temp, "prune.json");
    const job = assetPruneModel({
      model: {
        ...fixture,
        name: "wasalx-dev",
        volumes: { "dev-assets": { name: "wasalx-dev_dev-assets" } },
      },
      currentKey,
      previousKey,
    });
    job.volumes["dev-assets"].name = project + "_dev-assets";
    writeFileSync(pruneFile, JSON.stringify(job));
    const pruneArgs = ["-p", project, "-f", pruneFile, "run"];
    pruneArgs.push("--rm", "--no-deps", "-T", "dev-assets");
    assert.deepEqual(JSON.parse(compose(pruneArgs)), {
      removed: 1,
      deferred: false,
    });
    assert.deepEqual(JSON.parse(compose(pruneArgs)), {
      removed: 0,
      deferred: false,
    });
    assert.equal(
      verifyStack({
        model: fixture,
        output: compose([...args, "ps", "--all"]),
      }),
      true,
    );
  } finally {
    try {
      compose([...args, "down", "-v"]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
});

test("DEV asset pruning bounds each pass and requires real directories for retained keys", (t) => {
  const { model } = admitted();
  model.name = "wasalx-dev";
  model.volumes["dev-assets"].name = "wasalx-dev_dev-assets";
  const currentKey = model.services["dev-assets"].command[1];
  const previousKey = "a".repeat(64);
  const job = assetPruneModel({ model, currentKey, previousKey });
  const root = mkdtempSync(join(tmpdir(), "wasalx-asset-prune-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { command } = job.services["dev-assets"];
  const run = () =>
    spawnSync(process.execPath, ["-e", ...command], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
  mkdirSync(join(root, currentKey));
  for (let index = 0; index < 65; index++)
    mkdirSync(join(root, index.toString(16).padStart(64, "0")));

  for (const missing of [true, false]) {
    if (!missing) symlinkSync(currentKey, join(root, previousKey));
    const unverified = run();
    assert.equal(unverified.status, 1);
    assert.equal(
      unverified.stderr.trim(),
      "DEV_ASSET_PRUNE_RETAINED_SET_UNVERIFIED",
    );
  }
  rmSync(join(root, previousKey));
  mkdirSync(join(root, previousKey));
  for (const [removed, deferred] of [
    [64, true],
    [1, false],
  ]) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { removed, deferred });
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

test("DEV health rejects discovery from the wrong issuer before checking login", async () => {
  await assert.rejects(
    verifySignIn(access, async () =>
      Response.json({ issuer: "https://other.example.test/realms/wasalx" }),
    ),
    /issuer does not match/u,
  );
});

const transaction = {
  state: "a".repeat(43),
  nonce: "b".repeat(43),
  code_challenge: "c".repeat(43),
};
const cookieValue = "synthetic-transaction-cookie";
const loginRoutes = [
  ["/auth/login", "OIDC", "wasalx-portal", "__Host-wasalx_oidc_"],
  [
    "/platform/auth/login",
    "PLATFORM_OPERATOR_OIDC",
    "wasalx-platform-portal",
    "__Host-wasalx_platform_oidc_",
  ],
].map(([loginPath, setting, clientId, cookiePrefix]) => {
  const target = new URL(
    access[`WASALX_DEV_REVIEW_${setting}_AUTHORIZATION_ENDPOINT`],
  );
  target.search = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: access[`WASALX_DEV_REVIEW_${setting}_REDIRECT_URI`],
    code_challenge_method: "S256",
    ...transaction,
  }).toString();
  return { loginPath, target, cookiePrefix };
});

function signInProbe(rejectLogin) {
  const authorizationRequests = [];
  const responses = [];
  async function request(url, options) {
    if (url.pathname.endsWith("openid-configuration")) {
      return Response.json({ issuer: access.WASALX_DEV_REVIEW_OIDC_ISSUER });
    }
    const login = loginRoutes.find(
      ({ loginPath }) => loginPath === url.pathname,
    );
    if (login) {
      const response = new Response("synthetic redirect", {
        status: 307,
        headers: {
          location: login.target.href,
          "set-cookie": `${login.cookiePrefix}${transaction.state}=${cookieValue}; Secure; HttpOnly; Path=/; SameSite=Lax`,
        },
      });
      responses.push(response);
      return response;
    }
    const authorization = loginRoutes.find(
      ({ target }) => target.href === url.href,
    );
    assert.ok(
      authorization,
      "probe must follow the original authorization URL",
    );
    authorizationRequests.push(authorization.loginPath);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    assert.equal(options.headers, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    const response =
      authorization.loginPath === rejectLogin
        ? new Response("Invalid parameter: redirect_uri", { status: 400 })
        : new Response("synthetic Keycloak login page", { status: 200 });
    responses.push(response);
    return response;
  }
  return { request, authorizationRequests, responses };
}

test("DEV health requires Keycloak to accept both login redirects", async () => {
  const probe = signInProbe();
  const evidence = await verifySignIn(access, probe.request);
  assert.deepEqual(probe.authorizationRequests.sort(), [
    "/auth/login",
    "/platform/auth/login",
  ]);
  assert.ok(probe.responses.every((response) => response.bodyUsed));
  assert.deepEqual(evidence, {
    portalOrigin: access.WASALX_DEV_REVIEW_PORTAL_PUBLIC_ORIGIN,
    identityOrigin: access.WASALX_DEV_REVIEW_IDENTITY_ORIGIN,
    status: 307,
    authorizationPath: loginRoutes[0].target.pathname,
    callbackPath: "/auth/callback",
    clientId: "wasalx-portal",
    pkce: "S256",
    secureTransactionCookie: true,
    authenticatedSignInVerified: false,
  });
});

test("DEV health fails when Keycloak rejects either redirect URI", async (t) => {
  for (const { loginPath } of loginRoutes) {
    await t.test(loginPath, async () => {
      const probe = signInProbe(loginPath);
      await assert.rejects(verifySignIn(access, probe.request), (error) => {
        assert.match(error.message, /Keycloak did not return HTTP 200/u);
        assert.ok(error.message.includes(loginPath));
        assert.equal(error.actual, 400);
        for (const value of [
          ...Object.values(transaction),
          cookieValue,
          "redirect_uri",
        ]) {
          assert.ok(
            !error.message.includes(value),
            "probe error disclosed transaction data",
          );
        }
        return true;
      });
      assert.deepEqual(probe.authorizationRequests.sort(), [
        "/auth/login",
        "/platform/auth/login",
      ]);
      assert.ok(probe.responses.every((response) => response.bodyUsed));
    });
  }
});
