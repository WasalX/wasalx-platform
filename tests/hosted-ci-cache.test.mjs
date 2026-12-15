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
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { zammadBuildConfig } from "../scripts/zammad-compat-image.mjs";
import {
  actionContext,
  assertSeedStep,
  assertWorkflowCacheContracts,
  cacheLegs,
  cacheRestore,
  cacheSave,
  cacheScenarios,
  cacheSignature,
  cacheUsers,
  checkedInStoreSettings,
  cleansCache,
  conditionResult,
  effectiveConditions,
  entryConditions,
  eventContext,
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
  supportedStoreInstall,
  verifyWorkspaceOutputs,
  workflowContexts,
} from "./hosted-ci-support.mjs";

test("active CI cache restores and their readers have complete main writers", async () => {
  assertWorkflowCacheContracts(...(await readCacheContractInputs()));
});

test("Actions compares cache-hit outputs as strings or coerces mixed operands to numbers", () => {
  const literals = ["false", "true", "'false'", "'true'", "0", "1"];
  for (const [hit, expected] of [
    ["", [true, false, false, false, true, false]],
    ["false", [false, false, true, false, false, false]],
    ["true", [false, false, false, true, false, false]],
    ["1", [false, true, false, false, false, true]],
  ]) {
    const values = { "steps.cache.outputs.cache-hit": hit };
    for (const [index, literal] of literals.entries()) {
      assert.equal(
        conditionResult("steps.cache.outputs.cache-hit == " + literal, values),
        expected[index],
        hit + " == " + literal,
      );
      assert.equal(
        conditionResult(literal + " != steps.cache.outputs.cache-hit", values),
        !expected[index],
        literal + " != " + hit,
      );
    }
  }
});

async function addonFixture(file, job) {
  const [workflows, actions, , configs] = await readCacheContractInputs();
  const { steps } = workflows[file].jobs[job];
  const check = () => {
    const leg = cacheLegs(workflows, actions, []).find(
      (item) => item.job === workflows[file].jobs[job],
    );
    assert(leg, job);
    verifyWorkspaceOutputs(leg, JSON.parse(configs["package.json"]).scripts);
  };
  return { steps, check };
}

test("a workspace reinstall cannot replace the sidebar add-on checkout", async () => {
  const { steps, check } = await addonFixture(
    "zammad-compatibility.yml",
    "source-checks",
  );
  const fetch = steps.find((step) => step.run === "pnpm run zammad:fetch");
  const index = steps.indexOf(fetch) + 1;
  steps.splice(index, 0, structuredClone(steps[0]), {
    uses: "./.github/actions/ci-pnpm",
  });
  assert.throws(check, /source-checks.*pinned add-on/u);
  steps.splice(index + 2, 0, structuredClone(fetch));
  check();
});

test("the sidebar harness needs its own install even after a successful refetch", async () => {
  const { steps, check } = await addonFixture(
    "zammad-compatibility.yml",
    "source-checks",
  );
  const install = steps.find((step) =>
    step["working-directory"]?.startsWith(".zammad-addon/"),
  );
  steps.splice(
    steps.indexOf(install) + 1,
    0,
    { run: "git clean -ffdx" },
    { uses: "./.github/actions/ci-pnpm" },
    { run: "pnpm run zammad:fetch" },
  );
  assert.throws(check, /source-checks.*sidebar dependencies/u);
  steps.splice(-1, 0, structuredClone(install));
  check();
});

test("a comparison cleanup cannot borrow the other checkout's add-on", async () => {
  const { steps, check } = await addonFixture(
    "typescript-comparison.yml",
    "typescript-comparison",
  );
  const at = steps.findIndex((step) => step.id === "compare") + 1;
  const clean = { "working-directory": "baseline", run: "git clean -ffdx" };
  steps.splice(at, 0, clean);
  check();
  clean["working-directory"] = "candidate";
  assert.throws(check, /typescript-comparison.*pinned add-on/u);
  const restore = {
    "working-directory": "candidate",
    run: "pnpm install --frozen-lockfile --fetch-retries=2\npnpm run zammad:package",
  };
  steps.splice(at + 1, 0, restore);
  check();
  restore.run = restore.run.replace("zammad:package", "zammad:fetch");
  assert.throws(check, /typescript-comparison.*built package/u);
  restore.run = restore.run.replace("zammad:fetch", "zammad:package");
  const unit = steps.at(-1);
  unit.run = unit.run.replace(
    "node scripts/test-unit.mjs",
    "rm -rf .zammad-addon/node_modules\nnode scripts/test-unit.mjs",
  );
  assert.throws(check, /typescript-comparison.*installed add-on dependencies/u);
});

test("direct add-on installs remain checked in a job without a cache action", () => {
  const steps = [
    { uses: "actions/checkout@v7", with: { path: "work" } },
    { run: "pnpm install --frozen-lockfile\npnpm run zammad:package" },
    { run: "git clean -ffdx", if: "github.event_name == 'push'" },
    { run: "cd .zammad-addon\npnpm install --frozen-lockfile" },
  ];
  const job = { steps, defaults: { run: { "working-directory": "work" } } };
  const workflows = {
    "fixture.yml": { on: { pull_request: null }, jobs: { direct: job } },
  };
  const check = () => {
    const [leg] = cacheLegs(workflows, {}, []);
    assert(leg, "direct add-on consumer must be inspected");
    verifyWorkspaceOutputs(leg, {
      "zammad:package":
        "pnpm run zammad:fetch && node scripts/build-zammad-package.mjs",
      "zammad:fetch": "node scripts/fetch-zammad-addon.mjs",
    });
  };
  check();
  delete steps[2].if;
  assert.throws(check, /direct.*pinned add-on/u);
  steps.splice(3, 0, structuredClone(steps[1]));
  check();
});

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

test("Actions negates an operand before equality unless parentheses group the comparison", () => {
  const key = "steps.cache.outputs.cache-hit";
  for (const hit of ["", "false", "true"]) {
    const context = { [key]: hit };
    assert.equal(conditionResult("!" + key + " == true", context), hit === "");
    assert.equal(
      conditionResult("(!" + key + ") == true", context),
      hit === "",
    );
    assert.equal(conditionResult("!(" + key + " == true)", context), true);
    assert.equal(conditionResult("true == !" + key, context), hit === "");
    assert.equal(
      conditionResult("!!" + key + " != false", context),
      hit !== "",
    );
  }
  assert.equal(conditionResult("!" + key + " == true", {}), undefined);
});

test("the comparison store matches main exactly before a lockfile change and by prefix afterwards", async () => {
  const [workflows, actions, , configs] = await readCacheContractInputs();
  const legs = cacheLegs(workflows, actions, checkedInStoreSettings(configs));
  const main = legs.find(
    (leg) =>
      leg.file === "cache-seed.yml" &&
      leg.label.includes(":seed-caches (push,"),
  );
  const pr = legs.find((leg) => leg.file === "typescript-comparison.yml");
  const writer = main.entries.find((entry) => entry.step.id === "store");
  const reader = pr.entries.find((entry) => cacheRestore(entry.step));
  const producers = new Map();
  const saved = cacheSignature(main, writer, producers);
  const download = cacheSignature(pr, reader, producers);
  assert.equal(download.unchangedKey, saved.key);
  assert.notEqual(download.key, saved.key);
  assert(
    download.prefixes.some(
      (prefix) =>
        saved.key.startsWith(prefix) && download.key.startsWith(prefix),
    ),
  );
});

test("only a reachable clean overlapping the cache invalidates a reader download", async () => {
  const [workflows, actions, scripts, configs] =
    await readCacheContractInputs();
  const { steps } = workflows["ci.yml"].jobs["infra-validate"];
  const restore = steps.find(cacheRestore);
  const checkout = steps[0];
  const signature = { path: restore.with.path };
  const pr = eventContext("pull_request");
  const cleans = (step) => cleansCache({ step }, signature, pr);
  assert(cleans(checkout));
  assert(cleans({ run: "git clean -ffdx" }));
  assert(!cleans({ ...checkout, if: "github.event_name == 'push'" }));
  assert(!cleans({ ...checkout, with: { clean: false } }));
  assert(!cleans({ ...checkout, with: { path: "unrelated" } }));
  assert(
    !cleansCache({ step: checkout }, { path: "${{ runner.temp }}/tools" }, pr),
  );
  steps.splice(
    steps.indexOf(restore) + 1,
    0,
    structuredClone(checkout),
    structuredClone(restore),
  );
  assertWorkflowCacheContracts(workflows, actions, scripts, configs);
});

test("selector directory precedence allows an explicit checkout root", async () => {
  const workflow = parse(await read(".github/workflows/cache-seed.yml"));
  const job = workflow.jobs["seed-selection"];
  workflow.defaults.run["working-directory"] = "scripts";
  job.defaults = { run: { "working-directory": "./" } };
  selectionContext(workflow, "push");
  job.defaults.run["working-directory"] = "scripts";
  job.steps.find((step) => step.id === "select")["working-directory"] = ".";
  selectionContext(workflow, "push");
});

test("pnpm installs allow literal cache flags and reject unproven arguments", () => {
  const install = 'pnpm install "--frozen-lockfile" --fetch-retries=2';
  assert(supportedStoreInstall(install));
  assert(supportedStoreInstall(install + ' --cache-dir "$PNPM_CACHE_DIR"'));
  for (const extra of [
    '"--store-dir=.elsewhere"',
    "'--store-dir' .elsewhere",
    '--store-"dir"=elsewhere',
    '"$EXTRA"',
  ]) {
    assert(!supportedStoreInstall(install + " " + extra), extra);
  }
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

test("nested calls keep independent cache results and inherit only explicitly passed inputs", () => {
  const outer = "./.github/actions/outer";
  const inner = "./.github/actions/inner";
  const actions = {
    [outer]: {
      inputs: { mode: {} },
      runs: { steps: [{ uses: inner, with: { mode: "${{ inputs.mode }}" } }] },
    },
    [inner]: {
      inputs: { mode: {} },
      runs: {
        steps: [
          {
            uses: "actions/cache/restore@v6",
            id: "cache",
            with: { path: "files", "restore-keys": "files-" },
          },
          { if: "steps.cache.outputs.cache-hit != 'true'", run: "prepare" },
        ],
      },
    },
  };
  const entries = expandedSteps(
    ["first", "second"].map((mode) => ({ uses: outer, with: { mode } })),
    actions,
  );
  const readers = entries.filter(({ step }) => step.run);
  const results = cacheScenarios(entries, {}).map((context) =>
    readers.map((entry) => {
      const values = actionContext(entry, context);
      return [values["inputs.mode"], values["steps.cache.outputs.cache-hit"]];
    }),
  );
  const outcomes = ["", "true", "false"];
  assert.deepEqual(
    results,
    outcomes.flatMap((left) =>
      outcomes.map((right) => [
        ["first", left],
        ["second", right],
      ]),
    ),
  );
});

test("service-build cache pins follow active composite steps and matrix rows", () => {
  const action = "./.github/actions/fixture";
  const actions = {
    [action]: parse(`
inputs:
  task: {default: install}
  force-build: {default: 'false'}
  dependency-key: {}
outputs:
  dependency-key:
    value: \${{ steps.key.outputs.key }}
runs:
  using: composite
  steps:
    - id: key
      if: inputs.task == 'install'
      run: node --version
    - uses: actions/cache/restore@v6
      if: inputs.task == 'build' && inputs.force-build != 'true' && github.event_name == 'pull_request'
      with:
        key: services-build-v1-\${{ inputs.dependency-key }}
`),
  };
  const job = parse(`
if: github.event_name == 'schedule' || (github.event_name == 'pull_request' && needs.changes.outputs.checks != 'false')
strategy:
  matrix:
    include:
      - {reads: yes, node: &node '24.13.1'}
      - {reads: no, node: '24.22.3'}
      - {reads: yes, node: *node}
steps:
  - uses: actions/setup-node@v7
    with: {node-version: "\${{ matrix.node }}"}
  - uses: ${action}
    id: install
  - uses: ${action}
    with:
      task: build
      force-build: \${{ matrix.reads == 'no' }}
      dependency-key: \${{ steps.install.outputs.dependency-key }}
`);
  const contexts = ["schedule", "pull_request"].map(eventContext);
  const pins = () => serviceBuildPins(job, contexts, actions, "fixture");
  assert.deepEqual(pins(), ["24.13.1"]);
  const direct = structuredClone(job);
  for (const row of direct.strategy.matrix.include)
    row.forced = String(row.reads === "no");
  direct.steps.at(-1).with["force-build"] = "${{ matrix.forced }}";
  assert.deepEqual(
    serviceBuildPins(direct, contexts, actions, "direct matrix input"),
    ["24.13.1"],
  );
  const [setup, install, build] = job.steps;
  job.if = "github.event_name == 'schedule'";
  assert.deepEqual(pins(), []);
  delete job.if;
  job.steps = [install, setup, build];
  assert.throws(pins, /needs setup-node before and whenever key/u);
  job.steps = [setup, install, build];
  setup.if = "matrix.reads == 'no'";
  assert.throws(pins, /needs one setup-node/u);
  setup.if = "needs.changes.outputs.extra == 'true'";
  assert.throws(pins, /needs setup-node whenever/u);
});

test("cache checks use the reader's guard and the inner seed step's guard", () => {
  const action = "./.github/actions/fixture";
  const actions = {
    [action]: {
      inputs: { path: {} },
      runs: {
        steps: [
          {
            run: 'grep needle "$CACHE_FILE"',
            env: { CACHE_FILE: "${{ inputs.path }}" },
            if: "matrix.mode == 'lint'",
          },
          { id: "runtime", run: "node --version" },
        ],
      },
    },
  };
  const restore = {
    id: "cache",
    uses: "actions/cache/restore@v6",
    with: { path: ".git/hosted-eslint-cache" },
    if: "matrix.mode == 'lint'",
  };
  const log = { run: "echo 'starting lint'" };
  const call = { uses: action, with: { path: restore.with.path } };
  const entries = expandedSteps([restore, log, call], actions);
  const signature = { path: restore.with.path, name: "eslint-" };
  const readers = cacheUsers(entries, entries[0], signature, {}, {});
  assert.deepEqual(
    readers.map((entry) => entry.step),
    [actions[action].runs.steps[0]],
  );
  assert.deepEqual(
    effectiveConditions(entries[0]),
    effectiveConditions(readers[0]),
  );
  for (const step of actions[action].runs.steps) {
    delete step.if;
    const entry = entries.find((item) => item.step === step);
    assertSeedStep(entry, "runs on main pushes");
    step.if = "github.event_name == 'schedule'";
    assert.throws(
      () => assertSeedStep(entry, "runs on main pushes"),
      /runs on main pushes/u,
    );
  }
});

test("browser jobs share the pinned Chromium archive installer and only main seeds the caches", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const path = "${{ github.workspace }}/.wrangler/ci-chromium";
  const action = "./.github/actions/ci-chromium";
  const onMiss = "steps.chromium-cache.outputs.cache-hit != 'true'";
  for (const id of [
    "storybook",
    "portal-integration",
    "application-e2e",
    "platform-operator-e2e",
    "keycloak-identity",
  ]) {
    const job = jobs[id];
    const install = job.steps.find((step) => step.uses === action);
    assert.equal(install.if, undefined, id);
    assert.deepEqual(install.with, { "browsers-path": path }, id);
    assert.equal(job.env.PLAYWRIGHT_BROWSERS_PATH, path, id);
  }
  const { jobs: seeds } = parse(await read(".github/workflows/cache-seed.yml"));
  assert.deepEqual(
    seeds["seed-caches"].steps.find((step) => step.uses === action).with,
    { seed: "true" },
  );

  const { jobs: zammadJobs } = parse(
    await read(".github/workflows/zammad-compatibility.yml"),
  );
  assert(!zammadJobs.compatibility.steps.some((step) => step.uses === action));
  assert(
    !seeds["seed-zammad-cache"].steps.some((step) => step.uses === action),
  );
  const zammadSeedInputs = seeds["seed-selection"].steps.find(
    (step) => step.id === "select",
  ).env.SEED_ZAMMAD_CACHE_INPUTS;
  assert(!zammadSeedInputs.includes(action.slice(2) + "/"));
  const {
    inputs,
    runs: {
      steps: [pin, restore, install, save],
    },
  } = parse(await read(action + "/action.yml"));
  assert.equal(inputs.variant.default, "browser");
  assert.equal(inputs.seed.default, "false");
  assert.equal(
    pin.env.PLAYWRIGHT_VERSION,
    JSON.parse(await read("package.json")).devDependencies["@playwright/test"],
  );
  assert.match(restore.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/u);
  assert.equal(restore.env.SEGMENT_DOWNLOAD_TIMEOUT_MINS, "1");
  assert.deepEqual(restore.with, {
    path: "${{ runner.temp }}/ci-chromium-archives/${{ inputs.variant }}",
    key: "playwright-archives-${{ runner.os }}-${{ runner.arch }}-${{ steps.pins.outputs.version }}-${{ steps.pins.outputs.chromium-sha256 }}-${{ steps.pins.outputs.ffmpeg-sha256 }}",
  });
  assert.equal(install.if, undefined);
  assert.equal(install["continue-on-error"], undefined);
  assert.equal(install.env.ARCHIVES, restore.with.path);
  assert.match(save.uses, /^actions\/cache\/save@[a-f0-9]{40}$/u);
  assert(save.if.includes(onMiss));
  assert.match(
    save.if,
    /inputs\.seed == 'true'.*github\.event_name == 'schedule'.*github\.ref == 'refs\/heads\/main'.*github\.repository == 'WasalX\/wasalx-platform'/u,
  );
  assert.deepEqual(save.with, {
    path: restore.with.path,
    key: "${{ steps.chromium-cache.outputs.cache-primary-key }}",
  });

  for (const job of [...Object.values(jobs), zammadJobs.compatibility]) {
    for (const step of job.steps ?? []) {
      assert(
        !/pnpm exec playwright install (?:--only-shell|--no-shell) chromium/u.test(
          step.run ?? "",
        ),
      );
      assert(!step.with?.path?.includes(".wrangler/ci-chromium"));
    }
  }
});

test("Chromium refuses wrong checksums before extracting cached or downloaded archives", async (t) => {
  const {
    runs: {
      steps: [, , install],
    },
  } = parse(await read(".github/actions/ci-chromium/action.yml"));
  const root = await mkdtemp(join(tmpdir(), "ci-chromium-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = fileURLToPath(
    new URL("../scripts/release/fetch-verified-asset.sh", import.meta.url),
  );
  const contents = "trusted archive";
  const sha256 = createHash("sha256").update(contents).digest("hex");
  const mocks = [
    'bash() { shift; command bash "$FETCH_HELPER" "$@"; }',
    "curl() {",
    '  [[ "$CACHE_HIT" == false ]] || exit 99',
    '  while [[ "$1" != --output ]]; do shift; done',
    '  printf "%s" "$ARCHIVE_CONTENTS" > "$2"',
    "}",
    "export -f curl",
    "unzip() {",
    "  local entry=ffmpeg-linux",
    '  if [[ "$2" == */chromium.zip ]]; then entry=chrome-linux64/chrome; fi',
    '  mkdir -p "$(dirname "$4/$entry")"',
    '  printf "#!/bin/sh\\n" > "$4/$entry"',
    '  chmod +x "$4/$entry"',
    "}",
    "",
  ].join("\n");
  for (const cacheHit of [true, false]) {
    for (const valid of [true, false]) {
      const label =
        (cacheHit ? "cache" : "download") + (valid ? "-valid" : "-corrupt");
      const directory = join(root, label);
      const archives = join(directory, "archives");
      const browsers = join(directory, "browsers");
      const githubEnv = join(directory, "github-env");
      const fixture = valid ? contents : "corrupt archive";
      await mkdir(archives, { recursive: true });
      if (cacheHit) {
        await writeFile(join(archives, "chromium.zip"), fixture);
        await writeFile(join(archives, "ffmpeg.zip"), contents);
      }
      const result = runWorkflowScript(
        mocks + install.run,
        {
          ARCHIVES: archives.replaceAll("\\", "/"),
          BROWSERS_PATH: browsers.replaceAll("\\", "/"),
          GITHUB_ENV: githubEnv.replaceAll("\\", "/"),
          FETCH_HELPER: helper.replaceAll("\\", "/"),
          CHROMIUM_URL: "https://fixture.example.invalid/chromium.zip",
          CHROMIUM_DIRECTORY: "chromium-1",
          CHROMIUM_EXECUTABLE: "chrome-linux64/chrome",
          CHROMIUM_SHA256: sha256,
          FFMPEG_URL: "https://fixture.example.invalid/ffmpeg.zip",
          FFMPEG_DIRECTORY: "ffmpeg-1",
          FFMPEG_SHA256: sha256,
          CACHE_HIT: String(cacheHit),
          ARCHIVE_CONTENTS: fixture,
          BIN_MIRROR_BASE: "",
        },
        directory,
      );
      assert.ifError(result.error);
      assert.equal(result.status, valid ? 0 : 2, label + ": " + result.stderr);
      if (valid) {
        assert.match(
          await readFile(githubEnv, "utf8"),
          /^PLAYWRIGHT_BROWSERS_PATH=/u,
        );
      } else {
        assert.match(
          result.stderr,
          /failed pinned checksum verification: chromium\.zip/u,
        );
        await assert.rejects(stat(browsers), { code: "ENOENT" });
      }
    }
  }
});

// The comma-separated arguments of every hashFiles() call in a workflow or action text.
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
