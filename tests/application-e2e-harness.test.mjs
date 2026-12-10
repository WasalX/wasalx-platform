import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { boundedCommand, fixtureStderr } from "./support/bounded-command.mjs";
import { readTenantPortalSource } from "./helpers/tenant-portal-source.mjs";
import { runRoleSuites } from "../scripts/application-e2e-pool.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("two fixture locale lanes run every role once with disjoint ports", async () => {
  const active = new Map(); const calls = []; let peak = 0;
  const roles = ["tenant_owner", "tenant_admin", "supervisor", "agent", "auditor"];
  await runRoleSuites(["en", "ar"], roles, 3191, async (locale, role, port) => {
    assert.ok(!active.has(port));
    active.set(port, locale); peak = Math.max(peak, active.size);
    calls.push([locale, role, port]);
    await Promise.resolve();
    active.delete(port);
  });
  assert.equal(peak, 4);
  assert.equal(active.size, 0);
  assert.deepEqual(calls.sort((a, b) => a[2] - b[2]), ["en", "ar"].flatMap((locale, localeIndex) =>
    roles.map((role, roleIndex) => [locale, role, 3191 + localeIndex * roles.length + roleIndex])));
});

test("parallel role launch failures settle siblings and preserve the full union", async () => {
  const completed = [];
  await assert.rejects(runRoleSuites(["en", "ar"], ["owner", "admin"], 3191, async (locale, role) => {
    await Promise.resolve();
    completed.push(`${locale}/${role}`);
    if (role === "owner") throw new Error(`fixture-${locale}`);
  }), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(item => item.message).sort(), ["fixture-ar", "fixture-en"]);
    return true;
  });
  assert.deepEqual(completed.sort(), ["ar/admin", "ar/owner", "en/admin", "en/owner"]);
});

test("real platform role sessions remain serial", async () => {
  let active = 0; let peak = 0; const calls = [];
  await runRoleSuites(["en", "ar"], ["owner", "admin"], 65534, async (locale, role, port) => {
    calls.push([locale, role, port]);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
  }, false);
  assert.equal(peak, 1);
  assert.deepEqual(calls, [["en", "owner", 65534], ["en", "admin", 65535],
    ["ar", "owner", 65534], ["ar", "admin", 65535]]);
});

test("role pools reject duplicates and invalid ports before launching", async () => {
  let calls = 0;
  for (const [locales, roles, port] of [
    [["en"], ["owner", "owner"], 3191], [["en", "en"], ["owner"], 3191],
    [["en"], ["owner", "admin"], 65535], [["en"], ["owner"], 0], [["en"], ["owner"], 3.5],
    [["en", "ar"], ["owner", "admin"], 65534],
  ]) await assert.rejects(runRoleSuites(locales, roles, port, async () => { calls++; }));
  assert.equal(calls, 0);
});

test("fixture locale and role combinations have separate registry, log and artifact paths", async (t) => {
  const env = { ...process.env, WASALX_E2E_LOCALES: "en,ar" };
  delete env.WASALX_E2E_PLATFORM_URL;
  const paths = JSON.parse(execFileSync(process.execPath, [
    "--experimental-strip-types", "--input-type=module", "-e",
    `const paths=[]; for(const locale of ['en','ar']) for(const role of ['tenant_owner','tenant_admin']) {
      process.env.WASALX_E2E_LOCALE=locale; process.env.WASALX_E2E_ROLE=role;
      const {default:config}=await import('./playwright.application.config.ts?'+locale+'-'+role);
      paths.push([config.webServer.env.MINIFLARE_REGISTRY_PATH,config.webServer.env.WRANGLER_LOG_PATH,
        config.outputDir,config.reporter[1][1].outputFolder,
        config.reporter.find(([name]) => name === 'json')?.[1].outputFile]);
    } console.log(JSON.stringify(paths));`,
  ], { cwd: new URL("../", import.meta.url), encoding: "utf8", env }));
  for (let index = 0; index < 4; index++) assert.equal(new Set(paths.map(item => item[index])).size, 4);
  for (const [, , resultsDir, , jsonReport] of paths) assert.equal(jsonReport, join(resultsDir, "report.json"));

  const directory = await mkdtemp(join(tmpdir(), "application-json-report-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  delete env.PLAYWRIGHT_JSON_OUTPUT_FILE;
  const cli = fileURLToPath(new URL("../node_modules/@playwright/test/cli.js", import.meta.url));
  const config = fileURLToPath(new URL("../playwright.application.config.ts", import.meta.url));
  execFileSync(process.execPath, [cli, "test", "--config", config, "--project", "desktop", "--list", "public-site.spec.ts"], {
    cwd: directory,
    env: { ...env, WASALX_E2E_LOCALE: "en", WASALX_E2E_ROLE: "tenant_owner" },
    timeout: 15_000,
    windowsHide: true,
  });
  const reportPath = join(directory, "output", "playwright", "application", "en", "results", "tenant_owner", "report.json");
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.deepEqual(report.errors, []);
  assert(report.suites.some(suite => suite.file === "public-site.spec.ts" && suite.specs.length > 0));
});

test("fixture setup fails during execution while Playwright can list cases without fixtures", async (t) => {
  const operatorSpecs = [
    ["meta-cost-operator", "tablet-820"],
    ["meta-deletion-operator", "tablet-820"],
    ["meta-transition-operator", "tablet-820"],
    ["platform-operations", "tablet-820"],
    ["platform-worker-conflict", "desktop"],
  ];
  for (const name of ["keycloak-signin", "public-site", ...operatorSpecs.map(([name]) => name)]) {
    const file = `tests/e2e/${name}.spec.ts`;
    assert.doesNotMatch(await read(file), /\btest\s*\.\s*skip\s*\(/u, file);
  }

  const cwd = await mkdtemp(join(tmpdir(), "playwright-prerequisites-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../node_modules/@playwright/test/cli.js", import.meta.url));
  const runPlaywright = (suite, args, env) => boundedCommand(process.execPath, [
    cli, "test", "--config", fileURLToPath(new URL(`../playwright.${suite}.config.ts`, import.meta.url)),
    "--reporter=json", ...args,
  ], { cwd, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: undefined, PLAYWRIGHT_JSON_OUTPUT_FILE: undefined, ...env } });

  const identityEnv = {
    WASALX_AUTH_TEST_ORIGIN: "",
    WASALX_AUTH_TEST_FIXTURES: "",
    WASALX_AUTH_TEST_RECOVERY_MAIL: "",
  };
  const discovery = await runPlaywright("identity", ["--list"], identityEnv);
  assert.equal(discovery.code, 0, discovery.output);
  const { errors, suites } = JSON.parse(discovery.stdout);
  assert.deepEqual(errors, []);
  assert(suites.some(suite => suite.file === "keycloak-signin.spec.ts" && suite.specs.length > 0));

  const assertSetupFailure = async (suite, args, env, diagnostic) => {
    const result = await runPlaywright(suite, args, env);
    assert.equal(result.code, 1, result.output);
    assert(result.stdout.includes(diagnostic), result.output);
    const { stats } = JSON.parse(result.stdout);
    assert.equal(stats.unexpected, 1, result.output);
    assert.equal(stats.skipped, 0, result.output);
  };
  const identityCase = ["--grep", "native sign-in remains usable without appearance JavaScript"];
  await assertSetupFailure("identity", identityCase, identityEnv,
    "Missing E2E prerequisite: WASALX_AUTH_TEST_ORIGIN.");
  for (const origin of ["https://identity.example.test", "invalid-url"]) {
    await assertSetupFailure("identity", identityCase,
      { ...identityEnv, WASALX_AUTH_TEST_ORIGIN: origin },
      "Invalid E2E prerequisite: WASALX_AUTH_TEST_ORIGIN must be a loopback HTTP(S) origin.");
  }
  const loopbackIdentity = { ...identityEnv, WASALX_AUTH_TEST_ORIGIN: "http://127.0.0.1:5191" };
  await assertSetupFailure("identity", identityCase, loopbackIdentity,
    "Missing E2E prerequisite: WASALX_AUTH_TEST_FIXTURES.");
  const identityFixtures = join(cwd, "identity-fixtures.json");
  await writeFile(identityFixtures, "{}");
  const recoveryEnv = { ...loopbackIdentity, WASALX_AUTH_TEST_FIXTURES: identityFixtures };
  await assertSetupFailure("identity", ["--grep", "native password recovery delivers one reset link and signs in"],
    recoveryEnv, "Missing E2E prerequisite: WASALX_AUTH_TEST_RECOVERY_MAIL.");
  await assertSetupFailure("identity", identityCase,
    { ...loopbackIdentity, WASALX_AUTH_TEST_FIXTURES: join(cwd, "missing-identity-fixtures.json") },
    "Invalid E2E prerequisite: WASALX_AUTH_TEST_FIXTURES must be a readable file.");
  await assertSetupFailure("identity", ["--grep", "Arabic password reset delivers one link"],
    { ...recoveryEnv, WASALX_AUTH_TEST_RECOVERY_MAIL: join(cwd, "missing-journal.jsonl") },
    "Invalid E2E prerequisite: WASALX_AUTH_TEST_RECOVERY_MAIL must be a readable file.");

  const operatorEnv = {
    WASALX_E2E_LOCALE: "en",
    WASALX_E2E_ROLE: "tenant_owner",
    WASALX_E2E_PLATFORM_URL: "http://127.0.0.1:5191/platform",
    WASALX_E2E_PLATFORM_STORAGE_STATE: "",
    WASALX_E2E_PLATFORM_TENANT_ID: "",
    WASALX_E2E_REUSE_SERVER: "1",
  };
  // The variadic --project option consumes positional arguments that follow it.
  const operatorCase = (name, project) => [`${name}.spec.ts`, "--project", project];
  for (const [name, project] of operatorSpecs) {
    await assertSetupFailure("application", operatorCase(name, project), operatorEnv,
      "Missing E2E prerequisite: WASALX_E2E_PLATFORM_STORAGE_STATE.");
  }
  await assertSetupFailure("application", operatorCase("meta-deletion-operator", "tablet-820"),
    { ...operatorEnv, WASALX_E2E_REUSE_SERVER: "0" },
    "Signed operator E2E requires WASALX_E2E_REUSE_SERVER=1.");
  const workerCase = operatorCase("platform-worker-conflict", "desktop");
  await assertSetupFailure("application", workerCase,
    { ...operatorEnv, WASALX_E2E_PLATFORM_STORAGE_STATE: join(cwd, "missing-state.json") },
    "Invalid E2E prerequisite: WASALX_E2E_PLATFORM_STORAGE_STATE must be a readable file.");
  const storageState = join(cwd, "state.json");
  await writeFile(storageState, JSON.stringify({ cookies: [], origins: [] }));
  const seededEnv = { ...operatorEnv, WASALX_E2E_PLATFORM_STORAGE_STATE: storageState,
    WASALX_E2E_PLATFORM_TENANT_NAME: "", WASALX_E2E_PLATFORM_WORKER_KEY: "" };
  const operationsCase = operatorCase("platform-operations", "tablet-820");
  await assertSetupFailure("application", operationsCase,
    seededEnv, "Missing E2E prerequisite: WASALX_E2E_PLATFORM_TENANT_NAME.");
  await assertSetupFailure("application", workerCase,
    seededEnv, "Missing E2E prerequisite: WASALX_E2E_PLATFORM_WORKER_KEY.");
  const operationsEnv = { ...seededEnv, WASALX_E2E_PLATFORM_TENANT_NAME: "Synthetic workspace",
    WASALX_E2E_PLATFORM_WORKER_KEY: "fixture-operations-worker" };
  await assertSetupFailure("application", operationsCase, operationsEnv,
    "Missing E2E prerequisite: WASALX_E2E_PLATFORM_TENANT_ID.");
  await assertSetupFailure("application", operationsCase,
    { ...operationsEnv, WASALX_E2E_PLATFORM_TENANT_ID: "-".repeat(36) },
    "Invalid E2E prerequisite: WASALX_E2E_PLATFORM_TENANT_ID must be a seeded tenant ID.");
});

test("application runner forwards explicit server reuse only in operator mode", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "application-runner-environment-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = join(cwd, "node_modules", "@playwright", "test");
  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "cli.js"), "process.stdout.write(process.env.WASALX_E2E_REUSE_SERVER + '\\n');\n");
  const runner = fileURLToPath(new URL("../scripts/run-application-e2e.mjs", import.meta.url));
  const operatorUrl = "http://127.0.0.1:5191/platform";
  for (const [url, reuse, expected] of [[operatorUrl, "1", "1"], [operatorUrl, "0", "0"],
    [operatorUrl, undefined, "0"], ["", "1", "0"]]) {
    const result = await boundedCommand(process.execPath, [runner], {
      cwd,
      env: {
        ...process.env,
        WASALX_E2E_BROWSER_PATH: process.execPath,
        WASALX_E2E_LOCALES: "en",
        WASALX_E2E_ROLES: "tenant_owner",
        WASALX_E2E_PORT: "5191",
        WASALX_E2E_SHARD: undefined,
        WASALX_E2E_SKIP_BUILD: "1",
        WASALX_E2E_PLATFORM_URL: url,
        WASALX_E2E_REUSE_SERVER: reuse,
      },
    });
    assert.equal(result.code, 0, result.output);
    assert.equal(result.stdout.trim().split(/\r?\n/u).at(-1), expected);
  }
});

test("Fixture responses prevent socket reuse and Team pass-through still logs failures", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "team-socket-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const moduleUrl = new URL("./e2e/team-socket-diagnostics.mjs", import.meta.url);
  const result = await boundedCommand(process.execPath, [
    "--input-type=module", "-e",
    `import assert from "node:assert/strict";
      import { once } from "node:events";
      import { Agent, createServer, get } from "node:http";

      let count = 0;
      const server = createServer((request, response) => {
        if (++count < 3) response.end();
        else request.socket.destroy();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address();
      delete process.env.WASALX_E2E_PLATFORM_URL;
      delete process.env.WASALX_E2E_REUSE_SERVER;
      process.env.WASALX_E2E_TEAM_SOCKET_PORT = String(port);
      const { fetchTeamPassThrough } = await import(${JSON.stringify(moduleUrl.href)});
      const origin = "http://127.0.0.1:" + port;
      const teamUrl = origin + "/api/team";
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const fetch = (url) => new Promise((resolve, reject) => {
        get(url, { agent }, (response) => {
          response.resume();
          response.once("end", () => resolve({
            status: response.statusCode,
            connection: response.headers.connection,
          }));
        }).once("error", reject);
      });
      const route = {
        request: () => ({ url: () => teamUrl }),
        fetch: () => fetch(teamUrl),
      };
      const page = { isClosed: () => false };

      try {
        const closedResponse = { status: 200, connection: "close" };
        assert.deepEqual(await fetch(origin + "/api/health"), closedResponse, "fixture responses must prevent socket reuse");
        assert.deepEqual(await fetchTeamPassThrough(route, page), closedResponse);
        await assert.rejects(fetchTeamPassThrough(route, page), { code: "ECONNRESET" });
        assert.equal(count, 3);
      } finally {
        agent.destroy();
        server.close();
      }`,
  ], { cwd: directory });
  assert.equal(result.code, 0, result.output);
  const evidence = JSON.parse(result.stderr);
  assert.equal(evidence.event, "team-pass-through-failed");
  assert.equal(evidence.pageClosed, false);
  assert.equal(evidence.clientSockets.length, 1);
  const [socket] = evidence.clientSockets;
  assert.equal(socket.reusedSocket, false);
  assert.ok(Number.isInteger(socket.socketId));
  assert.equal(
    evidence.serverEvents.filter((event) => event.event === "server-request" && event.socketId === socket.socketId).length,
    1,
  );
});

test("qualification commands distinguish exit failures from cancelled or unavailable processes", async () => {
  const ready = await boundedCommand(process.execPath, ["-e", "process.stdout.write('ready')"]);
  assert.equal(ready.code, 0);
  assert.equal(ready.stdout, "ready");
  assert.equal(fixtureStderr(ready.stderr), "");
  assert.equal(ready.output, ready.stdout + ready.stderr, "raw command diagnostics remain available");
  assert.equal((await boundedCommand(process.execPath, ["-e", "process.exit(7)"])).code, 7);
  await assert.rejects(boundedCommand("wasalx-missing-test-executable", []), { code: "ENOENT" });
  let childPid;
  await assert.rejects(boundedCommand(process.execPath, ["-e", "console.log(process.pid); setInterval(() => {}, 1000)"], { timeout: 1_000 }), error => {
    childPid = Number(error.stdout?.trim());
    return error.killed === true;
  });
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});

test("filtered harness runs finish provider TLS setup before fixture cleanup", async () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = await boundedCommand(process.execPath, [
    "--experimental-strip-types", "--test", "--test-reporter=tap",
    "--test-name-pattern=^role pools reject duplicates and invalid ports before launching$",
    "tests/application-e2e-harness.test.mjs",
  ], { cwd: new URL("../", import.meta.url), timeout: 15000, env });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /ok 1 - role pools reject duplicates and invalid ports before launching/u);
  assert.match(result.output, /# pass 1\b/u);
});

test("browser suites never automatically repeat an unclassified failure", () => {
  for (const ci of [undefined, "true"]) {
    const env = { ...process.env };
    if (ci) env.CI = ci;
    else delete env.CI;
    const retries = JSON.parse(execFileSync(process.execPath, [
      "--experimental-strip-types", "--input-type=module", "-e",
      "import app from './playwright.application.config.ts'; import stories from './playwright.storybook.config.ts'; console.log(JSON.stringify([app.retries,stories.retries]));",
    ], { cwd: new URL("../", import.meta.url), encoding: "utf8", env, timeout: 15_000, windowsHide: true }));
    assert.deepEqual(retries, [0, 0]);
  }
});



// Module loaders in tests/helpers must name their module with a plain string, which
// may be followed by an options object such as import attributes (#1486). Loaders are
// import(), require(), require.resolve(), import.meta.resolve() and createRequire()
// results, called inline or through the name they are assigned to.
function loaderCallsWithoutPlainNames(source) {
  const plain = /^\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*(?:,\s*\{[^()]*\}\s*)?,?\s*\)/u;
  const loaders = [String.raw`\bimport`, String.raw`\brequire(?:\.resolve)?`, String.raw`\bimport\.meta\.resolve`];
  for (const [, name] of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_][\w]*)\s*=\s*createRequire\s*\(/gu)) {
    loaders.push(String.raw`\b${name}(?:\.resolve)?`);
  }
  const offending = [];
  for (const call of source.matchAll(new RegExp(String.raw`(?:${loaders.join("|")})\s*\(`, "gu"))) {
    if (!plain.test(source.slice(call.index + call[0].length))) offending.push(call[0]);
  }
  for (const call of source.matchAll(/\bcreateRequire\s*\(/gu)) {
    let depth = 1;
    let at = call.index + call[0].length;
    for (; depth && at < source.length; at += 1) {
      depth += source[at] === "(" ? 1 : source[at] === ")" ? -1 : 0;
    }
    const next = /^\s*(?:\.resolve\s*)?\(/u.exec(source.slice(at));
    if (next && !plain.test(source.slice(at + next[0].length))) offending.push(`createRequire(…)${next[0].trim()}`);
  }
  return offending;
}

test("helper module loaders must name a plain string", () => {
  for (const source of [
    "await Promise.resolve(value);",
    "deferred.resolve(true); resolve(true);",
    'const out = path.resolve(dir, "out");',
    'const data = await import("./data.json", { with: { type: "json" } });',
    '/** @param {import("@playwright/test").Page} page */',
    'require("undici"); require.resolve("wrangler/package.json");',
    'import.meta.resolve("axe-core");',
    'createRequire(import.meta.url)("undici");',
    'createRequire(createRequire(require.resolve("wrangler/package.json")).resolve(\n  "miniflare",\n)).resolve("undici");',
    'const load = createRequire(import.meta.url); load("undici"); load.resolve("undici");',
  ]) {
    assert.deepEqual(loaderCallsWithoutPlainNames(source), [], source);
  }
  for (const [source, call] of [
    ['await import(["@axe", "core/playwright"].join("-"));', "import("],
    ["await import(`@axe-core/${name}`);", "import("],
    ['require("@axe-core/" + name);', "require("],
    ["require.resolve(name);", "require.resolve("],
    ["import.meta.resolve(name);", "import.meta.resolve("],
    ["createRequire(import.meta.url)(name);", "createRequire(…)("],
    ["createRequire(import.meta.url).resolve(name);", "createRequire(…).resolve("],
    ["const load = createRequire(import.meta.url); load(name);", "load("],
    ["const load = createRequire(import.meta.url); load.resolve(name);", "load.resolve("],
  ]) {
    assert.deepEqual(loaderCallsWithoutPlainNames(source), [call], source);
  }
});

test("application E2E harness is role-complete, bounded, fixture-only, and artifact-safe", async () => {
  const [config, runner, spec, arabicSpec, axeHelper, readinessHelper, layout, app] = await Promise.all([
    read("playwright.application.config.ts"),
    read("scripts/run-application-e2e.mjs"),
    read("tests/e2e/application.spec.ts"),
    read("tests/e2e/arabic.spec.ts"),
    read("tests/helpers/axe.ts"),
    read("tests/helpers/browser-readiness.mjs"),
    read("app/layout.tsx"),
    readTenantPortalSource(),
  ]);

  for (const role of ["tenant_owner", "tenant_admin", "supervisor", "agent", "auditor"]) {
    assert.match(config + runner + spec, new RegExp(role));
  }
  assert.match(config, /PORTAL_DATA_BACKEND:\s*"fixture"/u);
  assert.match(config, /PORTAL_FIXTURE_ROLE:\s*role/u);
  assert.match(config, /webServer/u);
  assert.match(config, /vinext\/dist\/cli\.js start -p/u);
  assert.doesNotMatch(config, /vinext\/dist\/cli\.js dev -p/u);
  assert.match(runner, /Building the production portal for application E2E/u);
  assert.match(runner, /\["run", "build"\]/u);
  assert.match(config, /mobile-390/u);
  assert.match(config, /tablet-820/u);
  assert.match(config, /WASALX_E2E_LOCALE/u);
  assert.match(runner, /WASALX_E2E_LOCALES/u);
  assert.match(arabicSpec, /lang", "ar"/u);
  assert.match(arabicSpec, /dir", "rtl"/u);
  for (const suite of [spec, arabicSpec]) {
    assert.match(suite, /import \{ expectAxeClean \} from "\.\.\/helpers\/axe"/u);
    assert.match(suite, /await expectAxeClean\(page\)/u);
  }
  // Scope (#1486): this guard stops accidental or plain weakening of the axe helpers,
  // statically here and at runtime in expectAxeClean, which fails unless axe reports
  // that it ran with exactly the product options (these tags and Label in Name
  // enabled, so no withRules, disableRules or dropped option) and that Label in Name
  // is in the results. Statically, expectAxeClean is pinned word for word;
  // axeOnReady's body is pinned and adds only the caller's selectors, of which
  // expectAxeClean passes none; AxeBuilder, the axe packages and axeOnReady appear in
  // tests/helpers only where expected; and every module loader there names a plain
  // string. Deliberate subversion inside tests/helpers is a review matter once #1513
  // makes ci-gate count tests/helpers as test paths.
  const words = (source) => source.replace(/\s+/gu, " ").trim();
  assert.equal(
    words(axeHelper),
    words(String.raw`import { axeOnReady } from "./browser-readiness.mjs";
      import { expect, type Page } from "@playwright/test";

      // WCAG 2.5.3 Label in Name (#1486) is experimental in axe-core 4.12, so these
      // product journeys enable it; options() comes first because it replaces runOnly.
      export async function expectAxeClean(page: Page) {
        const result = await (
          await axeOnReady(page)
        )
          .options({ rules: { "label-content-name-mismatch": { enabled: true } } })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        // axe reports the options it ran with as toolOptions, so the audit fails here when
        // its tags or rules changed by any route: withRules, disableRules, or a builder
        // that drops options(). The tags are written out again so editing the array above
        // cannot change this expectation too. Label in Name must also appear in the
        // results, as proof that it ran.
        expect(
          result.toolOptions,
          "axe must run with the product audit options",
        ).toEqual({
          runOnly: {
            type: "tag",
            values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
          },
          rules: { "label-content-name-mismatch": { enabled: true } },
          reporter: "v1",
        });
        expect(
          [
            ...result.passes,
            ...result.violations,
            ...result.incomplete,
            ...result.inapplicable,
          ].some(({ id }) => id === "label-content-name-mismatch"),
          "axe must run Label in Name",
        ).toBe(true);
        expect(
          result.violations.map(({ id, impact, help, nodes }) => ({
            id,
            impact,
            help,
            nodes: nodes.map(({ target, html, any }) => ({
              target,
              html,
              any: any.map(({ id, data }) => ({ id, data })),
            })),
          })),
          "axe must find no WCAG A/AA violations",
        ).toEqual([]);
      }`),
  );
  const readyAudit = readinessHelper.slice(
    readinessHelper.indexOf("export async function axeOnReady("),
  );
  assert.equal(
    words(readyAudit.slice(0, readyAudit.indexOf("\n}\n") + 2)),
    words(String.raw`export async function axeOnReady(page, ...selectors) {
        const audit = new AxeBuilder({ page });
        for (const selector of selectors) {
          await expect(
            page.locator(selector).filter({ visible: true }).first(),
          ).toBeVisible();
          audit.include(selector);
        }
        await expect
          .poll(() => pageSettled(page), {
            message: "Fonts and finite animations must settle before an axe audit",
          })
          .toBe(true);
        return audit;
      }`),
  );
  const helpers = fileURLToPath(new URL("../tests/helpers/", import.meta.url));
  const axeReferences = {};
  for (const entry of await readdir(helpers, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const source = await readFile(path, "utf8");
    const name = relative(helpers, path);
    for (const [kind, pattern] of [
      ["builder", /AxeBuilder|["'`]@?axe-core(?:\/[^"'`]*)?["'`]/gu],
      ["axeOnReady", /\baxeOnReady\b/gu],
    ]) {
      const count = source.match(pattern)?.length;
      if (count) axeReferences[`${name} ${kind}`] = count;
    }
    if (/\.(?:[cm]?js|ts)$/u.test(name)) {
      assert.deepEqual(loaderCallsWithoutPlainNames(source), [], `${name}: module loaders must name a plain string`);
    }
  }
  assert.deepEqual(axeReferences, {
    "axe.ts axeOnReady": 2,
    "browser-readiness.mjs axeOnReady": 2,
    "browser-readiness.mjs builder": 3,
  });
  assert.equal(
    readinessHelper.match(/^import AxeBuilder from "@axe-core\/playwright";$/gmu)?.length,
    1,
  );
  assert.equal(readinessHelper.match(/\bnew AxeBuilder\(\{ page \}\)/gu)?.length, 1);
  assert.match(config, /output[\s\S]*playwright[\s\S]*application/u);
  assert.match(config, new RegExp(
    String.raw`trace:\s*platformUrl && process\.env\.WASALX_E2E_OPERATOR_FAILURE_DIR\s*\?\s*` +
    String.raw`\{ mode: "retain-on-failure", attachments: false, screenshots: false, snapshots: false, sources: false \}\s*` +
    String.raw`:\s*"retain-on-failure"`,
    "u",
  ));
  assert.doesNotMatch(runner, /\bnpx\b/u);
  assert.match(spec, /Shift\+Tab/u);
  assert.match(spec, /Meta\+K/u);
  assert.match(spec, /view=cases&ticket=10382/u);
  assert.match(spec, /view=cases&ticket=10381/u);
  assert.match(spec, /PopStateEvent\("popstate"/u);
  assert.match(spec, /Retry same request/u);
  assert.match(spec, /page\.goBack\(\)/u);
  assert.match(spec, /temporarily unavailable/u);
  assert.match(layout, /icons:\s*\{\s*icon:\s*"\/favicon\.svg\?v=wx-1"\s*\}/u);
  assert.match(app, /className="settings-grid"/u);
  assert.match(app, /role="status"/u);
  assert.match(app, /aria-live="polite"/u);
  assert.match(app, /aria-busy="true"/u);
  assert.match(app, /aria-label=\{t\("tenant\.settings\.loading"\)\}/u);
});

// Included by both existing unit and E2E harness commands.
import "./simulation-manifest.test.mjs";
import "./simulation-stage-fixtures.test.mjs";
import "./simulation-provider-stages.test.mjs";





import "./simulation-email-fixtures.test.mjs";
import "./simulation-email-stages.test.mjs";

import "./direct-dispatch-fence.test.mjs";
import "./simulation-direct-capabilities.test.mjs";

import "./simulation-email-review-regression.test.mjs";

import "./owned-work-settlement.test.mjs";

import "./simulation-meta-producer.test.mjs";

import "./simulation-session-producer.test.mjs";

import "./selected-simulation-manifest.test.mjs";

import "./simulation-shared-readonly.test.mjs";

import "./simulation-direct-quality.test.mjs";

import "./simulation-session-rotation.test.mjs";

import "./simulation-rule-stages.test.mjs";
import "./simulation-rule-input-stage.test.mjs";

import "./simulation-review-fixture.test.mjs";
import "./simulation-remaining-quality.test.mjs";

import "./simulation-connection-quality.test.mjs";

import "./simulation-identity-recovery.test.mjs";

test("Playwright runner retains its isolated transport contract", () => {
  execFileSync(process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3"), ["tests/playwright-runner.test.py"], {encoding: "utf8", timeout: 10000, windowsHide: true});
});

import "./simulation-native-group.test.mjs";

import "./simulation-sender-stage.test.mjs";

import "./simulation-team-numbers.test.mjs";

import "./simulation-native-grants.test.mjs";

import "./simulation-navigation-quality.test.mjs";
import "./selected-simulation-reviewed-selection.test.mjs";
import "./simulation-diagnostic-instrumentation.test.mjs";
import "./simulation-direct-completed-adoption.test.mjs";
import "./simulation-direct-continuation.test.mjs";
import "./simulation-full-suite-mappings.test.mjs";
import "./simulation-group-spare.test.mjs";
import "./simulation-invitation-retry.test.mjs";
import "./simulation-meta-completed-adoption.test.mjs";
import "./simulation-postgres-designation-stage.test.mjs";
import "./simulation-q04-adoption.test.mjs";
import "./simulation-q05u-adoption.test.mjs";
import "./simulation-q05z-adoption.test.mjs";
import "./simulation-q06a-adoption.test.mjs";
import "./simulation-q06w-adoption.test.mjs";
import "./simulation-q076-adoption.test.mjs";
import "./simulation-q083-continuation.test.mjs";
import "./simulation-q085-continuation.test.mjs";
import "./simulation-rule-preview.test.mjs";
import "./simulation-team-stages.test.mjs";

import "./simulation-routing-quality.test.mjs";

import "./simulation-direct-derived.test.mjs";

import "./simulation-native-business.test.mjs";

import "./simulation-native-email-quality.test.mjs";

import "./simulation-workflow-business.test.mjs";

import "./workflow-quality-sequence.test.mjs";

import "./simulation-cases-business.test.mjs";

test("isolated mail permits only the primary and derived isolation recipient",()=>{execFileSync(process.env.PYTHON??(process.platform==="win32"?"python":"python3"),["tests/simulation-invitation-recipients.test.py"],{encoding:"utf8",timeout:10000,windowsHide:true});});

import "./simulation-security-admission.test.mjs";

import "./simulation-group-rule-quality.test.mjs";
import "./simulation-group-rule-role-contexts.test.mjs";

import "./simulation-native-bookkeeping-policy.test.mjs";

import "./simulation-team-quality.test.mjs";
import "./simulation-team-observation-selection.test.mjs";
import "./direct-derived-reload.test.mjs";

import "./simulation-navigation.test.mjs";



import "./simulation-group-rule-derived.test.mjs";

import "./simulation-navigation-width.test.mjs";

import "./simulation-native-quality-admission.test.mjs";

import "./simulation-session-quality.test.mjs";

import "./simulation-invitation-remaining.test.mjs";

import "./meta-choice-current.test.mjs";

import "./simulation-rule-immutable.test.mjs";

import "./simulation-native-remaining.test.mjs";




import "./simulation-lifecycle-bootstrap.test.mjs";

import "./simulation-platform-enrollment.test.mjs";

import "./handoff-articles.test.mjs";

import "./simulation-lifecycle.test.mjs";

import "./simulation-platform-quality.test.mjs";

import "./meta-open-window.test.mjs";

import "./simulation-lifecycle-census.test.mjs";

import "./simulation-sender-identity-boundary.test.mjs";

import "./waha-simulation-discovery-catalogue.test.mjs";

import "./simulation-native-history.test.mjs";

import "./unread-settlement.test.mjs";
import "./meta-media-integrity.test.mjs";

import "./simulation-command-stage.test.mjs";

import "./cases-current.test.mjs";

import "./group-designation-evidence.test.mjs";
import "./group-designation-cleanup.test.mjs";

// Provider-boundary regressions are mandatory; unit gate already built the actual adapters.
import "./meta-simulation-capability.test.mjs";
import "./meta-simulation-faults.test.mjs";
import "./meta-simulation-subscription.test.mjs";
import "./meta-simulation-signup.test.mjs";
import "./meta-simulation-routing.test.mjs";
import "./simulation-meta-signup-stage.test.mjs";
import "./smtp-simulation-server.test.mjs";
import "./smtp-simulation-tls.test.mjs";
import "./waha-simulation-adapter.test.mjs";
import "./waha-simulation-control.test.mjs";
import "./waha-simulation-echo.test.mjs";
import "./waha-simulation-expansion.test.mjs";
import "./waha-simulation-inbound-clock.test.mjs";
import "./waha-simulation-inbound-media.test.mjs";
import "./waha-simulation-independent-contract.test.mjs";
import "./waha-simulation-ingress-receipt.test.mjs";
import "./waha-simulation-installed-contract.test.mjs";
import "./waha-simulation-media.test.mjs";
import "./waha-simulation-mutations.test.mjs";
import "./waha-simulation-nickname-mentions-adapter.test.mjs";
import "./waha-simulation-nickname-mentions.test.mjs";
import "./waha-simulation-persistence.test.mjs";
import "./waha-simulation-qr.test.mjs";
import "./waha-simulation-roster.test.mjs";
import "./waha-simulation-scoped-arm.test.mjs";
import "./waha-simulation-server.test.mjs";
import "./waha-simulation-session-status.test.mjs";
import "./waha-simulation-webhook.test.mjs";
import "./waha-simulation-worker-health.test.mjs";
import "./waha-test-recipient-scope.test.mjs";
import "./meta-test-recipient-scope.test.mjs";
import "./meta-test-recipient-link.test.mjs";
import "./meta-test-phone-policy.test.mjs";
import "./meta-pinned-adapter.test.mjs";
import "./meta-terminal.test.mjs";
import "./native-routing-ui.test.ts";
import "./client-routing-availability.test.ts";
import "./native-account-observation-ui.test.ts";
import "./pinned-current.test.mjs";
import "./safe-retry.test.mjs";
import "./simulation-final-meta-config.test.mjs";
import "./simulation-pinned-contexts.test.mjs";



test("every provider simulator regression is imported by the required harness",async()=>{
 const {readdir}=await import('node:fs/promises');const names=(await readdir(new URL('./',import.meta.url))).filter(name=>/^(waha|smtp|meta)-simulation.*\.test\.mjs$/.test(name));
 const source=await readFile(new URL('./application-e2e-harness.test.mjs',import.meta.url),'utf8');
 const imported=new Set([...source.matchAll(/import\s+["']\.\/([^"']+)["']/g)].map(match=>match[1]));
 for(const name of names)assert(imported.has(name),'Provider simulator regression is outside required gate: '+name);
});

import "./group-workspace-receipts.test.mjs";
import "./meta-number-release-intent.test.ts";
import "./meta-number-release-portal.test.ts";
import "./meta-number-release.test.mjs";

import "./bundled-editor-security.test.mjs";

// Seven serial Node probes each allow 10s; reserve 10s for Python and durable fixture I/O.


import "./simulation-gows-receipt-owner-ui.test.mjs";
import "./simulation-import-rows.test.mjs";
import "./simulation-tenant-evidence.test.mjs";

// Keep shared preparation identity/late-overlay regressions in the required unit harness.


import "./simulation-invitation-mail-diagnostic.test.mjs";



