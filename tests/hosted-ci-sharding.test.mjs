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
  checkShardBalance,
  unitTestTimeout,
  unitTestTimeoutMs,
  validateTimings,
} from "../scripts/hosted-ci.mjs";
import { selectUnitFiles } from "../scripts/affected-unit-tests.mjs";
import { planSelection } from "../scripts/ci-selection.mjs";
import {
  unitAddonSources,
  validateUnitAddonInputs,
} from "../scripts/fetch-zammad-addon.mjs";
import { discoverUnitTests } from "../scripts/unit-test-discovery.mjs";
import reportTimings from "../scripts/hosted-ci-timing-reporter.mjs";
import {
  parsePostgresShardArgs,
  postgresScenarioGroups,
  verifyPostgresReports,
} from "../scripts/postgres-scenario-registry.mjs";
import { fullDispatch, read, repository } from "./hosted-ci-support.mjs";

const unitFiles = discoverUnitTests(repository);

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

test("PostgreSQL CLI accepts targeted scenario selection", () => {
  assert.deepEqual(
    parsePostgresShardArgs([
      "--shard",
      "2/4",
      "--scenarios",
      "billing,metaCostStatements",
      "--report",
      "report.json",
    ]),
    {
      shard: 2,
      scenarios: ["billing", "metaCostStatements"],
      report: "report.json",
    },
  );
  assert.deepEqual(parsePostgresShardArgs(["--scenario", "billing"]), {
    scenarios: ["billing"],
  });
  assert.deepEqual(
    parsePostgresShardArgs([
      "--scenarios",
      "billing",
      "--worker-db",
      "worker",
      "--worker-template",
      "template",
    ]),
    {
      scenarios: ["billing"],
      workerDatabase: "worker",
      workerTemplate: "template",
    },
  );
  assert.throws(
    () => parsePostgresShardArgs(["--scenarios", "unknownScenario"]),
    /Unknown PostgreSQL scenario/u,
  );
});

test("PostgreSQL CLI rejects empty scenario selections", () => {
  for (const args of [
    ["--scenarios", ""],
    ["--scenarios", ",,"],
    ["--scenarios", "billing,,"],
    ["--scenarios", ",billing"],
    ["--scenarios", " , "],
    ["--scenarios", "billing, ,auth"],
    ["--scenario", ""],
    ["--scenario", "   "],
    ["--scenarios="],
    ["--scenario="],
  ]) {
    assert.throws(
      () => parsePostgresShardArgs(args),
      /empty|requires a/u,
      JSON.stringify(args),
    );
  }
});

test("PostgreSQL CLI trims valid comma-separated scenario selections", () => {
  assert.deepEqual(
    parsePostgresShardArgs(["--scenarios", " billing, metaCostStatements "]),
    { scenarios: ["billing", "metaCostStatements"] },
  );
  assert.deepEqual(
    parsePostgresShardArgs(["--scenarios=billing,metaCostStatements"]),
    { scenarios: ["billing", "metaCostStatements"] },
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
      { name: "Unit 1/4", mode: "unit", shard: 1 },
      { name: "Unit 2/4", mode: "unit", shard: 2 },
      { name: "Unit 3/4", mode: "unit", shard: 3 },
      { name: "Unit 4/4", mode: "unit", shard: 4 },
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
    maxSkew: 1.5,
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
      ? '{"source":"Fixture","maxSkew":1.5,"defaultMs":10,"firstShardSetupMs":-1,"filesMs":{}}'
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
  await mkdir(join(directory, "tests"), { recursive: true });
  await writeFile(
    join(directory, "tests/addon-input.test.mjs"),
    'readFile(".zammad-addon/pin.json"); readFile("build/zammad/fixture.zpm");\n',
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
  const fixture = "tests/hosted-ci.test.mjs";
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
      "1",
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
  const shards = [1, 2, 3, 4].map((shard) => shardFiles(unitFiles, shard, 4));
  const covered = shards.flat();
  assert.deepEqual(covered.toSorted(), unitFiles.toSorted());
  assert.deepEqual(
    [1, 2, 3, 4].map((shard) => shardFiles(unitFiles.toReversed(), shard, 4)),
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

test("unit tests run under a measured, bounded per-test hang timeout", async () => {
  const timings = JSON.parse(
    await readFile(
      new URL("../scripts/hosted-ci-timings.json", import.meta.url),
      "utf8",
    ),
  );
  const slowest = Math.max(
    timings.defaultMs,
    ...Object.values(timings.filesMs),
  );
  assert.equal(unitTestTimeoutMs, unitTestTimeout(timings));
  assert(
    unitTestTimeoutMs >= slowest * 2 && unitTestTimeoutMs < slowest * 2 + 1000,
  );
  // The verifier's ceiling stays below the six-minute unit job limit.
  assert(unitTestTimeoutMs <= 5 * 60_000);
  assert.equal(
    unitTestTimeout({ defaultMs: 4000, filesMs: { "tests/a.test.mjs": 1200 } }),
    8000,
  );
  assert.equal(
    unitTestTimeout({ defaultMs: 100, filesMs: { "tests/a.test.mjs": 1001 } }),
    3000,
  );
});

test("short shards include the exact 1.5 boundary", () => {
  checkShardBalance([1500n, 500n]);
  assert.throws(() => checkShardBalance([1501n, 499n]), /shard skew/u);
});
