import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { boundedCommand, fixtureStderr } from "./support/bounded-command.mjs";
import { readTenantPortalSource } from "./helpers/tenant-portal-source.mjs";
import {
  partitionSpecFiles,
  roleWorkerPort,
  runRoleSuites,
} from "../scripts/application-e2e-pool.mjs";
import { unitFiles } from "../scripts/test-unit.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("two fixture locale lanes run every role once with disjoint ports", async () => {
  const active = new Map();
  const calls = [];
  let peak = 0;
  const roles = [
    "tenant_owner",
    "tenant_admin",
    "supervisor",
    "agent",
    "auditor",
  ];
  await runRoleSuites(["en", "ar"], roles, 3191, async (locale, role, port) => {
    assert.ok(!active.has(port));
    active.set(port, locale);
    peak = Math.max(peak, active.size);
    calls.push([locale, role, port]);
    await Promise.resolve();
    active.delete(port);
  });
  assert.equal(peak, 4);
  assert.equal(active.size, 0);
  assert.deepEqual(
    calls.sort((a, b) => a[2] - b[2]),
    ["en", "ar"].flatMap((locale, localeIndex) =>
      roles.map((role, roleIndex) => [
        locale,
        role,
        3191 + localeIndex * roles.length + roleIndex,
      ]),
    ),
  );
});

test("parallel role launch failures settle siblings and preserve the full union", async () => {
  const completed = [];
  await assert.rejects(
    runRoleSuites(
      ["en", "ar"],
      ["owner", "admin"],
      3191,
      async (locale, role) => {
        await Promise.resolve();
        completed.push(`${locale}/${role}`);
        if (role === "owner") throw new Error(`fixture-${locale}`);
      },
    ),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors.map((item) => item.message).sort(), [
        "fixture-ar",
        "fixture-en",
      ]);
      return true;
    },
  );
  assert.deepEqual(completed.sort(), [
    "ar/admin",
    "ar/owner",
    "en/admin",
    "en/owner",
  ]);
});

test("real platform role sessions remain serial", async () => {
  let active = 0;
  let peak = 0;
  const calls = [];
  await runRoleSuites(
    ["en", "ar"],
    ["owner", "admin"],
    65534,
    async (locale, role, port) => {
      calls.push([locale, role, port]);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
    },
    false,
  );
  assert.equal(peak, 1);
  assert.deepEqual(calls, [
    ["en", "owner", 65534],
    ["en", "admin", 65535],
    ["ar", "owner", 65534],
    ["ar", "admin", 65535],
  ]);
});

test("role pools reject duplicates and invalid ports before launching", async () => {
  let calls = 0;
  for (const [locales, roles, port] of [
    [["en"], ["owner", "owner"], 3191],
    [["en", "en"], ["owner"], 3191],
    [["en"], ["owner", "admin"], 65535],
    [["en"], ["owner"], 0],
    [["en"], ["owner"], 3.5],
    [["en", "ar"], ["owner", "admin"], 65534],
  ])
    await assert.rejects(
      runRoleSuites(locales, roles, port, async () => {
        calls++;
      }),
    );
  assert.equal(calls, 0);
});

test("isolated sub-workers partition every spec once and use distinct ports", async () => {
  const specs = [
    "one.spec.ts",
    "two.spec.ts",
    "three.spec.ts",
    "four.spec.ts",
    "five.spec.ts",
  ];
  const partitions = partitionSpecFiles(specs, 2);
  assert.deepEqual(partitions, [
    ["one.spec.ts", "three.spec.ts", "five.spec.ts"],
    ["two.spec.ts", "four.spec.ts"],
  ]);
  assert.equal(new Set(partitions.flat()).size, specs.length);

  const calls = [];
  await runRoleSuites(
    ["en"],
    ["tenant_owner"],
    3191,
    async (locale, role, port, workerIndex, workerCount) => {
      calls.push({
        locale,
        role,
        port,
        workerIndex,
        workerCount,
        specs: partitions[workerIndex],
      });
    },
    true,
    2,
  );
  assert.deepEqual(
    calls.sort((left, right) => left.workerIndex - right.workerIndex),
    [
      {
        locale: "en",
        role: "tenant_owner",
        port: 3191,
        workerIndex: 0,
        workerCount: 2,
        specs: partitions[0],
      },
      {
        locale: "en",
        role: "tenant_owner",
        port: 3192,
        workerIndex: 1,
        workerCount: 2,
        specs: partitions[1],
      },
    ],
  );
});

test("isolated sub-worker failures propagate after all workers settle", async () => {
  const completed = [];
  await assert.rejects(
    runRoleSuites(
      ["en"],
      ["tenant_owner"],
      3191,
      async (_, __, port) => {
        completed.push(port);
        if (port === 3191) throw new Error("sub-worker-failed");
      },
      true,
      2,
    ),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(
        error.errors.map((item) => item.message),
        ["sub-worker-failed"],
      );
      return true;
    },
  );
  assert.deepEqual(completed.sort(), [3191, 3192]);
});

// Fixture mode with the given CI setting. An operator page the caller set
// would drop the webServer the fixture checks read, so it is removed.
const fixtureEnv = (ci, caller = process.env) => {
  const env = { ...caller, WASALX_E2E_LOCALES: "en,ar" };
  delete env.WASALX_E2E_PLATFORM_URL;
  if (ci === undefined) delete env.CI;
  else env.CI = ci;
  return env;
};

// Reads each config's retries, and with `fixture` each fixture locale and
// role combination's paths, in one fresh Node process for one CI setting.
// Every CI setting gets its own process, so no module a config imports,
// directly or through a helper, keeps another setting's value.
const readConfigs = (cwd, configs, ci, fixture = "", caller = process.env) =>
  boundedCommand(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `const { configs, fixture } = JSON.parse(process.argv[1]);
  const retries = [];
  for (const path of configs) retries.push((await import(path)).default.retries);
  const paths = [];
  if (fixture) for (const locale of ['en','ar']) for (const role of ['tenant_owner','tenant_admin']) {
    process.env.WASALX_E2E_LOCALE=locale; process.env.WASALX_E2E_ROLE=role;
    const {default:config}=await import(fixture+'?'+locale+'-'+role);
    paths.push([config.webServer.env.MINIFLARE_REGISTRY_PATH,config.webServer.env.WRANGLER_LOG_PATH,
      config.outputDir,config.reporter[1][1].outputFolder,
      config.reporter.find(([name]) => name === 'json')?.[1].outputFile]);
  }
  console.log(JSON.stringify({ retries, paths }));`,
      JSON.stringify({ configs, fixture }),
    ],
    { cwd, env: fixtureEnv(ci, caller), timeout: 15_000, windowsHide: true },
  );

// The repository's configs, read once per CI setting on first use, so the
// retry test reuses the fixture test's CI-unset process and a filtered run
// spawns only what it reads. Each read starts from a caller that sets an
// operator page, as an operator-mode `pnpm run test:e2e` does, so the fixture
// checks keep proving that fixture mode drops it.
const operatorCaller = {
  ...process.env,
  WASALX_E2E_PLATFORM_URL: "http://127.0.0.1:5191/platform",
};
const repositoryConfigs = new Map();
const readRepositoryConfigs = (ci) => {
  if (!repositoryConfigs.has(ci))
    repositoryConfigs.set(
      ci,
      readConfigs(
        new URL("../", import.meta.url),
        [
          "./playwright.application.config.ts",
          "./playwright.storybook.config.ts",
        ],
        ci,
        ci === undefined ? "./playwright.application.config.ts" : "",
        operatorCaller,
      ),
    );
  return repositoryConfigs.get(ci);
};

const ciSettings = [
  ["unset", undefined],
  ["true", "true"],
];
// Every config's retries under each CI setting, by setting name.
const retriesByCi = async (read) =>
  Object.fromEntries(
    await Promise.all(
      ciSettings.map(async ([name, ci]) => {
        const result = await read(ci);
        assert.equal(result.code, 0, result.output);
        return [name, JSON.parse(result.stdout).retries];
      }),
    ),
  );
const assertNoRetries = (byCi) => {
  for (const [name] of ciSettings)
    assert.ok(
      byCi[name].every((retries) => retries === 0),
      `CI ${name} retries ${JSON.stringify(byCi[name])}`,
    );
};

test("fixture locale and role combinations have separate registry, log and artifact paths", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "application-json-report-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const listEnv = {
    ...fixtureEnv(process.env.CI, operatorCaller),
    WASALX_E2E_LOCALE: "en",
    WASALX_E2E_ROLE: "tenant_owner",
  };
  delete listEnv.PLAYWRIGHT_JSON_OUTPUT_FILE;
  const cli = fileURLToPath(
    new URL("../node_modules/@playwright/test/cli.js", import.meta.url),
  );
  const config = fileURLToPath(
    new URL("../playwright.application.config.ts", import.meta.url),
  );
  // The config imports and the Playwright listing are independent processes, so they run together.
  const [imported, listed] = await Promise.all([
    readRepositoryConfigs(undefined),
    boundedCommand(
      process.execPath,
      [
        cli,
        "test",
        "--config",
        config,
        "--project",
        "desktop",
        "--list",
        "public-site.spec.ts",
      ],
      {
        cwd: directory,
        env: listEnv,
        timeout: 15_000,
        windowsHide: true,
      },
    ),
  ]);
  assert.equal(imported.code, 0, imported.output);
  const { paths } = JSON.parse(imported.stdout);
  for (let index = 0; index < 4; index++)
    assert.equal(new Set(paths.map((item) => item[index])).size, 4);
  for (const [, , resultsDir, , jsonReport] of paths)
    assert.equal(jsonReport, join(resultsDir, "report.json"));

  assert.equal(listed.code, 0, listed.output);
  const reportPath = join(
    directory,
    "output",
    "playwright",
    "application",
    "en",
    "results",
    "tenant_owner",
    "report.json",
  );
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.deepEqual(report.errors, []);
  assert(
    report.suites.some(
      (suite) => suite.file === "public-site.spec.ts" && suite.specs.length > 0,
    ),
  );
});

test("isolated sub-workers have separate server, port and artifact paths", async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), "application-subworker-paths-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const readWorkerConfig = async (workerIndex) => {
    const port = roleWorkerPort(
      ["en"],
      ["tenant_owner"],
      3191,
      0,
      0,
      workerIndex,
      2,
      true,
    );
    const result = await boundedCommand(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `const { default: config } = await import(${JSON.stringify(
          new URL("../playwright.application.config.ts", import.meta.url).href,
        )});
        console.log(JSON.stringify({
          port: config.webServer.env.WASALX_E2E_TEAM_SOCKET_PORT,
          registry: config.webServer.env.MINIFLARE_REGISTRY_PATH,
          log: config.webServer.env.WRANGLER_LOG_PATH,
          output: config.outputDir,
          report: config.reporter[1][1].outputFolder,
          json: config.reporter.find(([name]) => name === "json")[1].outputFile,
        }));`,
      ],
      {
        cwd: directory,
        env: {
          ...fixtureEnv(undefined),
          WASALX_E2E_LOCALE: "en",
          WASALX_E2E_ROLE: "tenant_owner",
          WASALX_E2E_PORT: String(port),
          WASALX_E2E_SUBWORKER_INDEX: String(workerIndex),
        },
        timeout: 15_000,
        windowsHide: true,
      },
    );
    assert.equal(result.code, 0, result.output);
    return JSON.parse(result.stdout);
  };

  const paths = await Promise.all([readWorkerConfig(0), readWorkerConfig(1)]);
  for (const key of ["port", "registry", "log", "output", "report", "json"])
    assert.equal(
      new Set(paths.map((worker) => worker[key])).size,
      2,
      `${key} must be unique per sub-worker`,
    );
  assert.deepEqual(paths.map((worker) => worker.port).sort(), ["3191", "3192"]);
  for (const worker of paths)
    assert.equal(worker.json, join(worker.output, "report.json"));
});

test("application runner forwards explicit server reuse only in operator mode", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "application-runner-environment-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = join(cwd, "node_modules", "@playwright", "test");
  await mkdir(cli, { recursive: true });
  await writeFile(
    join(cli, "cli.js"),
    "process.stdout.write(process.env.WASALX_E2E_REUSE_SERVER + '\\n');\n",
  );
  const runner = fileURLToPath(
    new URL("../scripts/run-application-e2e.mjs", import.meta.url),
  );
  const operatorUrl = "http://127.0.0.1:5191/platform";
  await Promise.all(
    [
      [operatorUrl, "1", "1"],
      [operatorUrl, "0", "0"],
      [operatorUrl, undefined, "0"],
      ["", "1", "0"],
    ].map(async ([url, reuse, expected]) => {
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
    }),
  );
});

test("Fixture responses prevent socket reuse and Team pass-through still logs failures", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "team-socket-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const moduleUrl = new URL(
    "./e2e/team-socket-diagnostics.mjs",
    import.meta.url,
  );
  const result = await boundedCommand(
    process.execPath,
    [
      "--input-type=module",
      "-e",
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
    ],
    { cwd: directory },
  );
  assert.equal(result.code, 0, result.output);
  const evidence = JSON.parse(result.stderr);
  assert.equal(evidence.event, "team-pass-through-failed");
  assert.equal(evidence.pageClosed, false);
  assert.equal(evidence.clientSockets.length, 1);
  const [socket] = evidence.clientSockets;
  assert.equal(socket.reusedSocket, false);
  assert.ok(Number.isInteger(socket.socketId));
  assert.equal(
    evidence.serverEvents.filter(
      (event) =>
        event.event === "server-request" && event.socketId === socket.socketId,
    ).length,
    1,
  );
});

test("qualification commands distinguish exit failures from cancelled or unavailable processes", async () => {
  const ready = await boundedCommand(process.execPath, [
    "-e",
    "process.stdout.write('ready')",
  ]);
  assert.equal(ready.code, 0);
  assert.equal(ready.stdout, "ready");
  assert.equal(fixtureStderr(ready.stderr), "");
  assert.equal(
    ready.output,
    ready.stdout + ready.stderr,
    "raw command diagnostics remain available",
  );
  assert.equal(
    (await boundedCommand(process.execPath, ["-e", "process.exit(7)"])).code,
    7,
  );
  await assert.rejects(boundedCommand("wasalx-missing-test-executable", []), {
    code: "ENOENT",
  });
  let childPid;
  await assert.rejects(
    boundedCommand(
      process.execPath,
      ["-e", "console.log(process.pid); setInterval(() => {}, 1000)"],
      { timeout: 500 },
    ),
    (error) => {
      childPid = Number(error.stdout?.trim());
      return error.killed === true;
    },
  );
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});

test("filtered harness runs finish provider TLS setup before fixture cleanup", async () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = await boundedCommand(
    process.execPath,
    [
      "--experimental-strip-types",
      "--test",
      "--test-reporter=tap",
      "--test-name-pattern=^role pools reject duplicates and invalid ports before launching$",
      "tests/application-e2e-harness.test.mjs",
    ],
    { cwd: new URL("../", import.meta.url), timeout: 15000, env },
  );
  assert.equal(result.code, 0, result.output);
  assert.match(
    result.output,
    /ok 1 - role pools reject duplicates and invalid ports before launching/u,
  );
  assert.match(result.output, /# pass 1\b/u);
});

test("browser suites never automatically repeat an unclassified failure", async () => {
  assertNoRetries(await retriesByCi(readRepositoryConfigs));
});

test("config retries are read in a fresh process for each CI setting", async (t) => {
  // A config whose retries come from a helper it imports behind a comment.
  // One shared module graph would keep the first setting's helper value.
  const directory = await mkdtemp(join(tmpdir(), "playwright-config-retries-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, "retry-policy.mjs"),
    "export const retries = process.env.CI ? 1 : 0;\n",
  );
  await writeFile(
    join(directory, "playwright.scratch.config.mts"),
    '/* Shared browser settings */ import { retries } from "./retry-policy.mjs";\nexport default { retries };\n',
  );
  const byCi = await retriesByCi((ci) =>
    readConfigs(directory, ["./playwright.scratch.config.mts"], ci),
  );
  assert.deepEqual(byCi, { unset: [0], true: [1] });
  assert.throws(() => assertNoRetries(byCi), /CI true retries \[1\]/u);
});

test("application E2E harness is role-complete, bounded, fixture-only, and artifact-safe", async () => {
  const [
    config,
    runner,
    spec,
    arabicSpec,
    axeHelper,
    readinessHelper,
    layout,
    app,
  ] = await Promise.all([
    read("playwright.application.config.ts"),
    read("scripts/run-application-e2e.mjs"),
    read("tests/e2e/application.spec.ts"),
    read("tests/e2e/arabic.spec.ts"),
    read("tests/helpers/axe.ts"),
    read("tests/helpers/browser-readiness.mjs"),
    read("app/layout.tsx"),
    readTenantPortalSource(),
  ]);

  for (const role of [
    "tenant_owner",
    "tenant_admin",
    "supervisor",
    "agent",
    "auditor",
  ]) {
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
    assert.match(
      suite,
      /import \{ expectAxeClean \} from "\.\.\/helpers\/axe"/u,
    );
    assert.match(suite, /await expectAxeClean\(page\)/u);
  }
  // Scope (#1486): this guard stops accidental or plain weakening of the axe helpers,
  // statically here and at runtime in expectAxeClean. At runtime, expectAxeClean
  // compares the options axe reports it ran with (toolOptions) against these tags and
  // Label in Name enabled, so withRules, disableRules or a dropped options() fail, and
  // requires Label in Name in the results. Statically, expectAxeClean is pinned word
  // for word; axeOnReady's body is pinned and adds only the caller's selectors, of
  // which expectAxeClean passes none; and AxeBuilder, the axe packages and axeOnReady
  // appear in tests/helpers only where expected. Deliberate subversion, such as a
  // computed module name or a rule changed inside axe itself, is a review matter once
  // #1513 makes ci-gate count tests/helpers as test paths.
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
        // axe reports the options it ran with as toolOptions; this compares them with the
        // expected tags and rules, so withRules, disableRules or a dropped options() fail.
        // A rule changed inside axe itself, such as through axe.configure, does not show
        // here. The tags are written out again so editing the array above cannot change
        // this expectation too. Label in Name must also appear in the results, as proof
        // that it ran.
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
          .poll(() => pageSettled(page, { forAudit: true }), {
            message: "Fonts, finite animations and Storybook hooks must settle before an axe audit",
          })
          .toBe(true);
        return audit;
      }`),
  );
  const helpers = fileURLToPath(new URL("../tests/helpers/", import.meta.url));
  const axeReferences = {};
  for (const entry of await readdir(helpers, {
    recursive: true,
    withFileTypes: true,
  })) {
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
  }
  assert.deepEqual(axeReferences, {
    "axe.ts axeOnReady": 2,
    "browser-readiness.mjs axeOnReady": 2,
    "browser-readiness.mjs builder": 3,
  });
  assert.equal(
    readinessHelper.match(
      /^import AxeBuilder from "@axe-core\/playwright";$/gmu,
    )?.length,
    1,
  );
  assert.equal(
    readinessHelper.match(/\bnew AxeBuilder\(\{ page \}\)/gu)?.length,
    1,
  );
  assert.match(config, /output[\s\S]*playwright[\s\S]*application/u);
  assert.match(
    config,
    new RegExp(
      String.raw`trace:\s*platformUrl && process\.env\.WASALX_E2E_OPERATOR_FAILURE_DIR\s*\?\s*` +
        String.raw`\{[\s\S]*?mode:\s*"retain-on-failure",[\s\S]*?attachments:\s*false,[\s\S]*?screenshots:\s*false,[\s\S]*?snapshots:\s*false,[\s\S]*?sources:\s*false,[\s\S]*?\}\s*` +
        String.raw`:\s*"retain-on-failure"`,
      "u",
    ),
  );
  assert.doesNotMatch(runner, /\bnpx\b/u);
  assert.match(spec, /Shift\+Tab/u);
  assert.match(spec, /Meta\+K/u);
  assert.match(spec, /view=cases&ticket=10382/u);
  assert.match(spec, /view=cases&ticket=10381/u);
  assert.match(spec, /PopStateEvent\("popstate"/u);
  assert.match(spec, /Try again/u);
  assert.match(spec, /page\.goBack\(\)/u);
  assert.match(spec, /temporarily unavailable/u);
  assert.match(layout, /icons:\s*\{\s*icon:\s*"\/favicon\.svg\?v=wx-1"\s*\}/u);
  assert.match(app, /id="settings-form"/u);
  assert.match(app, /role="status"/u);
  assert.match(app, /aria-live="polite"/u);
  assert.match(app, /aria-busy="true"/u);
  assert.match(app, /aria-label=\{t\("tenant\.settings\.loading"\)\}/u);
});

// Individual simulation and provider test files run in parallel via scripts/test-unit.mjs.
test("Playwright runner retains its isolated transport contract", () => {
  execFileSync(
    process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3"),
    ["tests/playwright-runner.test.py"],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  );
});

test("isolated mail permits only the primary and derived isolation recipient", () => {
  execFileSync(
    process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3"),
    ["tests/simulation-invitation-recipients.test.py"],
    { encoding: "utf8", timeout: 10000, windowsHide: true },
  );
});

test("every provider simulator regression is registered in the required unit gate", async () => {
  const names = (await readdir(new URL("./", import.meta.url))).filter((name) =>
    /^(waha|smtp|meta)-simulation.*\.test\.mjs$/.test(name),
  );
  const registered = new Set(unitFiles);
  for (const name of names) {
    assert(
      registered.has(`tests/${name}`),
      "Provider simulator regression is outside required gate: " + name,
    );
  }
});

import "./group-workspace-receipts.test.mjs";
