import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import { createSmtpBoundary } from "../scripts/contracts/smtp-simulation-server.mjs";
import { identityCapturePaths, identityCaptureTitle } from "./e2e/identity-captures.mjs";
import { cleanupKeycloakIdentity } from "./support/hosted-keycloak-cleanup.mjs";
import { pollFor } from "./support/poll-for.mjs";

const execute = promisify(execFile);
const image = process.argv[2];
assert.match(image, /^wasalx\/ci-keycloak:[0-9]+-[0-9]+$/u);
const container = image.replace("wasalx/ci-keycloak:", "wasalx-ci-keycloak-");
const callbackOrigin = "http://127.0.0.1:4173";
const callbackUrl = new URL("/", callbackOrigin);
const realmName = "signin-review";
const identityOrigin = "http://127.0.0.1:4174";
const recoveryCases = new Map([
  ["recovery", "en"], ["recovery-en-390", "en"], ["recovery-ar-1440", "ar"], ["recovery-ar-390", "ar"],
  ["recovery-ar", "ar"],
]);
const otpCases = ["en", "ar"].flatMap(locale => [1440, 390].map(width => ["otp-" + locale + "-" + width, locale]));
const rejectedOtpCases = new Map([["mfa-expired-en", "en"], ["mfa-wrong-ar", "ar"]]);
const recoveryRecipient = fixture => "signin-" + fixture + "@example.test";
const realmPath = "infra/docker/full/keycloak/wasalx-realm.json";
let scratch;
let smtp;
const callbacks = new Map();
const callbackSessions = new Map();
let evidenceCheck;
const callback = createServer((request, response) => {
  const url = new URL(request.url, callbackOrigin);
  const params = url.searchParams;
  if (request.method !== "GET" || url.origin !== callbackUrl.origin || url.pathname !== callbackUrl.pathname || !params.has("code")) {
    response.writeHead(404).end();
    return;
  }
  const state = params.get("state") ?? "";
  callbacks.set(state, (callbacks.get(state) ?? 0) + 1);
  if (state && params.has("session_state")) callbackSessions.set(state, params.get("session_state"));
  response.writeHead(200, { "cache-control": "no-store" }).end();
});
const docker = async (...args) => (await execute("docker", args)).stdout.trim();

const originalCaseTitles = new Set([
  identityCaptureTitle("en"),
  identityCaptureTitle("ar"),
  "native sign-in remains usable without appearance JavaScript",
  "native password recovery delivers one reset link and signs in with the new password",
]);

function wasExecuted({ results: [first] }) {
  return first && !["skipped", "interrupted"].includes(first.status);
}

function passedOnce({ expectedStatus, results }) {
  return expectedStatus === "passed" && results.length === 1 && results[0].status === "passed";
}

function assertOriginalCases(cases) {
  const executed = cases.filter(({ test }) => wasExecuted(test)).length;
  const passed = cases.filter(({ test }) => passedOnce(test)).length;
  assert.equal(cases.length, 4);
  assert.equal(executed, 4);
  assert.equal(passed, 4);
}

async function verifyIdentityCaptures() {
  evidenceCheck = "identity capture path count";
  const paths = ["en", "ar"].flatMap(identityCapturePaths);
  assert.equal(paths.length, 32);
  evidenceCheck = "identity capture path uniqueness";
  assert.equal(new Set(paths).size, paths.length);
  for (const path of paths) {
    evidenceCheck = "identity capture file " + path;
    const capture = await stat(path);
    assert(capture.isFile() && capture.size > 0, `Missing identity capture: ${path}`);
  }
  const manifest = join(scratch, "identity-captures.txt");
  const output = join(scratch, "identity-captures-output");
  evidenceCheck = "identity capture manifest";
  await writeFile(manifest, paths.join("\n") + "\n", { flag: "wx" });
  evidenceCheck = "identity capture archive staging";
  const staged = await execute("python3", ["-I", "-B", "scripts/ci-browser-evidence.py", "stage", manifest, "--require"], {
    env: { ...process.env, CAPTURE_NAME: "keycloak-identity-captures", GITHUB_OUTPUT: output, RUNNER_TEMP: scratch },
  });
  evidenceCheck = "identity capture archive count";
  assert.match(staged.stdout, /Verified and staged 32 browser captures\./u);
  evidenceCheck = "identity capture archive output";
  assert.match(await readFile(output, "utf8"), /^archive=.*keycloak-identity-captures\.zip$/u);
  console.log(JSON.stringify({ captureArchive: "keycloak-identity-captures.zip", captures: paths.length }));
}

async function runCases(env, actors) {
  const execution = await execute(process.execPath, [
    "node_modules/@playwright/test/cli.js", "test", "--config", "playwright.identity.config.ts",
    "--reporter=json", "--output", join(scratch, "results"),
  ], { env, maxBuffer: 16 * 1024 * 1024 }).catch(error => error);
  const report = JSON.parse(execution.stdout);
  const specsIn = suite => [...suite.specs, ...(suite.suites ?? []).flatMap(specsIn)];
  const cases = report.suites.flatMap(specsIn).flatMap(spec => spec.tests.map(test => ({ spec, test })));
  let executed = 0;
  let passed = 0;
  for (const { spec, test } of cases) {
    const [first] = test.results;
    if (wasExecuted(test)) executed++;
    if (passedOnce(test)) passed++;
    console.log(JSON.stringify({ case: spec.title, line: first?.error?.location?.line ?? spec.line,
      status: first?.status ?? "unreported", durationMs: first?.duration }));
  }
  const expected = 3 + recoveryCases.size + otpCases.length + rejectedOtpCases.size;
  const expectedCallbacks = new Map([
    ["", 2],
    ...otpCases.map(([fixture]) => [fixture, 1]),
    ...[...recoveryCases.keys()].flatMap(fixture => [
      [fixture + "-request", 1],
      [fixture + "-completed-signin", 1],
    ]),
  ]);
  const callbackCounts = Object.fromEntries([...expectedCallbacks.keys()].map(state => [state || "legacy-sign-in", callbacks.get(state) ?? 0]));
  const unexpectedCallbacks = [...callbacks].reduce((total, [state, count]) => total + (expectedCallbacks.has(state) ? 0 : count), 0);
  console.log(JSON.stringify({ expected, executed, passed, authorizationCallbacks: [...callbacks.values()].reduce((a, b) => a + b, 0),
    callbackCounts, unexpectedCallbacks }));
  evidenceCheck = "Playwright case inventory";
  assert.equal(report.errors.length, 0);
  assert.equal(cases.length, expected);
  assert.equal(executed, expected);
  assert.equal(passed, expected);
  assertOriginalCases(cases.filter(({ spec }) => originalCaseTitles.has(spec.title)));
  evidenceCheck = "authorization callback inventory";
  assert.equal(callbacks.get(""), 2);
  assert.equal(callbacks.get("recovery-completed-signin"), 1);
  for (const fixture of rejectedOtpCases.keys()) assert.equal(callbacks.has(fixture), false);
  assert.equal(execution.code, undefined);
  for (const fixture of recoveryCases.keys()) assert.equal(callbacks.get(fixture + "-completed-signin"), 1);
  for (const [fixture] of otpCases) assert.equal(callbacks.get(fixture), 1);
  assert.deepEqual(callbacks, expectedCallbacks);

  evidenceCheck = "SMTP delivery inventory";
  const journal = await readFile(env.WASALX_AUTH_TEST_RECOVERY_MAIL, "utf8");
  const deliveries = journal.trim().split("\n").map(JSON.parse).filter(row => row.type === "accepted");
  assert.deepEqual(deliveries.flatMap(row => row.recipients).sort(), [...recoveryCases.keys()].map(recoveryRecipient).sort());

  const readAuditEvents = async () => {
    const output = await execute("docker", ["logs", container]);
    return (output.stdout + output.stderr).split("\n").flatMap(line => {
      const match = /\btype="?([A-Z_]+)"?,.+?\brealmName="?signin-review"?,.+?\buserId="?([0-9a-f-]{36})"?(?:,|$)/u.exec(line);
      const session = /\bsessionId="?([A-Za-z0-9_-]+)"?(?:,|$)/u.exec(line)?.[1];
      return match ? [{ type: match[1], userId: match[2], session }] : [];
    });
  };
  const assertLogin = (fixture, state) => {
    evidenceCheck = fixture + " login session audit";
    const session = callbackSessions.get(state);
    assert.equal(typeof session, "string", fixture + " authorization callback session");
    assert.equal(events.filter(event => event.userId === actors[fixture].id && event.type === "LOGIN" && event.session === session).length, 1,
      fixture + " identity-session audit event");
  };
  evidenceCheck = "Keycloak audit events";
  const events = await pollFor(async () => {
    const current = await readAuditEvents();
    const hasEvent = (fixture, type) => current.filter(event => event.userId === actors[fixture].id
      && event.type === type).length >= 1;
    const hasLogin = (fixture, state) => {
      const session = callbackSessions.get(state);
      return typeof session === "string" && current.filter(event => event.userId === actors[fixture].id
        && event.type === "LOGIN" && event.session === session).length >= 1;
    };
    return otpCases.every(([fixture]) => hasLogin(fixture, fixture))
      && [...recoveryCases.keys()].every(fixture => hasEvent(fixture, "SEND_RESET_PASSWORD")
        && hasEvent(fixture, "UPDATE_CREDENTIAL") && hasLogin(fixture, fixture + "-completed-signin"));
  }, "Keycloak audit events did not become ready", 10_000, 250);
  for (const [fixture] of otpCases) assertLogin(fixture, fixture);
  for (const fixture of recoveryCases.keys()) {
    const userEvents = events.filter(event => event.userId === actors[fixture].id).map(event => event.type);
    evidenceCheck = fixture + " reset delivery audit";
    assert.equal(userEvents.filter(type => type === "SEND_RESET_PASSWORD").length, 1, fixture + " reset delivery audit event");
    evidenceCheck = fixture + " password update audit";
    assert.equal(userEvents.filter(type => type === "UPDATE_CREDENTIAL").length, 1, fixture + " password update audit event");
    assertLogin(fixture, fixture + "-completed-signin");
  }
}

let containerId;
let phase = "image identity";
try {
  const [imageId, commit, tree] = (await docker("image", "inspect", "--format",
    '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "io.wasalx.source.tree"}}', image)).split(" ");
  assert.match(imageId, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(commit, process.env.GITHUB_SHA);
  assert.equal(tree, (await execute("git", ["rev-parse", "HEAD^{tree}"])).stdout.trim());
  const realmBlob = (await execute("git", ["rev-parse", "HEAD:" + realmPath])).stdout.trim();
  console.log(JSON.stringify({ commit, tree, imageId, realm: realmName, realmBlob }));

  phase = "realm fixtures";
  scratch = await mkdtemp(join(tmpdir(), "wasalx-identity-e2e-"));
  const realm = JSON.parse(await readFile(realmPath, "utf8"));
  const client = realm.clients.find(entry => entry.clientId === "wasalx-portal");
  assert(client);
  realm.realm = realmName;
  realm.resetPasswordAllowed = true;
  realm.eventsListeners = ["jboss-logging"];
  const journal = join(scratch, "synthetic-reset-mail.jsonl");
  const recipients = [...recoveryCases.keys()].map(recoveryRecipient);
  smtp = createSmtpBoundary({ journal, allowedRecipients: recipients });
  smtp.listen(0, "127.0.0.1");
  await once(smtp, "listening");
  realm.smtpServer = { host: "127.0.0.1", port: String(smtp.address().port), from: "identity@example.test",
    auth: "false", starttls: "false", ssl: "false" };
  realm.clients = [{ ...client, redirectUris: [callbackUrl.href], webOrigins: [callbackOrigin],
    attributes: { "pkce.code.challenge.method": client.attributes["pkce.code.challenge.method"] } }];
  const totpCases = [["en", "en"], ["ar", "ar"], ...rejectedOtpCases];
  const actors = Object.fromEntries(totpCases.map(([fixture, locale]) => [fixture, {
    locale,
    username: "signin-" + fixture,
    password: "Qa9!" + randomBytes(24).toString("hex"),
    secret: randomBytes(32).toString("hex"),
  }]));
  for (const [fixture, locale] of recoveryCases) {
    actors[fixture] = { locale, username: "signin-" + fixture, password: "Qa9!" + randomBytes(24).toString("hex") };
  }
  for (const [fixture, locale] of otpCases) {
    actors[fixture] = { locale, username: "signin-" + fixture, password: "Qa9!" + randomBytes(24).toString("hex"),
      secret: randomBytes(32).toString("hex"), counter: 23 };
  }
  for (const actor of Object.values(actors)) actor.id = randomUUID();
  realm.users = Object.entries(actors).map(([locale, actor]) => ({
    id: actor.id, username: actor.username, enabled: true, emailVerified: true,
    email: actor.username + "@example.test", firstName: "Synthetic", lastName: "Identity",
    attributes: { locale: [actor.locale ?? locale] },
    credentials: [
      { type: "password", value: actor.password, temporary: false },
      ...(actor.secret ? [{ type: "otp", secretData: JSON.stringify({ value: actor.secret }),
        credentialData: JSON.stringify({ subType: actor.counter === undefined ? realm.otpPolicyType : "hotp", algorithm: realm.otpPolicyAlgorithm,
          digits: realm.otpPolicyDigits, period: realm.otpPolicyPeriod, counter: actor.counter ?? realm.otpPolicyInitialCounter }) }] : []),
    ],
  }));
  const fixturesPath = join(scratch, "actors.json");
  const realmFile = join(scratch, realmName + "-realm.json");
  await writeFile(fixturesPath, JSON.stringify(actors), { mode: 0o600, flag: "wx" });
  // Docker's non-root user needs read access to the bind-mounted file; the host directory is private.
  await writeFile(realmFile, JSON.stringify(realm), { mode: 0o644, flag: "wx" });
  callback.listen(4173, "127.0.0.1");
  await once(callback, "listening");

  phase = "Keycloak container launch";
  const mount = (source, target) => ["--mount", "type=bind,source=" + resolve(source) + ",target=" + target + ",readonly"];
  const theme = "/opt/keycloak/themes/wasalx";
  containerId = await docker("run", "--detach", "--init", "--name", container,
    "--log-driver", "local", "--network", "host",
    "--env", "WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST=" + JSON.stringify(recipients),
    "--env", "WASALX_KEYCLOAK_PASSWORD_RESET_ENABLED=true",
    "--env", "WASALX_PORTAL_PUBLIC_ORIGIN=" + callbackOrigin,
    ...mount(realmFile, "/opt/keycloak/data/import/" + realmName + "-realm.json"),
    ...mount("infra/docker/full/keycloak/themes/wasalx", theme),
    ...mount("app/fonts", theme + "/login/resources/fonts"),
    ...mount("public", theme + "/login/resources/shared"),
    imageId, "--verbose", "start-dev", "--db=dev-mem", "--import-realm",
    "--http-host=127.0.0.1", "--http-port=" + new URL(identityOrigin).port,
    "--spi-events-listener--jboss-logging--success-level=info",
    "--spi-email-sender--provider=wasalx-fenced", "--spi-email-template--provider=wasalx-fenced");
  assert.match(containerId, /^[0-9a-f]{64}$/u);
  const origin = identityOrigin;
  const issuer = origin + "/realms/" + realmName;
  phase = "Keycloak realm readiness";
  const discovered = await pollFor(async () => {
    assert.equal(await docker("inspect", "--format", "{{.State.Running}}", containerId), "true");
    const response = await fetch(issuer + "/.well-known/openid-configuration", {
      redirect: "error", signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    return response?.ok && await response.json();
  }, "Keycloak realm discovery did not become ready", 90_000, 500);
  assert.equal(discovered?.issuer, issuer);
  console.log("Disposable loopback realm discovery passed");

  phase = "registered cases";
  await runCases({ ...process.env, WASALX_AUTH_TEST_ORIGIN: origin,
    WASALX_AUTH_TEST_FIXTURES: fixturesPath, WASALX_AUTH_TEST_BROWSER_PATH: chromium.executablePath(),
    WASALX_AUTH_TEST_RECOVERY_MAIL: journal }, actors);
  phase = "identity capture archive";
  await verifyIdentityCaptures();
} catch (error) {
  console.error("Identity browser job failed during " + phase + " (" + error.name + ")" +
    (evidenceCheck ? ", check: " + evidenceCheck : ""));
  if (containerId && phase !== "registered cases") {
    const state = await docker("inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", containerId).catch(() => "");
    if (/^(?:created|running|exited|dead) [0-9]+$/u.test(state)) console.error("Keycloak container state: " + state);
    const logs = await execute("docker", ["logs", "--tail", "160", containerId]).catch(() => ({ stdout: "", stderr: "" }));
    const privateLog = logs.stdout + logs.stderr;
    const diagnostics = [
      [/Failed to import|failed to import|Error while importing/iu, "realm-import"],
      [/AccessDeniedException|Permission denied/iu, "filesystem-permissions"],
      [/BindException|Address already in use/iu, "address-in-use"],
      [/Unable to start HTTP server|Failed to start server/iu, "server-start"],
      [/Unrecognized option|Unknown option/iu, "unsupported-option"],
      [/validating password|password policy/iu, "password-policy"],
      [/Access is denied|Read-only file system|Unable to create directory/iu, "read-only-filesystem"],
      [/OutOfMemoryError|unable to create native thread/iu, "runtime-resources"],
      [/Script upload is disabled/iu, "script-upload"],
      [/JDBC|datasource|hibernate/iu, "database"],
      [/invalid credentials|invalid credential|credential data/iu, "credential-import"],
    ];
    const reported = diagnostics.filter(([pattern]) => pattern.test(privateLog)).map(([, label]) => label);
    const classes = [...new Set(privateLog.match(/\b(?:javax?|org\.(?:keycloak|hibernate|h2|infinispan|jboss)|io\.(?:quarkus|netty|vertx)|com\.fasterxml)\.[a-z.]+\.[A-Z][A-Za-z]+(?:Exception|Error)\b/gu))];
    console.error(JSON.stringify({ diagnostics: reported, exceptionClasses: classes }));
  }
  process.exitCode = 1;
} finally {
  if (smtp?.listening) {
    const closed = once(smtp, "close");
    smtp.close();
    await closed;
  }
  const failures = await cleanupKeycloakIdentity({ docker, image, container, callback, scratch });
  if (failures.length) {
    console.error("Identity fixture cleanup failed: " + failures.join(", "));
    process.exitCode = 1;
  } else {
    console.log("Cleanup verified: Keycloak container, fixture directory, loopback callback, and image tag removed");
  }
}
