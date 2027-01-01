import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { prepareSmtpTestTls } from "../contracts/prepare-smtp-test-tls.mjs";
import {
  admitted,
  compose as runCompose,
  environmentMap,
  model as fullModel,
} from "./test-compose-model.mjs";

const mailerFailure = (setting, cause) =>
  "invitation-mailer readiness (providerConnection): " +
  setting +
  " (" +
  cause +
  ")";
const providerUrl = "WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL";
const smtpCa = "WASALX_DEV_SMTP_CA_PEM";
const smtpPassword = "WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY";
const webhookFailure = "public-webhook-preflight: PUBLIC_WEBHOOK_BASE_URL";
const smtpServices = ["dev-assets", "invitation-smtp-trust", "alpha-smtp"];
const smtpNetwork = "invitation-smtp";

// Run the mailer HTTP server and SMTP client with an empty queue and synthetic secrets.
const mailerDependencies = `
  import { registerHooks } from "node:module";
  const data = (source) => "data:text/javascript," + encodeURIComponent(source);
  const fixture = {
    "./repository.js": data(\`
      export class PostgresInvitationMailerStore {
        async ready() { return true; }
        async claim() { return []; }
        async close() {}
      }\`),
    "./secrets.js": data(\`
      import { generateKeyPairSync } from "node:crypto";
      const { privateKey } = generateKeyPairSync("ed25519");
      const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
      export class MailerSecretError extends Error {}
      export class SidecarMailerSecretResolver {
        async ready() { return true; }
        async resolve() { return { apiKey: process.env.FIXTURE_SMTP_CREDENTIAL, privateKeyPem }; }
      }\`),
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith("file:///workspace/services/invitation-mailer/dist/") &&
          Object.hasOwn(fixture, specifier)) {
        return { url: fixture[specifier], shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  });
`;

const webhookStandIn = `
  const { createServer } = require("node:http");
  createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/webhooks/waha/" + "0".repeat(48) ||
        request.headers["content-type"] !== "application/json") {
      response.writeHead(400).end();
      return;
    }
    request.setEncoding("utf8");
    let payload = "";
    request.on("data", (chunk) => { payload += chunk; });
    request.on("end", () => {
      if (payload !== "{}") return response.writeHead(400).end();
      response.writeHead(404, { "content-type": "application/json" })
        .end(JSON.stringify({ statusCode: 404, message: "Webhook route was not found", error: "Not Found" }));
    });
  }).listen(8080);
  createServer((_, response) => response.writeHead(403).end()).listen(8081);
`;

test("DEV startup preflights use isolated SMTP and webhook stand-ins", async (t) => {
  const { model } = JSON.parse(JSON.stringify(admitted()));
  const { services } = model;
  for (const name of smtpServices) {
    assert.ok(
      services[name],
      mailerFailure(
        name === "alpha-smtp" ? providerUrl : smtpCa,
        "DEV SMTP services missing: " + name,
      ),
    );
  }
  const image = services["dev-assets"].image;
  const mailer = services["invitation-mailer"];
  const webhook = services["public-webhook-preflight"];
  const {
    INVITATION_EMAIL_PROVIDER_CA_FILE,
    INVITATION_EMAIL_PROVIDER_URL,
    INVITATION_EMAIL_FROM,
    INVITATION_EMAIL_TEMPLATE_ID,
    WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST,
  } = environmentMap(mailer.environment);
  assert.ok(
    environmentMap(webhook?.environment)?.PUBLIC_WEBHOOK_BASE_URL,
    webhookFailure + " (setting missing from the DEV model)",
  );
  assert.ok(
    model.networks[smtpNetwork]?.internal === true,
    mailerFailure(providerUrl, "SMTP network is not internal"),
  );
  assert.ok(
    Object.hasOwn(mailer?.networks ?? {}, smtpNetwork),
    mailerFailure(providerUrl, "mailer is not on the SMTP network"),
  );
  assert.ok(
    INVITATION_EMAIL_PROVIDER_CA_FILE,
    mailerFailure(smtpCa, "CA trust missing"),
  );
  assert.ok(
    INVITATION_EMAIL_PROVIDER_URL?.includes(providerUrl),
    mailerFailure(providerUrl, "setting missing from the DEV model"),
  );

  const repository = resolve(".");
  const fixture = {
    volumes: {
      "dev-assets": model.volumes["dev-assets"],
      "invitation-smtp-trust": model.volumes["invitation-smtp-trust"],
    },
    networks: {
      core: { internal: true },
      [smtpNetwork]: model.networks[smtpNetwork],
      webhook: { internal: true },
    },
    services: {
      ...Object.fromEntries(smtpServices.map((name) => [name, services[name]])),
      "invitation-mailer": {
        ...mailer,
        image,
        networks: { [smtpNetwork]: mailer.networks[smtpNetwork] },
        depends_on: Object.fromEntries(
          Object.entries(mailer.depends_on).filter(([name]) =>
            smtpServices.includes(name),
          ),
        ),
        entrypoint: [
          "node",
          "--import",
          "data:text/javascript," + encodeURIComponent(mailerDependencies),
        ],
        command: ["/workspace/services/invitation-mailer/dist/main.js"],
        environment: {
          INVITATION_EMAIL_PROVIDER_CA_FILE,
          INVITATION_EMAIL_PROVIDER_URL,
          INVITATION_EMAIL_FROM,
          INVITATION_EMAIL_TEMPLATE_ID,
          WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST,
          // The sidecar and HTTP listener use fixture-owned settings.
          PORT: "8085",
          INVITATION_MAILER_DATABASE_URL: "postgresql://fixture/fixture",
          SECRET_SIDECAR_URL: "http://example.internal",
          SECRET_SIDECAR_TOKEN: "synthetic-sidecar-token",
          INVITATION_EMAIL_PROVIDER_SECRET_REFERENCE:
            "secret://fixture/invitation-email-provider",
          INVITATION_TOKEN_PRIVATE_KEY_REFERENCES_JSON: JSON.stringify({
            "fixture-v1": "secret://fixture/invitation-token-private-key",
          }),
          PORTAL_PUBLIC_ORIGIN: "http://example.internal",
          FIXTURE_SMTP_CREDENTIAL:
            "${WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY:?}",
        },
        volumes: [
          ...mailer.volumes,
          {
            type: "bind",
            source: repository,
            target: "/workspace",
            read_only: true,
          },
          {
            type: "bind",
            source: join(
              repository,
              "services/invitation-mailer/healthcheck.mjs",
            ),
            target: "/app/healthcheck.mjs",
            read_only: true,
          },
        ],
        healthcheck: { ...mailer.healthcheck, interval: "1s", timeout: "4s" },
      },
      "public-webhook-preflight": {
        image: webhook.image,
        command: webhook.command,
        environment: webhook.environment,
        networks: { webhook: null },
      },
      "webhook-route": {
        image,
        entrypoint: ["node", "-e"],
        command: [webhookStandIn],
        networks: { webhook: null },
        healthcheck: {
          test: [
            "CMD",
            "node",
            "-e",
            "fetch('http://127.0.0.1:8081').then(r=>{if(r.status!==403)process.exitCode=1}).catch(()=>process.exitCode=1)",
          ],
          interval: "1s",
        },
      },
    },
  };
  // Use the pinned Node image already needed by the asset seed to run the DEV sink.
  fixture.services["alpha-smtp"] = { ...fixture.services["alpha-smtp"], image };
  const readinessProbe = (expected) =>
    "fetch('http://127.0.0.1:' + process.env.PORT + '/readyz').then(async (r) => {" +
    "const ready = await r.json();" +
    "if (r.status !== " +
    (expected ? 200 : 503) +
    " || ready.providerConnection !== " +
    expected +
    " || !ready.database || !ready.secretSidecar || !ready.deliverySecrets || !ready.polling) process.exitCode = 1; })";
  const healthyMailer = fixture.services["invitation-mailer"];
  fixture.services["invitation-mailer-denied"] = {
    ...healthyMailer,
    environment: {
      ...healthyMailer.environment,
      FIXTURE_SMTP_CREDENTIAL: "synthetic-incorrect-smtp-password",
    },
    healthcheck: {
      ...healthyMailer.healthcheck,
      test: ["CMD", "node", "-e", readinessProbe(false)],
    },
  };
  for (const service of Object.values(fixture.services))
    delete service.cgroup_parent;

  const tmp = mkdtempSync(join(tmpdir(), "wasalx-startup-preflight-"));
  const file = join(tmp, "compose.json");
  const binary = process.env.WASALX_TEST_COMPOSE;
  const sender = "sender@release.home.arpa";
  const env = {
    ...process.env,
    COMPOSE_PROFILES: "",
    WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL: "smtp://alpha-smtp:587",
    WASALX_FULL_INVITATION_EMAIL_FROM: sender,
    WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY:
      "synthetic-startup-smtp-password",
    WASALX_FULL_INVITATION_EMAIL_TEMPLATE_ID: "startup-fixture",
    WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST: JSON.stringify([sender]),
    PUBLIC_WEBHOOK_BASE_URL: "http://webhook-route:8080",
  };
  const compose = (args, overrides = {}) =>
    spawnSync(
      binary ?? "docker",
      [
        ...(binary ? [] : ["compose"]),
        "-p",
        "wasalx-startup-" + process.pid,
        "-f",
        file,
        ...args,
      ],
      { encoding: "utf8", env: { ...env, ...overrides }, timeout: 90_000 },
    );

  const up = (service, waitSeconds, message) => {
    const result = compose([
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      waitSeconds,
      service,
    ]);
    if (result.status === 0) return;

    const snapshot = compose(["ps", "--all", "--format", "json"]);
    let rows = [];
    try {
      const output = snapshot.stdout?.trim() ?? "";
      rows = output.startsWith("[")
        ? JSON.parse(output)
        : output
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => JSON.parse(line));
    } catch {
      // Retain the original startup assertion if Compose cannot report state.
    }
    const states = rows
      .filter((row) => Object.hasOwn(fixture.services, row.Service))
      .map(({ Service, State, Health, ExitCode }) => ({
        service: Service,
        state:
          /^(created|running|restarting|removing|paused|exited|dead)$/u.test(
            State,
          )
            ? State
            : "unknown",
        health: /^(starting|healthy|unhealthy)$/u.test(Health)
          ? Health
          : "none",
        exitCode: Number.isInteger(ExitCode) ? ExitCode : null,
      }));

    // Print fixed diagnostic tokens only. Compose output and container logs can include settings.
    const knownReasons = [
      "DEV_SMTP_CA_INVALID",
      "DEV_SMTP_CONFIGURATION_INVALID",
      "DEV_SMTP_LISTEN_FAILED",
      "INVITATION_TOKEN_PRIVATE_KEY_REFERENCES_JSON",
      "INVITATION_EMAIL_PROVIDER_SECRET_REFERENCE",
      "ERR_MODULE_NOT_FOUND",
      "ERR_INVALID_URL",
      "does not provide an export named",
      "failed to mount",
      "no such file or directory",
      "permission denied",
    ];
    const logs = compose(["logs", "--no-color", "--tail", "20"]);
    const details = [result.stderr, logs.stdout, logs.stderr].join("\n");
    const reasons = knownReasons.filter((reason) => details.includes(reason));
    assert.fail(message + " " + JSON.stringify({ services: states, reasons }));
  };

  t.after(() => {
    const cleaned =
      !existsSync(file) ||
      compose(["down", "--volumes", "--remove-orphans"]).status === 0;
    rmSync(tmp, { recursive: true, force: true });
    assert.ok(cleaned, "Could not clean up the isolated DEV preflight stack");
  });
  try {
    await prepareSmtpTestTls(tmp, "alpha-smtp");
  } catch {
    assert.fail(mailerFailure(smtpCa, "TLS fixture setup failed"));
  }
  env.WASALX_DEV_SMTP_CA_PEM = readFileSync(join(tmp, "ca.crt"), "utf8");
  env.WASALX_DEV_SMTP_CERT_PEM = readFileSync(join(tmp, "server.crt"), "utf8");
  env.WASALX_DEV_SMTP_KEY_PEM = readFileSync(join(tmp, "server.key"), "utf8");
  writeFileSync(file, JSON.stringify(fixture));

  await t.test(
    "invitation mailer /readyz verifies trusted STARTTLS and AUTH",
    () => {
      up(
        "invitation-mailer",
        "30",
        mailerFailure(providerUrl, "mailer did not reach STARTTLS readiness"),
      );
      assert.ok(
        compose([
          "exec",
          "-T",
          "invitation-mailer",
          "node",
          "-e",
          readinessProbe(true),
        ]).status === 0,
        mailerFailure(
          providerUrl,
          "expected HTTP 200 and a ready SMTP connection",
        ),
      );
      up(
        "invitation-mailer-denied",
        "20",
        mailerFailure(smtpPassword, "expected AUTH refusal"),
      );
    },
  );

  await t.test(
    "public webhook preflight requires the JSON 404 and refuses HTTP 403",
    () => {
      up("webhook-route", "15", webhookFailure + " (stand-in failed to start)");
      const run = (overrides) =>
        compose(
          ["run", "--rm", "-T", "--no-deps", "public-webhook-preflight"],
          overrides,
        );
      const allowed = run();
      const allowedBlocked = /"status":403,"bodyMatched":false/u.test(
        allowed.stderr,
      );
      assert.ok(
        allowed.status === 0,
        webhookFailure +
          (allowedBlocked ? " (received HTTP 403)" : " (expected JSON 404)"),
      );
      assert.ok(
        /"status":404,"bodyMatched":true/u.test(allowed.stdout),
        webhookFailure + " (expected JSON 404 body)",
      );
      const forbidden = run({
        PUBLIC_WEBHOOK_BASE_URL: "http://webhook-route:8081",
      });
      assert.ok(
        forbidden.status === 1,
        webhookFailure + " (expected HTTP 403 refusal)",
      );
      assert.ok(
        /"status":403,"bodyMatched":false/u.test(forbidden.stderr),
        webhookFailure + " (expected HTTP 403 response)",
      );
    },
  );
});

test("pinned Alertmanager starts with the selected receiver and refuses invalid settings", (t) => {
  const { services, networks } = fullModel();
  const service = services.alertmanager;
  assert.equal(networks.observability.internal, true);
  delete service.ports;
  delete service.profiles;
  service.restart = "no";
  service.healthcheck.interval = "1s";
  const webhook = "http://sink:8080/alerts?team=ops&state=a%20b";
  const local = structuredClone(service);
  local.environment = Object.fromEntries(
    Object.entries(local.environment).map(([key, value]) => [
      key,
      value.replace("${ALERTMANAGER_", "${LOCAL_ALERTMANAGER_"),
    ]),
  );
  local.volumes.find((mount) => mount.target === "/alertmanager").source =
    "local-data";
  const input = JSON.stringify({
    services: { local, webhook: service },
    networks: { observability: { internal: true } },
    volumes: { "alertmanager-data": {}, "local-data": {} },
  });
  const run = (...args) =>
    runCompose(
      [
        "--env-file",
        "/dev/null",
        "-p",
        "wasalx-alerts-" + process.pid,
        "-f",
        "-",
        ...args,
      ],
      {
        input,
        env: {
          ...process.env,
          COMPOSE_PROFILES: "",
          LOCAL_ALERTMANAGER_DEFAULT_RECEIVER: "",
          LOCAL_ALERTMANAGER_WEBHOOK_URL: "",
          ALERTMANAGER_DEFAULT_RECEIVER: "platform-webhook",
          ALERTMANAGER_WEBHOOK_URL: webhook,
        },
      },
    );
  t.after(() => run("down", "--volumes"));

  run("up", "-d", "--wait", "--wait-timeout", "15");
  for (const [name, receiver] of [
    ["local", "local-operations"],
    ["webhook", "platform-webhook"],
  ]) {
    run(
      "exec",
      "-T",
      name,
      "amtool",
      "config",
      "routes",
      "test",
      "--alertmanager.url=http://127.0.0.1:9093",
      "--verify.receivers=" + receiver,
      "alertname=Startup",
    );
  }
  assert.equal(
    run("exec", "-T", "webhook", "cat", "/tmp/webhook-url"),
    webhook,
  );
  run(
    "exec",
    "-T",
    "local",
    "sh",
    "-ec",
    'test -z "$ALERTMANAGER_WEBHOOK_URL" && test ! -e /tmp/webhook-url',
  );

  for (const [receiver, url, reason] of [
    ["unknown", webhook, "ALERTMANAGER_DEFAULT_RECEIVER"],
    ["platform-webhook", "", "ALERTMANAGER_WEBHOOK_URL"],
    ["platform-webhook", "file:///etc/hosts", "ALERTMANAGER_WEBHOOK_URL"],
    ["platform-webhook", "https://user@sink", "ALERTMANAGER_WEBHOOK_URL"],
    [
      "platform-webhook",
      "https://sink/{{.Status}}",
      "ALERTMANAGER_WEBHOOK_URL",
    ],
    ["platform-webhook", "http://sink:65536/path", "ALERTMANAGER_WEBHOOK_URL"],
  ]) {
    assert.throws(
      () =>
        run(
          "exec",
          "-T",
          "-e",
          "ALERTMANAGER_DEFAULT_RECEIVER=" + receiver,
          "-e",
          "ALERTMANAGER_WEBHOOK_URL=" + url,
          "local",
          ...service.entrypoint,
          "--version",
        ),
      (error) =>
        error.status === 1 &&
        error.stderr.includes(reason) &&
        (!url || !error.stderr.includes(url)),
    );
  }
});
