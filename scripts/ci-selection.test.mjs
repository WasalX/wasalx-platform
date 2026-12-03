import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { planSelection } from "./ci-selection.mjs";

test("selection follows dependencies and falls back to the full suite", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-selection-"));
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
      { cwd, encoding: "utf8", windowsHide: true },
    ).trim();
  function write(file, contents) {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  const pkg = "services/example/src/query.ts";
  const route = "app/api/new-route/route.ts";
  const fixtures = {
    [pkg]: "export const query = 1;",
    [route]: "export const GET = () => Response.json(true);",
    "services/example/package.json": '{"name":"@wasalx/example"}',
    "scripts/test-postgres-integration.mjs":
      'import "../tests/query.fixture.mjs";',
    "tests/query.fixture.mjs": 'import "@wasalx/example";',
    "playwright.application.config.ts":
      'export default { testDir: "./tests/e2e" };',
    "tests/e2e/new-route.spec.ts": 'import "./fixtures.mjs";',
    "tests/e2e/fixtures.mjs": 'export const route = "/api/new-route";',
    "docs/guide.md": "# A guide",
    "lib/unmapped.ts": "export const unrelated = 1;",
    ".github/settings.yml": "setting: true",
    "package.json": "{}",
    "pnpm-lock.yaml": "lockfileVersion: 9",
    "playwright.other.config.ts": "export default {};",
  };
  for (const [file, contents] of Object.entries(fixtures))
    write(file, contents);
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "Base");
  const base = git("rev-parse", "HEAD");

  function select(file, contents = fixtures[file] + "\n") {
    write(file, contents);
    git("add", "--", file);
    const tree = git("write-tree");
    const feature = git(
      "commit-tree",
      tree,
      "-p",
      base,
      "-m",
      "Change one input",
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
    const result = planSelection("pull_request", base, cwd);
    if (Object.hasOwn(fixtures, file)) {
      write(file, fixtures[file]);
      git("add", "--", file);
    }
    return result;
  }

  const docs = select("docs/guide.md");
  assert.equal(docs.full, false);
  assert.equal(docs.checks, false);
  assert(!Object.values(docs.lanes).some(Boolean));
  const service = select(pkg);
  assert.equal(service.full, false);
  assert.deepEqual(
    Object.keys(service.lanes).filter((lane) => service.lanes[lane]),
    ["integration"],
  );
  const portal = select(route);
  assert.equal(portal.full, false);
  assert.deepEqual(
    Object.keys(portal.lanes).filter((lane) => portal.lanes[lane]),
    ["application-e2e"],
  );
  for (const file of [
    ".github/settings.yml",
    "package.json",
    "pnpm-lock.yaml",
    "playwright.other.config.ts",
    "lib/unmapped.ts",
  ]) {
    assert.equal(select(file).full, true, file);
  }
  assert.equal(
    select("app/api/added/route.ts", "export const GET = () => new Response();")
      .full,
    true,
  );
  assert.equal(planSelection("pull_request", "", cwd).full, true);
  assert.equal(planSelection("pull_request", "0".repeat(40), cwd).full, true);
  assert.equal(planSelection("merge_group", base, cwd).full, true);
  assert.equal(planSelection("push", base, cwd).full, true);
});
