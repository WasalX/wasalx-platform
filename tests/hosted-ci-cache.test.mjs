import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  actionContext,
  assertSeedStep,
  assertWorkflowCacheContracts,
  cacheLegs,
  cacheRestore,
  cacheScenarios,
  cacheSignature,
  cacheUsers,
  checkedInStoreSettings,
  cleansCache,
  conditionResult,
  effectiveConditions,
  eventContext,
  expandedSteps,
  read,
  readCacheContractInputs,
  runWorkflowScript,
  selectionContext,
  serviceBuildPins,
  supportedStoreInstall,
  verifyWorkspaceOutputs,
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
