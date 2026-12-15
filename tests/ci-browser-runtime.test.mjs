import { env, lifecycle, native, sha } from "./ci-browser-runtime-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ALLOWED_GATES, playwrightFixtureImage, applicationCpuLimit, ciRuntime, containerName, cpuSnapshot, dockerArguments, rootlessDataRoot, validateInvocation } from "../scripts/release/ci-browser-runtime.mjs";
import { managedEnvironment } from "./helpers/quality-workflow-fixture.mjs";
import { fixtureStderr } from "./support/bounded-command.mjs";

const { source: PLAYWRIGHT_IMAGE } = playwrightFixtureImage();

test("fake Docker keeps Node warnings outside its exact error protocol", t => {
  const root = mkdtempSync(join(tmpdir(), "wasalx-fake-docker-warnings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const warnings = join(root, "warnings.log");
  // Hermetic child: runner proxy settings make Node emit its own startup UNDICI-EHPA warning ahead of the fixture's.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:https?_proxy|no_proxy|all_proxy|node_use_env_proxy)$/iu.test(key)));
  const result = spawnSync(process.execPath, ["--redirect-warnings", warnings, "-e",
    "process.emitWarning('EnvHttpProxyAgent is experimental, expect them to change at any time.', {code:'UNDICI-EHPA'}); process.stderr.write('Error: No such object: owned-id'); process.exitCode=1;"],
  { encoding: "utf8", windowsHide: true, env });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "Error: No such object: owned-id");
  assert.equal(fixtureStderr(readFileSync(warnings, "utf8")), "");
  assert.equal(fixtureStderr("(node:1) [UNKNOWN] Warning: unexpected\n"), "(node:1) [UNKNOWN] Warning: unexpected\n");
});

test("managed runtime is explicit exact owner dispatch and cannot impersonate native qualification", () => {
  assert.equal(ciRuntime({}), "native");
  assert.equal(ciRuntime(managedEnvironment), "managed");
  const ciOnlySha = "b".repeat(40);
  assert.equal(ciRuntime({ ...managedEnvironment, GITHUB_REF: "refs/heads/wasalx/ci-only-r3", GITHUB_WORKFLOW_REF: ("WasalX/WasalX/" + process.env.WASALX_QUALITY_WORKFLOW_PATH + "@refs/heads/wasalx/ci-only-r3"), GITHUB_SHA: ciOnlySha, WASALX_CI_RUNTIME_SHA: ciOnlySha, WASALX_CI_EVIDENCE_MODE: "non-qualifying-ci-only" }), "managed");
  assert.equal(ciRuntime({ ...managedEnvironment, WASALX_CI_SCOPE: "repository-only", WASALX_CI_WORKFLOW_RUNTIME: "managed" }), "managed");
  for (const change of [{ WASALX_CI_SCOPE: "unknown" }, { WASALX_CI_RUNTIME: "native", WASALX_CI_SCOPE: "repository-only" },
    { WASALX_CI_SCOPE: "repository-only", GITHUB_JOB: "browser" }]) {
    assert.throws(() => ciRuntime({ ...managedEnvironment, ...change }));
  }
  for (const change of [{ WASALX_CI_RUNTIME: "unknown" }, { WASALX_CI_RUNTIME: "" },
    { WASALX_CI_WORKFLOW_RUNTIME: "managed" }, { WASALX_CI_WORKFLOW_RUNTIME: undefined },
    { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_EVENT_NAME: "merge_group" }, { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REPOSITORY: "foreign/repo" }, { GITHUB_REF: "refs/heads/dev" }, { GITHUB_REF_PROTECTED: "true" },
    { GITHUB_WORKFLOW_REF: ("WasalX/WasalX/" + process.env.WASALX_QUALITY_WORKFLOW_PATH + "@refs/heads/main") },
    { WASALX_CI_RUNTIME_SHA: "b".repeat(40) }, { WASALX_CI_CPU_TRIAL_LIVE: "true" },
    { WASALX_CI_APPLICATION_CPUS: "4" }, { RUNNER_ENVIRONMENT: "github-hosted" },
    { GITHUB_JOB: "zammad-compatibility" }, { GITHUB_JOB: "local-release-ready" }, { GITHUB_JOB: "publish-images" }]) {
    assert.throws(() => ciRuntime({ ...managedEnvironment, ...change }));
  }
});


const command = gate => ["node", "fixture-release-evidence.mjs", "run", "--gate", gate, "--candidate-sha", sha];

test("CI browser runtime admits only exact local gates in a rootless offline container", () => {
  const dockerRoot = resolve("rootless-docker");
  assert.equal(rootlessDataRoot({ SecurityOptions: ["name=rootless"], DockerRootDir: dockerRoot }), dockerRoot);
  assert.throws(() => rootlessDataRoot({ SecurityOptions: ["name=seccomp"], DockerRootDir: "/var/lib/docker" }), /dedicated rootless/u);
  assert.deepEqual([...ALLOWED_GATES], ["visual", "browser,browser-en", "multitenant"]);
  for (const gate of ALLOWED_GATES) assert.deepEqual(validateInvocation(command(gate)), { gate, candidateSha: sha });
  for (const invalid of ["design-system", "browser", "docker-smoke"]) {
    assert.throws(() => validateInvocation(command(invalid)), /Unsupported isolated browser gate/u);
  }
  assert.throws(() => validateInvocation(command("browser")), /Unsupported isolated browser gate: browser/u,
    "manual unsharded browser invocation must fail clearly");
  assert.throws(() => validateInvocation([...command("visual"), "extra"]), /one exact/u);
  assert.throws(() => validateInvocation(command("visual").with(6, "A".repeat(40))), /lowercase Git SHA/u);

  const name = containerName(env);
  const args = dockerArguments({
    argv: command("browser,browser-en"), env, workspace: "/work/WasalX",
    nodeRoot: "/runner/node/22.23.4/x64", pnpmRoot: "/runner/setup-pnpm", name, daemonNcpu: 8,
  });
  assert.match(PLAYWRIGHT_IMAGE, /^mcr\.microsoft\.com\/playwright@sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(args.slice(0, 8), ["run", "--rm", "--init", "--name", name, "--pull", "never", "--network"]);
  assert(args.includes("none"));
  assert(args.includes("ALL"));
  assert(args.includes("no-new-privileges"));
  assert.equal(args[args.indexOf("--cpus") + 1], "6");
  for (const value of ["8g", "1024", "1g"]) assert(args.includes(value));
  assert(args.includes("type=bind,src=/work/WasalX,dst=/work/WasalX"));
  assert(args.includes("type=bind,src=/runner/node/22.23.4/x64,dst=/runner/node/22.23.4/x64,readonly"));
  assert(args.includes("type=bind,src=/runner/setup-pnpm,dst=/runner/setup-pnpm,readonly"));
  assert(args.includes(PLAYWRIGHT_IMAGE));
  assert(args.includes("GIT_CONFIG_KEY_0=safe.directory"));
  assert(args.includes("WASALX_CI_BROWSER_INSIDE=1"));
  assert(!args.some(value => value.includes("docker.sock") || value.includes("GH_TOKEN") || value.includes("must-not-cross")));
  assert(!args.includes("host"));
  assert.deepEqual(args.slice(-7), command("browser,browser-en"));
});

test("application CPU sizing preserves visual and preflight limits", () => {
  for (const [gate, cpus] of [["browser,browser-en", "6"], ["visual", "4"], [null, "4"]]) {
    const args = dockerArguments({
      argv: gate ? command(gate) : [], env, workspace: "/work/WasalX",
      nodeRoot: "/runner/node/22.23.4/x64", pnpmRoot: "/runner/setup-pnpm", name: containerName(env), daemonNcpu: 8,
    });
    assert.equal(args[args.indexOf("--cpus") + 1], cpus);
    for (const [option, value] of [["--memory", "8g"], ["--pids-limit", "1024"], ["--shm-size", "1g"], ["--network", "none"]]) {
      assert.equal(args[args.indexOf(option) + 1], value);
    }
  }
});

test("application CPU sizing falls back to the Docker CPU count", () => {
  const input = { argv: command("browser,browser-en"), env, workspace: "/work/WasalX", nodeRoot: "/runner/node", pnpmRoot: "/runner/pnpm", name: containerName(env) };
  for (const [daemonNcpu, expected] of [[4, "4"], [5, "5"], [6, "6"], [40, "6"]]) {
    const args = dockerArguments({ ...input, daemonNcpu });
    assert.equal(args[args.indexOf("--cpus") + 1], expected);
  }
  for (const daemonNcpu of [undefined, 0, -1, 4.5, "4"]) assert.throws(() => dockerArguments({ ...input, daemonNcpu }), /Docker NCPU/u);
});

test("manual CPU comparisons bind one SHA, reject live qualification and protect the SSD window", () => {
  const trial = { ...env, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/ci-audit/browser-cpu",
    WASALX_CI_APPLICATION_CPUS: "4", WASALX_CI_CPU_TRIAL_SHA: sha, WASALX_CI_CPU_TRIAL_LIVE: "false" };
  const now = new Date("2026-10-25T10:00:00Z");
  assert.equal(applicationCpuLimit({}, now), 6);
  assert.equal(applicationCpuLimit({ WASALX_CI_APPLICATION_CPUS: "" }, now), 6);
  for (const cpus of ["4", "5", "6"]) assert.equal(applicationCpuLimit({ ...trial, WASALX_CI_APPLICATION_CPUS: cpus }, now), Number(cpus));
  for (const changed of [
    { WASALX_CI_APPLICATION_CPUS: "8" }, { WASALX_CI_APPLICATION_CPUS: "4.0" },
    { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_EVENT_NAME: "push" },
    { WASALX_CI_CPU_TRIAL_SHA: "b".repeat(40) }, { GITHUB_SHA: "invalid" },
    { WASALX_CI_CPU_TRIAL_LIVE: "true" }, { WASALX_CI_CPU_TRIAL_LIVE: undefined },
    { GITHUB_REF: "refs/heads/main" }, { GITHUB_REF: "refs/tags/v1" },
  ]) assert.throws(() => applicationCpuLimit({ ...trial, ...changed }, now));
  for (const time of ["11:59:59", "16:00:00"]) assert.equal(applicationCpuLimit(trial, new Date(`2026-10-25T${time}Z`)), 4);
  for (const time of ["12:00:00", "15:59:59"]) assert.throws(() => applicationCpuLimit(trial, new Date(`2026-10-25T${time}Z`)), /SSD window/u);
  assert.throws(() => applicationCpuLimit(trial, new Date("invalid")), /SSD window/u);

  const input = { argv: command("browser,browser-en"), env: trial, workspace: "/work/WasalX", nodeRoot: "/runner/node", pnpmRoot: "/runner/pnpm", name: containerName(env), daemonNcpu: 8, now };
  for (const cpus of ["4", "5", "6"]) {
    const args = dockerArguments({ ...input, env: { ...trial, WASALX_CI_APPLICATION_CPUS: cpus } });
    assert.equal(args[args.indexOf("--cpus") + 1], cpus);
    assert.equal(args[args.indexOf("--memory") + 1], "8g");
    assert.equal(args[args.indexOf("--network") + 1], "none");
    assert(!args.some(value => value.startsWith("WASALX_CI_CPU_TRIAL") || value.startsWith("WASALX_CI_APPLICATION_CPUS=")));
  }
  assert.throws(() => dockerArguments({ ...input, env: { ...trial, WASALX_CI_APPLICATION_CPUS: "6" }, daemonNcpu: 4 }), /requested Docker CPU/u);
  const visual = dockerArguments({ ...input, argv: command("visual") });
  assert.equal(visual[visual.indexOf("--cpus") + 1], "4");
});

test("CPU evidence records numeric counters and marks absent or invalid readings unknown", t => {
  const root = mkdtempSync(join(tmpdir(), "wasalx-cpu-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const unknown = { cpuMax: null, usageUsec: null, periods: null, throttledPeriods: null, throttledUsec: null };
  assert.deepEqual(cpuSnapshot(root), unknown);
  writeFileSync(join(root, "cpu.max"), "600000 100000\n");
  writeFileSync(join(root, "cpu.stat"), "usage_usec 2000000\nnr_periods 30\nnr_throttled 2\nthrottled_usec 12345\nunknown_sensitive_value do-not-log\n");
  assert.deepEqual(cpuSnapshot(root), { cpuMax: "600000 100000", usageUsec: 2000000, periods: 30, throttledPeriods: 2, throttledUsec: 12345 });
  writeFileSync(join(root, "cpu.max"), "do-not-log");
  writeFileSync(join(root, "cpu.stat"), "usage_usec -1\nnr_periods NaN\nnr_throttled do-not-log\nthrottled_usec 9999999999999999999999");
  assert.deepEqual(cpuSnapshot(root), unknown);
});

test("CI browser preparation cannot cold-pull the image", () => {
  const source = readFileSync(new URL("../scripts/release/ci-browser-runtime.mjs", import.meta.url), "utf8");
  const prepare = source.split("function prepare(env) {")[1]?.split("\n}")[0];
  assert(prepare, "browser preparation must exist");
  assert(!prepare.includes('"pull"'), "browser preparation must not pull an image");
  assert(prepare.indexOf("statfsSync(dockerRootDir)") < prepare.indexOf("inspectImage("), "free space must be checked before image admission");
});


test("database browsers share only their owned offline namespace and CI socket", async () => {
  const { fixtureNetwork, fixtureNetworkArgs } = await import("./support/ci-fixture-network.mjs");
  assert.equal(fixtureNetwork({}), null);
  assert.deepEqual(fixtureNetworkArgs(5432, 42001, {}), ["-p", "127.0.0.1:42001:5432"]);
  const scoped = { ...env, WASALX_CI_BROWSER_INSIDE: "1", WASALX_CI_FIXTURE_NETWORK: containerName(env) };
  assert.deepEqual(fixtureNetworkArgs(5432, 42001, scoped), ["--network", `container:${containerName(env)}`, "--pull", "never", "--label", `io.wasalx.ci-browser-owner=${containerName(env)}`]);
  assert.throws(() => fixtureNetwork({ ...scoped, GITHUB_ACTIONS: "false" }));
  assert.throws(() => fixtureNetwork({ ...scoped, WASALX_CI_BROWSER_INSIDE: "0" }));
  assert.throws(() => fixtureNetwork({ ...scoped, WASALX_CI_FIXTURE_NETWORK: "production" }));
  assert.throws(() => fixtureNetwork({ ...scoped, GITHUB_RUN_ID: "12" }));
  // getuid is absent on Windows; argument validation is exercised on Linux CI.
  if (process.platform === "win32") return;
  const socket = `/run/user/${process.getuid()}/docker.sock`;
  const input = { argv: command("multitenant"), env, workspace: "/work/WasalX", nodeRoot: "/runner/node", pnpmRoot: "/runner/pnpm", name: containerName(env), dockerSocket: socket, dockerCli: "/usr/bin/docker", daemonNcpu: 8 };
  const args = dockerArguments(input);
  assert.equal(args[args.indexOf("--cpus") + 1], "4");
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert(args.includes(`DOCKER_HOST=unix://${socket}`));
  assert(args.includes(`WASALX_CI_FIXTURE_NETWORK=${containerName(env)}`));
  assert(!args.some(value => value.includes("GH_TOKEN") || value.includes("must-not-cross")));
  assert.throws(() => dockerArguments({ ...input, dockerSocket: "/var/run/docker.sock" }));
  assert.throws(() => dockerArguments({ ...input, dockerCli: "/tmp/docker" }));
});

test("attached CLI failure settles the daemon container and preserves its exit status", native, async t => {
  const result = await lifecycle(t, "cli-failure");
  assert.equal(result.code, 42, result.stderr);
  assert.equal(result.state.own, null);
  assert(result.actions.some(args => args[0] === "rm" && args.at(-1) === result.id));
});

test("successful and auto-removed containers both finish exact-owned cleanup", native, async t => {
  for (const mode of ["exit-zero-running", "stopped-retained", "auto-removed"]) {
    const result = await lifecycle(t, mode);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.state.own, null);
    const removals = result.actions.filter(args => args[0] === "rm" && args.at(-1) === result.id);
    assert.equal(removals.length, mode === "auto-removed" ? 0 : 1);
  }
});

test("invalid ownership and unknown daemon state fail closed without name-based cleanup", native, async t => {
  for (const mode of ["wrong-name", "wrong-image", "inspect-failure", "malformed-id", "create-failure"]) {
    const result = await lifecycle(t, mode);
    assert.equal(result.code, 1, mode);
    assert(!result.actions.some(args => ["stop", "rm", "ps"].includes(args[0])), mode);
  }
});

test("invalid created CPU metadata settles ownership before any payload starts", native, async t => {
  const result = await lifecycle(t, "invalid-cpu-metadata");
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.state.own, null);
  assert(!result.actions.some(args => args[0] === "start"));
  assert.match(result.stderr, /Docker CPU limit is unavailable/u);
});

test("cleanup failure cannot turn a successful attached CLI into success", native, async t => {
  const result = await lifecycle(t, "remove-failure");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /settlement is unverified/u);
  assert.equal(result.state.own.running, true);
});
