import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { zammadBuildConfig } from "../scripts/zammad-compat-image.mjs";
import {
  assertWorkflowCacheContracts,
  cacheRestore,
  cacheSave,
  cacheScenarios,
  conditionResult,
  entryConditions,
  expandedSteps,
  expressionValue,
  read,
  readCacheContractInputs,
  readLocalActions,
  readWorkflows,
  repository,
  runWorkflowScript,
  selectionContext,
  serviceBuildOperations,
  serviceBuildPins,
  workflowContexts,
} from "./hosted-ci-support.mjs";

test("a workspace reinstall after checkout supplies subsequent seed readers", async () => {
  const [workflows, actions, scripts, configs] =
    await readCacheContractInputs();
  const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
  const install = steps.findIndex((step) => step.id === "pnpm");
  steps.splice(install + 1, 0, structuredClone(steps[0]), {
    uses: steps[install].uses,
    id: "reinstall",
  });
  const comparison =
    workflows["typescript-comparison.yml"].jobs["typescript-comparison"].steps;
  comparison.splice(
    comparison.findIndex(cacheRestore),
    0,
    {
      if: "github.event_name == 'push'",
      run: 'echo "PNPM_STORE_PATH=elsewhere" >> "$GITHUB_ENV"',
    },
    { run: 'echo "UNRELATED=ok" >> "$GITHUB_ENV"' },
  );
  assertWorkflowCacheContracts(workflows, actions, scripts, configs);
});

test("a repository-relative pnpm store differs across checkout locations", async () => {
  const [workflows, actions, scripts, configs] =
    await readCacheContractInputs();
  configs["pnpm-workspace.yaml"] += "\nstoreDir: .pnpm-store\n";
  assert.throws(
    () => assertWorkflowCacheContracts(workflows, actions, scripts, configs),
    /typescript-comparison.*main writer.*cache path/u,
  );
});

test("a conditional cache lookup does not supply files on a reader miss", async () => {
  const [workflows, actions, scripts, configs] =
    await readCacheContractInputs();
  const restore = actions["./.github/actions/ci-pnpm"].runs.steps.find(
    (step) => step.id === "services",
  );
  restore.with["lookup-only"] =
    "${{ steps.modules.outputs.cache-hit != 'true' }}";
  assert.throws(
    () => assertWorkflowCacheContracts(workflows, actions, scripts, configs),
    /checks.*preceding.*restore.*services-build/u,
  );
});

function hashFilesArguments(text) {
  const found = [];
  for (
    let start = text.indexOf("hashFiles(");
    start >= 0;
    start = text.indexOf("hashFiles(", start + 1)
  ) {
    let depth = 0;
    let end = start + "hashFiles".length;
    for (; end < text.length; end += 1) {
      if (text[end] === "(") depth += 1;
      else if (text[end] === ")" && (depth -= 1) === 0) break;
    }
    assert(end < text.length, "Unclosed hashFiles call");
    found.push(
      ...text
        .slice(start + "hashFiles(".length, end)
        .split(",")
        .map((argument) => argument.trim()),
    );
  }
  return found;
}

// A hashFiles pattern as a path regex: `**/` spans directories, a trailing `/**` takes the tree, `*` one segment.
const hashFilesPattern = (pattern) =>
  new RegExp(
    "^" +
      pattern
        .split(/(\*\*\/|\/\*\*$|\*)/u)
        .map(
          (part) =>
            ({ "**/": "(?:.*/)?", "/**": "/.*", "*": "[^/]*" })[part] ??
            part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"),
        )
        .join("") +
      "$",
    "u",
  );

test("main pushes that change a cache-key input seed that cache", async (t) => {
  const workflow = ".github/workflows/cache-seed.yml";
  const seedWorkflow = parse(await read(workflow));
  const { jobs } = seedWorkflow;
  const compose = await read("compose.full.yaml");
  const selection = jobs["seed-selection"];
  const select = selection.steps.find((step) => step.id === "select");
  const seedJobs = ["seed-caches", "seed-zammad-cache"];
  const inputsVariable = (id) =>
    id.toUpperCase().replaceAll("-", "_") + "_INPUTS";
  assert.deepEqual(
    selection.outputs,
    Object.fromEntries(
      seedJobs.map((id) => [id, "${{ steps.select.outputs." + id + " }}"]),
    ),
  );
  assert.deepEqual(selection.steps[0].with, {
    "fetch-depth": 2,
    "persist-credentials": false,
  });
  assert.equal(select.env.EVENT, "${{ github.event_name }}");
  assert.equal(select.env.BEFORE, "${{ github.event.before }}");
  const listed = new Map(
    seedJobs.map((id) => {
      const inputs =
        select.env[inputsVariable(id)]?.trimEnd().split("\n") ?? [];
      assert(
        inputs.length > 0 && inputs.every(Boolean),
        id + " needs its key inputs",
      );
      assert.equal(
        new Set(inputs).size,
        inputs.length,
        id + " lists an input twice",
      );
      return [id, inputs];
    }),
  );

  // The Tier 2 fast guard saves the service build from every main push with the same Node version.
  const ciPnpm = "./.github/actions/ci-pnpm";
  const workflows = await readWorkflows();
  const actions = await readLocalActions();
  const contexts = workflowContexts(workflows);
  const fastGuard = workflows["main-fast.yml"];
  assert.deepEqual(fastGuard.on, { push: { branches: ["main"] } });
  const fastSaves = (job) =>
    job.steps?.find(
      (step) => step.uses === ciPnpm && step.with?.task === "save-build",
    );
  const fastSaveJob = Object.entries(fastGuard.jobs).find(([, job]) =>
    fastSaves(job),
  );
  assert(fastSaveJob, "the fast guard saves the service build");
  const [fastId, fastSaver] = fastSaveJob;
  assert.equal(
    fastSaver.if,
    undefined,
    "the fast guard saves the service build on every push",
  );
  assert.equal(
    fastSaver.needs,
    undefined,
    "the fast guard saves the service build on every push",
  );
  assert.equal(
    fastSaves(fastSaver).if,
    undefined,
    "the fast guard saves the service build on every push",
  );
  // The dependency key includes the active Node version. Compare the legs that actually use this cache.
  const serviceBuildNode = {};
  for (const [file, { jobs }] of Object.entries(workflows)) {
    for (const [id, job] of Object.entries(jobs)) {
      const label = `${file}:${id}`;
      const pins = serviceBuildPins(
        job,
        contexts[file].values(),
        actions,
        label,
      );
      if (pins.length) serviceBuildNode[label] = pins;
    }
  }
  assert(
    Object.hasOwn(serviceBuildNode, "cache-seed.yml:seed-caches"),
    "the seed saves the service build",
  );
  const fastPin = serviceBuildNode["main-fast.yml:" + fastId]?.[0];
  assert(fastPin, "the fast guard saves the service build on main pushes");
  assert.equal(
    new Set(Object.values(serviceBuildNode).flat()).size,
    1,
    "Service-build jobs pin different Node versions: " +
      JSON.stringify(serviceBuildNode),
  );
  for (const job of [fastSaver, jobs["seed-caches"]]) {
    const entries = expandedSteps(job.steps, actions);
    const mainMiss = cacheScenarios(
      entries,
      selectionContext(seedWorkflow, "push"),
    )[0];
    const operations = serviceBuildOperations(entries);
    const savesOnMainMiss = operations.some(
      ({ entry }) =>
        cacheSave(entry.step) &&
        entryConditions(entry, mainMiss).every(
          ({ condition, context }) =>
            conditionResult(condition, context) === true,
        ),
    );
    assert(
      savesOnMainMiss,
      "The service-build cache writer runs on a main push miss",
    );
  }

  // A seed job's keys come from its own steps and every local action they use, nested actions included.
  for (const id of seedJobs) {
    const inputs = listed.get(id);
    const files = [workflow];
    const patterns = [];
    const sourcePatterns = [];
    const sources = [
      { text: JSON.stringify(jobs[id].steps), steps: jobs[id].steps },
    ];
    const actions = [
      ...new Set(
        jobs[id].steps.flatMap((step) =>
          step.uses?.startsWith("./.github/actions/") ? [step.uses] : [],
        ),
      ),
    ];
    for (const action of actions) {
      const file = action.slice(2) + "/action.yml";
      const text = await read(file);
      const {
        runs: { steps },
      } = parse(text);
      files.push(file);
      sources.push({ text, steps });
      for (const step of steps)
        if (
          step.uses?.startsWith("./.github/actions/") &&
          !actions.includes(step.uses)
        )
          actions.push(step.uses);
    }
    for (const { text, steps } of sources) {
      for (const argument of hashFilesArguments(text)) {
        const literal = argument.match(/^'([^']+)'$/u)?.[1];
        if (literal) patterns.push(literal);
        else {
          assert.equal(
            argument,
            "fromJSON(steps.build-inputs.outputs.config).dockerfile",
            id + " has an unresolved key input",
          );
          files.push(zammadBuildConfig(compose).dockerfile);
        }
      }
      // Files read by a step whose outputs a cache key uses.
      const keys = steps
        .filter((step) =>
          /^actions\/cache\/(?:restore|save)@/u.test(step.uses ?? ""),
        )
        .map((step) => JSON.stringify(step.with));
      for (const [, stepId] of keys
        .join("\n")
        .matchAll(/steps\.([\w-]+)\.outputs\./gu)) {
        const run = steps.find((step) => step.id === stepId)?.run ?? "";
        for (const [, opened, imported, script] of run.matchAll(
          /readFileSync\('([^']+)'|from '\.\/([^']+)'|bash ([\w./-]+\.sh)/gu,
        )) {
          files.push(opened ?? imported ?? script);
        }
        // A tracked-file listing feeds the key every file its pathspecs match.
        for (const [, command] of run.matchAll(
          /\bgit ls-files\b(.*?)(?:\||$)/gmu,
        )) {
          const pathspecs =
            command.split(" -- ")[1]?.trim().split(/\s+/u) ?? [];
          assert(
            pathspecs.length > 0,
            `${id} key step ${stepId} lists tracked files without a pathspec`,
          );
          for (const pathspec of pathspecs) {
            const specs =
              pathspec === '"${sources[@]}"'
                ? [
                    ...(run
                      .match(/^\s*sources=\((.*)\)$/mu)?.[1]
                      .matchAll(/'([^']+)'/gu) ?? []),
                  ].map(([, spec]) => spec)
                : [pathspec.match(/^'([^']+)'$/u)?.[1]];
            assert(
              specs.length > 0 &&
                specs.every((spec) => spec?.startsWith(":(glob)")),
              `${id} key step ${stepId} lists ${pathspec}, which seed selection cannot match`,
            );
            sourcePatterns.push(
              ...specs.map((spec) => ({
                stepId,
                pattern: spec.slice(":(glob)".length),
              })),
            );
          }
        }
      }
    }
    const savesBuild = jobs[id].steps.some(
      (step) => step.uses === ciPnpm && step.with?.task === "save-build",
    );
    assert(
      sourcePatterns.some(({ stepId }) => stepId === "build-key"),
      id + " service build sources",
    );
    for (const { stepId, pattern } of sourcePatterns) {
      if (inputs.includes(pattern)) continue;
      // Only the service build key lists sources, and the fast guard saves it on every push.
      assert(
        stepId === "build-key" &&
          (!savesBuild ||
            fastPin === serviceBuildNode["cache-seed.yml:" + id]?.[0]),
        `${id} seeds a key that lists ${pattern}, so seed selection must list it`,
      );
    }
    assert(patterns.length > 0, id + " key inputs");
    for (const pattern of new Set(patterns))
      assert(
        inputs.includes(pattern),
        `${id} seeds a key that hashes ${pattern}, so seed selection must list it`,
      );
    for (const file of new Set(files.filter(Boolean))) {
      assert(
        inputs.some((input) => hashFilesPattern(input).test(file)),
        `${id} key input ${file} has no seeding trigger`,
      );
    }
  }

  const directory = await mkdtemp(join(tmpdir(), "seed-selection-"));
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
  git("init", "--quiet", "--template=");
  const output = join(directory, ".selection").replaceAll("\\", "/");
  const change = async (file) => {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(
      join(directory, file),
      file + " " + git("rev-list", "--all", "--count") + "\n",
    );
    git("add", "--", file);
    git("commit", "--quiet", "-m", "Change " + file);
  };
  const run = async (event, before = git("rev-parse", "HEAD^")) => {
    await writeFile(output, "");
    const context = {
      ...selectionContext(seedWorkflow, event),
      "github.event.before": before,
    };
    const env = Object.fromEntries(
      Object.entries(select.env).map(([key, value]) => [
        key,
        expressionValue(value, context),
      ]),
    );
    env.GITHUB_OUTPUT = output;
    const result = runWorkflowScript(select.run, env, directory);
    assert.equal(result.status, 0, result.stderr);
    const emitted = Object.fromEntries(
      (await readFile(output, "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => line.split("=")),
    );
    assert.deepEqual(Object.keys(emitted).sort(), [...seedJobs].sort());
    for (const [id, value] of Object.entries(emitted))
      context[`steps.${select.id}.outputs.${id}`] = value;
    for (const [id, binding] of Object.entries(selection.outputs)) {
      context[`needs.seed-selection.outputs.${id}`] = expressionValue(
        binding,
        context,
      );
    }
    for (const id of seedJobs) {
      assert.equal(jobs[id].needs, "seed-selection");
      assert.equal(
        String(conditionResult(jobs[id].if, context)),
        emitted[id],
        `${event} must propagate select to ${id}`,
      );
    }
    return emitted;
  };
  for (const file of ["docs/base.md", "docs/older.md", "docs/unrelated.md"])
    await change(file);
  assert.deepEqual(await run("push"), {
    "seed-caches": "false",
    "seed-zammad-cache": "false",
  });
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.deepEqual(
      await run(event),
      { "seed-caches": "true", "seed-zammad-cache": "true" },
      event,
    );
  }
  for (const before of ["0".repeat(40), git("rev-parse", "HEAD~1^"), ""]) {
    assert.deepEqual(
      await run("push", before),
      { "seed-caches": "true", "seed-zammad-cache": "true" },
      "A push that cannot be compared with the previous main commit seeds every cache",
    );
  }
  // A changed path matching any listed pattern seeds that job, the hashFiles way.
  const unseeded = new Map(seedJobs.map((id) => [id, 0]));
  for (const [id, inputs] of listed) {
    for (const input of inputs) {
      const file = input
        .replace(/^\*\*\//u, "nested/")
        .replace(/\/\*\*$/u, "/fixture")
        .replaceAll("*", "fixture");
      assert.match(file, hashFilesPattern(input));
      await change(file);
      const selected = await run("push");
      assert.equal(
        selected[id],
        "true",
        `${id} must seed when ${file} changes`,
      );
      // An input listed for one seed job leaves the other job unseeded.
      for (const [other, otherInputs] of listed) {
        if (
          other === id ||
          otherInputs.some((pattern) => hashFilesPattern(pattern).test(file))
        )
          continue;
        assert.equal(
          selected[other],
          "false",
          `${other} must not seed when only ${file} changes`,
        );
        unseeded.set(other, unseeded.get(other) + 1);
      }
    }
  }
  for (const [id, count] of unseeded)
    assert(count > 0, id + " must stay unseeded by another job's input");
  await change("services/fixture/nested/tsconfig.json");
  assert.deepEqual(
    await run("push"),
    { "seed-caches": "false", "seed-zammad-cache": "false" },
    "Seed selection matches a single directory for `*`, as hashFiles does",
  );
});

test("cache seeds run in their own workflow, outside ci.yml and every release and deploy gate", async () => {
  const workflowDir = ".github/workflows";
  const seedFile = "cache-seed.yml";
  const seedWorkflow = parse(await read(workflowDir + "/" + seedFile));
  const ci = parse(await read(workflowDir + "/ci.yml"));
  const seedJobs = ["seed-selection", "seed-caches", "seed-zammad-cache"];
  assert.deepEqual(Object.keys(seedWorkflow.jobs), seedJobs);
  assert.deepEqual(seedWorkflow.on, {
    push: { branches: ["main"] },
    schedule: [{ cron: "43 */6 * * *" }],
    workflow_dispatch: null,
  });
  assert.deepEqual(
    ci.on.schedule
      .map(({ cron }) => cron)
      .filter((cron) => cron === "43 */6 * * *"),
    ["43 */6 * * *"],
  );
  assert.notEqual(seedWorkflow.name, ci.name);
  // A failed or cut-off seed must turn its own run red.
  for (const [id, job] of Object.entries(seedWorkflow.jobs)) {
    assert.equal(job["continue-on-error"], undefined, id);
    assert(
      job.steps.every((step) => step["continue-on-error"] === undefined),
      id,
    );
  }

  // No other workflow runs a seed or waits on one, so a red seed run cannot fail ci.yml or a gate's run.
  for (const file of await readdir(join(repository, workflowDir))) {
    if (!/\.ya?ml$/u.test(file) || file === seedFile) continue;
    const { jobs } = parse(await read(workflowDir + "/" + file));
    for (const [id, job] of Object.entries(jobs)) {
      assert(!seedJobs.includes(id), `${file} must not run the ${id} seed job`);
      assert.deepEqual(
        [job.needs ?? []].flat().filter((need) => seedJobs.includes(need)),
        [],
        `${file}/${id} must not need a seed`,
      );
    }
  }
  assert(!ci.jobs["ci-gate"].needs.some((need) => seedJobs.includes(need)));

  // Image aliases, releases, Tier 3 qualification and DEV deploys read only ci.yml run conclusions.
  const aliases = parse(await read(workflowDir + "/main-image-aliases.yml"));
  assert.deepEqual(aliases.on.workflow_run.workflows, [ci.name]);
  const workflowReads = (text) =>
    new Set(
      [
        ...text.matchAll(/workflows\/([\w.-]+\.yml)|--workflow ([\w.-]+)/gu),
      ].map(([, path, flag]) => path ?? flag),
    );
  for (const file of [
    workflowDir + "/main-image-aliases.yml",
    workflowDir + "/release.yml",
    "scripts/release/image-manifest.sh",
    "scripts/dev-install/templates/pull-agent.py",
    "scripts/dev-install/templates/dev-deploy.py",
  ]) {
    const reads = workflowReads(await read(file));
    assert(reads.has("ci.yml"), file);
    assert(!reads.has(seedFile), file + " must not read cache seed runs");
  }
  assert.match(
    await read("scripts/release/promote-tag.sh"),
    /^source scripts\/release\/image-manifest\.sh$/mu,
  );
});

test("CI restores pnpm caches and builds cleanly in the merge queue", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { jobs: comparison } = parse(
    await read(".github/workflows/typescript-comparison.yml"),
  );
  const actionPath = "./.github/actions/ci-pnpm";
  const action = parse(await read(".github/actions/ci-pnpm/action.yml"));

  for (const job of [jobs.checks, jobs.integration]) {
    assert.equal(
      job.steps.find((step) => step.id === "pnpm")?.uses,
      actionPath,
    );
  }
  const eslintRestore = jobs.checks.steps.find(
    (step) => step.id === "eslint-cache",
  );
  assert.match(eslintRestore.uses, /^actions\/cache\/restore@/u);
  assert.equal(eslintRestore.with["fail-on-cache-miss"], undefined);
  const modules = action.runs.steps.find((step) => step.id === "modules");
  const restoreEvents = [
    "pull_request",
    "merge_group",
    "push",
    "schedule",
    "workflow_dispatch",
  ];
  assert.equal(
    modules.if,
    "inputs.task == 'install' && (" +
      restoreEvents
        .map((event) => `github.event_name == '${event}'`)
        .join(" || ") +
      ")",
  );
  const store = action.runs.steps.find((step) => step.id === "store");
  const comparisonStore = comparison["typescript-comparison"].steps.find(
    (step) => step.with?.path === "${{ env.PNPM_STORE_PATH }}",
  );
  for (const step of [modules, store, comparisonStore]) {
    assert.match(step.uses, /^actions\/cache\/restore@/u);
    assert.equal(
      step.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS,
      "1",
      step.id ?? step.with.path,
    );
  }
  assert(action.runs.steps.indexOf(modules) < action.runs.steps.indexOf(store));
  assert(store?.if.includes("steps.modules.outputs.cache-hit != 'true'"));
  assert.equal(modules.with.key, "${{ steps.pnpm.outputs.dependency-key }}");
  assert(
    !Object.hasOwn(modules.with, "restore-keys"),
    "Workspace modules require an exact dependency key",
  );
  const cacheDir = "${{ runner.temp }}/ci-pnpm";
  assert(
    modules.with.path
      .split("\n")
      .includes(`${cacheDir}/lockfile-verified.jsonl`),
  );
  const proof = jobs.checks.steps.find(
    (step) => step.name === "Verify the offline pnpm workspace cache",
  );
  assert.equal(proof.if, "matrix.mode == 'lint'");
  assert.equal(proof.run, "bash tests/ci-pnpm-offline.test.sh");
  assert.deepEqual(proof.env, {
    PNPM_CACHE_DIR: cacheDir,
    COREPACK_ENABLE_NETWORK: "0",
  });
  assert(
    jobs.checks.steps.indexOf(proof) >
      jobs.checks.steps.findIndex((step) => step.id === "pnpm"),
  );

  const keyStep = action.runs.steps.find((step) => step.id === "pnpm");
  assert.deepEqual(keyStep.env, {
    MODULES_HASH:
      "${{ hashFiles('pnpm-lock.yaml', 'pnpm-workspace.yaml', '**/package.json', 'patches/**', '.npmrc') }}",
    RUNNER_PLATFORM: "${{ runner.os }}-${{ runner.arch }}",
  });
  const directory = await mkdtemp(join(tmpdir(), "wasalx-cache-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyScript =
    `
corepack() {
  printf 'corepack %s\\n' "$*" >> "$BOOTSTRAP_TRACE"
}
pnpm() {
  printf 'pnpm %s\\n' "$*" >> "$BOOTSTRAP_TRACE"
  if [[ -n "$STORE_FAILURE" ]]; then return "$STORE_FAILURE"; fi
  echo /fixture-store
}
timeout() {
  printf 'deadline %s %s\\n' "$1" "$2" >> "$BOOTSTRAP_TRACE"
  shift 2
  "$@"
}
export -f corepack pnpm timeout
node() { echo "$NODE_VERSION"; }
` + keyStep.run;
  const trace = join(directory, "trace").replaceAll("\\", "/");
  const fixture = { BOOTSTRAP_TRACE: trace, STORE_FAILURE: "" };
  for (const [index, platform, version, hash] of [
    [1, "Linux-X64", "v24.13.1", "hash1"],
    [2, "Linux-ARM64", "v24.13.1", "hash1"],
    [3, "Linux-X64", "v24.13.2", "hash1"],
    [4, "Linux-X64", "v24.13.1", "hash2"],
  ]) {
    const output = join(directory, String(index)).replaceAll("\\", "/");
    const result = runWorkflowScript(
      keyScript,
      {
        ...fixture,
        GITHUB_OUTPUT: output,
        MODULES_HASH: hash,
        RUNNER_PLATFORM: platform,
        NODE_VERSION: version,
      },
      repository,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      (await readFile(output, "utf8")).trim(),
      "store=/fixture-store\n" +
        `dependency-key=pnpm-modules-v1-${platform}-${version}-${hash}`,
    );
  }
  await writeFile(trace, "");
  const timedOutOutput = join(directory, "timed-out-output").replaceAll(
    "\\",
    "/",
  );
  const timedOut = runWorkflowScript(
    keyScript,
    {
      ...fixture,
      STORE_FAILURE: "124",
      GITHUB_OUTPUT: timedOutOutput,
      MODULES_HASH: "hash1",
      RUNNER_PLATFORM: "Linux-X64",
      NODE_VERSION: "v24.13.1",
    },
    repository,
  );
  assert.equal(
    timedOut.status,
    124,
    "Bootstrap must preserve the store lookup timeout status",
  );
  assert.match(
    timedOut.stderr,
    /::error::Could not resolve the pnpm store \(exit 124\)/u,
  );
  assert.deepEqual((await readFile(trace, "utf8")).trim().split(/\r?\n/u), [
    "deadline --kill-after=2s 5s",
    "corepack enable",
    "deadline --kill-after=2s 20s",
    "corepack install",
    "deadline --kill-after=2s 10s",
    "pnpm store path --silent",
  ]);
  await assert.rejects(stat(timedOutOutput), { code: "ENOENT" });

  if (process.env.GITHUB_ACTIONS === "true") {
    await t.test(
      "cold Corepack cache without network fails during manager installation",
      async () => {
        const cache = join(directory, "corepack").replaceAll("\\", "/");
        await mkdir(cache);
        const output = join(directory, "offline-output").replaceAll("\\", "/");
        const result = runWorkflowScript(
          keyStep.run,
          {
            COREPACK_HOME: cache,
            COREPACK_ENABLE_NETWORK: "0",
            GITHUB_OUTPUT: output,
            MODULES_HASH: "hash1",
            RUNNER_PLATFORM: "Linux-X64",
          },
          repository,
        );
        assert.equal(result.status, 1);
        assert.match(
          result.stderr,
          /::error::Could not install the pinned manager \(exit 1\)/u,
        );
        await assert.rejects(stat(output), { code: "ENOENT" });
      },
    );
  }

  const buildSaveMain =
    "(github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main'";
  // Main pushes that change a key input seed dependency caches as well as maintenance runs.
  const maintenanceMain = buildSaveMain;
  const buildSaveScope = `inputs.task == 'save-build' && ${buildSaveMain} && github.repository == 'WasalX/wasalx-platform'`;
  const saveSteps = action.runs.steps.filter((step) =>
    step.uses?.startsWith("actions/cache/save@"),
  );
  assert.equal(saveSteps.length, 3);
  assert.equal(
    saveSteps.find((step) => step.with.key === modules.with.key)?.with.path,
    modules.with.path,
  );
  for (const step of saveSteps) {
    if (step.with.key === "${{ steps.build-key.outputs.key }}") {
      assert.equal(
        step.if,
        `${buildSaveScope} && steps.existing-build.outputs.cache-hit != 'true'`,
      );
    } else {
      assert(
        step.if.startsWith(
          "inputs.task == 'install' && inputs.seed-dependencies == 'true' && ",
        ),
      );
      assert(step.if.includes(maintenanceMain));
      assert(step.if.includes("github.repository == 'WasalX/wasalx-platform'"));
    }
  }

  const build = jobs.checks.steps.find((step) => step.with?.task === "build");
  assert.equal(build?.with["force-build"], undefined);
  for (const job of [jobs.integration, jobs["portal-integration"]]) {
    const build = job.steps.find(
      (step) => step.uses === actionPath && step.with?.task === "build",
    );
    assert.equal(build?.with["force-build"], "true");
  }
  const restore = action.runs.steps.find((step) => step.id === "services");
  assert(restore?.if.includes("inputs.force-build != 'true'"));
  assert(restore.if.includes("github.event_name == 'merge_group'"));
  assert(restore.if.includes("github.event_name == 'pull_request'"));
  assert.equal(restore.with.key, "${{ steps.build-key.outputs.key }}");
  assert.equal(
    restore.with["restore-keys"],
    "${{ github.event_name == 'pull_request' && steps.build-key.outputs.prefix || '' }}",
  );
  const existingBuild = action.runs.steps.find(
    (step) => step.id === "existing-build",
  );
  const saveBuild = saveSteps.find(
    (step) => step.with.key === "${{ steps.build-key.outputs.key }}",
  );
  assert.match(existingBuild?.uses ?? "", /^actions\/cache\/restore@/u);
  assert.equal(existingBuild.if, buildSaveScope);
  assert.equal(existingBuild.with.path, restore.with.path);
  assert.equal(existingBuild.with.key, "${{ steps.build-key.outputs.key }}");
  assert.equal(existingBuild.with["lookup-only"], true);
  assert(
    !Object.hasOwn(existingBuild.with, "restore-keys"),
    "Exact build lookup must not match prefix keys",
  );
  assert.equal(saveBuild?.with.path, restore.with.path);
  assert(
    action.runs.steps.findIndex((step) => step.id === "build-key") <
      action.runs.steps.indexOf(existingBuild),
  );
  assert(
    action.runs.steps.indexOf(existingBuild) <
      action.runs.steps.indexOf(saveBuild),
  );
  assert.equal(
    action.runs.steps.find((step) => step.id === "build-key").env.BUILD_CONFIG,
    "${{ hashFiles('tsconfig.json', 'services/*/tsconfig*.json', 'packages/*/tsconfig*.json', 'scripts/build-services.mjs', '.gitattributes') }}",
  );
  assert.equal(
    action.runs.steps.find(
      (step) => step.name === "Report service build cache hit",
    ).if,
    "always() && inputs.task == 'build'",
  );

  const commands = (name) =>
    'pnpm() { printf "%s\\n" "$*"; }\n' +
    action.runs.steps.find((step) => step.name === name).run;
  const installStep = action.runs.steps.find(
    (step) => step.name === "Install workspace dependencies",
  );
  assert.equal(installStep.env.PNPM_CACHE_DIR, cacheDir);
  const metadata = join(directory, "metadata cache").replaceAll("\\", "/");
  await mkdir(metadata);
  const record = join(metadata, "lockfile-verified.jsonl").replaceAll(
    "\\",
    "/",
  );
  const install =
    `set -f
rm() {
  printf '%s\\n' "cleanup $*"
  if [[ "$1" == -f ]]; then command rm "$@"; fi
}
pnpm() {
  printf '%s\\n' "$*"
  if [[ "$MODULES_HIT" != true ]]; then
    test ! -e "$PNPM_CACHE_DIR/lockfile-verified.jsonl"
    if [[ "$WRITE_RECORD" == true ]]; then
      printf 'fresh\\n' >"$PNPM_CACHE_DIR/lockfile-verified.jsonl"
    fi
  fi
}
` + installStep.run;
  const offline = `install --frozen-lockfile --offline --cache-dir ${metadata}`;
  const cold = [
    "cleanup -rf -- node_modules services/*/node_modules packages/*/node_modules",
    `cleanup -f -- ${record}`,
    `install --frozen-lockfile --fetch-retries=2 --cache-dir ${metadata}`,
  ];
  for (const [hit, lines, expected] of [
    ["true", [offline], "restored\n"],
    ["false", cold, "fresh\n"],
    ["", cold, "fresh\n"],
  ]) {
    await writeFile(record, "restored\n");
    const result = runWorkflowScript(install, {
      MODULES_HIT: hit,
      PNPM_CACHE_DIR: metadata,
      WRITE_RECORD: "true",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/u), lines);
    assert.equal(await readFile(record, "utf8"), expected);
  }

  const missing =
    "::error::Missing pnpm lockfile verification record for the workspace dependency cache.";
  const unverified = runWorkflowScript(install, {
    MODULES_HIT: "false",
    PNPM_CACHE_DIR: metadata,
    WRITE_RECORD: "false",
  });
  assert.equal(unverified.status, 1, unverified.stderr);
  assert.deepEqual(unverified.stdout.trim().split(/\r?\n/u), [
    ...cold,
    missing,
  ]);
  await assert.rejects(stat(record), { code: "ENOENT" });

  const incomplete = runWorkflowScript(install, {
    MODULES_HIT: "true",
    PNPM_CACHE_DIR: metadata,
    WRITE_RECORD: "false",
  });
  assert.equal(incomplete.status, 1, incomplete.stderr);
  assert.equal(incomplete.stdout.trim(), missing);
  for (const [force, exact, matched, suffix] of [
    ["true", "", "", " --force"],
    ["false", "true", "main-key", " --build"],
    ["false", "", "", " --build"],
    ["false", "false", "main-key", " --incremental"],
  ]) {
    const result = runWorkflowScript(commands("Build services"), {
      FORCE_BUILD: force,
      EXACT_BUILD: exact,
      MATCHED_BUILD: matched,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `run build:services${suffix}`);
  }
});

test("pnpm fails offline when lockfile policy metadata is missing", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "wasalx-pnpm-offline-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const { packageManager } = JSON.parse(await read("package.json"));
  const dependency = "wasalx-offline-fixture";
  await writeFile(
    join(fixture, "package.json"),
    JSON.stringify({
      private: true,
      packageManager,
      dependencies: { [dependency]: "1.0.0" },
    }),
  );
  await writeFile(
    join(fixture, "pnpm-workspace.yaml"),
    "minimumReleaseAge: 1440\n",
  );
  await writeFile(
    join(fixture, "pnpm-lock.yaml"),
    `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:
  .:
    dependencies:
      ${dependency}:
        specifier: 1.0.0
        version: 1.0.0

packages:
  ${dependency}@1.0.0:
    resolution: {integrity: sha512-${createHash("sha512").digest("base64")}}

snapshots:
  ${dependency}@1.0.0: {}
`,
  );
  const result = runWorkflowScript(
    "pnpm install --frozen-lockfile --offline --lockfile-only --registry=http://127.0.0.1:1 --cache-dir=./cache --store-dir=./store --fetch-retries=0",
    { COREPACK_ENABLE_NETWORK: "0" },
    fixture,
  );
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, /ERR_PNPM_NO_OFFLINE_META/u);
});
