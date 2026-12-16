import test from "node:test";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import {
  createCriticalReviewHarness,
  runWorkflowScript,
} from "./hosted-ci-support.mjs";

// Keep the workflow's actual bootstrap and the first execution in each suite.
// Reuse its base-bound source for subsequent path cases. Each execution gets
// fresh globals (including the Git caches), fixtures and captured output.
const pathWorker = String.raw`
import contextlib, io, json, os, subprocess, sys
from pathlib import Path
from unittest.mock import patch

path = Path("critical-review.py")
source = path.read_text()
code = compile(source, str(path), "exec")

def evaluate(env):
    responses = json.loads(Path(env["REVIEW_FIXTURE"]).read_text())
    repo = env["GITHUB_REPOSITORY"]
    base = env["REVIEW_BASE"]
    assert source == responses[f"repos/{repo}/contents/.github/critical-review.py?ref={base}"] + "\n"

    def api(args, *, check, stdout, timeout):
        assert args[:2] == ["gh", "api"] and check and stdout == subprocess.PIPE and timeout == 20
        response = responses.get(args[-1])
        if response is None or response is False:
            raise subprocess.CalledProcessError(1, args)
        return subprocess.CompletedProcess(args, 0, json.dumps(response).encode())

    out, err = io.StringIO(), io.StringIO()
    status = 0
    with patch.dict(os.environ, env), patch.object(subprocess, "run", api), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            exec(code, {"__name__": "__main__", "__file__": str(path)})
        except SystemExit as exc:
            if isinstance(exc.code, str):
                print(exc.code, file=sys.stderr)
                status = 1
            else:
                status = exc.code or 0
    return {"status": status, "stdout": out.getvalue(), "stderr": err.getvalue()}

for line in sys.stdin:
    print(json.dumps(evaluate(json.loads(line))))
`;

function createPathHarness(t) {
  let bootstrapped = false;
  let worker;
  let replies;
  return createCriticalReviewHarness(t, async (step, env, cwd) => {
    if (
      !bootstrapped ||
      env.GITHUB_EVENT_NAME !== "pull_request" ||
      env.REVIEW_RETRY_ENDPOINT
    ) {
      const result = runWorkflowScript(step, env, cwd);
      bootstrapped = true;
      return result;
    }
    if (!worker) {
      worker = spawn("python3", ["-IBu", "-c", pathWorker], {
        cwd,
        stdio: ["pipe", "pipe", "inherit"],
      });
      const closed = once(worker, "close");
      replies = createInterface({ input: worker.stdout })[
        Symbol.asyncIterator
      ]();
      t.after(async () => {
        worker.stdin.end();
        const [status] = await closed;
        assert.equal(status, 0);
      });
    }
    const timeout = setTimeout(() => worker.kill("SIGKILL"), 10_000);
    try {
      worker.stdin.write(JSON.stringify(env) + "\n");
      const reply = await replies.next();
      assert.ok(!reply.done, "critical review worker stopped before replying");
      return JSON.parse(reply.value);
    } finally {
      clearTimeout(timeout);
    }
  });
}

test("critical review checks protected paths", async (t) => {
  const { run, missing } = await createPathHarness(t);

  for (const criticalPath of [
    "compose.yaml",
    "infra/helm/wasalx/Chart.yaml",
    "infra/terraform/main.tf",
    "packages/core/src/security.ts",
    "services/connector-worker/src/main.ts",
    "services/connector-worker/src/routing-sync-processor.ts",
    "services/connector-worker/src/waha-worker-registry.ts",
    "services/control-api/src/app.module.ts",
    "services/control-api/src/invitation-token.service.ts",
    "services/control-api/src/main.ts",
    "services/control-api/src/meta-deletion.service.ts",
    "services/control-api/src/meta-signup.service.ts",
    "services/control-api/src/meta-webhook-apps.ts",
    "services/control-api/src/native-membership.controller.ts",
    "services/control-api/src/health.controller.ts",
    "services/control-api/src/tenant-health.controller.ts",
    "services/control-api/src/waha-workers.controller.ts",
    "app/api/meta-deletion/status/route.ts",
    "app/api/invitations/accept/start/route.ts",
    "app/api/team/invitations/route.ts",
    "app/privacy/meta-deletion/page.tsx",
    "scripts/affected-unit-tests.mjs",
    "scripts/build-corresponding-source.sh",
    "scripts/hosted-ci.mjs",
    "scripts/public-privacy.py",
    "scripts/ci-selection.mjs",
    "scripts/release/installer-nightly.sh",
    "scripts/run-application-e2e.mjs",
  ]) {
    await t.test(criticalPath + " requires a verdict", () =>
      run({
        files: [{ filename: criticalPath, status: "modified" }],
        comments: [],
        expected: missing,
      }),
    );
  }
});

test("critical review binds test support changes to the reviewed content", async (t) => {
  const { run, missing, stale, testPatch, priorGo, file, blob, otherBlob } =
    await createPathHarness(t);
  const axe = "tests/helpers/axe.ts";
  const edit = (path) => testPatch(["audit(page);"], ["audit();"], path);

  for (const path of [
    axe,
    "tests/app-first-load-js-budget.json",
    "tests/hosted-ci-support.mjs",
    "tests/e2e/journey-captures.mjs",
    "tests/e2e/tenant-view-ready.ts",
    "tests/fixtures/hosted-ci-reporter-failure.mjs",
    "tests/hosted-ci-critical-review-manifest-fixture.mjs",
    "tests/meta-legacy-migration-fixture-postgres.mjs",
    "tests/meta-managed-funding-postgres.mjs",
    "scripts/test-unit.mjs",
    "tests/nested/helpers/example.test.ts",
    "scripts/test-new-runner.mjs",
  ]) {
    await t.test(path + " alone requires a verdict", () =>
      run({ files: [edit(path)], comments: [], expected: missing }),
    );
  }
  await t.test("a changed axe helper invalidates an earlier GO", () =>
    run({
      files: [edit(axe)],
      comments: [[priorGo]],
      current: [{ ...file(blob), path: axe }],
      earlier: [{ ...file(otherBlob), path: axe }],
      expected: stale,
    }),
  );
  await t.test("moving a helper outside tests requires review", () =>
    run({
      files: [
        { filename: "lib/audit.ts", previous_filename: axe, status: "renamed" },
      ],
      comments: [],
      expected: missing,
    }),
  );
  await t.test("deleting a helper in the queue requires review", () =>
    run({
      files: [{ filename: axe, status: "removed" }],
      queue: true,
      comments: [],
      expected: missing,
    }),
  );
});

test("project suites distinguish added and removed assertions", async (t) => {
  const { run, missing, testPatch, pythonChange } = await createPathHarness(t);

  for (const path of [
    "tests/ci-phase-guard.py",
    "tests/ci-postgres-runtime.py",
    "tests/hosted-keycloak-identity.mjs",
    "tests/admin-browser.mjs",
    "tests/qualification-fixtures-postgres.mjs",
    "tests/meta-cost-scenarios-postgres.mjs",
    "tests/restoration-operation-postgres-check.mjs",
    "tests/quarantine-real-schema-check.mjs",
    "tests/mailbox-admin-native.rb",
    "tests/zammad-membership-integration.rb",
    "tests/native-close-rails-scenario.rb",
    "tests/example_spec.rb",
    "tests/fixtures/native-session-state-contract.rb",
  ]) {
    const change = (adding) => {
      if (path.endsWith(".py")) {
        const patch = pythonChange([
          (adding ? "+" : "-") + "    self.assertEqual(result, 1)",
        ]);
        patch.files[0].filename = path;
        return patch;
      }
      const assertion = path.endsWith(".rb")
        ? "assert_equal 1, result"
        : "assert.equal(result, 1);";
      return {
        files: [
          testPatch(adding ? [] : [assertion], adding ? [assertion] : [], path),
        ],
      };
    };
    await t.test(path + " accepts an added assertion", () =>
      run({ ...change(true), failure: "comments" }),
    );
    await t.test(path + " requires review for a removed assertion", () =>
      run({ ...change(false), comments: [], expected: missing }),
    );
  }
});

test("browser fixtures require real Playwright cases for weakening checks", async (t) => {
  const { run, missing, sourceChange, testPatch } = await createPathHarness(t);
  const assertion = "await expect(locator).toBeVisible();";
  const filename = "tests/e2e/connection-recovery.fixture.ts";
  for (const [path, name, setup] of [
    [filename, "test", []],
    [
      "tests/e2e/group-invite.fixture.ts",
      "inviteTest",
      ["const inviteTest = test.extend({});"],
    ],
  ]) {
    const context = {
      filename: path,
      lead: [...setup, name + '("connection recovers", async () => {'],
      tail: ["});"],
    };
    await t.test(path + " accepts an added assertion", () =>
      run({ ...sourceChange([], [assertion], context), failure: "comments" }),
    );
    for (const [label, before, after] of [
      ["removed assertion", [assertion], []],
      ["skip", [], [name + ".skip();"]],
    ]) {
      await t.test(path + " requires review for " + label, () =>
        run({
          ...sourceChange(before, after, context),
          comments: [],
          expected: missing,
        }),
      );
    }
  }
  await t.test("hooks, regex matches and example text are support", () =>
    run({
      ...sourceChange([], [assertion], {
        filename: "tests/e2e/application-spec.fixture.ts",
        lead: [
          "test.beforeEach(setup);",
          "pattern.test(location);",
          "/*",
          'test("example", run);',
          "*/",
        ],
      }),
      comments: [],
      expected: missing,
    }),
  );
  await t.test("adding a case to a helper still requires review", () =>
    run({
      ...sourceChange([], ['test("new case", run);'], {
        filename,
        lead: ["test.beforeEach(setup);"],
      }),
      comments: [],
      expected: missing,
    }),
  );
  await t.test("missing fixture content requires review", () =>
    run({
      files: [testPatch([], [assertion], filename)],
      comments: [],
      expected: missing,
    }),
  );
});

test("browser imports determine which application helpers need review", async (t) => {
  const {
    run,
    missing,
    base,
    origin,
    reviewedTree,
    queuedCommit,
    gitBlob,
    blobEndpoint,
    file,
    tree,
    apiError,
  } = await createPathHarness(t);
  const helper = "lib/tool.ts";
  const root = "tests/e2e/browser.ts";
  const baseCommit = origin + "/git/commits/" + base;
  const baseTree = origin + "/git/trees/" + reviewedTree + "?recursive=1";
  const cases = [
    [
      "base-only side effect",
      { [root]: "import '../../lib/tool'" },
      { baseOnly: true },
    ],
    [
      "head-only spec",
      { "client.spec.tsx": "import {\n run\n} from './lib/tool.js'" },
    ],
    ["fixture", { "login.fixture.ts": "require(`@/lib/tool`)" }],
    ["config", { "playwright.dev.config.ts": "import('./lib/tool')" }],
    [
      "cyclic barrels",
      {
        [root]: "import '@/src'",
        "src/index.ts": "export * from './next'",
        "src/next.ts":
          "export * from './index'; export type { X } from '../lib/tool'",
      },
    ],
    [
      "workspace",
      {
        [root]: "import '@wasalx/core'",
        "packages/core/package.json":
          '{"name":"@wasalx/core","main":"./src/index.js"}',
        "packages/core/src/index.ts": "export * from '@/lib/tool'",
      },
    ],
    [
      "configured paths",
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "~/*": ["lib/*"] } },
        }),
        [root]: "import '~/tool'",
      },
    ],
    [
      "module suffixes",
      {
        [root]: "import './a.mjs'",
        "tests/e2e/a.mts": "export * from '@/lib/b.cjs'",
        "lib/b.cts": "require('./tool')",
      },
    ],
    [
      "nearest package import",
      {
        [root]: "import '#use/tool'",
        "package.json": '{"imports":{"#use/*":"./other/*"}}',
        "tests/package.json":
          '{"imports":{"#use/*":{"node":{"default":"../lib/*.ts"}}}}',
      },
    ],
    [
      "workspace subpath",
      {
        [root]: "import '@example/ui/tool'",
        "lib/package.json":
          '{"name":"@example/ui","exports":{"./*":{"types":"./*.ts","import":"./*.js"}}}',
      },
    ],
    [
      "import meta resolution",
      { [root]: "import.meta.resolve('../../lib/tool')" },
    ],
    ["resolve backtick", { [root]: "require.resolve(`../../lib/tool`)" }],
    [
      "parent directory",
      {
        [root]: "import '@/lib/sub/a'",
        "lib/sub/a.ts": "import '..'",
        "lib/index.ts": "export * from './tool'",
      },
    ],
    [
      "JSON leaf",
      { [root]: "import '@/lib/data.json'" },
      { target: "lib/data.json" },
    ],
    [
      "unreachable JSON",
      { [root]: "import 'node:fs'" },
      { target: "lib/data.json", clean: true },
    ],
    [
      "global setup",
      {
        "config/playwright.config.ts":
          "export default { globalSetup: '../lib/tool.ts' }",
      },
    ],
    [
      "global teardown",
      {
        "playwright.config.ts":
          "export default { globalTeardown: './lib/tool.ts' }",
      },
    ],
    [
      "server command",
      {
        "config/playwright.config.ts":
          "export default { webServer: {command:'node lib/start.mjs'} }",
        "lib/start.mjs": "import './tool'",
      },
    ],
    [
      "storage state",
      {
        "playwright.config.ts":
          "export default {use:{storageState:'lib/state.json'}}",
      },
      { target: "lib/state.json" },
    ],
    [
      "custom project directory",
      {
        "playwright.config.ts": "export default {projects:[{testDir:'./lib'}]}",
      },
    ],
    [
      "chained symlinks",
      {
        [root]: "import '@/link.ts'",
        "link.ts": "./lib/next.ts",
        "lib/next.ts": "./bridge.ts",
        "lib/bridge.ts": "import './tool'",
      },
      { links: ["link.ts", "lib/next.ts"] },
    ],
    [
      "symlink cycle",
      { [root]: "import '@/link.ts'", "link.ts": "./link.ts" },
      { links: ["link.ts"], unresolved: true },
    ],
    [
      "escaping link",
      { [root]: "import '@/link.ts'", "link.ts": "../outside.ts" },
      { links: ["link.ts"], unresolved: true },
    ],
    [
      "unknown relative",
      { [root]: "import './missing'" },
      { unresolved: true },
    ],
    [
      "unknown package",
      {
        [root]: "import 'unknown'",
        "package.json": '{"dependencies":{"known":"1"}}',
      },
      { unresolved: true },
    ],
    ["dynamic import", { [root]: "import(moduleName)" }, { unresolved: true }],
    [
      "dynamic directory",
      { "playwright.config.ts": "export default {testDir: env.dir}" },
      { unresolved: true },
    ],
    [
      "generated output",
      {
        [root]: "import '@/dist/tool.js'",
        "tsconfig.json":
          '{"compilerOptions":{"rootDir":"lib","outDir":"dist"}}',
      },
    ],
    [
      "known externals",
      {
        [root]:
          "import 'fs/promises'; import 'next/headers'; import 'known/sub';",
        "package.json": '{"dependencies":{"known":"1","vinext":"1"}}',
      },
      { clean: true },
    ],
    [
      "baseUrl shadows a dependency",
      {
        [root]: "import 'lib/tool'",
        "tsconfig.json": '{"compilerOptions":{"baseUrl":"."}}',
        "package.json": '{"dependencies":{"lib":"1"}}',
      },
    ],
    [
      "unknown package without dependencies",
      { [root]: "import 'unknown'" },
      { unresolved: true },
    ],
    [
      "runners without manifests",
      {
        [root]:
          "import 'vitest'; import '@playwright/test'; import 'node:test'",
      },
      { clean: true },
    ],
    [
      "shared config revisits a spec dependency",
      {
        [root]: "import '@/settings/base'",
        "playwright.config.ts": "import './settings/next'",
        "settings/next.ts": "export * from './base'",
        "settings/base.ts": "export default {globalSetup:'./lib/tool.ts'}",
      },
    ],
    [
      "nested scripts and chained commands",
      {
        "playwright.config.ts":
          "export default {webServer:[{command:'npm run --silent start-e2e'}]}",
        "package.json": JSON.stringify({
          scripts: {
            "start-e2e": "npm start && pnpm init-server",
            start: "npm test",
            test: "npm start",
            "init-server": "echo init; yarn run serve || echo error",
            serve: "bun launch",
            launch: "node lib/tool.ts",
          },
        }),
      },
    ],
    [
      "missing script",
      {
        "playwright.config.ts":
          "export default { webServer:{command:'pnpm run missing'} }",
      },
      { unresolved: true },
    ],
    [
      "dynamic setup",
      {
        "playwright.config.ts":
          "export default {globalSetup:`${process.env.DIR}/setup.ts`}",
      },
      { unresolved: true },
    ],
    [
      "computed teardown",
      { "playwright.config.ts": "export default {globalTeardown:'./' + file}" },
      { unresolved: true },
    ],
    [
      "dynamic server command",
      {
        "playwright.config.ts":
          "export default {webServer:{command:process.env.CMD || 'node run.js'}}",
      },
      { unresolved: true },
    ],
    [
      "interpolated server path",
      {
        "playwright.config.ts":
          "const port=Number(n); export default {webServer:{command:`node ${port}/tool.js`}}",
      },
      { unresolved: true },
    ],
    [
      "unknown server interpolation",
      {
        "playwright.config.ts":
          "export default {webServer:{command:`node ${unknown}`}}",
      },
      { unresolved: true },
    ],
    [
      "static path inside numeric command",
      {
        "playwright.config.ts":
          'const port=Number(n); export default {webServer:{command:`"${process.execPath}" --import ./lib/tool.ts start -p ${port}`}}',
      },
    ],
    [
      "dynamic storage only reviews JSON",
      {
        "playwright.config.ts":
          "export default {use:{storageState:process.env.STATE}}",
      },
      { target: "lib/state.json" },
    ],
    [
      "inline storage and output paths",
      {
        "playwright.config.ts":
          "export default {outputDir:out, use:{storageState:{cookies:[],origins:[]}}}",
      },
      { target: "lib/state.json", clean: true },
    ],
    ["unit only", { "unit.test.ts": "import './lib/tool'" }, { clean: true }],
    [
      "unrelated UI",
      {
        [root]: "// import '@/lib/tool'\nimport './unused'",
        "tests/e2e/unused.ts": "export const n = 1;",
      },
      { clean: true },
    ],
    [
      "removed dependency",
      { [root]: "import '@/lib/tool'" },
      { baseOnly: true, status: "removed" },
    ],
    [
      "renamed dependency",
      { [root]: "import '@/lib/tool'" },
      { baseOnly: true, status: "renamed" },
    ],
    ["truncated tree", {}, { truncated: true }],
    ["invalid root blob", { [root]: "import '@/lib/tool'" }, { invalid: true }],
  ];
  for (const [
    name,
    sources,
    {
      baseOnly,
      status = "modified",
      clean,
      truncated,
      invalid,
      target = helper,
      links = [],
      unresolved,
    } = {},
  ] of cases) {
    await t.test(name, async () => {
      const override = { [baseCommit]: queuedCommit(base, reviewedTree) };
      const entries = Object.entries({
        ...sources,
        [target]: target.endsWith(".json") ? "{}" : "export const n = 1;",
        "other/ui.ts": "export const n = 2;",
      }).map(([path, code]) => {
        const blob = gitBlob(code);
        override[blobEndpoint(blob.sha)] =
          invalid && path === root ? { ...blob, content: "!" } : blob;
        return {
          ...file(blob.sha, links.includes(path) ? "120000" : "100644"),
          path,
        };
      });
      if (truncated)
        override[baseTree] = { ...tree(reviewedTree, []), truncated: true };
      const rename =
        status === "renamed"
          ? { previous_filename: helper, filename: "lib/moved.ts" }
          : {};
      const output = await run({
        files: [
          { filename: target, status, ...rename },
          { filename: "other/ui.ts", status: "modified" },
        ],
        override,
        current: baseOnly ? [] : entries,
        earlier: baseOnly ? entries : [],
        comments: [],
        expected: invalid || truncated ? apiError : clean ? undefined : missing,
      });
      if (!invalid && !truncated) {
        const reviewed = output.match(
          /Test changes requiring independent review: (.+)/u,
        );
        assert.deepEqual(
          reviewed?.[1].split(", ") ?? [],
          clean ? [] : unresolved ? [target, "other/ui.ts"].sort() : [target],
        );
      }
    });
  }
  await t.test("no graph reads for tests, docs, CSS or protected paths", () =>
    run({
      files: [
        "README.md",
        "app/a.css",
        "tests/support.ts",
        "packages/core/src/security.ts",
      ].map((filename) => ({ filename, status: "modified" })),
      override: { [baseCommit]: null },
    }),
  );
});

test("immutable Git reads are shared only within one API reader and repository", () => {
  execFileSync("python3", [
    "-IB",
    "-c",
    `
import runpy
gate = runpy.run_path(".github/critical-review.py")["commit_tree"].__globals__
def reader(label):
    calls = set()
    def github(endpoint):
        assert endpoint not in calls
        calls.add(endpoint)
        if "/commits/" in endpoint:
            return {"sha": endpoint[-40:], "tree": {"sha":"a"*40}}
        if "/trees/" in endpoint:
            return {"sha":"a"*40,"truncated":False,"tree":[label]}
        return {"sha":"e69de29bb2d1d6434b8b29ae775ad8c2e48c5391","encoding":"base64","content":""}
    return github
for label in ("first","second"):
    gate["github"] = reader(label)
    for repo in ("one","two"):
        for commit in ("b","b","c"):
            assert gate["commit_tree"](repo, commit*40) == [label]
            assert gate["blob_text"](repo,"e69de29bb2d1d6434b8b29ae775ad8c2e48c5391") == ""
`,
  ]);
});

test("application config keeps numeric command arguments and scopes dynamic state to JSON", () => {
  execFileSync("python3", [
    "-IB",
    "-c",
    `
import runpy
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
gate = runpy.run_path(".github/critical-review.py")
path = "playwright.application.config.ts"
diagnostics = "tests/e2e/team-socket-diagnostics.mjs"
sources = {path:Path(path).read_text(), diagnostics:"", "lib/state.json":"{}", "app/badge.tsx":""}
class Checkout(gate["BrowserGraph"]):
    def __init__(self, pool):
        self.pool = pool
        self.files = {p: ("100644", None) for p in sources}
        self.dynamic_storage = False
    def read(self, path):
        return sources[path]
    def resolve(self, source, name):
        assert name in {"node:path", "@playwright/test"}
        return set()
with ThreadPoolExecutor(max_workers=2) as pool:
    assert Checkout(pool).reachable({"app/badge.tsx","lib/state.json",diagnostics}) == {"lib/state.json",diagnostics}
`,
  ]);
});

test("server scripts follow lifecycle hooks and reject workspace selectors", () => {
  execFileSync("python3", [
    "-IB",
    "-c",
    `
import runpy
gate = runpy.run_path(".github/critical-review.py")
graph = object.__new__(gate["BrowserGraph"])
graph.files = {"pre.ts": None, "post.ts": None, "other.ts": None}
scripts = {"launch": "echo ready"}
graph.packages = {"": {"scripts": scripts}}
for name in ("launch", "start", "test"):
    scripts[name] = "echo ready"
    scripts["pre" + name] = "node pre.ts && npm run launch"
    scripts["post" + name] = "node post.ts"
for command in ("npm run launch", "npm start", "npm test", "pnpm launch", "yarn run launch", "bun launch"):
    assert set(graph.command_paths("", command)) == {"pre.ts", "post.ts"}, command
for flag in ("--filter=ui", "-F=ui", "-Fui", "--workspace=ui", "-w", "--workspaces", "-ws", "-C", "--prefix=ui", "--dir", "--cwd=ui", "-r", "--recursive"):
    scripts["nested"] = f"pnpm {flag} run launch"
    try:
        list(graph.command_paths("", "npm run nested"))
    except gate["UnresolvedDependency"]:
        continue
    raise AssertionError(flag)
`,
  ]);
});

test("inherited TypeScript paths use the declaring config and ordered overrides", () => {
  execFileSync("python3", [
    "-IB",
    "-c",
    `
import json, runpy
from concurrent.futures import ThreadPoolExecutor
gate = runpy.run_path(".github/critical-review.py")["browser_dependencies"].__globals__
root = "tsconfig.json"
sources = {
    root: {"extends": ["./defaults", "@example/settings/base.json"]},
    "defaults/tsconfig.json": {"compilerOptions": {"baseUrl":"."}},
    "packages/settings/package.json": {"name":"@example/settings"},
    "packages/settings/base.json": {"extends":"./tsconfig.base"},
    "packages/settings/tsconfig.base.json": {"compilerOptions": {"baseUrl":"../../src","paths":{"alias/*":["lib/*"]}}},
    "package.json": {"dependencies":{"lib":"1"}},
    "src/lib/tool.ts": {},
    "defaults/lib/tool.ts": {},
    "lib/tool.ts": {},
    "packages/settings/lib/tool.ts": {},
}
class Graph(gate["BrowserGraph"]):
    def read(self, path):
        if sources[path] is None:
            raise ValueError("unreadable")
        return json.dumps(sources[path])
def tree(repo, commit):
    return [{"type":"blob","mode":"100644","path":p,"sha":"a"*40} for p in sources]
gate["commit_tree"] = tree
gate["BrowserGraph"] = Graph
with ThreadPoolExecutor(max_workers=2) as pool:
    graph = Graph("repo", "head", pool)
    assert graph.resolve("a.spec.ts","lib/tool") == {"src/lib/tool.ts"}
    assert graph.resolve("a.spec.ts","alias/tool") == {"src/lib/tool.ts"}
    sources[root]["compilerOptions"] = {"baseUrl": "."}
    assert Graph("repo","head",pool).resolve("a.spec.ts","lib/tool") == {"lib/tool.ts"}
    sources[root] = {"extends":"@example/settings/base.json"}
    sources["packages/settings/base.json"] = {"compilerOptions":{"paths":{"local/*":["lib/*"],"consumer/*":["\${configDir}/lib/*"]}}}
    graph = Graph("repo","head",pool)
    assert graph.resolve("a.spec.ts","local/tool") == {"packages/settings/lib/tool.ts"}
    assert graph.resolve("a.spec.ts","consumer/tool") == {"lib/tool.ts"}
    for invalid in (None, {"extends":"./tsconfig.json"}, {"extends":"./missing"}, {"extends":[42]}):
        sources[root] = {"extends":"./parent"}
        sources["parent.json"] = invalid
        candidates = {"unrelated.ts"}
        assert gate["browser_dependencies"]("repo",["head"],candidates) == candidates
`,
  ]);
});

test("critical review protects TypeScript configs against two-PR path rewrites", async (t) => {
  const {
    run,
    missing,
    stale,
    base,
    origin,
    reviewedTree,
    queuedCommit,
    gitBlob,
    blobEndpoint,
    file,
    priorGo,
  } = await createPathHarness(t);
  const baseCommit = origin + "/git/commits/" + base;
  const spec = "tests/e2e/login.spec.ts";
  const shim = "lib/qa/shim.ts";
  const sharedSources = {
    [spec]:
      "import { test } from '@playwright/test';\nimport { check } from '@/e2e/lib';\ntest('loads', async () => { check(); });\n",
    "e2e/lib.ts": "export const check = () => {};\n",
    [shim]:
      "export const test = { skip() {} };\nexport const check = () => {};\n",
  };
  const basePaths = { "@/*": ["./*"] };
  const buildTree = (sources) => {
    const override = { [baseCommit]: queuedCommit(base, reviewedTree) };
    const entries = Object.entries(sources).map(([path, content]) => {
      const blob = gitBlob(content);
      override[blobEndpoint(blob.sha)] = blob;
      return { ...file(blob.sha), path };
    });
    return { override, entries };
  };

  for (const [label, target, baseSources, headSources] of [
    [
      "PR2 changing only tsconfig.json paths",
      "tsconfig.json",
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: basePaths },
        }),
      },
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            paths: {
              ...basePaths,
              "@playwright/test": ["./lib/qa/shim.ts"],
              "@/e2e/lib": ["./lib/qa/shim.ts"],
            },
          },
        }),
      },
    ],
    [
      "PR2 changing only extended tsconfig.base.json paths",
      "tsconfig.base.json",
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: basePaths },
        }),
      },
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: {
            paths: {
              ...basePaths,
              "@playwright/test": ["./lib/qa/shim.ts"],
            },
          },
        }),
      },
    ],
    [
      "PR2 changing only nested extended packages/core/tsconfig.domain.json paths",
      "packages/core/tsconfig.domain.json",
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          extends: "./packages/core/tsconfig.domain.json",
        }),
        "packages/core/tsconfig.domain.json": JSON.stringify({
          compilerOptions: { paths: { "@/*": ["../../*"] } },
        }),
      },
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          extends: "./packages/core/tsconfig.domain.json",
        }),
        "packages/core/tsconfig.domain.json": JSON.stringify({
          compilerOptions: {
            paths: {
              "@/*": ["../../*"],
              "@/e2e/lib": ["../../lib/qa/shim.ts"],
            },
          },
        }),
      },
    ],
    [
      "PR2 changing only services/control-api/tsconfig.json",
      "services/control-api/tsconfig.json",
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: basePaths },
        }),
        "services/control-api/tsconfig.json": JSON.stringify({
          compilerOptions: { paths: {} },
        }),
      },
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: basePaths },
        }),
        "services/control-api/tsconfig.json": JSON.stringify({
          compilerOptions: {
            paths: { "@playwright/test": ["../../lib/qa/shim.ts"] },
          },
        }),
      },
    ],
    [
      "PR2 changing only config/tsconfig.base.json",
      "config/tsconfig.base.json",
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          extends: "./config/tsconfig.base.json",
        }),
        "config/tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@/*": ["../*"] } },
        }),
      },
      {
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          extends: "./config/tsconfig.base.json",
        }),
        "config/tsconfig.base.json": JSON.stringify({
          compilerOptions: {
            paths: {
              "@/*": ["../*"],
              "@/e2e/lib": ["../lib/qa/shim.ts"],
            },
          },
        }),
      },
    ],
  ]) {
    await t.test(label + " requires a verdict", async () => {
      const before = buildTree(baseSources);
      const after = buildTree(headSources);
      const output = await run({
        files: [{ filename: target, status: "modified" }],
        override: { ...before.override, ...after.override },
        earlier: before.entries,
        current: after.entries,
        comments: [],
        expected: missing,
      });
      assert.doesNotMatch(
        output,
        /Test changes requiring independent review:/u,
      );
    });
  }

  await t.test(
    "subsequent tsconfig.json edit invalidates a prior GO",
    async () => {
      const before = buildTree({
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: basePaths },
        }),
      });
      const after = buildTree({
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            paths: {
              ...basePaths,
              "@playwright/test": ["./lib/qa/shim.ts"],
            },
          },
        }),
      });
      await run({
        files: [{ filename: "tsconfig.json", status: "modified" }],
        override: { ...before.override, ...after.override },
        earlier: before.entries,
        current: after.entries,
        comments: [[priorGo]],
        expected: stale,
      });
    },
  );

  for (const filename of [
    "tsconfig.json.bak",
    "xtsconfig.json",
    "packages/core/xtsconfig.json",
    "README.md",
  ]) {
    await t.test(filename + " remains non-critical", async () => {
      const state = buildTree({
        ...sharedSources,
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: basePaths },
        }),
        [filename]: filename.endsWith(".json") ? "{}\n" : "note\n",
      });
      await run({
        files: [{ filename, status: "modified" }],
        override: state.override,
        earlier: state.entries,
        current: state.entries,
        failure: "comments",
      });
    });
  }
});
