import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  collectFile,
  collectionFiles,
  inventory,
  shardFiles,
  validateTimings,
} from "../scripts/hosted-ci.mjs";
import { selectUnitFiles } from "../scripts/affected-unit-tests.mjs";
import { planSelection } from "../scripts/ci-selection.mjs";
import {
  unitAddonSources,
  validateUnitAddonInputs,
} from "../scripts/fetch-zammad-addon.mjs";
import { unitFiles } from "../scripts/test-unit.mjs";
import reportTimings from "../scripts/hosted-ci-timing-reporter.mjs";
import {
  parsePostgresShardArgs,
  postgresScenarioGroups,
  verifyPostgresReports,
} from "../scripts/postgres-scenario-registry.mjs";
import { fullDispatch, read, repository } from "./hosted-ci-support.mjs";

test("timing reporter emits unit timings only and no test quarantine file exists", async () => {
  await assert.rejects(stat(join(repository, "scripts/test-quarantine.json")), {
    code: "ENOENT",
  });
  const unitFile = join(process.cwd(), "tests/hosted-ci.test.mjs");
  const outsideFile = join(process.cwd(), "scripts/hosted-ci.mjs");
  const reports = await Array.fromAsync(
    reportTimings([
      { type: "test:pass", data: { file: unitFile, name: "passing case" } },
      { type: "test:fail", data: { file: unitFile, name: "failing case" } },
      { type: "test:summary", data: { file: outsideFile, duration_ms: 42 } },
      { type: "test:summary", data: { duration_ms: 15 } },
      { type: "test:summary", data: { file: unitFile, duration_ms: 123.6 } },
    ]),
  );
  assert.deepEqual(reports, ['UNIT_TIMING ["tests/hosted-ci.test.mjs",124]\n']);
});

test("hosted CLI reporters preserve a test failure without quarantine annotations", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { error, status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=spec",
      "--test-reporter=./scripts/hosted-ci-timing-reporter.mjs",
      "--test-reporter-destination=stdout",
      "--test-reporter-destination=stdout",
      "tests/fixtures/hosted-ci-reporter-failure.mjs",
    ],
    {
      cwd: repository,
      env,
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    },
  );
  if (error) throw error;
  assert.equal(status, 1, stderr);
  assert.match(stdout, /Error: intentional reporter fixture failure/u);
  assert.match(stdout, /^UNIT_TIMING /mu);
  assert.doesNotMatch(stdout, /KNOWN TEST FAILURE/u);
});

test("PostgreSQL coverage requires an exact report from every shard", async (t) => {
  assert.deepEqual(
    parsePostgresShardArgs(["--shard", "3/4", "--report", "report.json"]),
    { shard: 3, report: "report.json" },
  );
  for (const selection of ["0/4", "5/4", "1/3", "1/4x"])
    assert.throws(() => parsePostgresShardArgs(["--shard", selection]));
  const directory = await mkdtemp(
    join(tmpdir(), "postgres-scenario-coverage-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = (index, scenarios) =>
    writeFile(
      join(directory, "postgres-shard-" + index + ".json"),
      JSON.stringify({ shard: index, scenarios }),
    );
  for (const [index, names] of postgresScenarioGroups.entries())
    await report(index + 1, names);
  assert.equal(
    await verifyPostgresReports(directory),
    postgresScenarioGroups.flat().length,
  );
  const [first, second] = postgresScenarioGroups;
  await report(1, first.slice(1));
  await assert.rejects(
    verifyPostgresReports(directory),
    /coverage in PostgreSQL shard 1/u,
  );
  await report(1, [...first, first[0]]);
  await assert.rejects(
    verifyPostgresReports(directory),
    /coverage in PostgreSQL shard 1/u,
  );
  await report(1, [...first.slice(1), second[0]]);
  await assert.rejects(
    verifyPostgresReports(directory),
    /coverage in PostgreSQL shard 1/u,
  );
  await rm(join(directory, "postgres-shard-1.json"));
  await assert.rejects(
    verifyPostgresReports(directory),
    /one report from each PostgreSQL shard/u,
  );
});

test("PR unit selection catches a hidden transitive regression and falls back on shared inputs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "wasalx-unit-selection-"));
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
      { cwd: directory, encoding: "utf8", windowsHide: true },
    ).trim();
  const [affected, dynamic, unrelated] = [
    "tests/affected.test.mjs",
    "tests/dynamic.test.mjs",
    "tests/unrelated.test.mjs",
  ];
  const all = [affected, dynamic, unrelated];
  const files = {
    "lib/leaf.mjs": "export const answer = 42;\n",
    "lib/public.mjs": "export { answer } from './leaf.mjs';\n",
    "lib/unreached.mjs": "export const unused = 42;\n",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "tsconfig.json": "{}\n",
    ".github/workflows/ci.yml": "name: fixture\n",
    "tests/fixtures/shared.mjs": "export const fixture = true;\n",
    [affected]:
      "import assert from 'node:assert/strict'; import test from 'node:test'; " +
      "import { answer } from '../lib/public.mjs'; test('hidden transitive regression', () => assert.equal(answer, 42));\n",
    [dynamic]: "const path = '../lib/leaf.mjs'; await import(path);\n",
    [unrelated]:
      "import test from 'node:test'; test('unrelated test', () => {});\n",
  };
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(join(directory, file), contents);
  }
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const select = (event) => selectUnitFiles(all, { event, cwd: directory });
  assert.match(select("pull_request").reason, /merge base unavailable/u);

  function mergeFixture() {
    git("add", ".");
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "feature");
    git(
      "update-ref",
      "HEAD",
      git("commit-tree", tree, "-p", base, "-p", head, "-m", "PR test merge"),
    );
  }

  await writeFile(
    join(directory, "lib/leaf.mjs"),
    "export const answer = 41;\n",
  );
  mergeFixture();
  assert.deepEqual(select("pull_request").files, [affected, dynamic]);
  assert.deepEqual(
    [1, 2]
      .flatMap((shard) => shardFiles(select("pull_request").files, shard, 2))
      .sort(),
    [affected, dynamic],
  );
  for (const event of ["push", "merge_group", "workflow_dispatch", "release"]) {
    assert.deepEqual(select(event).files, all);
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const red = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "--test-concurrency=1",
      ...select("pull_request").files,
    ],
    { cwd: directory, env, encoding: "utf8", windowsHide: true },
  );
  assert.equal(red.status, 1, red.error?.message ?? red.stderr);
  assert.match(red.stdout, /not ok \d+ - hidden transitive regression/u);
  assert.doesNotMatch(red.stdout, /unrelated test/u);

  await writeFile(join(directory, "lib/leaf.mjs"), files["lib/leaf.mjs"]);
  for (const file of [
    "pnpm-lock.yaml",
    "tsconfig.json",
    ".github/workflows/ci.yml",
    "tests/fixtures/shared.mjs",
    "lib/unreached.mjs",
  ]) {
    await writeFile(join(directory, file), files[file] + "\n");
    mergeFixture();
    assert.deepEqual(select("pull_request").files, all, file);
    await writeFile(join(directory, file), files[file]);
  }

  await writeFile(
    join(directory, "lib/added.mjs"),
    "export const added = true;\n",
  );
  mergeFixture();
  assert.equal(git("diff", "--name-status", base, "HEAD"), "A\tlib/added.mjs");
  const addition = select("pull_request");
  assert.deepEqual(addition.files, all);
  assert.match(addition.reason, /structural changes/u);

  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  assert(!Object.hasOwn(jobs, "full-unit"));
  assert(jobs.checks.if.includes(fullDispatch));
  assert.deepEqual(
    jobs.checks.strategy.matrix.include.filter((row) => row.mode === "unit"),
    [
      { name: "Unit 1/2", mode: "unit", shard: 1 },
      { name: "Unit 2/2", mode: "unit", shard: 2 },
    ],
  );
  assert.match(
    jobs.checks.steps[0].with["fetch-depth"],
    /\(github\.event_name == 'pull_request' \|\| matrix\.mode == 'lint'\) && '2' \|\| '1'/u,
  );
  assert(jobs["ci-gate"].needs.includes("checks"));
});

test("the PR unit selector exposes a hidden change to the product literal matcher", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "literal-matcher-selection-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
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
      { cwd, encoding: "utf8", windowsHide: true },
    ).trim();
  const matcher = "lib/literal-matcher.ts";
  const affected = "tests/literal.test.mjs";
  const unrelated = "tests/unrelated.test.mjs";
  const source = await read(matcher);
  await Promise.all([mkdir(join(cwd, "lib")), mkdir(join(cwd, "tests"))]);
  await Promise.all([
    writeFile(join(cwd, matcher), source),
    writeFile(
      join(cwd, "lib/facade.mjs"),
      'export { containsMatches } from "./literal-matcher.ts";',
    ),
    writeFile(
      join(cwd, affected),
      `import assert from "node:assert/strict";
import test from "node:test";
import { containsMatches } from "../lib/facade.mjs";
test("literal matching is case-insensitive", () => assert.equal(containsMatches("AbC", "ABC", 1).length, 1));`,
    ),
    writeFile(
      join(cwd, unrelated),
      'import test from "node:test"; test("unrelated", () => {});',
    ),
  ]);
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (files) =>
    spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--test", "--test-reporter=tap", ...files],
      { cwd, env, encoding: "utf8", windowsHide: true },
    );
  const clean = run([affected]);
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);

  const broken = source.replace("input.toUpperCase()", "input.toLowerCase()");
  assert.notEqual(
    source,
    broken,
    "The mutation must change the product matcher",
  );
  await writeFile(join(cwd, matcher), broken);
  git("add", "--", matcher);
  const tree = git("write-tree");
  const feature = git(
    "commit-tree",
    tree,
    "-p",
    base,
    "-m",
    "Change the matcher",
  );
  git(
    "update-ref",
    "HEAD",
    git("commit-tree", tree, "-p", base, "-p", feature, "-m", "PR test merge"),
  );
  const selection = planSelection("pull_request", base, cwd);
  assert.equal(selection.full, false, selection.reason);
  assert.equal(selection.checks, true);
  const { files } = selectUnitFiles([affected, unrelated], {
    event: "pull_request",
    cwd,
  });
  assert.deepEqual(files, [affected]);
  const red = run(files);
  assert.equal(red.status, 1, red.stderr || red.stdout);
  const failure = red.stdout.match(
    /^not ok \d+ - literal matching is case-insensitive$/mu,
  )?.[0];
  assert(failure, red.stdout);
  console.log(`Hidden product change selected and rejected: ${failure}`);
});

test("shards cover each file once regardless of inventory order or duplicates", () => {
  const files = ["d", "a", "b", "c", "a"];
  const shards = [1, 2, 3].map((shard) => shardFiles(files, shard, 3));
  assert.deepEqual(shards, [["a", "d"], ["b"], ["c"]]);
  assert.deepEqual(shards.flat().sort(), ["a", "b", "c", "d"]);
  assert.throws(() => shardFiles(files, 0, 3));
  assert.throws(() => shardFiles(files, 4, 3));
  assert.throws(() => shardFiles(files, 1, 0));
});

test("measured sharding spreads slow files and packs the remaining work", () => {
  const durations = { a: 10, b: 9, c: 8, d: 7, e: 6, f: 5 };
  const files = Object.keys(durations).reverse();
  const shards = [1, 2, 3].map((shard) =>
    shardFiles(files, shard, 3, durations),
  );
  assert.deepEqual(shards, [
    ["a", "f"],
    ["b", "e"],
    ["c", "d"],
  ]);
});

const invalidPositiveTimings = [
  0,
  -1,
  1.5,
  NaN,
  Infinity,
  "10",
  null,
  undefined,
  Number.MAX_SAFE_INTEGER + 1,
];
const invalidSetupTimings = [
  -1,
  0.5,
  NaN,
  Infinity,
  "10",
  null,
  Number.MAX_SAFE_INTEGER,
];

test("timing profiles validate every required field and duration row", () => {
  const profile = {
    source: "Fixture",
    defaultMs: 10,
    firstShardSetupMs: 0,
    filesMs: { "tests/fixture.test.mjs": 20 },
  };
  assert.equal(validateTimings(profile), profile);
  for (const invalid of [null, [], "fixture", Object.create(profile)]) {
    assert.throws(
      () => validateTimings(invalid),
      /hosted-ci-timings\.json must be a plain object/u,
    );
  }
  for (const field of Object.keys(profile)) {
    const incomplete = { ...profile };
    delete incomplete[field];
    assert.throws(() => validateTimings(incomplete), {
      message: `hosted-ci-timings.json is missing ${field}`,
    });
  }
  assert.throws(
    () => validateTimings({ ...profile, extra: 10 }),
    /unknown field extra/u,
  );
  for (const source of [null, "", " ", 1]) {
    assert.throws(
      () => validateTimings({ ...profile, source }),
      /\.source must be a non-empty string/u,
    );
  }
  for (const firstShardSetupMs of invalidSetupTimings) {
    assert.throws(
      () => validateTimings({ ...profile, firstShardSetupMs }),
      /\.firstShardSetupMs.*safe integer/u,
    );
  }
  for (const filesMs of [null, [], "fixture", Object.create(profile.filesMs)]) {
    assert.throws(
      () => validateTimings({ ...profile, filesMs }),
      /\.filesMs must be a plain object/u,
    );
  }
  for (const ms of invalidPositiveTimings) {
    assert.throws(
      () => validateTimings({ ...profile, defaultMs: ms }),
      /\.defaultMs must be a positive safe integer/u,
    );
    assert.throws(
      () =>
        validateTimings({
          ...profile,
          filesMs: { "tests/fixture.test.mjs": ms },
        }),
      /\.filesMs\["tests\/fixture\.test\.mjs"\] must be a positive safe integer/u,
    );
  }
  assert.throws(
    () => validateTimings({ ...profile, filesMs: { "": 10 } }),
    /\.filesMs\[""\].*non-empty/u,
  );
});

test("hosted CI rejects a malformed timing profile on import", () => {
  const script = new URL("../scripts/hosted-ci.mjs", import.meta.url);
  const profile = new URL("./hosted-ci-timings.json", script);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const readFileSync = fs.readFileSync;
    fs.readFileSync = (file, ...args) => String(file) === process.argv[1]
      ? '{"source":"Fixture","defaultMs":10,"firstShardSetupMs":-1,"filesMs":{}}'
      : readFileSync(file, ...args);
    syncBuiltinESMExports();
    await import(process.argv[2]);
  `,
      profile.href,
      script.href,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /hosted-ci-timings\.json.*firstShardSetupMs/u);
});

test("sharding rejects invalid overrides even for one or three shards", () => {
  const files = ["tests/selected.test.mjs"];
  for (const durations of [
    null,
    [],
    "fixture",
    Object.create({ unused: 10 }),
  ]) {
    assert.throws(
      () => shardFiles(files, 1, 1, durations),
      /durations.*plain object/u,
    );
  }
  for (const duration of invalidPositiveTimings) {
    assert.throws(
      () => shardFiles(files, 1, 3, { "tests/unselected.test.mjs": duration }),
      /durations\["tests\/unselected\.test\.mjs"\].*positive safe integer/u,
    );
  }
  for (const setup of invalidSetupTimings) {
    assert.throws(
      () => shardFiles(files, 1, 1, {}, setup),
      /firstShardSetupMs.*safe integer/u,
    );
    assert.throws(
      () => shardFiles(files, 1, 3, {}, setup),
      /firstShardSetupMs.*safe integer/u,
    );
  }
  assert.throws(
    () => shardFiles(files, 1, 3, { "": 10 }),
    /durations\[""\].*non-empty/u,
  );
  assert.throws(
    () => shardFiles(files, 1, 3, { [Symbol("fixture")]: 10 }),
    /durations\["Symbol\(fixture\)"\].*string/u,
  );
  assert.throws(
    () =>
      shardFiles(files, 1, 3, {
        get unused() {
          return 10;
        },
      }),
    /durations\["unused"\]/u,
  );
});

test("sharding rejects malformed file and shard inputs by field", () => {
  for (const files of [null, "a", new Set(["a"])]) {
    assert.throws(() => shardFiles(files, 1, 1), /files.*array/u);
  }
  for (const files of [
    ["a", null],
    ["a", ""],
    ["a", " "],
    ["a", 1],
    Object.assign(Array(2), { 0: "a" }),
  ]) {
    assert.throws(
      () => shardFiles(files, 1, 1),
      /files\[1\].*non-empty string/u,
    );
  }
  for (const value of [
    0,
    -1,
    NaN,
    Infinity,
    1.5,
    "1",
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(() => shardFiles(["a"], value, 1), /Invalid shard$/u);
    assert.throws(() => shardFiles(["a"], 1, value), /Invalid shard count/u);
  }
});

test("sharding uses fallback weights for missing files and inherited names", async () => {
  const files = [
    "profiled",
    "unprofiled",
    "toString",
    "constructor",
    "__proto__",
  ];
  const plan = (input, durations) =>
    [1, 2].map((shard) => shardFiles(input, shard, 2, durations, 0));
  const { defaultMs } = JSON.parse(
    await read("scripts/hosted-ci-timings.json"),
  );
  const durations = { profiled: defaultMs };
  const shards = plan(files, durations);
  assert.deepEqual(shards, [
    ["__proto__", "profiled", "unprofiled"],
    ["constructor", "toString"],
  ]);
  assert.deepEqual(shards, plan(files.toReversed(), durations));
  assert.deepEqual(shards.flat().sort(), files.toSorted());
  assert.deepEqual(
    plan(["profiled", "toString", "__proto__"], {
      profiled: 200,
      toString: 300,
      ["__proto__"]: 400,
    }),
    [["__proto__"], ["toString", "profiled"]],
  );
});

test("sharding compares accumulated loads exactly beyond safe integers", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const durations = { a: max, b: max - 1, c: 5, d: 5, e: 1 };
  const files = Object.keys(durations);
  assert.deepEqual(shardFiles(files, 1, 2, durations, 0), ["a", "d"]);
  assert.deepEqual(shardFiles(files, 2, 2, durations, 0), ["b", "c", "e"]);
});

test("sharding keeps empty shards when there are fewer files than shards", () => {
  const total = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(shardFiles([], 1, total), []);
  assert.deepEqual(shardFiles(["a"], 1, total, {}, 1), []);
  assert.deepEqual(shardFiles(["a"], 2, total, {}, 1), ["a"]);
  assert.deepEqual(shardFiles(["a"], total, total, {}, 1), []);
});

test("two unit shards account for the first shard's serial setup", () => {
  const durations = { a: 24_000, b: 16_000, c: 12_000, d: 8_000, e: 4_000 };
  const files = Object.keys(durations);
  const plan = (setupMs) =>
    [1, 2].map((shard) => shardFiles(files, shard, 2, durations, setupMs));
  const workerLoads = (shards) =>
    shards.map(
      (selected, index) =>
        selected.reduce((sum, file) => sum + durations[file], 0) +
        (index === 0 ? 16_000 : 0),
    );
  assert.deepEqual(workerLoads(plan(0)), [48_000, 32_000]);
  assert.deepEqual(workerLoads(plan(4_000)), [40_000, 40_000]);
});

test("collection includes allowlisted imports and discovers nested test extensions", () => {
  const nested = [
    "tests/nested/new.test.mts",
    "tests/nested/new.test.cts",
    "tests/nested/new.test.tsx",
  ];
  const files = inventory([
    ...nested,
    nested[0],
    "tests/fixture.mjs",
    "tests/zammad-sidebar-component/view.test.tsx",
  ]);
  assert.equal(
    files.filter((file) => nested.includes(file)).length,
    nested.length,
  );
  assert(!files.includes("tests/fixture.mjs"));
  assert(!files.includes("tests/zammad-sidebar-component/view.test.tsx"));
  const allowlisted = [
    "tests/installer-preimage.test.mjs",
    "tests/storybook-static-contract.test.mjs",
  ];
  const excluded = [
    "tests/dev-secret-sidecar.test.mjs",
    "tests/visual/renderer.test.mjs",
    "tests/zammad-image-browser-compat.test.mjs",
    "tests/portal-security-headers.test.mjs",
    "tests/rendered-html.test.mjs",
  ];
  assert.deepEqual(collectionFiles([...allowlisted, ...excluded]), allowlisted);
});

test("collection succeeds when there are no additional files to collect", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-empty-collection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = {
    cwd: directory,
    env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
    encoding: "utf8",
    windowsHide: true,
  };
  execFileSync("git", ["init", "--quiet"], options);
  const script = fileURLToPath(
    new URL("../scripts/hosted-ci.mjs", import.meta.url),
  );
  assert.match(
    execFileSync(process.execPath, [script, "collection"], options),
    /^no additional files to collect$/mu,
  );
});

test("collection skips test bodies, reports import errors and kills hanging imports", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-ci-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const valid = join(directory, "valid.mjs"),
    invalid = join(directory, "invalid.mjs"),
    hanging = join(directory, "hanging.mjs");
  const body = join(directory, "body-ran");
  await writeFile(
    valid,
    "import { writeFileSync } from 'node:fs'; import test from 'node:test'; " +
      "test('skipped body', () => writeFileSync(" +
      JSON.stringify(body) +
      ", 'ran'));\n",
  );
  await writeFile(invalid, "throw new Error('IMPORT_FAILED');\n");
  await writeFile(
    hanging,
    "setInterval(()=>{},1000); await new Promise(()=>{});\n",
  );
  assert.equal((await collectFile(valid)).failed, false);
  await assert.rejects(readFile(body), { code: "ENOENT" });
  const failure = await collectFile(invalid);
  assert.equal(failure.failed, true);
  const timeout = await collectFile(hanging, 2000);
  assert.equal(timeout.failed, true);
  assert.equal(timeout.diagnostic, "Collection import timed out");
});

test("unit runners fail before launching tests when a staged add-on input is missing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-addon-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const missingFixture = "tests/portal-upload-expiry-test.rb";
  const archive = "build/zammad/wasalx-1.2.3.zpm";
  const stage = async (file) => {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(join(directory, file), "fixture");
  };
  await writeFile(
    join(directory, "zammad-addon.json"),
    JSON.stringify({ packageVersion: "1.2.3" }),
  );
  await Promise.all(
    unitAddonSources.filter((file) => file !== missingFixture).map(stage),
  );
  const options = {
    cwd: directory,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  };
  for (const missing of [missingFixture, archive]) {
    for (const [file, ...args] of [
      ["hosted-ci.mjs", "unit", "1", "2"],
      ["test-unit.mjs"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [join(repository, "scripts", file), ...args],
        options,
      );
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Missing required Zammad add-on inputs/u);
      assert(result.stderr.includes(missing), result.stderr);
      assert.equal(result.stdout, "");
    }
    await stage(missing);
  }
  assert.doesNotThrow(() => validateUnitAddonInputs(directory));
});

test("hosted unit coverage writes both reports to a new nested directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-unit-coverage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const coverageDir = join(directory, "reports", "unit");
  const [fixture] = shardFiles(unitFiles, 1, unitFiles.length);
  const source = "app/coverage-fixture.mjs";
  const files = [
    ...unitAddonSources.map((file) => [file, "fixture"]),
    ["zammad-addon.json", JSON.stringify({ packageVersion: "1.2.3" })],
    ["build/zammad/wasalx-1.2.3.zpm", "fixture"],
    [
      "tests/helpers/operator-input-fixtures.mjs",
      await read("tests/helpers/operator-input-fixtures.mjs"),
    ],
    [
      "scripts/unit-coverage-reporter.mjs",
      await read("scripts/unit-coverage-reporter.mjs"),
    ],
    [source, "export const covered = true;\n"],
    [
      fixture,
      `import assert from "node:assert/strict";
import test from "node:test";
import { covered } from "${posix.relative(posix.dirname(fixture), source)}";
test("covers a source module", () => assert.equal(covered, true));
`,
    ],
  ];
  await Promise.all(
    files.map(async ([file, contents]) => {
      await mkdir(join(directory, posix.dirname(file)), { recursive: true });
      await writeFile(join(directory, file), contents);
    }),
  );
  const env = {
    ...process.env,
    GITHUB_ACTIONS: "false",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_STEP_SUMMARY: "",
    WASALX_UNIT_COVERAGE_DIR: coverageDir,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  const options = {
    cwd: directory,
    env,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  };
  execFileSync("git", ["init", "--quiet"], options);
  const result = spawnSync(
    process.execPath,
    [
      join(repository, "scripts/hosted-ci.mjs"),
      "unit",
      "1",
      String(unitFiles.length),
    ],
    options,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    await readFile(join(coverageDir, "unit-coverage.md"), "utf8"),
    /Line coverage: 100\.00%/u,
  );
  assert.match(
    await readFile(join(coverageDir, "lcov.info"), "utf8"),
    /^SF:.*coverage-fixture\.mjs$/mu,
  );
});

test("full unit shards cover the unit inventory, including the add-on fixture consumers", () => {
  const shards = [1, 2].map((shard) => shardFiles(unitFiles, shard, 2));
  const covered = shards.flat();
  assert.deepEqual(covered.toSorted(), unitFiles.toSorted());
  assert.deepEqual(
    [1, 2].map((shard) => shardFiles(unitFiles.toReversed(), shard, 2)),
    shards,
  );
  for (const file of [
    "workspace-binary",
    "simulation-native-group",
    "application-e2e-harness",
    "zammad-agent-context",
    "portal-workspace",
    "workspace-configurator",
  ]) {
    assert(covered.includes(`tests/${file}.test.mjs`), file);
  }
});

const planVerifier = ".github/ci-evidence/verify.py";

function verifyPlans(evidence) {
  const result = spawnSync(
    "python3",
    ["-I", "-B", planVerifier, "evaluate-batch"],
    {
      cwd: repository,
      input: JSON.stringify(evidence),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 20_000,
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function planEvidence() {
  const policy = JSON.parse(await read(".github/ci-evidence/plan.json"));
  const critical = JSON.parse(await read(".github/critical-paths.json"));
  const unitList = await read("scripts/test-unit.mjs");
  const config = JSON.parse(await read("scripts/hosted-ci-config.json"));
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: repository,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const base = "b".repeat(40);
  const head = "c".repeat(40);
  const tested = "d".repeat(40);
  const selectorBlob = "e".repeat(40);
  const runId = 4242;
  const job = (name, conclusion = "success") => ({
    name,
    conclusion,
    run_id: runId,
    run_attempt: 1,
    head_sha: head,
  });
  const selection = {
    full: "false",
    checks: "true",
    "portal-http": "false",
    infra: "false",
    "dev-install": "false",
  };
  const needs = {};
  const jobs = [];
  for (const [name, spec] of Object.entries(policy.jobs)) {
    const mode = spec.pull_request;
    const required = mode === "always" || selection[mode] === "true";
    needs[name] = { result: required ? "success" : "skipped", outputs: {} };
    for (const leg of required ? spec.legs : []) jobs.push(job(leg));
  }
  needs.changes.outputs = {
    ...selection,
    reason: "verified diff and dependency graph",
    "base-plan": JSON.stringify({
      schema: 1,
      base,
      head: tested,
      selector: selectorBlob,
      full: false,
      checks: true,
      lanes: { "portal-http": false, infra: false, "dev-install": false },
      reason: "verified diff and dependency graph",
    }),
  };
  const pr = {
    event: "pull_request",
    tier3: false,
    repository: "WasalX/wasalx-platform",
    run: { id: runId, attempt: 1 },
    apiRun: {
      id: runId,
      run_attempt: 1,
      repository: "WasalX/wasalx-platform",
      event: "pull_request",
      path: ".github/workflows/ci.yml",
      head_sha: head,
    },
    pr: { number: 7, head, base },
    bootstrap: false,
    tested: { sha: tested, parents: [base, head] },
    truncatedTree: false,
    tracked,
    needs,
    jobs,
    basePolicy: policy,
    candidatePolicy: policy,
    baseCritical: critical,
    candidateCritical: critical,
    baseSelectorBlob: selectorBlob,
    inventory: {
      candidate: { unitList, config },
      base: { unitList, config },
    },
  };
  const images = ["portal", "zammad"];
  const tier3Needs = {};
  const tier3Jobs = [];
  for (const [name, spec] of Object.entries(policy.jobs)) {
    const required = spec.tier3 === "always";
    tier3Needs[name] = {
      result: required ? "success" : "skipped",
      outputs: {},
    };
    if (!required) continue;
    const legs = spec.legs ?? [
      "Build portal",
      "Build zammad (pending add-on source)",
    ];
    for (const leg of legs) tier3Jobs.push({ ...job(leg), head_sha: tested });
  }
  tier3Needs.changes.outputs = {
    matrix: JSON.stringify({
      include: images.map((image) => ({ image, pending: image === "zammad" })),
    }),
  };
  const tier3 = {
    ...pr,
    event: "schedule",
    tier3: true,
    apiRun: { ...pr.apiRun, event: "schedule", head_sha: tested },
    pr: null,
    tested: { sha: tested, parents: [base] },
    needs: tier3Needs,
    jobs: tier3Jobs,
    basePolicy: null,
    candidatePolicy: policy,
    baseSelectorBlob: null,
    inventory: { candidate: { unitList, config }, base: null },
  };
  return { pr, tier3, unitList, config, policy, critical, base, tested };
}

test("base-bound plan verifier passes controls and blocks each negative-proof fixture", async () => {
  const { pr, tier3, unitList, config, policy, critical } =
    await planEvidence();
  const clone = (value) => structuredClone(value);
  const unitFiles = [...unitList.matchAll(/["'](tests\/[^"']+)["']/gu)].map(
    (match) => match[1],
  );
  const [first, second] = unitFiles;
  const mutate = (source, change) => {
    const evidence = clone(source);
    change(evidence);
    return evidence;
  };
  const basePlan = (evidence, change) => {
    const record = JSON.parse(evidence.needs.changes.outputs["base-plan"]);
    change(record);
    evidence.needs.changes.outputs["base-plan"] = JSON.stringify(record);
  };
  const fullCandidate = (evidence) => {
    Object.assign(evidence.needs.changes.outputs, {
      full: "true",
      checks: "true",
      "portal-http": "true",
      infra: "true",
      "dev-install": "true",
    });
    for (const [name, leg] of [
      ["portal-http", "Portal HTTP"],
      ["infra-validate", "infra-validate"],
      ["dev-install-dryrun", "dev-install-dryrun"],
    ]) {
      evidence.needs[name].result = "success";
      evidence.jobs.push({ ...evidence.jobs[0], name: leg });
    }
  };
  const cases = [
    ["PR control", pr, "pass"],
    ["Tier 3 control", tier3, "pass"],
    [
      "missing matrix leg",
      mutate(pr, (e) => {
        e.jobs = e.jobs.filter((job) => job.name !== "Unit 2/2");
      }),
      "fail",
      /checks: missing leg Unit 2\/2/u,
    ],
    [
      "duplicate leg substituted for a missing leg at constant count",
      mutate(pr, (e) => {
        e.jobs = e.jobs.map((job) =>
          job.name === "Unit 2/2" ? { ...job, name: "Unit 1/2" } : job,
        );
      }),
      "fail",
      /leg Unit 1\/2 ran 2 times/u,
    ],
    [
      "missing job in the gate's needs",
      mutate(pr, (e) => {
        delete e.needs.checks;
      }),
      "fail",
      /checks: missing from ci-gate needs/u,
    ],
    [
      "failed leg under a green job result",
      mutate(pr, (e) => {
        e.jobs.find((job) => job.name === "Collection").conclusion =
          "cancelled";
      }),
      "fail",
      /leg Collection concluded cancelled/u,
    ],
    [
      "missing PostgreSQL leg in Tier 3",
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter((job) => job.name !== "PostgreSQL 3/4");
      }),
      "fail",
      /integration: missing leg PostgreSQL 3\/4/u,
    ],
    [
      "missing browser leg in Tier 3",
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter(
          (job) => job.name !== "Application E2E (ar, agent,auditor)",
        );
      }),
      "fail",
      /application-e2e: missing leg Application E2E \(ar, agent,auditor\)/u,
    ],
    [
      "missing external image leg in Tier 3",
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter((job) => job.name !== "Build portal");
      }),
      "fail",
      /images: missing leg Build portal/u,
    ],
    [
      "malformed external image plan in Tier 3",
      mutate(tier3, (e) => {
        e.needs.changes.outputs.matrix = '{"include":[]}';
      }),
      "fail",
      /images: external matrix plan is empty/u,
    ],
    [
      "duplicate unit file substituted for a missing one at constant count",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(
          `"${second}"`,
          `"${first}"`,
        );
      }),
      "fail",
      new RegExp(`unexplained removal of ${second}`, "u"),
    ],
    [
      "unit plan names an untracked file",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(
          `"${first}"`,
          `"${first}","tests/missing-file.test.mjs"`,
        );
      }),
      "fail",
      /unit plan lists untracked tests\/missing-file\.test\.mjs/u,
    ],
    [
      "changed exclusion hides a base unit test",
      mutate(pr, (e) => {
        e.inventory.candidate.config = {
          ...clone(config),
          excludedPatterns: [...config.excludedPatterns, first],
        };
      }),
      "fail",
      new RegExp(`changed exclusion hides ${first}`, "u"),
    ],
    [
      "unit test moved to a reviewed runner",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
      }),
      "pass",
      null,
      new RegExp(
        `${first} moved from the unit plan to runner:integration`,
        "u",
      ),
    ],
    [
      "unit test with two owners",
      mutate(pr, (e) => {
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Duplicate owner.",
        };
      }),
      "fail",
      new RegExp(`${first} has more than one owner`, "u"),
    ],
    [
      "unknown base plan without run_all",
      mutate(pr, (e) => {
        delete e.needs.changes.outputs["base-plan"];
      }),
      "fail",
      /requires run_all/u,
    ],
    [
      "unknown base plan with run_all",
      mutate(pr, (e) => {
        delete e.needs.changes.outputs["base-plan"];
        fullCandidate(e);
      }),
      "pass",
    ],
    [
      "base selector requires the full plan",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.full = true;
          record.reason = "selection unavailable (graph error)";
        }),
      ),
      "fail",
      /skips work the base selector requires/u,
    ],
    [
      "candidate drops a base-selected lane",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.lanes["portal-http"] = true;
        }),
      ),
      "fail",
      /skips portal-http/u,
    ],
    [
      "spoofed base plan tree",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.head = "f".repeat(40);
        }),
      ),
      "fail",
      /computed for another tree/u,
    ],
    [
      "spoofed base selector",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.selector = "0".repeat(40);
        }),
      ),
      "fail",
      /did not run the protected base selector/u,
    ],
    [
      "job from another run",
      mutate(pr, (e) => {
        e.jobs[0].run_id = 1;
      }),
      "fail",
      /belongs to another run/u,
    ],
    [
      "job from a later attempt",
      mutate(pr, (e) => {
        e.jobs[0].run_attempt = 2;
      }),
      "fail",
      /invalid attempt/u,
    ],
    [
      "other workflow",
      mutate(pr, (e) => {
        e.apiRun.path = ".github/workflows/other.yml";
      }),
      "fail",
      /provenance mismatch: workflow path/u,
    ],
    [
      "other PR head",
      mutate(pr, (e) => {
        e.apiRun.head_sha = "f".repeat(40);
      }),
      "fail",
      /provenance mismatch: PR head/u,
    ],
    [
      "tested tree from another base",
      mutate(pr, (e) => {
        e.tested.parents = ["f".repeat(40), e.pr.head];
      }),
      "fail",
      /provenance mismatch: tested base/u,
    ],
    [
      "candidate deletes the plan",
      mutate(pr, (e) => {
        e.candidatePolicy = null;
      }),
      "fail",
      /candidate removes \.github\/ci-evidence\/plan\.json/u,
    ],
    [
      "candidate unprotects the plan",
      mutate(pr, (e) => {
        e.candidateCritical = clone(critical);
        for (const paths of Object.values(e.candidateCritical.classes))
          paths.splice(
            0,
            paths.length,
            ...paths.filter((p) => p !== ".github/**"),
          );
      }),
      "fail",
      /candidate critical paths do not protect \.github\/ci-evidence\/verify\.py/u,
    ],
    [
      "candidate plan relaxes a leg under review",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.checks.legs = [
          "Lint",
          "Unit 1/2",
          "Typecheck",
          "Collection",
        ];
        e.jobs = e.jobs.filter((job) => job.name !== "Unit 2/2");
      }),
      "pass",
      null,
      /base plan: checks: missing leg Unit 2\/2/u,
    ],
    [
      "invalid candidate plan",
      mutate(pr, (e) => {
        e.candidatePolicy = { ...clone(policy), schemaVersion: 2 };
      }),
      "fail",
      /candidate plan is invalid/u,
    ],
    [
      "unplanned job failure",
      mutate(pr, (e) => {
        e.needs.extra = { result: "failure", outputs: {} };
      }),
      "fail",
      /extra: unplanned job concluded failure/u,
    ],
    [
      "missing base plan file",
      mutate(pr, (e) => {
        e.basePolicy = null;
      }),
      "invalid",
      /base plan is missing/u,
    ],
    [
      "verifier installation",
      mutate(pr, (e) => {
        e.basePolicy = null;
        e.bootstrap = true;
      }),
      "pass",
    ],
    [
      "truncated tree",
      mutate(pr, (e) => {
        e.truncatedTree = true;
      }),
      "invalid",
      /truncated/u,
    ],
    [
      "unexpected event",
      mutate(pr, (e) => {
        e.event = "push";
      }),
      "invalid",
      /unexpected CI event push/u,
    ],
  ];
  const reports = verifyPlans(cases.map(([, evidence]) => evidence));
  for (const [index, [name, , status, error, deviation]] of cases.entries()) {
    const report = reports[index];
    assert.equal(report.status, status, `${name}: ${JSON.stringify(report)}`);
    if (status === "pass") assert.deepEqual(report.errors, [], name);
    if (error)
      assert(
        report.errors.some((line) => error.test(line)),
        `${name}: ${JSON.stringify(report.errors)}`,
      );
    if (deviation)
      assert(
        report.deviations.some((line) => deviation.test(line)),
        `${name}: ${JSON.stringify(report.deviations)}`,
      );
  }
});
