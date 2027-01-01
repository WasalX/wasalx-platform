import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { posix } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";
import {
  partitionSpecFiles,
  shardWorkerArguments,
} from "../scripts/application-e2e-pool.mjs";
import { isTestFile } from "../scripts/hosted-ci.mjs";
import { discoverUnitTests } from "../scripts/unit-test-discovery.mjs";
import { isSelectionTest } from "../scripts/ci-selection.mjs";
import { unitAllowlist } from "../scripts/test-unit.mjs";
import {
  browserCaseId,
  browserContexts,
  browserShardArguments,
  listedBrowserCases,
} from "../scripts/release/browser-shards.mjs";
import {
  assertCaptureProducers,
  publicSiteSpecs,
  transitionOperatorSpec,
} from "./helpers/tenant-lanes.mjs";
import { journeyCapturePaths } from "./e2e/journey-captures.mjs";
import { expectedOperatorCases } from "./hosted-platform-operator.mjs";
import {
  commands,
  hostedApplicationOwns,
  mapWithConcurrency,
  read as readRepository,
  referencesFile,
  repository,
  runsFile,
  words,
  zammadBrowserSpec,
} from "./hosted-ci-support.mjs";

test("fixture workers balance uneven spec sizes without splitting a spec", () => {
  const counts = new Map([
    ["small.spec.ts", 1],
    ["large.spec.ts", 9],
    ["medium.spec.ts", 5],
    ["other.spec.ts", 3],
  ]);
  assert.deepEqual(
    partitionSpecFiles([...counts.keys()], 2, (file) => counts.get(file)),
    [["large.spec.ts"], ["medium.spec.ts", "other.spec.ts", "small.spec.ts"]],
  );
});

const execFileAsync = promisify(execFile);
const repositoryTextCache = new Map();
const read = async (file) => {
  if (!repositoryTextCache.has(file))
    repositoryTextCache.set(file, readRepository(file));
  return repositoryTextCache.get(file);
};

async function discoverBrowserCasesBatch(requests) {
  const tasks = [];
  const groups = requests.map(({ command, shard }) => {
    const start = tasks.length;
    for (const context of browserContexts(command)) {
      const env = {
        ...process.env,
        ...command.env,
        WASALX_E2E_LOCALE: context.locale,
        WASALX_E2E_ROLE: context.role,
        WASALX_E2E_SHARD: shard ? `${shard}/3` : undefined,
      };
      tasks.push({ context, env });
    }
    return { start, end: tasks.length };
  });
  const concurrency = Math.max(4, Math.min(8, availableParallelism()));
  const results = await mapWithConcurrency(
    tasks,
    concurrency,
    async ({ context, env }) => {
      const list = async (selection, workerIndex) => {
        const { stdout } = await execFileAsync(
          process.execPath,
          [
            "node_modules/@playwright/test/cli.js",
            "test",
            "--config",
            "playwright.application.config.ts",
            "--list",
            "--reporter=json",
            ...selection,
          ],
          {
            env: {
              ...env,
              WASALX_E2E_SUBWORKER_INDEX: workerIndex?.toString(),
            },
            encoding: "utf8",
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
          },
        );
        return listedBrowserCases(JSON.parse(stdout), context, {
          includeTitlePath: true,
        });
      };
      const planned = await list(browserShardArguments(env));
      if (!env.WASALX_E2E_SHARD || context.role !== "tenant_owner")
        return planned;
      const workers = shardWorkerArguments(planned, 2);
      assert.equal(workers.length, 2);
      const selections = [];
      for (const [index, selection] of workers.entries()) {
        selections.push(await list(selection, index));
      }
      const workerCases = selections
        .flat()
        .sort((a, b) => a.id.localeCompare(b.id, "en"));
      assert.deepEqual(
        workerCases,
        planned,
        `Fixture workers must preserve the ${context.locale} ${env.WASALX_E2E_SHARD} Playwright selection`,
      );
      console.log(
        "Owner worker cases",
        context.locale,
        env.WASALX_E2E_SHARD,
        selections.map((cases) => cases.length),
      );
      return workerCases;
    },
  );
  return groups.map(({ start, end }) => results.slice(start, end).flat());
}

test("a case listed once for several projects keeps one identity per project", () => {
  const context = { locale: "ar", role: "tenant_owner" };
  const listed = (projects) =>
    listedBrowserCases(
      {
        errors: [],
        suites: [
          {
            title: "example.spec.ts",
            suites: [
              {
                title: "group",
                specs: [
                  {
                    id: `id-of-${projects[0]}`,
                    file: "example.fixture.ts",
                    title: "case",
                    tests: projects.map((projectName) => ({
                      projectName,
                      expectedStatus: "passed",
                    })),
                  },
                ],
              },
            ],
          },
        ],
      },
      context,
    ).map((row) => row.id);
  const full = listed(["desktop", "mobile-390"]);
  assert.equal(new Set(full).size, 2);
  assert.deepEqual(full, [...listed(["desktop"]), ...listed(["mobile-390"])]);
  // The run reporter builds the same identity from Playwright's own title path.
  const titlePath = ["", "desktop", "example.spec.ts", "group", "case"];
  assert.equal(full[0], browserCaseId(context, titlePath.slice(1)));
});

test("application E2E keeps retries disabled and shared fixture workers serial", async () => {
  const config = await read("playwright.application.config.ts");
  assert.match(config, /fullyParallel: false,/u);
  assert.match(config, /retries: 0,/u);
  assert.match(config, /workers: 1,/u);
});

test("runner ownership recognizes a bare sudo interpreter", () => {
  const file = "scripts/example.sh";
  assert(runsFile(`sudo bash ${file}`, file));
  assert(!runsFile(`sudo apt-get ${file}`, file));
  assert(!runsFile(`sudo -u x bash ${file}`, file));
});

test("application ownership rejects a shared spec moved out of hosted fixture mode", () => {
  const shared = "tests/e2e/meta-cost-statements.spec.ts";
  const english = "tests/e2e/application.spec.ts";
  const englishSplit = "tests/e2e/application-connections.spec.ts";
  const arabic = "tests/e2e/arabic.spec.ts";
  const arabicSplit = "tests/e2e/arabic-connections.spec.ts";
  const fixtureSpecs = new Map([
    ["en", new Set([english, englishSplit, shared])],
    ["ar", new Set([arabic, arabicSplit, shared])],
  ]);
  assert(hostedApplicationOwns(english, fixtureSpecs));
  assert(hostedApplicationOwns(englishSplit, fixtureSpecs));
  assert(hostedApplicationOwns(arabic, fixtureSpecs));
  assert(hostedApplicationOwns(arabicSplit, fixtureSpecs));
  assert(hostedApplicationOwns(shared, fixtureSpecs));
  fixtureSpecs.get("en").delete(englishSplit);
  assert(
    !hostedApplicationOwns(englishSplit, fixtureSpecs),
    "an unregistered English split spec has no hosted fixture owner",
  );
  fixtureSpecs.get("ar").delete(arabicSplit);
  assert(
    !hostedApplicationOwns(arabicSplit, fixtureSpecs),
    "an unregistered Arabic split spec has no hosted fixture owner",
  );
  fixtureSpecs.get("ar").delete(shared);
  assert(
    !hostedApplicationOwns(shared, fixtureSpecs),
    "a shared spec must be selected in Arabic too",
  );
  fixtureSpecs.get("en").delete(shared);
  assert(
    !hostedApplicationOwns(shared, fixtureSpecs),
    "a platform-only spec has no hosted fixture owner",
  );
});

const tofuFile = (file) =>
  /^infra\/terraform\/tests\/[^/]+\.tftest\.(?:hcl|json)$/u.test(file);

test("tracked tests belong to a named CI runner or the test allowlist", async (t) => {
  const tracked = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--",
      "tests",
      "infra/terraform/tests",
      "scripts",
      ".github/workflows",
      ":(glob)**/*.test.*",
      ":(glob)**/*.spec.*",
      ":(glob)**/*Test.java",
      ":(glob)**/*.rb",
      ":(glob)**/*.py",
      ":(glob)**/*.bats",
      ":(glob)**/test_*.sh",
      ":(glob)**/test-*.sh",
      ":(glob)**/*_test.sh",
      ":(glob)**/*-test.sh",
    ],
    {
      cwd: repository,
      encoding: "utf8",
      windowsHide: true,
    },
  )
    .split("\0")
    .filter(Boolean);
  const trackedSet = new Set(tracked);
  const testFiles = new Set(tracked.filter((file) => isSelectionTest(file)));
  // Some executable test files predate the naming conventions.
  for (const file of tracked.filter(
    (file) => /\.(?:py|rb)$/u.test(file) && !testFiles.has(file),
  )) {
    if (isSelectionTest(file, await read(file))) {
      testFiles.add(file);
    }
  }

  const units = new Set(discoverUnitTests(repository, tracked));
  const { scripts } = JSON.parse(await read("package.json"));
  const workflows = tracked.filter(
    (file) => file.startsWith(".github/workflows/") && /\.ya?ml$/u.test(file),
  );
  const workflowJobs = new Map(
    await Promise.all(
      workflows.map(async (file) => [file, parse(await read(file)).jobs]),
    ),
  );
  const jobs = {
    ...workflowJobs.get(".github/workflows/ci.yml"),
    ...workflowJobs.get(".github/workflows/scheduled.yml"),
  };
  const runText = (job) =>
    (job.steps ?? []).map((step) => step.run ?? "").join("\n");
  const ciCommands = [...workflowJobs.values()]
    .flatMap((workflow) => Object.values(workflow).map(runText))
    .join("\n");
  const ciScripts = new Set(
    commands(ciCommands)
      .map((command) => {
        const [exe, action, script] = words(command);
        return exe === "pnpm" && (action === "run" ? script : action);
      })
      .filter((script) => script && Object.hasOwn(scripts, script)),
  );
  const runnerNames = [...Object.keys(jobs), ...ciScripts];
  const runnerText = (runner) => {
    const job = jobs[runner];
    if (!job) return scripts[runner] ?? "";
    const calledJobs = workflowJobs.get(job.uses?.replace(/^\.\//u, ""));
    return calledJobs
      ? Object.values(calledJobs).map(runText).join("\n")
      : runText(job);
  };
  assert(
    runsFile(runnerText("checks"), "scripts/hosted-ci.mjs", "unit"),
    "The unit inventory must run in CI",
  );

  const unitWrappers = await Promise.all(
    [
      "tests/application-e2e-harness.test.mjs",
      "tests/ci-phase-admission.test.mjs",
      "tests/simulation-native-isolation.test.mjs",
    ]
      .filter((file) => units.has(file))
      .map(read),
  );
  const postgresHarness = "scripts/test-postgres-integration.mjs";
  const postgresSource = await read(postgresHarness);
  const postgresImports = new Set();
  if (runsFile(runnerText("integration"), postgresHarness, "--shard")) {
    postgresImports.add(postgresHarness);
    for (const entry of postgresImports) {
      for (const [, relative] of (await read(entry)).matchAll(
        /^import\s+(?:[^;]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']/gmu,
      )) {
        const dependency = posix.join(posix.dirname(entry), relative);
        if (dependency.startsWith("tests/") && trackedSet.has(dependency))
          postgresImports.add(dependency);
      }
    }
  }
  const [
    validation,
    zammadImage,
    zammadBrowser,
    application,
    identity,
    storybook,
    visualHarness,
    storybookRunner,
    applicationRunner,
  ] = await Promise.all(
    [
      "scripts/validate-infra.sh",
      "infra/docker/Dockerfile.zammad",
      "tests/zammad-image-browser-compat.test.mjs",
      "playwright.application.config.ts",
      "playwright.identity.config.ts",
      "playwright.storybook.config.ts",
      "tests/visual/inbox-synthetic.spec.ts",
      "scripts/storybook-visual-regression.mjs",
      "scripts/run-application-e2e.mjs",
    ].map(read),
  );
  const operatorRunner = await read("tests/hosted-platform-operator.mjs");
  const identityRunner = await read("tests/hosted-keycloak-identity.mjs");
  const applicationMatrix = jobs["application-e2e"].strategy.matrix;
  const ownerSuites = applicationMatrix.suite.filter(
    (suite) => suite.roles === "tenant_owner",
  );
  const ownerShardWeightsByLocale = new Map(
    (applicationMatrix.include ?? [])
      .filter((entry) => entry.locale && entry.owner_shard_weights)
      .map((entry) => [entry.locale, entry.owner_shard_weights]),
  );
  // The unsharded agent and auditor job also owns the role-independent public pages.
  const agentSuite = applicationMatrix.suite.find(
    (suite) => suite.roles === "agent,auditor",
  );
  assert(agentSuite, "Missing agent and auditor job");
  const ownerPlans = [];
  const argv = ["pnpm", "test:e2e"];
  const discoveryRequests = [];
  const localeRequestIndex = new Map();
  for (const locale of applicationMatrix.locale) {
    const env = {
      WASALX_E2E_LOCALES: locale,
      WASALX_E2E_ROLES: "tenant_owner",
      WASALX_E2E_PLATFORM_URL: "",
    };
    const baseline = discoveryRequests.length;
    discoveryRequests.push({ command: { argv, env } });
    const ownerShardWeights =
      ownerShardWeightsByLocale.get(locale) ?? ownerSuites[0].shard_weights;
    assert.match(
      ownerShardWeights,
      /^[1-9][0-9]*:[1-9][0-9]*:[1-9][0-9]*$/u,
      `Missing owner shard weights for ${locale}`,
    );
    const shards = ownerSuites.map((suite) => {
      const index = discoveryRequests.length;
      discoveryRequests.push({
        command: {
          argv,
          env: { ...env, PWTEST_SHARD_WEIGHTS: ownerShardWeights },
        },
        shard: suite.shard,
      });
      return { suite, index };
    });
    const roles = discoveryRequests.length;
    discoveryRequests.push({
      command: {
        argv,
        env: { ...env, WASALX_E2E_ROLES: `tenant_admin,${agentSuite.roles}` },
      },
    });
    localeRequestIndex.set(locale, { baseline, shards, roles });
  }
  const platformLocales = jobs["platform-operator-e2e"].strategy.matrix.locale;
  const platformRequestIndex = new Map();
  for (const locale of platformLocales) {
    platformRequestIndex.set(locale, discoveryRequests.length);
    discoveryRequests.push({
      command: {
        argv,
        env: {
          WASALX_E2E_LOCALES: locale,
          WASALX_E2E_ROLES: "tenant_owner",
          WASALX_E2E_PLATFORM_URL: "http://127.0.0.1/platform",
          WASALX_E2E_PLATFORM_STORAGE_STATE: "",
          WASALX_E2E_PLATFORM_TENANT_ID: "",
          WASALX_E2E_PLATFORM_TENANT_NAME: "",
          WASALX_E2E_PLATFORM_WORKER_KEY: "",
          WASALX_E2E_REUSE_SERVER: "",
        },
      },
    });
  }
  const discovered = await discoverBrowserCasesBatch(discoveryRequests);
  const fixtureSpecs = new Map(
    applicationMatrix.locale.map((locale) => {
      const { baseline, shards, roles } = localeRequestIndex.get(locale);
      const cases = discovered[baseline];
      assert(
        cases.every((row) => row.file !== transitionOperatorSpec),
        `Transition operator cases appeared in the ${locale} owner lane`,
      );
      const publicCases = cases.filter((row) => publicSiteSpecs.has(row.file));
      assert.deepEqual(
        new Set(publicCases.map((row) => row.project)),
        new Set(["desktop", "mobile-390", "tablet-820"]),
      );
      assert(publicCases.every((row) => row.expectedStatus === "passed"));
      const splitCases = shards.flatMap(({ suite, index }) => {
        const shardCases = discovered[index];
        ownerPlans.push({ locale, suite, cases: shardCases });
        return shardCases;
      });
      assert.deepEqual(
        splitCases.sort((a, b) => a.id.localeCompare(b.id, "en")),
        cases,
        `Owner shards must run every ${locale} case exactly once`,
      );
      const ownerCaptures = ownerPlans
        .filter((plan) => plan.locale === locale)
        .flatMap((plan) =>
          journeyCapturePaths(locale, "tenant-owner", plan.cases),
        );
      assert.deepEqual(
        ownerCaptures.sort(),
        journeyCapturePaths(locale).sort(),
        `Owner shards must verify every ${locale} capture exactly once`,
      );
      assertCaptureProducers(locale, "tenant-owner", splitCases);
      for (const { suite, cases } of ownerPlans.filter(
        (plan) => plan.locale === locale,
      )) {
        const dialogs = journeyCapturePaths(
          locale,
          "tenant-owner",
          cases,
        ).filter((path) =>
          /\/privacy-(?:deletion|legal-hold)-dialog-/u.test(path),
        );
        assert.equal(
          dialogs.length,
          suite.shard === 3 ? 8 : 0,
          `Owner-only privacy dialogs must run on ${locale} shard 3`,
        );
      }
      assert(
        applicationMatrix.suite.some((suite) =>
          suite.roles.split(",").includes("tenant_admin"),
        ),
      );
      const roleCases = discovered[roles];
      return [
        locale,
        new Set(
          [...cases, ...roleCases]
            .filter((row) => row.expectedStatus !== "skipped")
            .map((row) => posix.join("tests/e2e", row.file)),
        ),
      ];
    }),
  );
  await t.test(
    "platform captures and operator tablet cases are discoverable without fixture files",
    () => {
      for (const locale of platformLocales) {
        const cases = discovered[platformRequestIndex.get(locale)];
        assertCaptureProducers(locale, "platform", cases);
        assert(
          cases.every(
            (row) =>
              !publicSiteSpecs.has(row.file) && row.expectedStatus === "passed",
          ),
        );
        const tabletCases = cases.filter((row) => row.project === "tablet-820");
        assert(
          tabletCases.some(
            (row) =>
              row.file === transitionOperatorSpec &&
              row.title.startsWith(
                "operator lost-response recovery keeps exact intent",
              ),
          ),
        );
        const costTablet = cases.filter(
          (row) =>
            row.title ===
            "tablet operator reassesses the final simulated cost effect",
        );
        assert.deepEqual(
          costTablet.map((row) => [row.file, row.project]),
          [["meta-cost-operator.spec.ts", "tablet-820"]],
        );
        const discoveredCounts = new Map();
        for (const row of cases) {
          const key = `${row.file}/${row.project}`;
          discoveredCounts.set(key, (discoveredCounts.get(key) ?? 0) + 1);
        }
        assert.deepEqual(
          discoveredCounts,
          expectedOperatorCases,
          `Operator runner expected case counts must match discovered ${locale} cases`,
        );
      }
    },
  );
  await t.test(
    "owner fixture shards reserve two minutes of planned job time",
    async () => {
      const { application_owner_planning: timing, jobs: measurements } =
        JSON.parse(await read(".github/ci-timings.json"));
      const splitParentKey = (key) => {
        const match =
          /^([^/]+)\/(application|arabic|meta-account-transition-execution|public-site)(?:-[a-z0-9-]+)?\.spec\.ts$/u.exec(
            key,
          );
        return match ? `${match[1]}/${match[2]}.spec.ts` : null;
      };
      const localeFamilyTotals = new Map();
      const localeSplitParents = new Map();
      for (const locale of new Set(ownerPlans.map((plan) => plan.locale))) {
        const { groups } = timing[locale];
        const counts = Map.groupBy(
          ownerPlans
            .filter((plan) => plan.locale === locale)
            .flatMap((plan) => plan.cases),
          ({ project, file }) => project + "/" + file,
        );
        const totals = new Map();
        const unmeasuredParents = new Set();
        for (const [key, group] of counts) {
          const parentKey = splitParentKey(key);
          if (!parentKey) continue;
          totals.set(parentKey, (totals.get(parentKey) ?? 0) + group.length);
          if (key !== parentKey && groups[key] === undefined)
            unmeasuredParents.add(parentKey);
        }
        localeFamilyTotals.set(locale, totals);
        localeSplitParents.set(locale, unmeasuredParents);
      }
      const plans = ownerPlans.map(({ locale, suite, cases }) => {
        assert(
          Number.isSafeInteger(suite.timeout_minutes) &&
            suite.timeout_minutes > 0,
          "Missing owner shard timeout",
        );
        const limitMs = suite.timeout_minutes * 60_000;
        const { samples, groups } = timing[locale];
        assert(
          samples.length >= 5,
          "Missing owner timing samples for " + locale,
        );
        const shardIndex = suite.shard - 1;
        const leg = `${locale}, tenant_owner, shard ${suite.shard}/3`;
        const wallTimes = measurements["application-e2e"].legs[leg].samples;
        assert.deepEqual(
          samples.map(([run, jobs]) => [run, jobs[shardIndex]]),
          wallTimes.map(({ run, job }) => [run, job]),
          "Planning and wall-time samples differ for " + leg,
        );
        const counts = Map.groupBy(
          cases,
          ({ project, file }) => project + "/" + file,
        );
        const familyTotals = localeFamilyTotals.get(locale);
        const unmeasuredParents = localeSplitParents.get(locale);
        const plannedMs = samples.map(([, , overhead], index) => {
          const overheadMs = overhead[shardIndex];
          assert(
            Number.isSafeInteger(overheadMs) &&
              overheadMs >= 0 &&
              overheadMs <= wallTimes[index].seconds * 1_000,
            "Invalid job overhead for " + leg,
          );
          return (
            overheadMs +
            [...counts].reduce((total, [key, group]) => {
              const observations = groups[key];
              const parentKey = splitParentKey(key);
              if (
                parentKey &&
                unmeasuredParents.has(parentKey) &&
                groups[parentKey] &&
                (observations === undefined || key === parentKey)
              ) {
                const parentObservations = groups[parentKey];
                assert(
                  parentObservations.length === samples.length &&
                    parentObservations[index],
                  "Missing timing for " + parentKey,
                );
                const [parentMeasuredCount, parentDurationMs] =
                  parentObservations[index];
                assert(
                  [parentMeasuredCount, parentDurationMs].every(
                    (value) => Number.isSafeInteger(value) && value >= 0,
                  ),
                  "Invalid timing for " + parentKey,
                );
                assert(
                  parentMeasuredCount > 0,
                  "Invalid parent baseline count for " + parentKey,
                );
                const totalFamilyCases = familyTotals.get(parentKey);
                const excessCases = Math.max(
                  0,
                  totalFamilyCases - parentMeasuredCount,
                );
                const proratedMs = Math.ceil(
                  (parentDurationMs * group.length) / parentMeasuredCount,
                );
                const excessPenaltyMs =
                  excessCases > 0
                    ? Math.ceil(
                        (excessCases *
                          timing.unmeasured_case_ms *
                          group.length) /
                          totalFamilyCases,
                      )
                    : 0;
                return total + proratedMs + excessPenaltyMs;
              }
              const [measuredCount, durationMs] = observations?.[index] ?? [
                0, 0,
              ];
              assert(
                observations === undefined ||
                  (observations.length === samples.length &&
                    observations[index]),
                "Missing timing for " + key,
              );
              assert(
                [measuredCount, durationMs].every(
                  (value) => Number.isSafeInteger(value) && value >= 0,
                ),
                "Invalid timing for " + key,
              );
              return (
                total +
                durationMs +
                Math.max(0, group.length - measuredCount) *
                  timing.unmeasured_case_ms
              );
            }, 0)
          );
        });
        return {
          locale,
          shard: suite.shard,
          cases: cases.length,
          plannedSeconds: plannedMs.map((ms) => Math.ceil(ms / 1_000)),
          spareSeconds: Math.floor((limitMs - Math.max(...plannedMs)) / 1_000),
        };
      });
      console.log("Owner fixture shard plans", JSON.stringify(plans));
      const overBudget = plans.filter(({ spareSeconds }) => spareSeconds < 120);
      assert.deepEqual(
        overBudget,
        [],
        "Owner fixture shards must leave at least 120 seconds under the job cap",
      );
    },
  );
  const runsTofu =
    /^\s+"\$\{TOFU\[@\]\}" -chdir=infra\/terraform test -no-color$/mu.test(
      validation,
    ) && /^run_terraform_tests$/mu.test(validation);
  const dockerSmoke = "scripts/test-docker-stack.sh";
  const smokeSource = await read(dockerSmoke);
  const keycloakImage = await read("Dockerfile.foundation-keycloak");

  function runnerRuns(runner, file) {
    const command = runnerText(runner);
    if (runsFile(command, file)) return true;
    switch (runner) {
      case "checks":
        return (
          (file === "tests/installer-dev-recreatability.test.mjs" &&
            runsFile(command, dockerSmoke, "--smoke-model") &&
            runsFile(smokeSource, file)) ||
          (file.endsWith(".py") &&
            unitWrappers.some(
              (source) =>
                referencesFile(source, file) ||
                referencesFile(source, file.replace(/^tests\//u, "./")),
            ))
        );
      case "dev-install-dryrun":
        return (
          file === "scripts/dev-install/startup-preflight.test.mjs" &&
          runsFile(command, dockerSmoke, "--preflight") &&
          runsFile(smokeSource, file)
        );
      case "infra-validate":
        return (
          commands(command).includes("bash scripts/validate-infra.sh") &&
          (runsFile(validation, file) || (runsTofu && tofuFile(file)))
        );
      case "integration":
        return (
          postgresImports.has(file) ||
          (postgresImports.has(postgresHarness) &&
            file === "tests/postgres-load-recovery.test.mjs" &&
            postgresSource.includes(
              'process.execPath,["--test","tests/postgres-load-recovery.test.mjs"]',
            ))
        );
      case "images": {
        if (file.endsWith("Test.java")) {
          const type = posix.basename(file, ".java");
          return (
            runsFile(command, "scripts/release/images-by-digest.py", "build") &&
            keycloakImage.includes(
              `COPY ${posix.dirname(file)}/ /build/src/`,
            ) &&
            keycloakImage.includes(`/build/src/${type}.java`) &&
            keycloakImage.includes(`.${type} \\`)
          );
        }
        const copiedPath = `/tmp/${posix.basename(file)}`;
        return (
          runsFile(command, "scripts/release/images-by-digest.py", "build") &&
          zammadImage
            .split(/\r?\n/u)
            .some(
              (line) =>
                line.startsWith("COPY ") &&
                line.endsWith(` ${file} ${copiedPath}`),
            ) &&
          zammadImage.includes(`RUN bundle exec ruby ${copiedPath} `)
        );
      }
      case "test:unit":
        return isTestFile(file) && runsFile(command, "scripts/test-unit.mjs");
      case "zammad-compatibility":
        return (
          runsFile(command, zammadBrowserSpec) &&
          (referencesFile(zammadBrowser, file) ||
            (posix.dirname(file) === "tests" &&
              referencesFile(zammadBrowser, posix.basename(file))))
        );
      case "application-e2e":
        return (
          runsFile(command, "scripts/run-application-e2e.mjs") &&
          referencesFile(
            applicationRunner,
            "playwright.application.config.ts",
          ) &&
          referencesFile(application, "./tests/e2e") &&
          hostedApplicationOwns(file, fixtureSpecs)
        );
      case "platform-operator-e2e":
        return (
          runsFile(command, "tests/hosted-platform-operator.mjs") &&
          referencesFile(operatorRunner, "playwright.application.config.ts") &&
          referencesFile(application, "./tests/e2e") &&
          posix.dirname(file) === "tests/e2e" &&
          referencesFile(operatorRunner, posix.basename(file)) &&
          referencesFile(application, posix.basename(file))
        );
      case "test:e2e":
        return (
          runsFile(command, "scripts/run-application-e2e.mjs") &&
          referencesFile(
            applicationRunner,
            "playwright.application.config.ts",
          ) &&
          referencesFile(application, "./tests/e2e") &&
          posix.dirname(file) === "tests/e2e" &&
          referencesFile(application, posix.basename(file))
        );
      case "keycloak-identity":
        return (
          runsFile(command, "tests/hosted-keycloak-identity.mjs") &&
          referencesFile(identityRunner, "playwright.identity.config.ts") &&
          referencesFile(identity, "./tests/e2e") &&
          posix.dirname(file) === "tests/e2e" &&
          referencesFile(identity, posix.basename(file))
        );
      case "storybook":
        return (
          referencesFile(storybookRunner, "playwright.storybook.config.ts") &&
          referencesFile(storybook, "./tests/visual") &&
          commands(command).some(
            (line) =>
              runsFile(
                line,
                "scripts/storybook-visual-regression.mjs",
                "--require-browser",
              ) &&
              (words(line).includes(file) ||
                (words(line).includes("tests/visual/inbox-synthetic.spec.ts") &&
                  referencesFile(visualHarness, file))),
          )
        );
      case "test:visual":
        return (
          runsFile(command, "scripts/storybook-visual-regression.mjs") &&
          referencesFile(storybookRunner, "playwright.storybook.config.ts") &&
          referencesFile(storybook, "./tests/visual") &&
          ((posix.dirname(file) === "tests/visual" &&
            /\.spec\.[cm]?[jt]sx?$/u.test(file)) ||
            referencesFile(visualHarness, file))
        );
      default:
        return false;
    }
  }

  const ciRuns = (file) =>
    units.has(file) || runnerNames.some((runner) => runnerRuns(runner, file));
  const missing = [...testFiles].filter(
    (file) => !ciRuns(file) && !Object.hasOwn(unitAllowlist, file),
  );
  const stale = Object.entries(unitAllowlist)
    .filter(
      ([file, { reason }]) =>
        !testFiles.has(file) ||
        units.has(file) ||
        (/^not run in CI:/u.test(reason) && ciRuns(file)),
    )
    .map(([file]) => file);
  const invalid = Object.entries(unitAllowlist)
    .filter(([file, { runner, reason }]) => {
      if (
        typeof runner !== "string" ||
        typeof reason !== "string" ||
        !reason.trim() ||
        /[\r\n]/u.test(reason)
      )
        return true;
      if (runnerNames.includes(runner))
        return (
          /^not run in CI:/u.test(reason.trimStart()) ||
          !runnerRuns(runner, file)
        );
      return (
        !/^not run in CI: \S/u.test(reason) ||
        !(runnerRuns(runner, file) || runsFile(runner, file))
      );
    })
    .map(([file]) => file);
  assert.deepEqual(
    { missing, stale, invalid },
    { missing: [], stale: [], invalid: [] },
  );
});

function checkApplicationE2eCommand(script) {
  const nodeCommands = commands(script)
    .map(words)
    .filter((args) => args[0] === "node");
  assert.deepEqual(nodeCommands, [
    ["node", "--test", "tests/application-e2e-harness.test.mjs"],
    ["node", "scripts/run-application-e2e.mjs"],
  ]);
}

test("application E2E runs only its explicit harness before Playwright", async () => {
  const script = JSON.parse(await read("package.json")).scripts["test:e2e"];
  checkApplicationE2eCommand(script);
  assert.throws(() =>
    checkApplicationE2eCommand(
      script.replace(" tests/application-e2e-harness.test.mjs", ""),
    ),
  );
});
