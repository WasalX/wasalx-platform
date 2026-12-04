import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { admitted } from "./test-compose-model.mjs";

const mailerFailure =
  "invitation-mailer readiness (providerConnection): " +
  [
    "WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL",
    "WASALX_FULL_INVITATION_EMAIL_FROM",
    "WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY",
    "WASALX_DEV_SMTP_CA_PEM",
    "WASALX_DEV_SMTP_CERT_PEM",
    "WASALX_DEV_SMTP_KEY_PEM",
    "WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST",
  ].join(", ");
const webhookFailure = "public-webhook-preflight: PUBLIC_WEBHOOK_BASE_URL";
const smtpServices = ["dev-assets", "invitation-smtp-trust", "alpha-smtp"];
const smtpNetwork = "invitation-smtp";

function smtpMaterial(cwd) {
  const openssl = (...args) => {
    const result = spawnSync("openssl", args, { cwd, timeout: 10_000 });
    assert.ok(
      result.status === 0,
      mailerFailure + " (TLS fixture setup failed)",
    );
  };
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=WasalX preflight CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  openssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=alpha-smtp",
    "-keyout",
    "server.key",
    "-out",
    "server.csr",
  );
  writeFileSync(
    join(cwd, "server.ext"),
    "subjectAltName=DNS:alpha-smtp\nextendedKeyUsage=serverAuth\n",
  );
  openssl(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    "server.ext",
    "-out",
    "server.pem",
  );
  const pem = (file) => readFileSync(join(cwd, file), "utf8");
  return {
    WASALX_DEV_SMTP_CA_PEM: pem("ca.pem"),
    WASALX_DEV_SMTP_CERT_PEM: pem("server.pem"),
    WASALX_DEV_SMTP_KEY_PEM: pem("server.key"),
  };
}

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
      response.writeHead(403, { "content-type": "application/json" })
        .end(JSON.stringify({ statusCode: 404, message: "Webhook route was not found", error: "Not Found" }));
    });
  }).listen(8080);
  createServer((_, response) => response.writeHead(403).end()).listen(8081);
`;

test("DEV startup preflights use isolated SMTP and webhook stand-ins", async (t) => {
  const { model } = admitted();
  const { services } = model;
  assert.ok(
    smtpServices.every((name) => services[name]),
    mailerFailure + " (DEV SMTP services missing)",
  );
  const image = services["dev-assets"].image;
  const mailer = services["invitation-mailer"];
  const webhook = services["public-webhook-preflight"];
  assert.ok(webhook?.environment?.PUBLIC_WEBHOOK_BASE_URL, webhookFailure);
  assert.ok(
    model.networks[smtpNetwork]?.internal === true &&
      Object.hasOwn(mailer.networks, smtpNetwork) &&
      mailer.environment.NODE_EXTRA_CA_CERTS &&
      mailer.environment.INVITATION_EMAIL_PROVIDER_URL?.includes(
        "WASALX_FULL_INVITATION_EMAIL_PROVIDER_URL",
      ),
    mailerFailure + " (DEV SMTP settings or isolation missing)",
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
          ...Object.fromEntries(
            [
              "PORT",
              "NODE_EXTRA_CA_CERTS",
              "INVITATION_EMAIL_PROVIDER_URL",
              "INVITATION_EMAIL_FROM",
              "INVITATION_EMAIL_PROVIDER_SECRET_REFERENCE",
              "INVITATION_EMAIL_TEMPLATE_ID",
              "INVITATION_TOKEN_PRIVATE_KEY_REFERENCES_JSON",
              "WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST",
            ].map((name) => [name, mailer.environment[name]]),
          ),
          INVITATION_MAILER_DATABASE_URL: "postgresql://fixture/fixture",
          SECRET_SIDECAR_URL: "http://fixture.invalid",
          SECRET_SIDECAR_TOKEN: "synthetic-sidecar-token",
          PORTAL_PUBLIC_ORIGIN: "http://fixture.invalid",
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
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const file = join(tmp, "compose.json");
  writeFileSync(file, JSON.stringify(fixture));
  const binary = process.env.WASALX_TEST_COMPOSE;
  const sender = "sender@fixture.home.arpa";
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
    ...smtpMaterial(tmp),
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

  try {
    await t.test(
      "invitation mailer /readyz verifies trusted STARTTLS and AUTH",
      () => {
        assert.ok(
          compose([
            "up",
            "-d",
            "--wait",
            "--wait-timeout",
            "30",
            "invitation-mailer",
          ]).status === 0,
          mailerFailure,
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
          mailerFailure,
        );
        assert.ok(
          compose([
            "up",
            "-d",
            "--wait",
            "--wait-timeout",
            "20",
            "invitation-mailer-denied",
          ]).status === 0,
          "invitation-mailer readiness (providerConnection): WASALX_FULL_INVITATION_EMAIL_PROVIDER_API_KEY (expected AUTH refusal)",
        );
      },
    );

    await t.test(
      "public webhook preflight requires the JSON 404 and refuses HTTP 403",
      () => {
        assert.ok(
          compose([
            "up",
            "-d",
            "--wait",
            "--wait-timeout",
            "15",
            "webhook-route",
          ]).status === 0,
          webhookFailure + " (stand-in failed to start)",
        );
        const run = (overrides) =>
          compose(
            ["run", "--rm", "-T", "--no-deps", "public-webhook-preflight"],
            overrides,
          );
        const allowed = run();
        const forbidden = run({
          PUBLIC_WEBHOOK_BASE_URL: "http://webhook-route:8081",
        });
        const allowedMatched = /"status":404,"bodyMatched":true/u.test(
          allowed.stdout,
        );
        const allowedBlocked = /"status":403,"bodyMatched":false/u.test(
          allowed.stderr,
        );
        assert.ok(
          allowed.status === 0 && allowedMatched,
          webhookFailure +
            (allowedBlocked ? " (received HTTP 403)" : " (expected JSON 404)"),
        );
        assert.ok(
          forbidden.status === 1 &&
            /"status":403,"bodyMatched":false/u.test(forbidden.stderr),
          webhookFailure + " (expected HTTP 403 refusal)",
        );
      },
    );
  } finally {
    assert.ok(
      compose(["down", "--volumes", "--remove-orphans"]).status === 0,
      "Could not clean up the isolated DEV preflight stack",
    );
  }
});
