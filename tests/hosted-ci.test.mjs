import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { performance } from "node:perf_hooks";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { planSelection } from "../scripts/ci-selection.mjs";
import { migrationFetchArguments } from "../.github/check-migration-numbers.mjs";
import {
  assertSeedStep,
  branchFilter,
  cacheKeySources,
  cacheSave,
  ciDiffEvents,
  conditionResult,
  eventContext,
  expandedSteps,
  expressionValue,
  fullDispatch,
  fullSuiteCondition,
  fullSuiteEvents,
  fullSuiteJobs,
  gateJobs,
  hasIndependentWindow,
  mapWithConcurrency,
  nodeSetup,
  positiveSafeInteger,
  prOnlySelectedJobs,
  qualificationJobs,
  reachable,
  read,
  readLocalActions,
  readWorkflows,
  repository,
  requiredPrJobs,
  runsFile,
  runWorkflowScript,
  runWorkflowScriptAsync,
  sampleRunKeys,
  selectedPrJobs,
  tier3Events,
  validateJobSamples,
  validateObservedRunRange,
  words,
  workflowEvents,
  workflowTriggers,
} from "./hosted-ci-support.mjs";

function runGateJqBatch(script, cases) {
  const match = script.match(
    /jq -er --arg event "\$EVENT" --arg tier3 "\$TIER3" --arg maintenance "\$MAINTENANCE" --arg draft "\$DRAFT" '([\s\S]+?)' <<< "\$REQUIRED_JOBS"/u,
  );
  assert(match, "ci-gate must embed its jq verification program");
  const program = match[1];
  const batchProgram = `map(. as $c | $c.event as $event | $c.tier3 as $tier3 | ($c.maintenance // "false") as $maintenance | ($c.draft // "false") as $draft | try ($c.needs | (${program}) | {ok: true, value: .}) catch {ok: false, error: .})`;
  const result = spawnSync("jq", ["-c", batchProgram], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("migration number fetch preserves shallow CI mode and complete local repositories", () => {
  const common = ["fetch", "--no-tags"];
  assert.deepEqual(migrationFetchArguments(true), [
    ...common,
    "--depth=1",
    "--refmap=",
    "origin",
    "refs/heads/main",
  ]);
  assert.deepEqual(migrationFetchArguments(false), [
    ...common,
    "--refmap=",
    "origin",
    "refs/heads/main",
  ]);
});

test("PR runner slots bound each group's queue and isolate non-PR runs", async () => {
  const directory = ".github/workflows";
  const files = (await readdir(join(repository, directory))).filter((file) =>
    /\.ya?ml$/u.test(file),
  );
  const locks = new Set([
    "ci.yml:publish",
    "scheduled.yml:aliases",
    "scheduled.yml:mirror-images",
    "scheduled.yml:nightly-guard",
    "scheduled.yml:seed-caches",
    "scheduled.yml:seed-zammad-cache",
  ]);
  const queues = new Map(
    Object.entries({
      "ci.yml:clamav-runtime": [["clamav"], "clamav"],
    }),
  );
  const fullSuiteQueues = new Map(
    Object.entries({
      "ci.yml:integration": "postgres",
      "ci.yml:integration-coverage": "integration-coverage",
      "ci.yml:portal-browser-build": "portal-browser-build",
      "ci.yml:portal-integration": "portal-integration",
      "ci.yml:platform-operator-e2e": "platform-operator-e2e",
      "ci.yml:storybook": "storybook",
      "ci.yml:keycloak-identity": "keycloak-identity",
      "ci.yml:zammad-compatibility": "zammad-compatibility",
      "ci.yml:zammad-source-checks": "zammad-source-checks",
      "ci.yml:zammad-database-upgrade": "zammad-upgrade",
    }),
  );
  const slotUsers = new Map();
  const jobDependencies = new Map();
  for (const file of files) {
    const { jobs, on } = parse(await read(join(directory, file)));
    for (const [id, job] of Object.entries(jobs)) {
      const name = file + ":" + id;
      jobDependencies.set(
        name,
        [job.needs ?? []].flat().map((need) => file + ":" + need),
      );
      if (job.uses) assert.equal(job["runs-on"], undefined, name);
      else
        assert(
          job["runs-on"],
          name + " must run on a runner or call a reusable workflow",
        );
      if (locks.has(name)) continue;
      if (fullSuiteQueues.has(name)) {
        const suffix = job.strategy
          ? "{0}-{1}', github.run_id, strategy.job-index"
          : "{0}', github.run_id";
        const group =
          "${{ format('non-pr-" +
          fullSuiteQueues.get(name) +
          "-" +
          suffix +
          ") }}";
        assert.deepEqual(job.concurrency, { group, queue: "max" }, name);
        fullSuiteQueues.delete(name);
        continue;
      }
      if (!queues.has(name)) {
        assert.equal(job.concurrency, undefined, name);
        continue;
      }
      const [slots, nonPr, route] = queues.get(name);
      const slot = "wasalx-pr-" + slots[0];
      let group = route ?? slot;
      if (nonPr) {
        const fallback = job.strategy
          ? "{0}-{1}', github.run_id, strategy.job-index"
          : "{0}', github.run_id";
        group =
          "${{ github.event_name == 'pull_request' && " +
          (route ?? "'" + slot + "'") +
          " || format('non-pr-" +
          nonPr +
          "-" +
          fallback +
          ") }}";
      } else {
        assert(
          job.if?.includes("github.event_name == 'pull_request'") ||
            Object.keys(workflowTriggers(on)).every(
              (event) => event === "pull_request",
            ),
          name,
        );
      }
      assert.deepEqual(job.concurrency, { group, queue: "max" }, name);
      const strategy = job.strategy;
      const parallel = strategy?.["max-parallel"] ?? 1;
      const prParallel = Number.isInteger(parallel)
        ? parallel
        : Number(
            parallel.match(
              /github\.event_name == 'pull_request' && (\d+) \|\|/u,
            )?.[1],
          );
      assert(Number.isInteger(prParallel) && prParallel > 0, name);
      for (const key of new Set(slots)) {
        const legs =
          slots.length === 1 && strategy
            ? prParallel
            : slots.filter((value) => value === key).length;
        if (!slotUsers.has(key)) slotUsers.set(key, []);
        slotUsers.get(key).push({
          job: name,
          pending: Math.min(legs, prParallel),
        });
      }
      queues.delete(name);
    }
  }
  assert.deepEqual([...queues.keys()], []);
  assert.deepEqual([...fullSuiteQueues.keys()], []);
  assert.equal(slotUsers.size, 1);
  const dependsOn = (job, upstream) =>
    (jobDependencies.get(job) ?? []).some(
      (need) => need === upstream || dependsOn(need, upstream),
    );
  const overlap = (first, second) =>
    !dependsOn(first.job, second.job) && !dependsOn(second.job, first.job);
  const maximumPending = ([first, ...rest]) =>
    first
      ? Math.max(
          maximumPending(rest),
          first.pending +
            maximumPending(rest.filter((next) => overlap(first, next))),
        )
      : 0;
  const openPullRequestCeiling = 80;
  for (const [slot, users] of slotUsers) {
    const pending = maximumPending(users) * openPullRequestCeiling;
    assert(pending < 100, slot + " can queue " + pending + " jobs");
  }
});

function simultaneousMatrixLegs(strategy, job) {
  if (!strategy) return 1;
  const limit = strategy["max-parallel"];
  let maxParallel = limit;
  if (typeof limit === "string") {
    assert.match(
      limit,
      /^\$\{\{ (?:github\.event_name == '[a-z_]+' && [1-9]\d* \|\| )+[1-9]\d* \}\}$/u,
      job,
    );
    maxParallel = Math.max(...limit.match(/\d+/gu).map(Number));
  }
  assert(
    limit === undefined ||
      (Number.isSafeInteger(maxParallel) && maxParallel > 0),
    job + " needs a positive matrix cap",
  );
  const { matrix } = strategy;
  // An expression can expand to any number of rows, regardless of its source length.
  if (typeof matrix === "string" || typeof matrix?.include === "string") {
    assert(maxParallel, job + " needs a max-parallel cap for a dynamic matrix");
    return maxParallel;
  }
  assert(
    matrix && typeof matrix === "object" && !Array.isArray(matrix),
    job + " must declare a matrix",
  );
  assert(
    matrix.include === undefined || Array.isArray(matrix.include),
    job + " must declare an include list",
  );
  const axes = Object.entries(matrix).filter(
    ([key]) => key !== "include" && key !== "exclude",
  );
  assert(
    axes.every(([, values]) => Array.isArray(values)),
    job + " needs an inspectable matrix",
  );
  // Include rows can add legs. Exclusions can only reduce the bound.
  const legs =
    (axes.length
      ? axes.reduce((count, [, values]) => count * values.length, 1)
      : 0) + (matrix.include?.length ?? 0);
  return maxParallel ? Math.min(legs, maxParallel) : legs;
}

function runnerBound(workflows, file, callers = []) {
  assert(!callers.includes(file), "Recursive reusable workflow call: " + file);
  const workflow = workflows.get(file);
  assert(workflow, "Workflow cannot be inspected: " + file);
  return Object.entries(workflow.jobs).reduce((total, [id, job]) => {
    const name = file + ":" + id;
    const legs = simultaneousMatrixLegs(job.strategy, name);
    if (job["runs-on"]) return total + legs;
    const called = job.uses?.match(
      /^\.\/\.github\/workflows\/([\w-]+\.ya?ml)$/u,
    )?.[1];
    assert(called, name + " needs a local, inspectable reusable workflow");
    return total + legs * runnerBound(workflows, called, [...callers, file]);
  }, 0);
}

function assertRunnerPool(workflows, file, pool) {
  const bound = runnerBound(workflows, file);
  assert(
    bound < pool,
    file + " can run " + bound + " jobs against a runner pool of " + pool,
  );
}

test("Each hosted workflow run fits below the runner pool", async (t) => {
  const directory = ".github/workflows";
  const files = (await readdir(join(repository, directory))).filter((file) =>
    /\.ya?ml$/u.test(file),
  );
  const workflows = new Map(
    await Promise.all(
      files.map(async (file) => [
        file,
        parse(await read(directory + "/" + file)),
      ]),
    ),
  );
  const { runnerPoolSize: pool } = JSON.parse(
    await read("scripts/hosted-ci-config.json"),
  );
  assert(Number.isSafeInteger(pool) && pool > 0);
  for (const file of files) assertRunnerPool(workflows, file, pool);

  const runner = {
    "runs-on": "ubuntu-24.04",
    strategy: { matrix: { platform: ["first", "second"] } },
  };
  const fixed = new Map([
    [
      "caller.yml",
      {
        jobs: {
          call: {
            uses: "./.github/workflows/called.yml",
            strategy: { matrix: { suite: [1, 2] } },
          },
        },
      },
    ],
    ["called.yml", { jobs: { runner } }],
  ]);
  assertRunnerPool(fixed, "caller.yml", 5);
  assert.throws(
    () => assertRunnerPool(fixed, "caller.yml", 4),
    (failure) => {
      t.diagnostic(failure.message);
      return /caller\.yml can run 4 jobs against a runner pool of 4/u.test(
        failure.message,
      );
    },
  );
  runner.strategy.matrix = "${{ fromJSON(needs.changes.outputs.matrix) }}";
  assert.throws(
    () => runnerBound(fixed, "caller.yml"),
    /needs a max-parallel cap for a dynamic matrix/u,
  );
  runner.strategy["max-parallel"] = 1;
  assert.equal(runnerBound(fixed, "caller.yml"), 2);
});

for (const target of ["runner", "caller"]) {
  test(
    "Dynamic matrix includes require a parallel bound on a reusable " + target,
    () => {
      const runner = {
        "runs-on": "ubuntu-24.04",
        strategy: { matrix: { shard: [1, 2] } },
      };
      const caller = {
        uses: "./.github/workflows/called.yml",
        strategy: { matrix: { suite: [1, 2] } },
      };
      const workflows = new Map([
        ["caller.yml", { jobs: { caller } }],
        ["called.yml", { jobs: { runner } }],
      ]);
      const job = target === "runner" ? runner : caller;
      job.strategy.matrix = {
        include: "${{ fromJSON(needs.changes.outputs.rows) }}",
      };
      assert.throws(
        () => runnerBound(workflows, "caller.yml"),
        /needs a max-parallel cap for a dynamic matrix/u,
        target + " must reject a dynamic include without max-parallel",
      );
      job.strategy["max-parallel"] = 90;
      assert.equal(runnerBound(workflows, "caller.yml"), 180);
      assert.throws(
        () => assertRunnerPool(workflows, "caller.yml", 180),
        /can run 180 jobs/u,
      );
      job.strategy["max-parallel"] = 89;
      assertRunnerPool(workflows, "caller.yml", 180);
    },
  );
}

test("CI dispatch uses a single entry point without a ref probe", async () => {
  const files = await readdir(join(repository, ".github/workflows"));
  assert(
    !files.includes("ci-branch-dispatch.yml"),
    "Remove the separate branch dispatcher",
  );
  const { on } = parse(await read(".github/workflows/ci.yml"));
  assert(Object.hasOwn(on, "workflow_dispatch"));
  assert(!Object.hasOwn(on, "workflow_call"));
});

test("A third dispatch preserves the active run and pending full qualification", async () => {
  const { concurrency } = parse(await read(".github/workflows/ci.yml"));
  const format = concurrency.group.match(
    /workflow_dispatch' && format\('([^']+)', github\.ref\)/u,
  )?.[1];
  assert.equal(format, "ci-dispatch-{0}");
  assert.equal(
    concurrency["cancel-in-progress"],
    "${{ github.event_name == 'pull_request' }}",
  );
  // GitHub folds group names and replaces the pending run in a single-slot queue.
  const group = (request) =>
    format.replace("{0}", "refs/heads/" + request.ref).toLowerCase();
  const queue = concurrency.queue ?? "single";
  const mode =
    queue.match(/workflow_dispatch' && '(max|single)'/u)?.[1] ?? queue;
  const pendingSlots = mode === "max" ? 100 : 1;
  const retained = [];
  const expected = [];
  for (const [ref, arrivingRef, maintenance] of [
    ["main", "main", true],
    ["main", "main", false],
    ["main", "Main", true],
    ["main", "Main", false],
    ["Main", "main", true],
    ["Main", "main", false],
    ["topic/QA", "topic/qa", false],
    ["topic/qa", "topic/QA", true],
  ]) {
    const active = { ref, revision: 1, maintenance_only: false };
    const full = { ref, revision: 2, maintenance_only: false };
    const third = {
      ref: arrivingRef,
      revision: 3,
      maintenance_only: maintenance,
    };
    const waiting = [full, third].filter(
      (request) => group(request) === group(active),
    );
    retained.push([active, ...waiting.slice(-pendingSlots)]);
    expected.push([active, full, third]);
  }
  assert.deepEqual(
    retained,
    expected,
    "A later dispatch must not evict a pending full qualification",
  );
});

test("GitHub Actions workflow display names are unique", async () => {
  const directory = ".github/workflows";
  const names = new Map();
  for (const file of await readdir(join(repository, directory))) {
    if (!/\.ya?ml$/u.test(file)) continue;
    const { name } = parse(await read(join(directory, file)));
    assert(
      typeof name === "string" && name.trim(),
      file + " must have a display name",
    );
    assert(
      !names.has(name),
      file +
        " and " +
        names.get(name) +
        " share the display name " +
        JSON.stringify(name),
    );
    names.set(name, file);
  }
});

test("release evidence records immutable operation inputs", async () => {
  const helper = await read("scripts/release/image-manifest.sh");
  assert.match(helper, /record_input_identity\s*\(\)/u);
  assert.match(helper, /local operation=\$\{1:\?operation is required\}/u);
  assert.match(
    helper,
    /workflowSha.*commit.*subjectSha.*ref.*job.*step.*run.*attempt/isu,
  );
  assert.match(helper, /INPUT_IDENTITY_SUBJECT_SHA-\$commit/u);
  assert.match(helper, /Missing workflow ref for input identity/u);
});

test("installer and alias operations record input and successful result identities", async () => {
  const ci = parse(await read(".github/workflows/ci.yml"));
  const scheduled = parse(await read(".github/workflows/scheduled.yml"));
  const installer = ci.jobs["installer-portal"].steps;
  const installerInput = installer.find(
    (step) => step.name === "Record installer input identity",
  );
  const installerBuild = installer.find(
    (step) => step.name === "Build from the verified Git archive",
  );
  const installerResult = installer.find(
    (step) => step.name === "Record installer result identity",
  );
  assert(installerInput);
  assert(installerBuild);
  assert(installerResult);
  assert.equal(installerResult.if, "${{ success() }}");
  assert(installer.indexOf(installerInput) < installer.indexOf(installerBuild));
  assert(
    installer.indexOf(installerBuild) < installer.indexOf(installerResult),
  );
  assert.match(
    installerResult.run,
    /record_input_identity installer-portal:success/u,
  );

  const aliases = scheduled.jobs.aliases.steps;
  const aliasInput = aliases.find(
    (step) => step.name === "Record alias input identity",
  );
  const aliasValidation = aliases.find(
    (step) =>
      step.name === "Validate the publishing attempt and full source receipt",
  );
  const aliasMove = aliases.find(
    (step) => step.name === "Move only fast-forward aliases",
  );
  const aliasResult = aliases.find(
    (step) => step.name === "Record alias result identity",
  );
  assert(aliasInput);
  assert(aliasValidation);
  assert(aliasMove);
  assert(aliasResult);
  assert.equal(
    aliasInput.env.SOURCE_SHA,
    "${{ github.event.workflow_run.head_sha }}",
  );
  assert.match(aliasInput.run, /INPUT_IDENTITY_SUBJECT_SHA="\$SOURCE_SHA"/u);
  assert.equal(aliasResult.if, "steps.publication.outputs.ready == 'true'");
  assert(aliases.indexOf(aliasInput) < aliases.indexOf(aliasValidation));
  assert(aliases.indexOf(aliasValidation) < aliases.indexOf(aliasMove));
  assert(aliases.indexOf(aliasMove) < aliases.indexOf(aliasResult));
  assert.match(aliasResult.run, /record_input_identity image-alias:success/u);
});

test("CodeQL covers main pushes and Tier 3 within its measured budget", async () => {
  const ci = parse(await read(".github/workflows/ci.yml"));
  const scheduled = parse(await read(".github/workflows/scheduled.yml"));
  const tier3Codeql = ci.jobs.codeql;
  const pushCodeql = scheduled.jobs.codeql;
  assert.deepEqual(scheduled.on.push.branches, ["main"]);
  assert.match(
    pushCodeql.if,
    /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/u,
  );
  assert.equal(tier3Codeql.if, fullSuiteCondition);
  assert.doesNotMatch(tier3Codeql.if, /github\.event_name == 'push'/u);
  assert.equal(
    tier3Codeql.strategy["max-parallel"],
    "${{ github.event_name == 'schedule' && 3 || 5 }}",
  );
  assert.equal(pushCodeql.strategy["max-parallel"], 5);
  const expectedLanguages = [
    "actions",
    "java-kotlin",
    "javascript-typescript",
    "python",
    "ruby",
  ];
  const { codeql } = JSON.parse(await read(".github/ci-timings.json"));
  const expectedTimeout = Math.max(3, Math.ceil(codeql.p95_minutes * 1.5));
  for (const job of [tier3Codeql, pushCodeql]) {
    assert.deepEqual(job.strategy.matrix.language, expectedLanguages);
    assert.equal(job["timeout-minutes"], expectedTimeout);
    assert.equal(job.env.CODEQL_OVERLAY_DATABASE_MODE, "none");
  }
});

test("reusable workflows inherit only the events that can reach their callers", () => {
  const workflows = parse(`
scalar.yml:
  on: pull_request
  jobs:
    publish: {uses: ./.github/workflows/leaf.yml, if: "github.event_name == 'push'"}
list.yml:
  on: [push, pull_request]
  jobs:
    publish: {uses: ./.github/workflows/middle.yml, if: "github.event_name != 'pull_request'"}
middle.yml:
  on: workflow_call
  jobs:
    publish: {uses: ./.github/workflows/leaf.yml}
leaf.yml:
  on: {workflow_call: null, schedule: null}
  jobs: {}
`);
  for (const workflow of Object.values(workflows))
    workflow.on = workflowTriggers(workflow.on);
  const events = workflowEvents(workflows);
  assert.deepEqual([...events["scalar.yml"]], ["pull_request"]);
  assert.deepEqual([...events["list.yml"]], ["push", "pull_request"]);
  assert.deepEqual([...events["middle.yml"]], ["push"]);
  assert.deepEqual([...events["leaf.yml"]], ["schedule", "push"]);
});

test("reusable workflow calls respect excluded PR activity types", () => {
  const workflows = {
    "caller.yml": {
      on: { pull_request: { types: ["opened"] } },
      jobs: {
        call: {
          uses: "./.github/workflows/leaf.yml",
          if: "github.event.action == 'closed'",
        },
      },
    },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  workflows["caller.yml"].on.pull_request.types.push("closed");
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("reusable workflow calls propagate fixed inputs and defaults", () => {
  const workflows = {
    "caller.yml": {
      on: { pull_request: null },
      jobs: {
        call: {
          uses: "./.github/workflows/middle.yml",
          with: { enabled: false },
        },
      },
    },
    "middle.yml": {
      on: {
        workflow_call: {
          inputs: { enabled: { type: "boolean", default: false } },
        },
      },
      jobs: {
        call: { uses: "./.github/workflows/leaf.yml", if: "inputs.enabled" },
      },
    },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  workflows["caller.yml"].jobs.call.with = {};
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  workflows["caller.yml"].jobs.call.with.enabled = true;
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("reusable workflow calls respect PR base branch filters", () => {
  const caller = {
    on: { pull_request: { branches: ["main"] } },
    jobs: {
      call: {
        uses: "./.github/workflows/leaf.yml",
        if: "github.base_ref == 'release'",
      },
    },
  };
  const workflows = {
    "caller.yml": caller,
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  caller.on.pull_request.branches.push("release");
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  // The trigger is case-sensitive, but the guard accepts every spelling of release.
  assert(!branchFilter(["**", "!release*"])("release"));
  const release = "[rR][eE][lL][eE][aA][sS][eE]";
  caller.on.pull_request = { branches: ["**", "!" + release + "*"] };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  assert(!branchFilter(undefined, ["release"])("release"));
  caller.on.pull_request = { "branches-ignore": [release] };
  caller.jobs.call.if = "github.event.pull_request.base.ref == 'release'";
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  caller.jobs.call.if = "github.event.pull_request.base.ref == 'main'";
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("PR routes survive case-insensitive equality under ordered branch globs", () => {
  const call = { uses: "./.github/workflows/leaf.yml" };
  const caller = { on: { pull_request: {} }, jobs: { call } };
  const workflows = {
    "caller.yml": caller,
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  for (const key of ["github.base_ref", "github.event.pull_request.base.ref"]) {
    for (const [filters, possible] of [
      [{ branches: ["main*"] }, true],
      [{ branches: ["**", "!MAIN*"] }, true],
      [{ branches: ["main*", "!main", "main"] }, true],
      [{ branches: ["main*", "!main"] }, false],
      [{ branches: ["**", "![mM][aA][iI][nN]"] }, false],
      [{ "branches-ignore": ["MAIN"] }, true],
      [{ "branches-ignore": ["[mM][aA][iI][nN]"] }, false],
    ]) {
      caller.on.pull_request = filters;
      call.if = key + " == 'MAIN'";
      assert.equal(
        workflowEvents(workflows)["leaf.yml"].has("pull_request"),
        possible,
        JSON.stringify(filters),
      );
    }
  }
});

test("reusable workflow calls resolve inputs on each matrix row", () => {
  const caller = {
    on: { pull_request: null },
    jobs: {
      call: {
        uses: "./.github/workflows/middle.yml",
        strategy: { matrix: { mode: ["check", "build"] } },
        with: { enabled: "${{ matrix.mode == 'release' }}" },
      },
    },
  };
  const middle = {
    on: { workflow_call: { inputs: { enabled: { type: "boolean" } } } },
    jobs: {
      call: { uses: "./.github/workflows/leaf.yml", if: "inputs.enabled" },
    },
  };
  const workflows = {
    "caller.yml": caller,
    "middle.yml": middle,
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  caller.jobs.call.strategy.matrix.mode.push("release");
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("reusable workflows forward the selected string operand on each PR matrix row", () => {
  const call = {
    uses: "./.github/workflows/middle.yml",
    strategy: { matrix: { mode: ["check", "release"] } },
    with: { mode: "${{ matrix.mode == 'release' && 'release' || 'check' }}" },
  };
  const leaf = { uses: "./.github/workflows/leaf.yml" };
  const workflows = {
    "caller.yml": { on: { pull_request: null }, jobs: { call } },
    "middle.yml": {
      on: { workflow_call: { inputs: { mode: { type: "string" } } } },
      jobs: { leaf },
    },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  for (const value of [call.with.mode, "${{ matrix.mode }}"]) {
    call.with.mode = value;
    for (const mode of ["check", "release", "other"]) {
      leaf.if = `inputs.mode == '${mode}'`;
      assert.equal(
        workflowEvents(workflows)["leaf.yml"].has("pull_request"),
        mode !== "other",
        value + " -> " + mode,
      );
    }
  }
});

test("embedded matrix inputs reach only matching PR routes across nested workflow calls", () => {
  const dispatch = {
    uses: "./.github/workflows/middle.yml",
    strategy: { matrix: { mode: ["check", "release"] } },
    with: { mode: "ci-${{ matrix.mode }}" },
  };
  const forward = {
    uses: "./.github/workflows/leaf.yml",
    with: { mode: "${{ inputs.mode }}-pr" },
  };
  const final = { uses: "./.github/workflows/end.yml" };
  const accepts = { workflow_call: { inputs: { mode: { type: "string" } } } };
  const workflows = {
    "caller.yml": { on: { pull_request: null }, jobs: { dispatch } },
    "middle.yml": { on: accepts, jobs: { forward } },
    "leaf.yml": { on: accepts, jobs: { final } },
    "end.yml": { on: { workflow_call: null }, jobs: {} },
  };
  const reaches = (mode) => {
    final.if = "inputs.mode == '" + mode + "'";
    return workflowEvents(workflows)["end.yml"].has("pull_request");
  };
  forward.if = "inputs.mode == 'ci-check'";
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  forward.if = "inputs.mode == 'ci-other'";
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  delete forward.if;
  assert(reaches("ci-check-pr"));
  assert(reaches("ci-release-pr"));
  assert(!reaches("ci-other-pr"));
  dispatch.strategy.matrix.exclude = [{ mode: "release" }];
  assert(!reaches("ci-release-pr"));
  dispatch.with.mode = "ci-${{ matrix.mode }}-${{ github.event_name }}";
  assert(reaches("ci-check-pull_request-pr"));
  assert(!reaches("ci-check-push-pr"));
  dispatch.with.mode = "ci-${{ needs.select.outputs.mode }}";
  assert(reaches("ci-check-pr"), "unknown outputs cannot exclude a route");
});

test("interpolation inside matrix rows preserves PR calls and literal exclusions", () => {
  const call = { uses: "./.github/workflows/leaf.yml" };
  const workflows = {
    "caller.yml": {
      on: { pull_request: null },
      jobs: {
        call: {
          uses: "./.github/workflows/middle.yml",
          strategy: {
            matrix: { include: [{ mode: "ci-${{ github.event_name }}" }] },
          },
          with: { mode: "${{ matrix.mode }}" },
        },
      },
    },
    "middle.yml": {
      on: { workflow_call: { inputs: { mode: { type: "string" } } } },
      jobs: { call },
    },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  call.if = "inputs.mode == 'ci-pull_request'";
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  call.if = "inputs.mode == 'ci-push'";
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("workflow concurrency supersedes prior PR and Tier 2 runs", async () => {
  const workflows = await readWorkflows();
  const events = workflowEvents(workflows);
  const pullRequestWorkflows = [];
  for (const [file, { on, concurrency, jobs }] of Object.entries(workflows)) {
    if (Object.hasOwn(on, "pull_request")) {
      pullRequestWorkflows.push(file);
      if (file !== "ci.yml") {
        for (const [id, job] of Object.entries(jobs)) {
          assert.equal(job["continue-on-error"], undefined, file + ":" + id);
        }
      }
      if (file !== "ci.yml") {
        assert(
          !on.pull_request?.types?.includes("edited"),
          file + " does not check PR metadata",
        );
      }
    }
    if (file === "ci.yml") {
      assert.deepEqual(
        concurrency,
        {
          group:
            "${{ github.event_name == 'workflow_dispatch' && format('ci-dispatch-{0}', github.ref) || " +
            "github.event_name == 'pull_request' && format('wasalx-run-ci-pr-{0}', github.event.pull_request.number) || " +
            "format('wasalx-run-ci-run-{0}', github.run_id) }}",
          "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
          queue:
            "${{ github.event_name == 'workflow_dispatch' && 'max' || 'single' }}",
        },
        "Dispatches must queue by ref with cancellation limited to PR runs",
      );
      continue;
    }
    if (file === "release.yml") {
      assert.deepEqual(
        concurrency,
        {
          group:
            "${{ github.event_name == 'workflow_dispatch' && format('deploy-{0}', inputs.environment) || format('release-{0}', github.ref) }}",
          "cancel-in-progress": false,
          queue: "max",
        },
        file,
      );
      continue;
    }
    const workflow = file.replace(/\.ya?ml$/u, "");
    if (!events[file].has("pull_request")) {
      assert.deepEqual(
        concurrency,
        {
          group: "wasalx-run-" + workflow + "-run-${{ github.run_id }}",
          "cancel-in-progress": false,
        },
        file,
      );
      continue;
    }
    assert.deepEqual(
      concurrency,
      {
        group:
          "wasalx-run-" +
          workflow +
          "-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}",
        "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
      },
      file,
    );
  }
  assert.deepEqual(pullRequestWorkflows.sort(), ["ci.yml", "scheduled.yml"]);
});

test("control-plane recovery rehearses on quarterly schedules and affected PRs", async () => {
  const path = ".github/workflows/scheduled.yml";
  const workflow = parse(await read(path));
  assert(
    workflow.on.schedule.some(
      ({ cron }) =>
        JSON.stringify(cron.split(" ").slice(2)) ===
        JSON.stringify(["1", "1,4,7,10", "*"]),
    ),
    "scheduled.yml must keep the quarterly restore schedule",
  );
  assert.deepEqual(workflow.on.pull_request.paths, [
    path,
    "scripts/dr/**",
    "services/control-api/migrations/**",
    "services/control-api/src/migrate.ts",
    "services/control-api/package.json",
    "pnpm-lock.yaml",
    ".github/actions/ci-pnpm/**",
    ".github/actions/**",
  ]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const job = workflow.jobs.rehearse;
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job.environment, undefined);
  assert.match(job.if, /github\.event_name == 'pull_request'/u);
  assert.match(
    job.if,
    /github\.event_name == 'schedule' && github\.event\.schedule == '17 4 1 1,4,7,10 \*'/u,
  );
  const dependencies = job.steps.findIndex(
    (step) => step.uses === "./.github/actions/ci-pnpm",
  );
  const rehearsal = job.steps.findIndex(
    (step) => step.run === "node scripts/dr/rehearse-postgres-restore-ci.mjs",
  );
  assert(
    dependencies >= 0 && rehearsal > dependencies,
    "Install the migration runner dependencies before rehearsal",
  );
});

test("CI job timeouts are covered by the measured limits", async (t) => {
  const workflowDir = ".github/workflows";
  const workflow = workflowDir + "/ci.yml";
  const { jobs } = parse(await read(workflow));
  const scheduledWorkflow = workflowDir + "/scheduled.yml";
  const { jobs: scheduled } = parse(await read(scheduledWorkflow));
  const inlineAuxiliaryJobs = new Set([
    "zammad-source-checks",
    "zammad-database-upgrade",
    "postgres-pr-integration",
  ]);
  const measuredJobs = {
    ...Object.fromEntries(
      Object.entries(jobs).filter(([id]) => !inlineAuxiliaryJobs.has(id)),
    ),
    "seed-selection": scheduled["seed-selection"],
    "seed-caches": scheduled["seed-caches"],
    "seed-zammad-cache": scheduled["seed-zammad-cache"],
    "nightly-guard": scheduled["nightly-guard"],
    "docker-smoke": scheduled["docker-smoke"],
    "nightly-install": scheduled["nightly-install"],
  };
  const jobTimeoutCap = (p95) => Math.max(3, Math.ceil(p95 * 1.5));
  const timing = JSON.parse(await read(".github/ci-timings.json"));
  assert.equal(timing.workflow, workflow);
  for (const id of ["seed-selection", "seed-caches", "seed-zammad-cache"])
    assert.equal(timing.jobs[id].workflow, scheduledWorkflow, id);
  const requiredTimings = Object.keys(measuredJobs);
  const retiredTimings = new Set([
    "postgres-pr-integration",
    "pr-images",
    "pr-image-results",
    "privacy",
    "candidate-gate",
    "unit-confirmation",
    "main-fast-typecheck",
    "main-fast-build-integration",
    "typescript-comparison",
  ]);
  assert.deepEqual(
    Object.keys(timing.jobs)
      .filter((id) => !retiredTimings.has(id))
      .sort(),
    requiredTimings.sort(),
  );
  // The recorded sample covers the published image legs. The CI-only sidecar uses their shared default cap.
  const measuredImages = JSON.parse(
    await read("scripts/release/product-images.json"),
  ).map(({ image }) => image);
  const { locale, suite } = jobs["application-e2e"].strategy.matrix;
  const ownerTimeouts = suite
    .filter(({ roles }) => roles === "tenant_owner")
    .map(({ timeout_minutes }) => timeout_minutes);
  const nonOwnerTimeouts = suite
    .filter(({ roles }) => roles !== "tenant_owner")
    .map(({ timeout_minutes }) => timeout_minutes);
  const matrixLegs = {
    checks: jobs.checks.strategy.matrix.include.map(({ name }) => name),
    integration: jobs.integration.strategy.matrix.shard.map(String),
    "portal-integration": jobs["portal-integration"].strategy.matrix.suite,
    "application-e2e": suite.flatMap(({ roles, shard }) =>
      locale.map((language) =>
        [language, roles, shard && "shard " + shard + "/3"]
          .filter(Boolean)
          .join(", "),
      ),
    ),
    "platform-operator-e2e":
      jobs["platform-operator-e2e"].strategy.matrix.locale,
    images: measuredImages,
  };
  const measuredP95 = (record, id, options) => {
    const { p95_minutes: p95, runs, samples } = record;
    assert(Number.isFinite(p95) && p95 > 0, id);
    assert(Number.isInteger(runs) && runs >= 5, id);
    if (samples !== undefined) {
      assert(Array.isArray(samples), id + " requires job observations");
      assert.equal(samples.length, runs, id);
      validateObservedRunRange(
        validateJobSamples(samples, id, options),
        record,
        id,
      );
      const seconds = samples
        .map((sample) => sample.seconds)
        .sort((a, b) => a - b);
      const nearestRank = Math.ceil(runs * 0.95);
      assert.equal(p95, Number((seconds[nearestRank - 1] / 60).toFixed(4)), id);
    }
    return p95;
  };
  const checkRunRange = (record, id) => {
    const {
      first_run: first,
      last_run: last,
      runs,
      window_start,
      window_end,
    } = record;
    assert(
      positiveSafeInteger(first) && positiveSafeInteger(last) && first < last,
      id,
    );
    if (hasIndependentWindow(record)) {
      assert(Date.parse(window_start) < Date.parse(window_end), id);
      const legs = matrixLegs[id];
      assert(
        Array.isArray(record.samples) ||
          typeof record.cold_seed_basis === "string" ||
          (legs?.length &&
            legs.every((leg) => Array.isArray(record.legs?.[leg]?.samples))),
        id + " requires job observations for its independent window",
      );
    } else {
      assert(first >= timing.first_run && last <= timing.last_run, id);
      assert(runs <= timing.runs, id);
    }
  };
  const matrixP95 = (record, legs, id) => {
    assert.deepEqual(
      Object.keys(record.legs ?? {}).sort(),
      [...legs].sort(),
      id + " requires all measured matrix legs",
    );
    const needsLegSamples =
      id === "portal-integration" ||
      (hasIndependentWindow(record) && record.samples === undefined);
    const jobsById = new Map();
    const p95 = Math.max(
      ...legs.map((leg) => {
        const measurement = record.legs[leg];
        const label = id + "/" + leg;
        if (needsLegSamples)
          assert(
            Array.isArray(measurement.samples),
            label + " requires job observations",
          );
        return measuredP95(measurement, label, { jobsById });
      }),
    );
    if (needsLegSamples) {
      const samples = [...jobsById.values()];
      const runs = new Set(samples.map((sample) => sample.run));
      validateObservedRunRange(runs, record, id);
      assert.equal(record.runs, runs.size, id);
      if (id === "portal-integration") {
        const {
          runs: evidenceRuns,
          p95_seconds: evidenceP95,
          max_success: max,
        } = record.timeout_evidence;
        assert.equal(evidenceRuns, runs.size, id);
        assert.equal(evidenceP95, Math.round(record.p95_minutes * 60), id);
        assert.equal(
          max.seconds,
          Math.max(...samples.map((sample) => sample.seconds)),
          id,
        );
        assert.deepEqual(jobsById.get(max.job), max, id);
      }
    }
    assert.equal(record.p95_minutes, p95, id);
    return p95;
  };
  await t.test(
    "the portal timeout sample rejects later aggregate-only and incomplete matrix measurements",
    () => {
      const id = "portal-integration";
      const legs = matrixLegs[id];
      const { legs: observations, ...aggregate } = timing.jobs[id];
      assert.throws(
        () => matrixP95(aggregate, legs, id),
        /requires all measured matrix legs/u,
      );
      assert.throws(
        () =>
          matrixP95(
            { ...aggregate, legs: { tenant: observations.tenant } },
            legs,
            id,
          ),
        /requires all measured matrix legs/u,
      );
      assert.throws(
        () =>
          matrixP95(
            {
              ...aggregate,
              legs: { tenant: {}, platform: observations.platform },
            },
            legs,
            id,
          ),
        /requires job observations/u,
      );
    },
  );
  const invalidCoverageSamples = [
    [
      "non-positive duration",
      ({ samples }) => {
        samples[1].seconds = 0;
      },
    ],
    [
      "fractional duration",
      ({ samples }) => {
        samples[1].seconds = 199.5;
      },
    ],
    [
      "invalid run ID",
      ({ samples }) => {
        samples[1].run = -1;
      },
    ],
    [
      "duplicate run ID",
      ({ samples }) => {
        samples[1].run = samples[0].run;
      },
    ],
    [
      "missing job ID",
      ({ samples }) => {
        delete samples[1].job;
      },
    ],
    [
      "invalid job ID",
      ({ samples }) => {
        samples[1].job = 0;
      },
    ],
    [
      "duplicate job ID",
      ({ samples }) => {
        samples[1].job = samples[0].job;
      },
    ],
    [
      "run outside the window",
      (record) => {
        record.samples[1].run = record.first_run - 1;
      },
    ],
    [
      "first run not observed",
      (record) => {
        record.first_run--;
      },
    ],
    [
      "last run not observed",
      (record) => {
        record.last_run++;
      },
    ],
  ];
  for (const [description, corrupt] of invalidCoverageSamples) {
    await t.test("coverage timing rejects " + description, () => {
      const record = structuredClone(timing.jobs["test-coverage"]);
      corrupt(record);
      assert.throws(() => measuredP95(record, "test-coverage"), {
        code: "ERR_ASSERTION",
      });
    });
  }
  await t.test(
    "the portal timing window matches the combined matrix observations",
    () => {
      const id = "portal-integration";
      const record = {
        ...timing.jobs[id],
        first_run: timing.jobs[id].first_run - 1,
      };
      assert.throws(() => matrixP95(record, matrixLegs[id], id), {
        code: "ERR_ASSERTION",
      });
    },
  );
  const downloads = timing.artifact_downloads;
  for (const [id, sample] of Object.entries(downloads.steps)) {
    const runs = sampleRunKeys(sample.samples_seconds, id);
    validateObservedRunRange(runs, sample, id);
    const durations = Object.values(sample.samples_seconds);
    assert(
      durations.every(
        (rows) =>
          Array.isArray(rows) &&
          rows.length > 0 &&
          rows.every((value) => Number.isSafeInteger(value) && value >= 0),
      ),
      id,
    );
    const seconds = durations.flat().sort((a, b) => a - b);
    assert(seconds.length >= 20, id);
    assert.equal(runs.length, sample.runs, id);
    const p95 = seconds[Math.ceil(seconds.length * 0.95) - 1] / 60;
    assert.equal(sample.p95_minutes, Number(p95.toFixed(4)), id);
    assert.equal(
      sample.timeout_minutes,
      Math.max(1, Math.ceil(p95 * 1.25)),
      id,
    );
  }
  const observedDownloads = new Set();
  const retryBudgets = new Map();
  const isDownloadAction = (step) =>
    /^actions\/download-artifact@/iu.test(step.uses);
  for (const file of await readdir(join(repository, workflowDir))) {
    if (!/\.ya?ml$/u.test(file)) continue;
    const path = workflowDir + "/" + file;
    const workflowJobs =
      path === workflow ? jobs : parse(await read(path)).jobs;
    for (const [id, job] of Object.entries(workflowJobs)) {
      const label = file + "/" + id;
      if (!job.uses && typeof job["timeout-minutes"] === "number") {
        assert(
          job["timeout-minutes"] >= 3,
          label + " timeout-minutes must meet the 3-minute safe floor",
        );
      }
      const steps = job.steps ?? [];
      const downloadsInJob = steps.filter(
        (step) =>
          isDownloadAction(step) || Object.hasOwn(downloads.steps, step.id),
      );
      let downloadMinutes = 0;
      for (let index = 0; index < downloadsInJob.length;) {
        const [first, retry] = downloadsInJob.slice(index, index + 2);
        assert(
          Object.hasOwn(downloads.steps, first.id),
          label + " has an unbounded artifact download",
        );
        const { timeout_minutes: timeout, attempts = 2 } =
          downloads.steps[first.id];
        observedDownloads.add(first.id);
        assert.equal(first["timeout-minutes"], timeout, label);
        assert.equal(first.if, undefined, label);
        if (attempts === 1) {
          assert.equal(first.uses, undefined, label);
          assert.equal(first["continue-on-error"], undefined, label);
          assert(first.run, label + " must download directly");
        } else {
          assert.equal(attempts, 2, label);
          assert(isDownloadAction(first), label);
          assert.equal(first["continue-on-error"], true, label);
          assert(
            retry && steps[steps.indexOf(first) + 1] === retry,
            label + " must retry immediately",
          );
          assert.equal(
            retry.if,
            "steps." + first.id + ".outcome == 'failure'",
            label,
          );
          assert.equal(retry.uses, first.uses, label);
          assert.deepEqual(retry.with, first.with, label);
          assert.equal(retry["timeout-minutes"], timeout, label);
          assert.equal(retry["continue-on-error"], undefined, label);
        }
        downloadMinutes += attempts * timeout;
        index += attempts;
      }
      const timingLabel = path === workflow ? file + "/" + id : label;
      const work = downloads.job_work[timingLabel];
      assert.equal(Boolean(work), downloadMinutes > 0, label);
      if (work) {
        const retryBudget = Math.ceil(
          measuredP95(work, label) + downloadMinutes,
        );
        const jobTimeouts =
          timingLabel === "ci.yml/application-e2e"
            ? job.strategy.matrix.suite.map(
                ({ timeout_minutes }) => timeout_minutes,
              )
            : [job["timeout-minutes"]];
        assert(
          jobTimeouts.every((minutes) => minutes >= retryBudget),
          label + " job timeout must cover the download budget",
        );
        retryBudgets.set(timingLabel, retryBudget);
      }
    }
  }
  assert.deepEqual(
    [...observedDownloads].sort(),
    Object.keys(downloads.steps).sort(),
  );
  assert.deepEqual(
    [...retryBudgets.keys()].sort(),
    Object.keys(downloads.job_work).sort(),
  );
  const zammadUpgradeJobs =
    timing.jobs.images.legs.zammad.base_upgrade.image_jobs;
  assert(zammadUpgradeJobs.some(({ conclusion }) => conclusion === "success"));
  assert(
    zammadUpgradeJobs.some(({ conclusion }) => conclusion === "cancelled"),
  );
  validateJobSamples(zammadUpgradeJobs, "images/zammad base upgrade");
  for (const [id, job] of Object.entries(measuredJobs)) {
    const record = timing.jobs[id];
    checkRunRange(record, id);
    const p95 = measuredP95(record, id);
    if (job.uses) {
      assert.equal(job.uses, "./" + record.workflow, id);
      const calledWorkflow = parse(await read(record.workflow));
      assert(Object.hasOwn(calledWorkflow.on, "workflow_call"), id);
      assert.equal(
        id,
        "publish",
        "Bind each reusable CI job to its called timeout",
      );
      continue;
    }
    if (id === "codeql") {
      matrixP95(record, job.strategy.matrix.language, id);
      assert.equal(job["timeout-minutes"], jobTimeoutCap(p95), id);
      continue;
    }
    if (id === "zammad-compatibility") {
      const compatibilityJobs = [job, jobs["zammad-database-upgrade"]];
      const compatibilityParts = compatibilityJobs.flatMap(
        (item) => item.strategy.matrix.part,
      );
      const measuredParts = [
        ...new Set(
          compatibilityParts.map((part) =>
            /^browser-\d+$/u.test(part) ? "browser" : part,
          ),
        ),
      ];
      matrixP95(record, measuredParts, id);
      const compatibilityLimit = jobTimeoutCap(p95);
      for (const item of compatibilityJobs)
        assert.equal(item["timeout-minutes"], compatibilityLimit, id);
      checkRunRange(record.source_checks, id + "/source-checks");
      const sourceP95 = measuredP95(
        record.source_checks,
        id + "/source-checks",
      );
      assert.equal(
        jobs["zammad-source-checks"]["timeout-minutes"],
        jobTimeoutCap(sourceP95),
        id,
      );
      continue;
    }
    const path = record.workflow ?? timing.workflow;
    const boundJobs = path === workflow ? jobs : parse(await read(path)).jobs;
    assert.deepEqual(
      boundJobs[record.job ?? id],
      job,
      id + " must bind to its job in " + path,
    );
    const legs = matrixLegs[id];
    // Storybook was split into two shards after the recorded aggregate timing window.
    // Keep the existing measured cap until shard-specific samples are collected.
    assert.equal(
      Boolean(job.strategy?.matrix),
      Boolean(legs) || id === "storybook",
      id,
    );
    if (legs) matrixP95(record, legs, id);
    const retryBudget = retryBudgets.get("ci.yml/" + id) ?? 0;
    // r63: a matrix job sets one literal limit from its slowest leg, so the
    // standard's job-limit check reads it without an expression.
    const limit = Math.max(jobTimeoutCap(p95), retryBudget);
    if (legs) {
      assert.equal(
        p95,
        Math.max(...legs.map((leg) => record.legs[leg].p95_minutes)),
        id + " p95 is its slowest leg",
      );
    }
    if (id === "application-e2e") {
      const ownerLegs = legs.filter(
        (leg) => leg.split(", ")[1] === "tenant_owner",
      );
      const otherLegs = legs.filter((leg) => !ownerLegs.includes(leg));
      const limitForLegs = (names) =>
        Math.max(
          retryBudget,
          ...names.map((leg) => jobTimeoutCap(record.legs[leg].p95_minutes)),
        );
      const ownerLimit = limitForLegs(ownerLegs);
      assert.deepEqual(
        ownerTimeouts,
        [ownerLimit, ownerLimit, ownerLimit],
        id + " owner caps",
      );
      const nonOwnerLimit = limitForLegs(otherLegs);
      assert.deepEqual(
        nonOwnerTimeouts,
        [nonOwnerLimit, nonOwnerLimit, nonOwnerLimit, nonOwnerLimit],
        id + " non-owner caps",
      );
      assert.equal(
        job["timeout-minutes"],
        Math.max(ownerLimit, nonOwnerLimit),
        id,
      );
    }
    assert.equal(job["timeout-minutes"], limit, id);
  }

  const { publish } = timing.jobs;
  assert.equal(publish.workflow, ".github/workflows/branch-image.yml");
  const releaseWorkflow = parse(await read(publish.workflow));
  const release = releaseWorkflow.jobs.publish;
  const matrixJob = releaseWorkflow.jobs.matrix;
  const queueJob = releaseWorkflow.jobs.queue;
  assert.deepEqual(release.needs, ["queue", "matrix"]);
  assert.equal(
    release.strategy.matrix,
    "${{ fromJSON(needs.matrix.outputs.matrix) }}",
  );
  const matrixStep = matrixJob.steps.find((step) => step.id === "matrix");
  assert.match(matrixStep.run, /images-by-digest\.py matrix/u);
  assert.match(matrixStep.run, /\.include \| length == 21/u);
  const catalogImages = JSON.parse(
    await read("scripts/release/product-images.json"),
  ).map(({ image }) => image);
  const produced = spawnSync(
    "python3",
    ["scripts/release/images-by-digest.py", "matrix"],
    { cwd: repository, encoding: "utf8" },
  );
  assert.equal(produced.status, 0, produced.stderr);
  assert.deepEqual(
    JSON.parse(produced.stdout)
      .include.map(({ image }) => image)
      .sort(),
    [...catalogImages].sort(),
    "queue matrix producer must emit every catalog image exactly once",
  );
  assert.match(
    queueJob.steps.find((step) => step.id === "source").run,
    /GITHUB_SHA/u,
  );
  assert.deepEqual(
    Object.keys(publish.image_legs).sort(),
    [...catalogImages].sort(),
  );
  const defaultPublishP95 = Math.max(
    ...Object.entries(publish.image_legs)
      .filter(([image]) => image !== "zammad")
      .map(([image, sample]) => measuredP95(sample, "publish/" + image)),
  );
  const zammadP95 = measuredP95(publish.image_legs.zammad, "publish/zammad");
  assert.equal(publish.p95_minutes, Math.max(defaultPublishP95, zammadP95));
  assert.equal(
    release["timeout-minutes"],
    jobTimeoutCap(publish.p95_minutes),
    "publish sets one literal limit from its slowest image leg",
  );
  const timeoutDeviation = (await read("DELIVERY.md"))
    .split("\n")
    .find((line) =>
      line.includes("Measure job durations and cap timeouts from p95 |"),
    );
  assert.equal(
    timeoutDeviation,
    undefined,
    "Expired job-limit deviation row must be closed in DELIVERY.md",
  );
});

test("deployment recorder limits cover every provenance check in the image catalog", async () => {
  const { release_record: record } = JSON.parse(
    await read(".github/ci-timings.json"),
  );
  const catalog = JSON.parse(await read("scripts/release/product-images.json"));
  assert(record.samples.length >= 3);
  const slowest = (column) =>
    Math.max(
      ...record.samples.map(
        (sample) => sample[record.sample_columns.indexOf(column)],
      ),
    );
  const seconds =
    slowest("setup_seconds") +
    (slowest("gate_seconds") / record.images) *
      record.checks_per_image *
      catalog.length;
  const limit = Math.max(3, Math.ceil((seconds / 60) * 1.5));
  const { jobs } = parse(await read(record.workflow));
  for (const id of ["record", "record-dev-manifest"])
    assert.equal(jobs[id]["timeout-minutes"], limit, id);
});

test("Storybook runs the static and visual browser coverage in the full suite", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const visualRunner = await read("scripts/storybook-visual-regression.mjs");
  assert.equal(jobs.storybook.needs, "changes");
  assert.equal(jobs.storybook.if, fullSuiteCondition);
  assert.deepEqual(jobs.storybook.strategy, {
    "fail-fast": false,
    matrix: { shard: [1, 2] },
  });
  const visualRun = jobs.storybook.steps.find(
    ({ run }) =>
      run && runsFile(run, "scripts/storybook-visual-regression.mjs"),
  );
  assert.match(
    visualRun.run,
    /--fully-parallel\s+--workers=4\s+--shard=\$\{\{ matrix\.shard \}\}\/2/u,
  );
  assert.doesNotMatch(visualRun.run, /--workers=(?:[5-9]|\d{2,})/u);
  assert.match(
    visualRunner,
    /\.\.\.process\.argv\.slice\(2\)\.filter\(value => value !== "--require-browser"\)/u,
    "the visual runner forwards Playwright shard arguments unchanged",
  );
  assert(
    runsFile(
      visualRun.run,
      "scripts/storybook-visual-regression.mjs",
      "--update-snapshots=none",
    ) &&
      words(visualRun.run).includes("tests/visual/storybook-ci.spec.ts") &&
      words(visualRun.run).includes("tests/visual/design-system.spec.ts"),
  );
  const upload = jobs.storybook.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(
    upload.with.name,
    "storybook-visual-failures-shard-${{ matrix.shard }}",
  );
  assert(jobs["ci-gate"].needs.includes("storybook"));
});

test("the queue, both schedules and full dispatch select the full image matrix", async (t) => {
  const {
    on,
    jobs: { changes },
  } = parse(await read(".github/workflows/ci.yml"));
  const baseStep = changes.steps.find((step) => step.id === "selector-base");
  const matrixStep = changes.steps.find((step) => step.id === "matrix");
  assert.equal(baseStep.env, undefined);
  assert.match(baseStep.run, /git rev-parse --verify 'HEAD\^1\^\{commit\}'/u);
  assert.equal(matrixStep.if, undefined);
  assert.equal(changes.outputs.matrix, "${{ steps.matrix.outputs.matrix }}");
  assert.equal(
    changes.outputs["pr-images"],
    "${{ steps.matrix.outputs.pr-images }}",
  );
  const directory = await mkdtemp(join(tmpdir(), "queue-installer-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = "a".repeat(40);
  let outputIndex = 0;
  const check = async (run, env) => {
    const output = join(directory, `output-${outputIndex++}`).replaceAll(
      "\\",
      "/",
    );
    await writeFile(output, "");
    const result = await runWorkflowScriptAsync(
      run,
      { BASE: base, GITHUB_OUTPUT: output, ...env },
      repository,
    );
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return await readFile(output, "utf8");
  };
  // The step records the first parent as a full commit ID, never the literal revision.
  const selector =
    'git() { case "$*" in\n' +
    '  "rev-parse --verify HEAD^1^{commit}") [[ -n "$RESOLVED" ]] && printf "%s\\n" "$RESOLVED" ;;\n' +
    '  "merge-base --is-ancestor $BASE HEAD") return "$ANCESTOR_STATUS" ;;\n' +
    "  *) exit 99 ;;\nesac; }\n";
  const [validBase, nonAncestor, emptyBase, literalBase] = await Promise.all([
    check(selector + baseStep.run, { RESOLVED: base, ANCESTOR_STATUS: "0" }),
    check(selector + baseStep.run, { RESOLVED: base, ANCESTOR_STATUS: "1" }),
    check(selector + baseStep.run, { RESOLVED: "", ANCESTOR_STATUS: "0" }),
    check(selector + baseStep.run, {
      RESOLVED: "HEAD^1",
      ANCESTOR_STATUS: "0",
    }),
  ]);
  assert.equal(validBase, "sha=" + base + "\n");
  assert.equal(nonAncestor, "");
  assert.equal(emptyBase, "");
  assert.equal(literalBase, "");

  const catalog = JSON.parse(
    await read("scripts/release/product-images.json"),
  ).map(({ image }) => image);
  const expected = [...catalog, "production-secret-sidecar"].sort();
  assert.equal(expected.length, 22);
  await Promise.all(
    [
      ...on.schedule.map(({ cron }) => ["schedule", cron]),
      ["workflow_dispatch", ""],
    ].map(async ([event, cron]) => {
      const result = await check(matrixStep.run, {
        GITHUB_EVENT_NAME: event,
        SCHEDULE: cron,
      });
      const parsed = Object.fromEntries(
        result
          .trim()
          .split("\n")
          .map((line) => line.split(/=(.*)/su).slice(0, 2)),
      );
      assert.deepEqual(Object.keys(parsed).sort(), ["matrix", "pr-images"]);
      assert.equal(parsed["pr-images"], "false");
      assert.deepEqual(
        JSON.parse(parsed.matrix)
          .include.map(({ image }) => image)
          .sort(),
        expected,
      );
    }),
  );
  // PR Dockerfile detection fails closed when the base commit cannot be resolved.
  const unresolvedPr = await check(matrixStep.run, {
    GITHUB_EVENT_NAME: "pull_request",
    BASE: "",
  });
  const parsedUnresolvedPr = Object.fromEntries(
    unresolvedPr
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
  assert.equal(parsedUnresolvedPr["pr-images"], "true");
  assert.deepEqual(
    JSON.parse(parsedUnresolvedPr.matrix)
      .include.map(({ image }) => image)
      .sort(),
    expected,
  );
});

test("the CI workflow reserves the full suite for schedules and full dispatches", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  assert.deepEqual(
    Object.keys(jobs).sort(),
    [...gateJobs, "review-gate", "ci-gate"].sort(),
  );
  assert.deepEqual([...jobs["ci-gate"].needs].sort(), [...gateJobs].sort());
  for (const id of fullSuiteJobs) {
    if (id === "images") {
      assert.equal(
        jobs[id].if,
        "${{ !cancelled() && (" +
          fullSuiteEvents +
          " || (github.event_name == 'pull_request' && needs.changes.outputs.pr-images == 'true')) && needs.changes.result == 'success' }}",
        id,
      );
      assert.equal(jobs[id]["continue-on-error"], undefined, id);
      continue;
    }
    const dependency = {
      "integration-coverage": "needs.integration.result != 'skipped'",
      "portal-integration": "needs.portal-browser-build.result == 'success'",
      "application-e2e": "needs.portal-browser-build.result == 'success'",
      "platform-operator-e2e": "needs.portal-browser-build.result == 'success'",
      "zammad-database-upgrade":
        "needs.zammad-source-checks.result == 'success'",
    }[id];
    const condition = dependency
      ? fullSuiteCondition.replace(" }}", " && " + dependency + " }}")
      : fullSuiteCondition;
    assert.equal(jobs[id].if, condition, id);
    assert.equal(jobs[id]["continue-on-error"], undefined, id);
  }
  assert.equal(jobs["code-scanning-gate"].if, "${{ " + tier3Events + " }}");
  assert.match(jobs["clamav-runtime"].if, /github\.event_name == 'schedule'/u);
  assert.match(jobs.codeql.if, /github\.event_name == 'schedule'/u);
  for (const id of qualificationJobs) {
    assert.equal(jobs[id]["continue-on-error"], undefined, id);
  }
  assert.equal(jobs.changes.if, ciDiffEvents + " || " + tier3Events);
  assert.equal(jobs["workflow-lint"].needs, "changes");
  assert.equal(
    jobs["workflow-lint"].if,
    "${{ !cancelled() && (github.event_name == 'schedule' || " +
      fullDispatch +
      " || (" +
      ciDiffEvents +
      " && (needs.changes.result != 'success' || needs.changes.outputs.workflow-lint != 'false'))) }}",
  );
  assert.equal(
    jobs["dependency-review"].if,
    "${{ !cancelled() && github.event_name == 'pull_request' }}",
  );
  assert.equal(jobs["dependency-review"]["runs-on"], "ubuntu-slim");
  assert.equal(
    jobs["ci-gate"].steps[0].env.REQUIRED_JOBS,
    "${{ toJSON(needs) }}",
  );
});

test("Tier 1 and Tier 3 fail closed on every required result", async (t) => {
  const { jobs, on } = parse(await read(".github/workflows/ci.yml"));
  assert.deepEqual(on.schedule, [{ cron: "43 23 * * *" }]);
  const delivery = await read("DELIVERY.md");
  for (const { cron } of on.schedule)
    assert(delivery.includes("`" + cron + "`"), cron);
  const dailySchedule = "daily [main CI schedule](#cicd-tiers)";
  for (const job of [
    "[Docker stack smoke preflight]",
    "[`dev-install-dryrun`]",
  ]) {
    const description = delivery
      .split("\n")
      .find((line) => line.startsWith("- ") && line.includes(job));
    assert(
      description?.includes(dailySchedule),
      `${job} must document the daily main CI schedule`,
    );
  }
  const { "ci-gate": gate, checks } = jobs;
  const [{ run }] = gate.steps;
  const lint = checks.steps.find((step) => step.name === "Lint");
  assert.equal(
    checks.strategy["max-parallel"],
    "${{ github.event_name == 'schedule' && 6 || 7 }}",
  );
  assert.deepEqual(
    checks.strategy.matrix.include.map((row) => row.name),
    [
      "Lint",
      "Unit 1/4",
      "Unit 2/4",
      "Typecheck",
      "Unit 3/4",
      "Unit 4/4",
      "Collection",
    ],
  );
  assert.equal(checks["continue-on-error"], undefined);
  assert.equal(
    lint.if,
    "matrix.mode == 'lint' && steps.self-gate.outputs.run_checks == 'true'",
  );
  assert.equal(lint["continue-on-error"], undefined);
  const injectedLint = await runWorkflowScriptAsync(
    `
pnpm() {
  [[ "$1 $2" == "run lint" ]] || return 99
  return 17
}
${lint.run}`,
    {},
  );
  assert.ifError(injectedLint.error);
  assert.equal(injectedLint.status, 17, injectedLint.stderr);

  const directory = await mkdtemp(join(tmpdir(), "ci-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let summaryCounter = 0;
  const nextSummary = () =>
    join(directory, `summary-${summaryCounter++}.md`).replaceAll("\\", "/");
  const expectations = (required) =>
    Object.fromEntries(
      gateJobs.map((id) => [
        id,
        {
          result: required.includes(id) ? "success" : "skipped",
        },
      ]),
    );
  const selection = {
    full: "false",
    checks: "true",
    "workflow-lint": "true",
    "portal-http": "true",
    infra: "true",
    "dev-install": "true",
    integration: "true",
    "postgres-scenarios": "migrations,sharedCore",
    clamav: "false",
    "pr-images": "false",
    reason: "verified diff and dependency graph",
  };
  const prRequired = [
    ...requiredPrJobs,
    ...selectedPrJobs,
    ...prOnlySelectedJobs,
  ];
  const pr = expectations(prRequired);
  pr.changes.outputs = selection;
  const runResults = (
    event,
    needs,
    prelude = "curl() { return 1; }\n",
    env = {},
    summaryFile = nextSummary(),
  ) =>
    runWorkflowScriptAsync(prelude + run, {
      EVENT: event,
      TIER3: "false",
      DRAFT: event === "pull_request" ? "false" : "",
      REQUIRED_JOBS: JSON.stringify(needs),
      GITHUB_STEP_SUMMARY: summaryFile,
      ...env,
    });
  const jqCases = [];
  const bashCases = [];
  const queueVerify = (event, needs, status, diagnostic) => {
    if (
      event === "pull_request" &&
      needs["dependency-review"]?.result === "cancelled"
    ) {
      bashCases.push({ event, needs, status, diagnostic });
    } else {
      jqCases.push({ event, tier3: "false", needs, status, diagnostic });
    }
  };

  const optional = expectations(requiredPrJobs);
  optional.changes.outputs = {
    ...selection,
    checks: "false",
    "workflow-lint": "false",
    "portal-http": "false",
    infra: "false",
    "dev-install": "false",
    integration: "false",
  };
  const optionalSummary = nextSummary();
  const [optionalOutcome, prOutcome] = await Promise.all([
    runResults("pull_request", optional, undefined, {}, optionalSummary),
    runResults("pull_request", pr),
  ]);
  assert.ifError(optionalOutcome.error);
  assert.equal(optionalOutcome.status, 0, optionalOutcome.stderr);
  assert.match(
    await readFile(optionalSummary, "utf8"),
    /Tier 1 checks passed \(PR selection: verified diff and dependency graph\)/u,
  );
  assert.ifError(prOutcome.error);
  assert.equal(prOutcome.status, 0, prOutcome.stderr);

  queueVerify("pull_request", pr, 0);
  queueVerify(
    "pull_request",
    {
      ...pr,
      changes: { ...pr.changes, outputs: { ...selection, full: "true" } },
    },
    0,
  );
  for (const [id, key] of [
    ["workflow-lint", "workflow-lint"],
    ["portal-http", "portal-http"],
    ["infra-validate", "infra"],
    ["dev-install-dryrun", "dev-install"],
    ["clamav-runtime", "clamav"],
    ["images", "pr-images"],
  ]) {
    queueVerify(
      "pull_request",
      {
        ...optional,
        changes: {
          ...optional.changes,
          outputs: { ...optional.changes.outputs, [key]: "true" },
        },
        [id]: { result: "success" },
      },
      0,
    );
    for (const result of ["success", "failure", "cancelled"]) {
      queueVerify(
        "pull_request",
        { ...optional, [id]: { result } },
        5,
        `${id}: expected skipped, got ${result}`,
      );
    }
  }
  for (const outputs of [
    {},
    { ...selection, reason: "" },
    { ...selection, checks: "" },
    { ...selection, "workflow-lint": "" },
    { ...selection, "workflow-lint": "unknown" },
    { ...selection, "portal-http": "" },
    { ...selection, "portal-http": "unknown" },
    { ...selection, infra: "unknown" },
    { ...selection, "dev-install": "" },
    { ...selection, "dev-install": "unknown" },
    { ...selection, clamav: "" },
    { ...selection, clamav: "unknown" },
    { ...selection, "pr-images": "" },
    { ...selection, "pr-images": "unknown" },
    { ...selection, full: "" },
    { ...optional.changes.outputs, full: "true" },
    { ...selection, full: "true", "workflow-lint": "false" },
    { ...selection, full: "true", "portal-http": "false" },
    { ...selection, full: "true", "dev-install": "false" },
  ]) {
    queueVerify(
      "pull_request",
      { ...optional, changes: { ...optional.changes, outputs } },
      5,
      "selection",
    );
  }

  queueVerify("merge_group", pr, 5, "Unexpected CI event: merge_group");
  for (const [event, expected, required] of [
    ["pull_request", pr, prRequired],
  ]) {
    for (const id of required) {
      for (const result of ["skipped", "failure", "cancelled"]) {
        const needs = { ...expected, [id]: { ...expected[id], result } };
        if (id === "dependency-review" && result === "cancelled") {
          queueVerify(event, needs, 1);
        } else {
          queueVerify(
            event,
            needs,
            5,
            `${id}: expected success, got ${result}`,
          );
        }
      }
      const remaining = { ...expected };
      delete remaining[id];
      queueVerify(
        event,
        remaining,
        5,
        id === "changes" && event === "pull_request"
          ? "selection"
          : `${id}: expected success, got missing`,
      );
    }
    for (const id of gateJobs.filter((id) => !required.includes(id))) {
      for (const result of ["success", "failure", "cancelled"]) {
        queueVerify(
          event,
          { ...expected, [id]: { result } },
          5,
          `${id}: expected skipped, got ${result}`,
        );
      }
      const remaining = { ...expected };
      delete remaining[id];
      queueVerify(event, remaining, 5, `${id}: expected skipped, got missing`);
    }
  }
  const jqResults = runGateJqBatch(
    run,
    jqCases.map(({ event, tier3, needs }) => ({ event, tier3, needs })),
  );
  for (const [index, item] of jqCases.entries()) {
    const actual = jqResults[index];
    assert.equal(
      actual.ok,
      item.status === 0,
      `case ${index}: ${JSON.stringify(actual)}`,
    );
    if (item.diagnostic)
      assert(
        String(actual.error ?? "").includes(item.diagnostic),
        String(actual.error),
      );
  }
  // Also run the real ci-gate shell step end-to-end on failing PR cases so shell-level regressions (e.g. `|| true`) cannot bypass exit status 5.
  bashCases.push(
    {
      event: "pull_request",
      needs: { ...pr, checks: { result: "failure" } },
      status: 5,
      diagnostic: "checks: expected success, got failure",
    },
    {
      event: "pull_request",
      needs: { ...optional, "portal-http": { result: "success" } },
      status: 5,
      diagnostic: "portal-http: expected skipped, got success",
    },
    {
      event: "pull_request",
      needs: {
        ...optional,
        changes: {
          ...optional.changes,
          outputs: { ...selection, full: "true", "workflow-lint": "false" },
        },
      },
      status: 5,
      diagnostic: "selection",
    },
  );
  await Promise.all(
    bashCases.map(async (item) => {
      const outcome = await runResults(item.event, item.needs);
      assert.ifError(outcome.error);
      assert.equal(outcome.status, item.status, outcome.stderr);
      if (item.diagnostic)
        assert(outcome.stderr.includes(item.diagnostic), outcome.stderr);
    }),
  );

  await t.test(
    "ci-gate identifies a dependency review cancelled at its time limit",
    async () => {
      const metadata = `
curl() {
  case "$*" in
    *'https://example.invalid/repos/Example/platform/actions/runs/123/attempts/2/jobs?per_page=100')
      echo '{"jobs":[{"id":456,"name":"dependency-review","conclusion":"cancelled"}]}' ;;
    *'https://example.invalid/repos/Example/platform/check-runs/456/annotations')
      echo "$REVIEW_ANNOTATIONS" ;;
    *) return 1 ;;
  esac
}
`;
      const annotation = {
        annotation_level: "failure",
        message: "The job has exceeded the maximum execution time of 1m0s",
      };
      await Promise.all(
        [
          [
            [annotation],
            "::error::Dependency review was cancelled at its time limit.",
          ],
          [
            [{ ...annotation, message: "The operation was canceled." }],
            "::error::Dependency review was cancelled.",
          ],
        ].map(async ([annotations, message]) => {
          const execution = await runResults(
            "pull_request",
            { ...pr, "dependency-review": { result: "cancelled" } },
            metadata,
            {
              GITHUB_API_URL: "https://example.invalid",
              GITHUB_REPOSITORY: "Example/platform",
              GITHUB_RUN_ID: "123",
              GITHUB_RUN_ATTEMPT: "2",
              REVIEW_ANNOTATIONS: JSON.stringify(annotations),
            },
          );
          assert.ifError(execution.error);
          assert.equal(execution.status, 1, execution.stderr);
          assert.equal(execution.stdout.trim(), message);
        }),
      );
    },
  );
});

test("full dispatch selects the same Tier 3 suite without a diff", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  for (const id of [
    "changes",
    "checks",
    "images",
    "installer-portal",
    "dev-install-dryrun",
    "infra-validate",
    "clamav-runtime",
    "codeql",
  ]) {
    assert(jobs[id].if.includes(fullDispatch), id);
  }
  assert.deepEqual(planSelection("workflow_dispatch", ""), {
    full: true,
    checks: true,
    lanes: {},
    reason: "full suite for workflow_dispatch",
  });
  assert.equal(
    jobs.images.strategy.matrix,
    "${{ fromJSON(needs.changes.outputs.matrix) }}",
  );
  const [, imageQualification] = (
    await read("docs/runbooks/images-by-digest.md")
  ).split("\n\n", 2);
  assert.match(
    imageQualification,
    /manual Tier 3 runs \(`workflow_dispatch` with `maintenance_only: false`\)/u,
  );
  assert.equal(jobs["installer-portal"].if, fullSuiteCondition);
  const [clamavCheckout] = jobs["clamav-runtime"].steps;
  assert.match(clamavCheckout.uses, /^actions\/checkout@/u);
  assert.deepEqual(clamavCheckout.with, { "persist-credentials": false });
  const [codeqlCheckout, codeqlAnalysis] = jobs.codeql.steps;
  assert.match(codeqlCheckout.uses, /^actions\/checkout@[0-9a-f]{40}$/u);
  assert.deepEqual(codeqlCheckout.with, { "persist-credentials": false });
  assert.equal(codeqlAnalysis.uses, "./.github/actions/codeql-analysis");
  assert.deepEqual(codeqlAnalysis.with, {
    language: "${{ matrix.language }}",
  });
});

test("scheduled and manual Tier 3 gate every result of the full suite", async (t) => {
  const { on, jobs } = parse(await read(".github/workflows/ci.yml"));
  const gate = jobs["ci-gate"];
  const [step] = gate.steps;
  assert.equal(on.schedule.length, 1);
  assert.equal(jobs.changes.if, ciDiffEvents + " || " + tier3Events);
  assert.equal(gate.if, "always()");
  assert.deepEqual(planSelection("schedule", ""), {
    full: true,
    checks: true,
    lanes: {},
    reason: "full suite for schedule",
  });
  for (const id of [
    "checks",
    "integration",
    "dev-install-dryrun",
    "infra-validate",
    "images",
    "installer-portal",
  ]) {
    assert.match(jobs[id].if, /github\.event_name == 'schedule'/u, id);
  }
  for (const id of [
    "workflow-lint",
    "storybook",
    "portal-browser-build",
    "keycloak-identity",
    "zammad-compatibility",
  ]) {
    assert.doesNotMatch(jobs[id].if, /github\.event_name != 'schedule'/u, id);
  }
  for (const name of [
    "Require additive service migrations",
    "Require contiguous service migration numbers",
    "Verify active installer object-storage mirrors",
  ]) {
    assert.equal(
      jobs.changes.steps.find((step) => step.name === name).if,
      ciDiffEvents,
    );
  }
  assert.equal(
    jobs.changes.steps.find((step) => step.id === "selector-base").if,
    ciDiffEvents,
  );
  assert.equal(step.env.TIER3, "${{ " + tier3Events + " }}");
  assert.match(jobs["clamav-runtime"].if, /github\.event_name == 'schedule'/u);
  assert.match(jobs.codeql.if, /github\.event_name == 'schedule'/u);
  assert.deepEqual(jobs.codeql.permissions, {
    contents: "read",
    "security-events": "write",
  });

  const required = [
    "changes",
    "workflow-lint",
    "storybook",
    "checks",
    "images",
    "installer-portal",
    "integration",
    "portal-browser-build",
    "portal-integration",
    "application-e2e",
    "platform-operator-e2e",
    "keycloak-identity",
    "integration-coverage",
    "infra-validate",
    "dev-install-dryrun",
    "zammad-compatibility",
    "zammad-source-checks",
    "zammad-database-upgrade",
    ...qualificationJobs,
  ];
  const inapplicable = [
    "dependency-review",
    "portal-http",
    "postgres-pr-integration",
    "test-coverage",
    "publish",
  ];
  assert.deepEqual(
    [...gate.needs].sort(),
    [...required, ...inapplicable].sort(),
  );
  const results = Object.fromEntries(
    gate.needs.map((id) => [
      id,
      {
        result: required.includes(id) ? "success" : "skipped",
      },
    ]),
  );
  const directory = await mkdtemp(join(tmpdir(), "tier3-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md");
  const run = (event, needs, tier3 = "true") =>
    runWorkflowScriptAsync(step.run, {
      EVENT: event,
      TIER3: tier3,
      REQUIRED_JOBS: JSON.stringify(needs),
      GITHUB_STEP_SUMMARY: summary,
    });
  for (const event of ["schedule", "workflow_dispatch"]) {
    const outcome = await run(event, results);
    assert.ifError(outcome.error);
    assert.equal(outcome.status, 0, outcome.stderr);
  }
  assert.equal(
    await readFile(summary, "utf8"),
    "Scheduled Tier 3 checks passed.\nManual Tier 3 checks passed.\n",
  );
  const failureCases = [];
  for (const event of ["schedule", "workflow_dispatch"]) {
    for (const id of required) {
      for (const result of ["skipped", "cancelled", "failure"]) {
        failureCases.push({
          event,
          tier3: "true",
          needs: { ...results, [id]: { result } },
          diagnostic: id + ": expected success, got " + result,
        });
      }
      const missing = { ...results };
      delete missing[id];
      failureCases.push({
        event,
        tier3: "true",
        needs: missing,
        diagnostic: id + ": expected success, got missing",
      });
    }
    for (const id of inapplicable) {
      failureCases.push({
        event,
        tier3: "true",
        needs: { ...results, [id]: { result: "success" } },
        diagnostic: id + ": expected skipped, got success",
      });
    }
    failureCases.push({ event, tier3: "false", needs: results });
  }
  const batchOutcomes = runGateJqBatch(
    step.run,
    failureCases.map(({ event, tier3, needs }) => ({ event, tier3, needs })),
  );
  for (const [index, item] of failureCases.entries()) {
    const actual = batchOutcomes[index];
    assert.equal(actual.ok, false, `case ${index}: expected failure`);
    if (item.diagnostic)
      assert(
        String(actual.error ?? "").includes(item.diagnostic),
        String(actual.error),
      );
  }
  // Also run the real ci-gate shell step end-to-end for failing schedule and workflow_dispatch cases to assert exit status 5.
  await Promise.all(
    ["schedule", "workflow_dispatch"].flatMap((event) => [
      run(event, { ...results, checks: { result: "failure" } }).then(
        (outcome) => {
          assert.ifError(outcome.error);
          assert.equal(
            outcome.status,
            5,
            `${event} failure: ${outcome.stderr}`,
          );
          assert(
            outcome.stderr.includes("checks: expected success, got failure"),
            outcome.stderr,
          );
        },
      ),
      run(event, results, "false").then((outcome) => {
        assert.ifError(outcome.error);
        assert.equal(
          outcome.status,
          5,
          `${event} non-tier3: ${outcome.stderr}`,
        );
        assert(
          outcome.stderr.includes("Unexpected CI event: " + event),
          outcome.stderr,
        );
      }),
    ]),
  );
});

test("ci-gate requires unit coverage on maintenance-only dispatches and leaves other events unchanged", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const gate = jobs["ci-gate"];
  const [step] = gate.steps;
  assert.equal(gate.if, "always()");
  assert.equal(
    step.env.MAINTENANCE,
    "${{ github.event_name == 'workflow_dispatch' && inputs.maintenance_only }}",
  );
  const directory = await mkdtemp(join(tmpdir(), "maintenance-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const results = (required) =>
    Object.fromEntries(
      gate.needs.map((id) => [
        id,
        { result: required.includes(id) ? "success" : "skipped" },
      ]),
    );
  const coverage = results(["test-coverage"]);
  const missing = { ...coverage };
  delete missing["test-coverage"];
  const maintenance = {
    EVENT: "workflow_dispatch",
    TIER3: "false",
    MAINTENANCE: "true",
  };
  const full = results([
    "changes",
    "checks",
    ...selectedPrJobs,
    ...fullSuiteJobs,
    ...qualificationJobs,
  ]);
  const pr = results(requiredPrJobs);
  pr.changes.outputs = {
    full: "false",
    checks: "false",
    "workflow-lint": "false",
    "portal-http": "false",
    infra: "false",
    "dev-install": "false",
    integration: "false",
    clamav: "false",
    "pr-images": "false",
    reason: "fixture",
  };
  const failures = ["failure", "skipped", "cancelled"].map((result) => ({
    name: "maintenance coverage " + result,
    env: maintenance,
    needs: { ...coverage, "test-coverage": { result } },
    status: 5,
    output: "test-coverage: expected success, got " + result,
  }));
  const cases = [
    {
      name: "maintenance coverage success",
      env: maintenance,
      needs: coverage,
      status: 0,
      output: "Maintenance unit coverage passed.\n",
    },
    ...failures,
    {
      name: "maintenance coverage missing",
      env: maintenance,
      needs: missing,
      status: 5,
      output: "test-coverage: expected success, got missing",
    },
    {
      name: "maintenance with another job that ran",
      env: maintenance,
      needs: { ...coverage, checks: { result: "failure" } },
      status: 5,
      output: "checks: expected skipped, got failure",
    },
    {
      name: "pull request",
      env: {
        EVENT: "pull_request",
        TIER3: "false",
        MAINTENANCE: "false",
        DRAFT: "false",
      },
      needs: pr,
      status: 0,
      output: "Tier 1 checks passed (PR selection: fixture).\n",
    },
    {
      name: "full dispatch",
      env: {
        EVENT: "workflow_dispatch",
        TIER3: "true",
        MAINTENANCE: "false",
      },
      needs: full,
      status: 0,
      output: "Manual Tier 3 checks passed.\n",
    },
    {
      name: "full dispatch with only unit coverage",
      env: {
        EVENT: "workflow_dispatch",
        TIER3: "true",
        MAINTENANCE: "false",
      },
      needs: coverage,
      status: 5,
      output: "checks: expected success, got skipped",
    },
    {
      name: "push publication success",
      env: { EVENT: "push", TIER3: "false", MAINTENANCE: "false" },
      needs: results(["publish"]),
      publication: "success",
      status: 0,
      output: "",
    },
    {
      name: "push publication failure",
      env: { EVENT: "push", TIER3: "false", MAINTENANCE: "false" },
      needs: results([]),
      publication: "failure",
      status: 1,
      output: "Main image publication result: expected=true result=failure",
    },
  ];
  await mapWithConcurrency(
    cases.entries().toArray(),
    4,
    async ([index, item]) => {
      const summary = join(directory, index + ".md");
      await writeFile(summary, "");
      const outcome = await runWorkflowScriptAsync(step.run, {
        ...item.env,
        PUBLICATION_EXPECTED: "true",
        PUBLICATION: item.publication ?? "skipped",
        REQUIRED_JOBS: JSON.stringify(item.needs),
        GITHUB_STEP_SUMMARY: summary,
      });
      assert.ifError(outcome.error);
      assert.equal(outcome.status, item.status, item.name + outcome.stderr);
      if (item.status === 0)
        assert.equal(await readFile(summary, "utf8"), item.output, item.name);
      else {
        assert(
          (outcome.stdout + outcome.stderr).includes(item.output),
          item.name,
        );
        assert.equal(await readFile(summary, "utf8"), "", item.name);
      }
    },
  );
});

test("code-scanning admission runs only after Tier 3 CodeQL and before RC promotion", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const job = jobs["code-scanning-gate"];
  assert(job, "Missing Tier 3 code-scanning-gate");
  assert.equal(job.if, "${{ " + tier3Events + " }}");
  assert.deepEqual(job.needs, ["codeql"]);
  assert.equal(job["runs-on"], "ubuntu-slim");
  assert.equal(job["timeout-minutes"], 3);
  assert.deepEqual(job.permissions, {
    contents: "read",
    "security-events": "read",
  });
  const checkout = job.steps[0];
  assert.deepEqual(checkout.with, { "persist-credentials": false });
  const identity = job.steps.find(
    (step) => step.name === "Record CodeQL alert input identity",
  );
  assert.match(identity.run, /record_input_identity codeql-alerts/u);
  const scan = job.steps.find(
    (step) => step.name === "Require no open blocking code-scanning alerts",
  );
  assert.equal(scan.env.GH_TOKEN, "${{ github.token }}");
  assert.deepEqual(scan.run.trim().split("\n"), [
    "source scripts/release/image-manifest.sh",
    "require_clean_code_scanning",
    "require_addon_tier3_lkgr",
  ]);
  const result = job.steps.find(
    (step) => step.name === "Record CodeQL alert result identity",
  );
  assert.match(result.run, /record_input_identity codeql-alerts:success/u);

  const { jobs: release } = parse(await read(".github/workflows/release.yml"));
  assert.equal(release.stg.permissions["security-events"], "read");
  assert.equal(release.prod.permissions["security-events"], undefined);
  const promote = await read("scripts/release/promote-tag.sh");
  assert.match(
    promote,
    /if \[\[ "\$GITHUB_REF_NAME" == v\*-rc\.\* \]\]; then\n {2}require_tier3_lkgr "\$commit"\nfi/u,
  );
  assert(
    promote.indexOf("require_tier3_lkgr") <
      promote.indexOf("download_main_image_manifest"),
  );
});

test("main pushes gate publication while scheduled.yml runs UI coverage and cache seeding", async () => {
  const { on, jobs } = parse(await read(".github/workflows/ci.yml"));
  const { jobs: scheduledJobs } = parse(
    await read(".github/workflows/scheduled.yml"),
  );
  const actions = await readLocalActions();
  const ciEntries = Object.fromEntries(
    Object.entries(jobs).map(([id, job]) => [
      id,
      expandedSteps(job.steps, actions),
    ]),
  );
  const scheduledEntries = Object.fromEntries(
    Object.entries(scheduledJobs).map(([id, job]) => [
      id,
      expandedSteps(job.steps, actions),
    ]),
  );
  const mainPush =
    "github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'WasalX/wasalx-platform'";
  const pushJobs = Object.keys(jobs).filter((id) =>
    jobs[id].if?.includes("github.event_name == 'push'"),
  );
  assert.deepEqual(pushJobs, ["publish"]);
  assert(on.schedule.length > 0);
  assert.deepEqual(on.workflow_dispatch.inputs.maintenance_only, {
    description: "Publish unit coverage without the full suite",
    type: "boolean",
    default: false,
  });
  const maintenanceOnlyMain =
    "(github.event_name == 'workflow_dispatch' && inputs.maintenance_only) && github.ref == 'refs/heads/main' && github.repository == 'WasalX/wasalx-platform'";
  // Seed jobs run in scheduled.yml on main pushes when key inputs change and on weekly/manual maintenance runs.
  const seedJobs = ["seed-caches", "seed-zammad-cache"];
  assert.match(
    scheduledJobs["seed-selection"].if,
    /github\.ref == 'refs\/heads\/main' && github\.repository == 'WasalX\/wasalx-platform'/u,
  );
  assert.deepEqual(
    Object.keys(scheduledJobs).filter((id) =>
      [scheduledJobs[id].needs ?? []].flat().includes("seed-selection"),
    ),
    [...seedJobs, "mirror-images"],
  );
  const cacheWriters = (definitions) =>
    Object.keys(definitions).filter((id) =>
      definitions[id].steps?.some(
        (step) =>
          /^actions\/cache(?:\/save)?@/u.test(step.uses ?? "") ||
          step.with?.seed === "true" ||
          step.with?.["seed-dependencies"] === "true" ||
          step.with?.task === "save-build",
      ),
    );
  assert.deepEqual(cacheWriters(jobs), []);
  assert.deepEqual(cacheWriters(scheduledJobs).sort(), seedJobs);
  const coverage = jobs["test-coverage"];
  assert.equal(coverage.if, maintenanceOnlyMain);
  assert.equal(
    conditionResult(coverage.if, {
      ...eventContext("push"),
      "github.ref": "refs/heads/main",
      "github.repository": "WasalX/wasalx-platform",
    }),
    false,
    "test-coverage must not run on push to main",
  );
  assert.equal(
    conditionResult(coverage.if, {
      ...eventContext("schedule"),
      "github.event.schedule": "43 23 * * *",
      "github.ref": "refs/heads/main",
      "github.repository": "WasalX/wasalx-platform",
    }),
    false,
    "test-coverage must not run on the 23:43 daily Tier-3 LKGR schedule",
  );
  assert.equal(
    conditionResult(coverage.if, {
      ...eventContext("workflow_dispatch"),
      "inputs.maintenance_only": false,
      "github.ref": "refs/heads/main",
      "github.repository": "WasalX/wasalx-platform",
    }),
    false,
    "test-coverage must not run on full Tier-3 manual dispatches",
  );
  assert.equal(
    conditionResult(coverage.if, {
      ...eventContext("workflow_dispatch"),
      "inputs.maintenance_only": true,
      "github.ref": "refs/heads/main",
      "github.repository": "WasalX/wasalx-platform",
    }),
    true,
    "test-coverage runs unit coverage on maintenance_only dispatches",
  );
  const maintenanceDispatch =
    "(github.event_name == 'workflow_dispatch' && inputs.maintenance_only)";
  assert.deepEqual(
    Object.keys(jobs).filter(
      (id) =>
        jobs[id].if.includes(maintenanceDispatch) &&
        !jobs[id].if.includes("!" + maintenanceDispatch),
    ),
    ["test-coverage"],
  );
  assert.equal(jobs["ci-gate"].if, "always()");
  const uiCoverage = scheduledJobs["ui-coverage"];
  assert.equal(uiCoverage.if, mainPush);
  assert.match(uiCoverage.steps[3].run, /node scripts\/ui-coverage\.mjs/u);
  assert.deepEqual(
    uiCoverage.steps
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
      .map((step) => step.with.name),
    ["ui-coverage"],
  );
  assert(jobs["ci-gate"].needs.includes("test-coverage"));
  assert(!jobs.publish.needs?.includes("test-coverage"));
  assert.deepEqual(
    coverage.steps
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
      .map((step) => step.with.name),
    ["unit-coverage"],
  );
  const toolSeed = scheduledEntries["seed-zammad-cache"];
  const infraRestore = toolSeed.find(
    ({ step }) => step.id === "infra-tool-cache",
  );
  for (const id of ["checks", "infra-validate"]) {
    const consumer = ciEntries[id].find(
      ({ step }) => step.name === infraRestore.step.name,
    ).step;
    assert.equal(consumer.uses, infraRestore.step.uses);
    assert.deepEqual(consumer.with, infraRestore.step.with);
  }
  const index = toolSeed.indexOf(infraRestore);
  assert.equal(
    toolSeed[index + 1].step.run,
    "bash scripts/validate-infra.sh --prepare-tools-only",
  );
  const infraSave = toolSeed[index + 2];
  assert(cacheSave(infraSave.step));
  assert.deepEqual(infraSave.step.with, {
    path: infraRestore.step.with.path,
    key: "${{ steps.infra-tool-cache.outputs.cache-primary-key }}",
  });
  const dependencyGuards = {
    "portal-integration": "needs.portal-browser-build.result == 'success'",
    "application-e2e": "needs.portal-browser-build.result == 'success'",
    "platform-operator-e2e": "needs.portal-browser-build.result == 'success'",
    "integration-coverage": "needs.integration.result != 'skipped'",
    "zammad-database-upgrade": "needs.zammad-source-checks.result == 'success'",
  };
  for (const [id, job] of Object.entries(jobs)) {
    if (pushJobs.includes(id) || ["ci-gate", "test-coverage"].includes(id))
      continue;
    assert.doesNotMatch(job.if, /github\.event_name == 'push'/u, id);
    if (
      job.if.includes("github.event_name == 'workflow_dispatch'") ||
      job.if.includes("github.event_name != 'push'")
    ) {
      assert(job.if.includes("maintenance_only"), id);
    }
    if (dependencyGuards[id]) assert(job.if.includes(dependencyGuards[id]), id);
    else
      assert.match(
        job.if,
        /github\.event_name (?:!= 'push'|== '(?:pull_request|merge_group|schedule|workflow_dispatch)')|github\.event\.schedule == /u,
        id,
      );
  }

  const seed = scheduledJobs["seed-caches"];
  assert.equal(
    seed.if,
    "(github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main' && needs.seed-selection.outputs.seed-caches == 'true'",
  );
  assert.equal(
    seed["continue-on-error"],
    undefined,
    "Cache seeds in scheduled.yml report failures visibly",
  );
  assert.equal(seed.needs, "seed-selection");
  assert.equal(jobs.publish.needs, undefined);
  const gate = jobs["ci-gate"];
  assert(gate.needs.includes("publish"));
  assert(!gate.needs.includes("seed-caches"));
  assert(!gate.needs.includes("seed-selection"));
  assert.equal(gate.steps[0].env.PUBLICATION, "${{ needs.publish.result }}");
  const pushPublicationCases = [];
  for (const expected of ["true", "false", ""]) {
    for (const publication of [
      "success",
      "failure",
      "cancelled",
      "skipped",
      "",
    ]) {
      pushPublicationCases.push({ expected, publication });
    }
  }
  await mapWithConcurrency(
    pushPublicationCases,
    8,
    async ({ expected, publication }) => {
      const result = await runWorkflowScriptAsync(gate.steps[0].run, {
        EVENT: "push",
        PUBLICATION_EXPECTED: expected,
        PUBLICATION: publication,
        REQUIRED_JOBS: JSON.stringify({
          codeql: { result: "skipped" },
          "code-scanning-gate": { result: "skipped" },
        }),
      });
      const passed =
        (expected === "true" && publication === "success") ||
        (expected === "false" && publication === "skipped");
      assert.equal(
        result.status,
        passed ? 0 : 1,
        `${expected}/${publication}: ${result.stderr}`,
      );
    },
  );
  await Promise.all(
    ["success", "failure", "cancelled", ""].flatMap((result) => [
      runWorkflowScriptAsync(gate.steps[0].run, {
        EVENT: "push",
        PUBLICATION_EXPECTED: "true",
        PUBLICATION: "success",
        REQUIRED_JOBS: JSON.stringify({
          codeql: { result: "skipped" },
          "code-scanning-gate": { result },
        }),
      }).then((execution) => {
        assert.equal(execution.status, 1, execution.stderr);
        assert.match(execution.stderr, /code-scanning-gate.*expected skipped/u);
      }),
      runWorkflowScriptAsync(gate.steps[0].run, {
        EVENT: "push",
        PUBLICATION_EXPECTED: "true",
        PUBLICATION: "success",
        REQUIRED_JOBS: JSON.stringify({
          codeql: { result },
          "code-scanning-gate": { result: "skipped" },
        }),
      }).then((execution) => {
        assert.equal(execution.status, 1, execution.stderr);
        assert.match(execution.stderr, /codeql.*expected skipped/u);
      }),
    ]),
  );
  const imageSeed = scheduledJobs["seed-zammad-cache"];
  assert.equal(scheduledJobs["seed-caches"].concurrency.group, "seed-caches");
  assert.equal(imageSeed.concurrency.group, "seed-zammad-cache");
  assert.equal(
    imageSeed.if,
    "(github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main' && needs.seed-selection.outputs.seed-zammad-cache == 'true'",
  );
  assert.equal(
    imageSeed["continue-on-error"],
    undefined,
    "Zammad cache seeds in scheduled.yml report failures visibly",
  );
  assert(
    Number.isSafeInteger(jobs.images["timeout-minutes"]),
    "images needs a literal job limit",
  );
  assert(
    imageSeed["timeout-minutes"] > jobs.images["timeout-minutes"],
    "The Zammad cache seed needs time beyond the cold build allowance to export and save layers",
  );
  assert.equal(imageSeed.needs, "seed-selection");
  assert(!jobs["ci-gate"].needs.includes("seed-zammad-cache"));
  const imageAction = "./.github/actions/zammad-compat-image";
  assert.deepEqual(imageSeed.steps.at(-1), {
    uses: imageAction,
    with: { seed: "true" },
  });
  assert(
    imageSeed.steps
      .slice(0, -1)
      .some(
        (step) => step.run === "pnpm run zammad:fetch" && step.if === undefined,
      ),
    "The Zammad cache seed must fetch the pinned add-on before building the image",
  );
  assert(
    jobs["zammad-compatibility"].steps.some(
      (step) => step.uses === imageAction && !step.with,
    ),
  );
  const {
    runs: { steps: imageSteps },
  } = actions[imageAction];
  assert.equal(
    imageSteps.some((step) => step.id === "layers"),
    false,
  );
  assert.equal(
    imageSteps.some((step) => step.uses?.startsWith("actions/cache/")),
    false,
  );
  const build = imageSteps.find(
    (step) => step.name === "Build the full-profile Zammad image",
  );
  assert.match(
    build.run,
    /type=registry,ref=ghcr\.io\/wasalx\/buildcache:zammad-compat/u,
  );
  assert.match(build.run, /compression=zstd/u);
  assert.match(build.run, /ignore-error=true/u);
  assert.match(build.run, /COMMIT_SHA: commit, WASALX_CANDIDATE_TREE: tree/u);
  const pnpmActions = seed.steps.filter(
    (step) => step.uses === "./.github/actions/ci-pnpm",
  );
  const dependencyKey = "${{ steps.pnpm.outputs.dependency-key }}";
  assert.equal(pnpmActions[0].id, "pnpm");
  assert.deepEqual(
    pnpmActions.map((step) => step.with),
    [
      { "seed-dependencies": "true" },
      { task: "build", "dependency-key": dependencyKey, "force-build": "true" },
      { task: "save-build", "dependency-key": dependencyKey },
    ],
  );
  const lint =
    "pnpm run lint --cache --cache-strategy content --cache-location .git/hosted-eslint-cache";
  const mainSeed = scheduledEntries["seed-caches"];
  const prepare = ciEntries["workflow-lint"].find(
    ({ step }) => step.name === "Prepare pinned workflow lint tools",
  ).step;
  const prepareSourceTools = mainSeed.find(
    ({ step }) => step.name === "Prepare pinned source-hook tools",
  );
  const sourceRestore = mainSeed.find(
    ({ step }) =>
      step.id === "source-hooks-cache" &&
      step.uses?.startsWith("actions/cache/restore@"),
  );
  const [sourceRuntime] = cacheKeySources(
    mainSeed,
    sourceRestore,
    sourceRestore.step.with.key,
  );
  const sourceInstall = mainSeed.find(
    ({ step }) => step.name === "Install source hook environments",
  );
  const shellSteps = [
    prepare.run,
    sourceRuntime.step.run,
    sourceInstall.step.run,
    prepareSourceTools.step.run,
    lint,
  ];
  assert.deepEqual(
    mainSeed.flatMap(({ step, call }) =>
      step.run && (!call || shellSteps.includes(step.run)) ? [step.run] : [],
    ),
    shellSteps,
  );
  assertSeedStep(
    prepareSourceTools,
    "source-hook tool preparation runs on main pushes",
  );
  assertSeedStep(
    sourceRuntime,
    "source-hook runtime detection runs on main pushes",
  );
  assertSeedStep(
    mainSeed.find(({ step }) => step.run === lint),
    "ESLint population runs on main pushes",
  );
  const sourceSetup = mainSeed.find((entry) => nodeSetup(entry.step));
  assertSeedStep(
    sourceSetup,
    "source-hook runtime detection uses the pinned Node on main pushes",
  );
  assert(mainSeed.indexOf(sourceSetup) < mainSeed.indexOf(sourceRuntime));
  const eslintSave = mainSeed.find(
    ({ step }) =>
      step.uses?.startsWith("actions/cache/save@") &&
      step.with.path === ".git/hosted-eslint-cache",
  );
  assert.equal(
    eslintSave.step.if,
    "steps.eslint-cache.outputs.cache-hit != 'true'",
  );
  assert.deepEqual(eslintSave.step.with, {
    path: ".git/hosted-eslint-cache",
    key: "${{ steps.eslint-cache.outputs.cache-primary-key }}",
  });
  // The seed writes the ESLint cache entry Lint restores: the same path, key and restore keys.
  assert.deepEqual(
    mainSeed.find(({ step }) => step.id === "eslint-cache").step.with,
    ciEntries.checks.find(({ step }) => step.id === "eslint-cache").step.with,
  );
  const prLint = { ...eventContext("pull_request"), "matrix.mode": "lint" };
  const lintReader = ciEntries.checks.find(({ step }) => step.run === lint);
  assert(
    lintReader &&
      conditionResult(jobs.checks.if, prLint) !== false &&
      reachable(lintReader, prLint),
    "The Lint leg reads the ESLint cache on PRs",
  );
  const lintIndex = mainSeed.findIndex(({ step }) => step.run === lint);
  assert(lintIndex >= 0);
  assert(lintIndex < mainSeed.indexOf(eslintSave));
});

test("Tier 1 PR portal HTTP job builds and checks bundle budget and security headers when selected", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { changes, "portal-http": portalHttp, "ci-gate": gate } = jobs;
  assert.equal(
    changes.outputs["portal-http"],
    "${{ (steps.selection.outputs.full == 'false' && steps.selection.outputs.portal-http == 'false') && 'false' || 'true' }}",
  );
  assert.ok(portalHttp, "ci.yml must define a portal-http job");
  assert.equal(portalHttp.needs, "changes");
  assert.equal(
    portalHttp.if,
    "${{ !cancelled() && github.event_name == 'pull_request' && (needs.changes.result != 'success' || needs.changes.outputs.portal-http != 'false') }}",
  );
  assert.equal(portalHttp.concurrency, undefined);
  assert.equal(portalHttp["runs-on"], "ubuntu-24.04");
  assert.equal(portalHttp["continue-on-error"], undefined);
  assert.equal(portalHttp["timeout-minutes"], 3);
  assert.deepEqual(
    portalHttp.steps.filter((step) => step.run).map((step) => step.run),
    [
      "pnpm run build",
      "node --test --test-concurrency=1 tests/portal-security-headers.test.mjs tests/rendered-html.test.mjs",
    ],
  );
  for (const step of portalHttp.steps) {
    if (step.run === "pnpm run build")
      assert.equal(step.if, "github.event_name == 'pull_request'");
    else assert.equal(step.if, undefined);
    assert.equal(step["continue-on-error"], undefined);
  }
  assert(gate.needs.includes("portal-http"));
});

test("PR infrastructure validation selects affected paths and runs on diff errors", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { "infra-validate": job, "ci-gate": gate, changes } = jobs;
  assert(!Object.hasOwn(jobs, "terraform-test"));
  assert.equal(job.needs, "changes");
  assert.equal(
    job.if,
    "${{ !cancelled() && (github.event_name == 'schedule' || " +
      fullDispatch +
      " || (" +
      ciDiffEvents +
      " && (needs.changes.result != 'success' || needs.changes.outputs.infra != 'false'))) }}",
  );
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.deepEqual(
    job.steps.slice(-3).map(({ run, if: condition }) => [run, condition]),
    [
      [
        "timeout --verbose --kill-after=2s 25s bash scripts/validate-infra.sh --prepare-tools-only",
        undefined,
      ],
      ["bash scripts/validate-infra.sh", undefined],
      ["bash scripts/validate-infra.sh --terraform-test-only", undefined],
    ],
  );
  assert(gate.needs.includes("infra-validate"));
  assert.equal(
    changes.outputs.infra,
    "${{ (steps.selection.outputs.full == 'true' || steps.selection.outputs.infra == 'true') && 'true' || steps.infra.outputs.needed }}",
  );
  const paths = [
    "infra/helm/",
    "infra/terraform/",
    ":(glob)scripts/validate-*",
    "scripts/release/fetch-verified-asset.sh",
    "compose.full.yaml",
    "tests/fixtures/production-backup-alerts.yaml",
    "tests/secret-adapter-readiness.test.rb",
    "docs/runbooks/alert-response.md",
    "infra/docker/full/prometheus/alerts.yaml",
    ".github/workflows/ci.yml",
  ].join(" ");
  const directory = await mkdtemp(
    join(tmpdir(), "wasalx-infra-validate-changes-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const detector = changes.steps.find((step) => step.id === "infra");
  assert.equal(detector.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  for (const [base, status, needed] of [
    ["HEAD^1", 0, false],
    ["HEAD^1", 1, true],
    ["HEAD^1", 128, true],
    ["", 0, true],
  ]) {
    const outputFile = join(directory, `infra-${base ? status : "empty"}`);
    const result = runWorkflowScript(
      `git() {
  test "$*" = "diff --quiet --no-ext-diff --no-renames HEAD^1 HEAD -- $DIFF_PATHS" || exit 99
  return "$DIFF_STATUS"
}
${detector.run}`,
      {
        GITHUB_OUTPUT: outputFile.replaceAll("\\", "/"),
        DIFF_PATHS: paths,
        DIFF_STATUS: String(status),
        BASE: base,
      },
    );
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(
      (await readFile(outputFile, "utf8")).trim(),
      `needed=${needed}`,
    );
  }
});

test("fixture-only PRs select dependency lanes and fail closed on an unmapped helper", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ci-selection-fixtures-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      {
        cwd: directory,
        encoding: "utf8",
        windowsHide: true,
      },
    ).trim();
  git("init", "--quiet");
  const portal = "tests/support/workspace-picker.fixture.mjs";
  const zammad = "tests/fixtures/zammad-ticket-template-fixture.mjs";
  const preload = "tests/helpers/operator-input-fixtures.mjs";
  const unmapped = "tests/helpers/unmapped.fixture.mjs";
  const actionPaths = ["ci-pnpm", "zammad-compat-image", "ci-buildx"].map(
    (name) => `.github/actions/${name}/action.yml`,
  );
  for (const [path, contents] of Object.entries({
    "package.json": await read("package.json"),
    ...Object.fromEntries(
      await Promise.all(
        actionPaths.map(async (path) => [path, await read(path)]),
      ),
    ),
    "tests/multitenant-e2e.test.mjs":
      'import "./support/workspace-picker.fixture.mjs";\n',
    "tests/zammad-image-browser-compat.test.mjs":
      'import "./fixtures/zammad-ticket-template-fixture.mjs";\n',
    [portal]: "export const fixture = true;\n",
    [zammad]: "export const fixture = true;\n",
    [preload]: "export const fixture = true;\n",
    [unmapped]: "export const fixture = true;\n",
  })) {
    await mkdir(join(directory, posix.dirname(path)), { recursive: true });
    await writeFile(join(directory, path), contents);
    git("add", "--", path);
  }
  git("commit", "--quiet", "-m", "Seed the fixture dependencies");

  for (const [fixture, lanes] of [
    [portal, ["integration"]],
    [zammad, ["zammad"]],
    [preload, ["integration", "zammad"]],
    [unmapped, []],
  ]) {
    await t.test(fixture, async () => {
      const base = git("rev-parse", "HEAD");
      await writeFile(join(directory, fixture), "updated fixture\n");
      git("add", "--", fixture);
      const tree = git("write-tree");
      const feature = git(
        "commit-tree",
        tree,
        "-p",
        base,
        "-m",
        "Modify the fixture",
      );
      git(
        "update-ref",
        "HEAD",
        git(
          "commit-tree",
          tree,
          "-p",
          base,
          "-p",
          feature,
          "-m",
          "PR test merge",
        ),
      );
      assert.equal(git("diff", "--name-status", base, "HEAD"), "M\t" + fixture);

      const selection = planSelection("pull_request", base, directory);
      assert.equal(selection.full, lanes.length === 0, selection.reason);
      assert.equal(selection.checks, true);
      assert.deepEqual(
        Object.keys(selection.lanes).filter((key) => selection.lanes[key]),
        lanes,
      );
      if (lanes.length === 0)
        assert.equal(selection.reason, "unmapped input (" + fixture + ")");
    });
  }
});

test("expressionValue parses workflow expressions linearly without regex backtracking", () => {
  const context = {
    "inputs.flag": true,
    "inputs.count": 7,
    "inputs.name": "alpha",
    "inputs.obj": { nested: true },
  };
  assert.strictEqual(expressionValue("${{ inputs.flag }}", context), true);
  assert.strictEqual(expressionValue("${{ inputs.count }}", context), 7);
  assert.strictEqual(expressionValue("${{ null }}", context), null);
  assert.strictEqual(expressionValue("${{ inputs.obj }}", context), undefined);
  assert.strictEqual(
    expressionValue("prefix-${{ inputs.name }}-${{ inputs.count }}", context),
    "prefix-alpha-7",
  );
  assert.strictEqual(expressionValue("a-${{ null }}-b", context), "a--b");
  assert.strictEqual(
    expressionValue("${{ 'it''s }} ok' }}", context),
    "it's }} ok",
  );
  assert.strictEqual(
    expressionValue("wrap:${{ 'a''b}}c' }}:end", context),
    "wrap:a'b}}c:end",
  );
  assert.strictEqual(expressionValue("${{ 'a' == '}' }}", context), false);
  assert.strictEqual(expressionValue("${{ 'a' }}}", context), "a}");
  assert.strictEqual(expressionValue("plain text", context), "plain text");
  assert.strictEqual(expressionValue(42, context), 42);
  assert.strictEqual(expressionValue("${{ inputs.flag", context), undefined);
  assert.strictEqual(
    expressionValue("prefix ${{ 'unclosed", context),
    undefined,
  );
  assert.strictEqual(
    expressionValue("${{ 'ok' }} ${{ unclosed", context),
    undefined,
  );
  assert.strictEqual(
    expressionValue("${{ 'unclosed ${{ 'ok' }}", context),
    undefined,
  );

  const adversarialInputs = [
    "${{" + "''".repeat(10_000) + "'",
    "${{" + "}".repeat(10_000),
    "${{".repeat(5_000) + "''".repeat(5_000) + "'",
  ];
  for (const input of adversarialInputs) {
    const start = performance.now();
    assert.strictEqual(expressionValue(input, context), undefined);
    const elapsedMs = performance.now() - start;
    assert(
      elapsedMs < 50,
      `Expected linear scan under 50ms, got ${elapsedMs.toFixed(2)}ms`,
    );
  }
});

test("checks lint self-gate selects affected browser, image, pnpm, and source-hook contracts", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const selfGate = jobs.checks.steps.find((step) => step.id === "self-gate");
  assert(selfGate, "checks must define self-gate");
  const directory = await mkdtemp(join(tmpdir(), "ci-checks-self-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd: directory,
        encoding: "utf8",
        windowsHide: true,
      },
    ).trim();
  git("init", "--quiet");
  const files = [
    "app/page.tsx",
    "scripts/release/playwright-network-native.py",
    "scripts/release/playwright-runner.py",
    "docs/runbooks/images-by-digest.md",
    "scripts/contracts/waha-simulation-server.mjs",
    "scripts/validate-infra.sh",
    "scripts/build-zammad-previous-stable-image.sh",
    ".env.example",
    "infra/helm/wasalx/values.yaml",
    "services/workspace-configurator/src/config.ts",
    "services/fixture/Dockerfile.custom",
    "services/control-api/package.json",
    "package.json",
    ".github/checkstyle.xml",
    "infra/docker/full/keycloak/themes/email/template.ftl",
    "app/email/template.ftl",
  ];
  for (const file of files) {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(join(directory, file), "initial\n");
    git("add", "--", file);
  }
  git("commit", "--quiet", "-m", "Base fixture");
  const base = git("rev-parse", "HEAD");
  const parseOutputs = (text) =>
    Object.fromEntries(
      text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=", 2)),
    );
  const runGate = async (name, event = "pull_request") => {
    const outFile = join(directory, `out-${name}.txt`);
    const summaryFile = join(directory, `summary-${name}.txt`);
    await writeFile(outFile, "");
    await writeFile(summaryFile, "");
    const result = await runWorkflowScriptAsync(
      selfGate.run,
      {
        EVENT: event,
        MATRIX_MODE: "lint",
        GITHUB_OUTPUT: outFile.replaceAll("\\", "/"),
        GITHUB_STEP_SUMMARY: summaryFile.replaceAll("\\", "/"),
      },
      directory,
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    return parseOutputs(await readFile(outFile, "utf8"));
  };
  const allLintFlags = [
    "cosign",
    "image_contracts",
    "secret_adapter",
    "browser_network",
    "pnpm_offline",
    "source_hook_proof",
    "freemarker",
  ];

  // Root commit without HEAD^1 must fail closed on PRs.
  const noParent = await runGate("no-parent");
  for (const flag of allLintFlags) {
    assert.equal(noParent[flag], "true", `no-parent ${flag}`);
  }
  // Non-PR runs must enable every lint gate unconditionally.
  const scheduled = await runGate("schedule", "schedule");
  for (const flag of allLintFlags) {
    assert.equal(scheduled[flag], "true", `schedule ${flag}`);
  }

  const cases = [
    ["app/page.tsx", []],
    [
      "scripts/release/playwright-network-native.py",
      ["browser_network", "image_contracts"],
    ],
    [
      "scripts/release/playwright-runner.py",
      ["browser_network", "image_contracts"],
    ],
    ["docs/runbooks/images-by-digest.md", ["image_contracts"]],
    ["scripts/contracts/waha-simulation-server.mjs", ["image_contracts"]],
    ["scripts/validate-infra.sh", ["image_contracts", "secret_adapter"]],
    ["scripts/build-zammad-previous-stable-image.sh", ["image_contracts"]],
    [".env.example", ["image_contracts"]],
    ["infra/helm/wasalx/values.yaml", ["image_contracts", "secret_adapter"]],
    ["services/workspace-configurator/src/config.ts", ["image_contracts"]],
    ["services/fixture/Dockerfile.custom", ["image_contracts"]],
    ["services/control-api/package.json", ["pnpm_offline"]],
    ["package.json", ["pnpm_offline", "source_hook_proof", "freemarker"]],
    [".github/checkstyle.xml", ["source_hook_proof", "freemarker"]],
    [
      "infra/docker/full/keycloak/themes/email/template.ftl",
      ["image_contracts", "freemarker"],
    ],
    ["app/email/template.ftl", ["freemarker"]],
  ];

  for (const [index, [changedFile, expectedTrue]] of cases.entries()) {
    git("reset", "--hard", "--quiet", base);
    await writeFile(join(directory, changedFile), `updated-${index}\n`);
    git("add", "--", changedFile);
    git("commit", "--quiet", "-m", `Update ${changedFile}`);
    const outputs = await runGate(`case-${index}`);
    for (const flag of allLintFlags) {
      assert.equal(
        outputs[flag],
        expectedTrue.includes(flag) ? "true" : "false",
        `${changedFile} -> ${flag}`,
      );
    }
  }
});

test("no workflow uses pull_request_target", async () => {
  const workflows = await readWorkflows();
  for (const [file, workflow] of Object.entries(workflows)) {
    assert(
      !Object.hasOwn(workflow.on ?? {}, "pull_request_target"),
      `${file} must not use pull_request_target`,
    );
  }
});

test("every job checks out the repository before calling a local composite action", async () => {
  const workflows = await readWorkflows();
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      let checkedOut = false;
      for (const [index, step] of (job.steps ?? []).entries()) {
        if (/^actions\/checkout@[0-9a-f]{40}$/u.test(step.uses ?? "")) {
          checkedOut = true;
        }
        if (step.uses?.startsWith("./.github/actions/")) {
          assert(
            checkedOut,
            `${file} job "${jobId}" step[${index}] calls ${step.uses} before actions/checkout`,
          );
        }
      }
    }
  }
});
