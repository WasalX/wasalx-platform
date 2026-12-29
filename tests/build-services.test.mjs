import assert from "node:assert/strict";
import test from "node:test";
import {
  buildServices,
  parseConcurrency,
  projectWaves,
  runProjectWave,
  runProject,
  compiler,
} from "../scripts/build-services.mjs";
import { resolveCompiler } from "../scripts/typescript-compiler.mjs";

const result = (project, status = 0, stdout = "", stderr = "") => ({
  project,
  status,
  stdout,
  stderr,
});
const immediateRunner =
  (started, activeState, outputs = new Map(), statuses = new Map()) =>
  (project) => {
    started.push(project);
    activeState.current += 1;
    activeState.max = Math.max(activeState.max, activeState.current);
    return {
      promise: Promise.resolve().then(() => {
        activeState.current -= 1;
        return result(
          project,
          statuses.get(project) ?? 0,
          outputs.get(project) ?? "",
        );
      }),
    };
  };

test("service build concurrency override is bounded and validated", () => {
  assert.equal(parseConcurrency(""), 5);
  assert.equal(parseConcurrency("1"), 1);
  assert.equal(parseConcurrency("10"), 10);
  assert.throws(() => parseConcurrency("0"), /integer from 1 to 10/);
  assert.throws(() => parseConcurrency("11"), /integer from 1 to 10/);
  assert.throws(() => parseConcurrency("2.5"), /integer from 1 to 10/);
});

test("service builds invoke the pinned native compiler by default", () => {
  assert.equal(compiler.name, "native");
  assert.equal(compiler.packageName, "typescript-native");
  assert.equal(compiler.version, "7.0.2");
  assert.match(compiler.cli, /[\\/]bin[\\/]tsc$/u);
  assert.equal(resolveCompiler("legacy").version, "5.9.3");
  assert.throws(() => resolveCompiler("missing"), /must be one of: legacy, native/);
});

test("service project invocation uses the selected compiler CLI", async () => {
  const calls = [];
  await runProject("fixture/tsconfig.json", ["--noEmit"], {
    spawnProcess: (node, args) => {
      calls.push([node, args]);
      return {
        stdout: { setEncoding() {}, on() {} },
        stderr: { setEncoding() {}, on() {} },
        once(event, callback) {
          if (event === "close") queueMicrotask(() => callback(0, null));
        },
      };
    },
  }).promise;
  assert.deepEqual(calls, [[process.execPath, [compiler.cli, "--project", "fixture/tsconfig.json", "--noEmit"]]]);
});

test("dependency waves start in order and cap active project processes", async () => {
  const started = [];
  const active = { current: 0, max: 0 };
  await buildServices({
    waves: [
      ["root-a", "root-b", "root-c"],
      ["dependent-a", "dependent-b"],
    ],
    concurrency: 2,
    run: immediateRunner(started, active),
    print: () => {},
  });
  assert.deepEqual(started, [
    "root-a",
    "root-b",
    "root-c",
    "dependent-a",
    "dependent-b",
  ]);
  assert.equal(active.max, 2);
  assert.deepEqual(projectWaves.flat(), [
    "packages/observability/tsconfig.json",
    "packages/core/tsconfig.package.json",
    "packages/core/tsconfig.domain.json",
    "services/workspace-provider/tsconfig.json",
    "services/workspace-configurator/tsconfig.json",
    "services/control-api/tsconfig.json",
    "services/connector-worker/tsconfig.json",
    "services/tenant-provisioner/tsconfig.json",
    "services/invitation-mailer/tsconfig.json",
    "services/identity-policy-activator/tsconfig.json",
  ]);
});

test("project mode forwards its exact incremental flag to every project", async () => {
  const calls = [];
  await buildServices({
    waves: [["project-a", "project-b"]],
    concurrency: 2,
    flags: ["--incremental"],
    run: (project, flags) => {
      calls.push([project, flags]);
      return { promise: Promise.resolve(result(project)) };
    },
    print: () => {},
  });
  assert.deepEqual(calls, [
    ["project-a", ["--incremental"]],
    ["project-b", ["--incremental"]],
  ]);
});

test("project output is grouped in deterministic wave order", async () => {
  const printed = [];
  const outputs = new Map([
    ["a", "a output\n"],
    ["b", "b output\n"],
  ]);
  await runProjectWave(["a", "b"], {
    concurrency: 2,
    run: (project) => ({
      promise: new Promise((resolve) =>
        queueMicrotask(() => resolve(result(project, 0, outputs.get(project)))),
      ),
    }),
    print: (text) => printed.push(text),
  });
  assert.deepEqual(printed, ["[a]\na output\n", "[b]\nb output\n"]);
});

test("first project failure stops later starts and propagates its status", async () => {
  const started = [];
  await assert.rejects(
    runProjectWave(["ok", "failed", "never"], {
      concurrency: 2,
      run: immediateRunner(
        started,
        { current: 0, max: 0 },
        new Map(),
        new Map([["failed", 7]]),
      ),
      print: () => {},
    }),
    (error) => error.status === 7 && error.project === "failed",
  );
  assert.deepEqual(started, ["ok", "failed"]);
});
