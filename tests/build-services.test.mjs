import assert from "node:assert/strict";
import test from "node:test";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildServices,
  parseConcurrency,
  projectWaves,
  runProjectWave,
  runProject,
  runBuildMode,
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
  assert.throws(
    () => resolveCompiler("missing"),
    /must be one of: legacy, native/,
  );
});

test("service project invocation uses the selected compiler CLI", async () => {
  const calls = [];
  const spawnProcess = (node, args) => {
    calls.push([node, args]);
    return {
      stdout: { setEncoding() {}, on() {} },
      stderr: { setEncoding() {}, on() {} },
      once(event, callback) {
        if (event === "close") queueMicrotask(() => callback(0, null));
      },
    };
  };
  await runProject("fixture/tsconfig.json", ["--noEmit"], {
    spawnProcess,
  }).promise;
  await runProject("fixture/tsconfig.json", ["--incremental"], {
    spawnProcess,
    build: true,
  }).promise;
  assert.deepEqual(calls, [
    [
      process.execPath,
      [compiler.cli, "--project", "fixture/tsconfig.json", "--noEmit"],
    ],
    [
      process.execPath,
      [
        compiler.cli,
        "--build",
        "--stopBuildOnErrors",
        "--incremental",
        "fixture/tsconfig.json",
      ],
    ],
  ]);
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
  assert.deepEqual(projectWaves[1], [
    "services/control-api/tsconfig.adapters.json",
  ]);
  assert.deepEqual(projectWaves.flat(), [
    "packages/observability/tsconfig.json",
    "packages/core/tsconfig.package.json",
    "packages/core/tsconfig.domain.json",
    "services/control-api/tsconfig.adapters.json",
    "services/control-api/tsconfig.json",
    "services/connector-worker/tsconfig.json",
    "services/tenant-provisioner/tsconfig.json",
    "services/invitation-mailer/tsconfig.json",
    "services/identity-policy-activator/tsconfig.json",
    "services/workspace-provider/tsconfig.json",
    "services/workspace-configurator/tsconfig.json",
  ]);
});

test("built control API imports resolve outside the workspace with declarations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wasalx-api-imports-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Keep root dependencies from masking undeclared API runtime dependencies.
  const service = resolve("services/control-api");
  await cp(join(service, "package.json"), join(root, "package.json"));
  await cp(join(service, "dist/adapters"), join(root, "dist/adapters"), {
    recursive: true,
  });
  await symlink(
    join(service, "node_modules"),
    join(root, "node_modules"),
    "junction",
  );
  const probe = join(root, "dist/probe.js");
  await writeFile(
    probe,
    `
    export { webChatProvider } from "#web-chat";
    export { stageSmsConnection } from "#sms-staging";
    export { admitEmailArticle, createEmailAdapter } from "#email-adapter";
    export const resolveImport = import.meta.resolve;
  `,
  );
  const api = await import(pathToFileURL(probe));
  assert.equal(typeof api.webChatProvider, "function");
  assert.equal(typeof api.stageSmsConnection, "function");
  assert.equal(typeof api.admitEmailArticle, "function");
  assert.equal(typeof api.createEmailAdapter, "function");
  for (const name of ["#web-chat", "#sms-staging", "#email-adapter"]) {
    await access(new URL(api.resolveImport(name).replace(/\.js$/u, ".d.ts")));
  }
});

test("clean native build mode completes dependency waves before dependents", async () => {
  const root = join(
    tmpdir(),
    `wasalx-build-services-${process.pid}-${Date.now()}`,
  );
  const waveOne = join(root, "wave-one");
  const waveTwo = join(root, "wave-two");
  try {
    await mkdir(join(waveOne, "src"), { recursive: true });
    await mkdir(join(waveTwo, "src"), { recursive: true });
    await writeFile(
      join(waveOne, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: "src",
          outDir: "dist",
          declaration: true,
          incremental: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    await writeFile(
      join(waveOne, "src/index.ts"),
      "export const answer: number = 42;\n",
    );
    await writeFile(
      join(waveTwo, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: "src",
          outDir: "dist",
          incremental: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    await writeFile(
      join(waveTwo, "src/index.ts"),
      `import { answer } from "${join(waveOne, "dist/index.js")}";\nexport const doubled = answer * 2;\n`,
    );

    await runBuildMode("--build", {
      waves: [
        [join(waveOne, "tsconfig.json")],
        [join(waveTwo, "tsconfig.json")],
      ],
      concurrency: 1,
      print: () => {},
    });

    const output = await import(join(waveTwo, "dist/index.js"));
    assert.equal(output.doubled, 84);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
