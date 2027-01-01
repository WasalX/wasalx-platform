import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  affectedUnitFiles,
  buildUnitGraph,
  selectUnitFiles,
} from "../scripts/affected-unit-tests.mjs";
import { unitFiles } from "../scripts/test-unit.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));

// Selects from an in-memory tree with one changed file.
function selected(files, changed) {
  const units = Object.keys(files).filter((file) =>
    /^tests\/[^/]+\.test\./u.test(file),
  );
  const graph = buildUnitGraph(
    units,
    new Set(Object.keys(files)),
    (file) => files[file],
    new Set([changed]),
  );
  return affectedUnitFiles(units, new Set([changed]), graph).map((file) =>
    file.replace(/^tests\/|\.test\.\w+$/gu, ""),
  );
}

const workspace = {
  "packages/core/package.json": JSON.stringify({
    name: "@wasalx/core",
    exports: { "./policy": { default: "./dist/policy.js" } },
  }),
  "packages/core/src/policy.ts": "export const policy = 1;",
  "services/api/package.json": '{"name":"@wasalx/api"}',
  "services/api/src/handler.ts":
    'import { policy } from "@wasalx/core/policy"; import { z } from "zod"; import { row } from "./row.js"; export { policy, row, z };',
  "services/api/src/row.ts":
    'import { readFileSync } from "fs"; export const row = readFileSync;',
  "tests/unrelated.test.mjs":
    'import test from "node:test"; import { readFile } from "node:fs/promises"; import React from "react"; import pg from "pg"; test("ok", () => {});',
};

test("imports resolve through built output, workspace packages, aliases and extensions", () => {
  const files = {
    ...workspace,
    "app/view.tsx":
      'import { label } from "@/lib/label"; import { index } from "../lib/parts"; export { label, index };',
    "lib/label.ts": "export const label = 1;",
    "lib/parts/index.ts": "export const index = 1;",
    "tests/built.test.mjs": 'import "../services/api/dist/handler.js";',
    "tests/view.test.ts": 'import "../app/view.tsx";',
    "tests/fresh.test.mjs":
      "await import(`../lib/label.ts?fresh=${Date.now()}`);",
  };
  for (const [changed, expected] of [
    ["services/api/src/handler.ts", ["built"]],
    ["services/api/src/row.ts", ["built"]],
    ["packages/core/src/policy.ts", ["built"]],
    ["lib/label.ts", ["view", "fresh"]],
    ["lib/parts/index.ts", ["view"]],
    ["tests/unrelated.test.mjs", ["unrelated"]],
  ])
    assert.deepEqual(selected(files, changed), expected, changed);
});

test("files read as text select their reader and not the reader of an importer", () => {
  const files = {
    ...workspace,
    "app/leaf.ts": "export const leaf = 1;",
    "app/page.tsx": 'import "./leaf.ts";',
    "app/panels/one.tsx": "export const one = 1;",
    "docs/guide.md": "# Guide",
    "tests/helpers/source.mjs":
      'import { readFile } from "node:fs/promises"; export const read = (path) => readFile(new URL(`../../${path}`, import.meta.url));',
    "tests/page.test.mjs":
      'import { read } from "./helpers/source.mjs"; read("app/page.tsx"); read("docs/guide.md");',
    "tests/folder.test.mjs":
      'import { readdir } from "node:fs/promises"; readdir(new URL("../app/panels", import.meta.url));',
    "tests/composed.test.mjs":
      'import { readFileSync } from "node:fs"; readFileSync(`app/panels/${name}.tsx`);',
    "tests/joined.test.mjs":
      'import { join } from "node:path"; import { readFileSync } from "node:fs"; readFileSync(join(root, "app", "leaf.ts"));',
    "tests/spawned.test.mjs":
      'import { spawnSync } from "node:child_process"; spawnSync("node", ["app/page.tsx"]);',
  };
  for (const [changed, expected] of [
    ["app/page.tsx", ["page", "joined", "spawned"]],
    ["app/leaf.ts", ["joined", "spawned"]],
    ["app/panels/one.tsx", ["folder", "composed", "joined"]],
    ["docs/guide.md", ["page"]],
    ["tests/helpers/source.mjs", ["page"]],
  ])
    assert.deepEqual(selected(files, changed), expected, changed);
});

test("a test that follows imports itself depends on everything below its entry", () => {
  const files = {
    ...workspace,
    "app/leaf.ts": "export const leaf = 1;",
    "app/page.tsx": 'import "./leaf.ts";',
    "tests/crawl.test.mjs": String.raw`import { readFileSync } from "node:fs";
const queue = ["app/page.tsx"];
for (const file of queue)
  for (const [, next] of readFileSync(file, "utf8").matchAll(/\bfrom\s*["']([^"']+)["']/gu)) queue.push(next);`,
  };
  assert.deepEqual(selected(files, "app/leaf.ts"), ["crawl"]);
});

test("a module loaded through a server from a helper brings its imports", () => {
  const files = {
    ...workspace,
    "app/leaf.ts": "export const leaf = 1;",
    "app/page.tsx": 'import "./leaf.ts";',
    "tests/helpers/server.mjs":
      'import { createServer } from "vite"; export const server = await createServer();',
    "tests/bundled.test.mjs":
      'import { server } from "./helpers/server.mjs"; await server.ssrLoadModule("/app/page.tsx");',
  };
  for (const changed of ["app/page.tsx", "app/leaf.ts"])
    assert.deepEqual(selected(files, changed), ["bundled"], changed);
});

test("tests with loads that the graph cannot see always run", () => {
  const always = {
    evaluated: "eval(source);",
    constructed: 'new Function("return 1")();',
    variable: "await import(path);",
    composed: "await import(`../lib/${name}.ts`);",
    required: "require(path);",
    resolved: "import.meta.resolve(name);",
    bundled: "await server.ssrLoadModule(`/app/${name}.tsx`);",
    requiredSuffix: 'require("../app/entry" + suffix);',
    requireResolvedSuffix: 'require.resolve("../app/entry" + suffix);',
    resolvedSuffix: 'import.meta.resolve("../app/entry" + suffix);',
    bundledSuffix: 'await server.ssrLoadModule("/app/page.tsx" + suffix);',
    missing: 'import "../lib/generated.ts";',
    missingFresh: "await import(`../lib/generated.ts?fresh=${Date.now()}`);",
    missingUrl:
      'await import(new URL("../lib/generated.ts", import.meta.url));',
    missingBareUrl:
      'await import(new URL("generated.mjs", import.meta.url).href);',
    subpath: 'import "#private";',
    package: 'import "@wasalx/core/unknown";',
    tracked: 'execFileSync("git", ["ls-files", "-z"]);',
    pattern: 'globSync("**/*.ts");',
    program:
      'import { spawnSync } from "node:child_process"; spawnSync("node", [`scripts/tools/${name}.mjs`]);',
  };
  const files = {
    ...workspace,
    "app/entry.ts": "",
    "lib/leaf.ts": "export const leaf = 1;",
    "scripts/tools/one.mjs": "",
    "tests/leaf.test.mjs": 'import "../lib/leaf.ts";',
  };
  for (const [name, source] of Object.entries(always))
    files[`tests/${name}.test.mjs`] = source;
  assert.deepEqual(selected(files, "lib/leaf.ts"), [
    "leaf",
    ...Object.keys(always),
  ]);
  // Text that only looks like a loader does not.
  for (const source of [
    'test("requires require and import text", () => {});',
    "await page.waitForFunction(() => true);",
    "await redis.eval(script, 1);",
    'require("node:fs"); require.resolve("pg", options);',
    'await import(new URL("./helpers/tracked.mjs", import.meta.url));',
    'import pg from "../services/api/node_modules/pg/lib/index.js";',
    'execFileSync("git", ["ls-files", "--", "*.sh", ":(glob)**/Dockerfile*"]);',
    "const fixture = 'import \"./not-tracked.mjs\";';",
  ])
    assert.deepEqual(
      selected(
        {
          "lib/leaf.ts": "",
          "tests/helpers/tracked.mjs": "",
          "tests/leaf.test.mjs": 'import "../lib/leaf.ts";',
          "tests/other.test.mjs": source,
        },
        "lib/leaf.ts",
      ),
      ["leaf"],
      source,
    );
});

test("a changed file that does not parse keeps its importers in the suite", () => {
  const graph = buildUnitGraph(
    ["tests/a.test.mjs"],
    new Set(["tests/a.test.mjs", "lib/leaf.ts"]),
    (file) =>
      file === "lib/leaf.ts" ? "export const = ;" : 'import "../lib/leaf.ts";',
    new Set(["lib/leaf.ts"]),
  );
  assert.equal(graph.opaque.get("lib/leaf.ts"), "parse diagnostics");
});

test("pull request paths narrow the suite only for mapped modules", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "affected-unit-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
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
        cwd,
        encoding: "utf8",
        windowsHide: true,
      },
    ).trim();
  const runner = (tests, body = "run();") =>
    `export const unitFiles = [\n${tests.map((file) => `  ${JSON.stringify(file)},\n`).join("")}];\n${body}\n`;
  const [one, two, three] = ["one", "two", "three"].map(
    (name) => `tests/${name}.test.mjs`,
  );
  const base = {
    "package.json": "{}",
    "compose.full.yaml": "services: {}",
    "services/api/migrations/0001_first.sql": "SELECT 1;",
    "lib/one.ts": "export const one = 1;",
    "lib/two.ts": "export const two = 2;",
    "lib/unused.ts": "export const unused = 1;",
    "docs/guide.md": "# Guide",
    "scripts/test-unit.mjs": runner([one, two]),
    "tests/helpers/operator-input-fixtures.mjs": "globalThis.ready = true;",
    [one]: 'import "../lib/one.ts";',
    [two]: 'import "../lib/two.ts";',
  };
  const place = (files) => {
    for (const [file, contents] of Object.entries(files)) {
      if (contents === null) rmSync(join(cwd, file));
      else {
        mkdirSync(dirname(join(cwd, file)), { recursive: true });
        writeFileSync(join(cwd, file), contents);
      }
    }
  };
  git("init", "--quiet");
  place(base);
  git("add", ".");
  git("commit", "--quiet", "-m", "Base");
  const parent = git("rev-parse", "HEAD");
  // The selector reads only the first parent and the merged tree.
  const feature = git(
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    parent,
    "-m",
    "Feature",
  );
  const select = (changes, units = [one, two]) => {
    place(changes);
    git("add", "--all");
    const merge = git(
      "commit-tree",
      git("write-tree"),
      "-p",
      parent,
      "-p",
      feature,
      "-m",
      "Merge",
    );
    git("update-ref", "HEAD", merge);
    const selection = selectUnitFiles(units, { event: "pull_request", cwd });
    place(
      Object.fromEntries(
        Object.keys(changes).map((file) => [file, base[file] ?? null]),
      ),
    );
    return selection;
  };

  for (const [name, changes, units, expected] of [
    [
      "modified source",
      { "lib/one.ts": "export const one = 3;" },
      undefined,
      [one],
    ],
    [
      "modified test",
      { [two]: 'import "../lib/two.ts"; // edited' },
      undefined,
      [two],
    ],
    [
      "added source and test",
      {
        "lib/three.ts": "export const three = 3;",
        [three]: 'import "../lib/three.ts";',
        "scripts/test-unit.mjs": runner([one, two, three]),
      },
      [one, two, three],
      [one, two, three],
    ],
    [
      "deleted source and test",
      {
        "lib/two.ts": null,
        [two]: null,
        "scripts/test-unit.mjs": runner([one]),
        "lib/one.ts": "export const one = 4;",
      },
      [one],
      [one],
    ],
    [
      "deleted source that a test still imports",
      { "lib/two.ts": null },
      undefined,
      [two],
    ],
    [
      "source with documentation",
      { "lib/one.ts": "export const one = 5;", "docs/added.md": "# Added" },
      undefined,
      [one],
    ],
  ])
    await t.test(name, () => {
      const { files, reason } = select(changes, units);
      assert.deepEqual(files, expected, reason);
    });

  for (const [name, changes] of [
    ["unreached source", { "lib/unused.ts": "export const unused = 2;" }],
    ["added unreached source", { "lib/four.ts": "export const four = 4;" }],
    ["manifest", { "package.json": '{"private":true}' }],
    ["Compose file", { "compose.full.yaml": "services: { a: {} }" }],
    ["migration", { "services/api/migrations/0002_second.sql": "SELECT 2;" }],
    ["workflow", { ".github/workflows/ci.yml": "name: CI" }],
    ["configuration", { "lib/app.config.ts": "export default {};" }],
    ["fixture", { "tests/fixtures/row.mjs": "export const row = 1;" }],
    [
      "unit runner logic",
      { "scripts/test-unit.mjs": runner([one, two], "skip();") },
    ],
    [
      "unit preload",
      {
        "tests/helpers/operator-input-fixtures.mjs":
          "globalThis.ready = false;",
      },
    ],
    [
      "mapped source with a manifest",
      { "lib/one.ts": "export const one = 6;", "package.json": "{ }" },
    ],
  ])
    await t.test(`${name} runs the full suite`, () => {
      const { files, reason } = select(changes);
      assert.deepEqual(files, [one, two], reason);
      assert.doesNotMatch(reason, /could not construct/u);
    });
});

test("a service change in this repository selects its tests and not the whole suite", (t) => {
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], {
      cwd: repository,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean),
  );
  const changed = new Set([
    "services/control-api/src/native-membership.service.ts",
    "tests/native-membership.test.mjs",
    "tests/tenant-administration.test.mjs",
  ]);
  const started = performance.now();
  const graph = buildUnitGraph(
    unitFiles,
    tracked,
    (file) => readFileSync(join(repository, file), "utf8"),
    changed,
  );
  const files = affectedUnitFiles(unitFiles, changed, graph);
  t.diagnostic(
    `${files.length} of ${unitFiles.length} unit files in ${Math.round(performance.now() - started)} ms`,
  );
  for (const file of [
    "tests/native-membership.test.mjs",
    "tests/tenant-administration.test.mjs",
  ])
    assert(files.includes(file), file);
  assert(files.length < unitFiles.length / 2, `${files.length} files`);
});
