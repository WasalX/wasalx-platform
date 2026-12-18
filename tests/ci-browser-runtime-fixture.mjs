import "./helpers/operator-input-fixtures.mjs";
process.env.WASALX_RELEASE_EVIDENCE_SCRIPT = "fixture-release-evidence.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawn } from "node:child_process";
import {
  containerName,
  playwrightFixtureImage,
} from "../scripts/release/ci-browser-runtime.mjs";
import "./helpers/quality-workflow-fixture.mjs";
import { fixtureStderr } from "./support/bounded-command.mjs";

const { source: PLAYWRIGHT_IMAGE, mirror: PLAYWRIGHT_MIRROR } =
  playwrightFixtureImage();

export const sha = "a".repeat(40);
export const env = {
  CI: "true",
  GITHUB_ACTIONS: "true",
  GITHUB_SHA: sha,
  GITHUB_JOB: "browser",
  GITHUB_WORKFLOW_REF:
    "WasalX/WasalX/" +
    process.env.WASALX_QUALITY_WORKFLOW_PATH +
    "@refs/pull/90/merge",
  GITHUB_RUN_ID: "35440262112",
  GITHUB_RUN_ATTEMPT: "3",
  GITHUB_WORKSPACE: "/work/WasalX",
  RUNNER_OS: "Linux",
  WASALX_CANDIDATE_TREE: "b".repeat(40),
  GH_TOKEN: "must-not-cross",
};

// Real Bash/Node signals, with an isolated fake daemon: no Docker socket is used.
export async function lifecycle(t, mode, signal, census = "") {
  const root = mkdtempSync(join(tmpdir(), "wasalx-browser-lifecycle-"));
  const statePath = join(root, "state.json");
  const actionsPath = join(root, "actions.jsonl");
  const name = containerName(env);
  const zammad = mode.startsWith("zammad-");
  const starting = mode.endsWith("-start-in-flight");
  const creating =
    mode === "create-pending" || mode.startsWith("zammad-create-");
  const id = "c".repeat(64);
  const foreign = { id: "d".repeat(64), running: true };
  writeFileSync(statePath, JSON.stringify({ own: null, foreign }));
  writeFileSync(actionsPath, "");
  writeFileSync(
    join(root, "docker"),
    `#!${process.execPath}
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const args = process.argv.slice(2);
const mode = process.env.BROWSER_CASE;
const path = process.env.BROWSER_STATE;
const id = ${JSON.stringify(id)};
const name = ${JSON.stringify(name)};
const image = ${JSON.stringify(zammad ? PLAYWRIGHT_MIRROR : PLAYWRIGHT_IMAGE)};
const zammad = ${zammad};
const starting = ${starting};
const creating = ${creating};
const read = () => JSON.parse(readFileSync(path, "utf8"));
const save = state => writeFileSync(path, JSON.stringify(state));
appendFileSync(process.env.BROWSER_ACTIONS, JSON.stringify(args) + "\\n");
if (args[0] === "create") {
  assert(args.includes(image));
  if (zammad) assert(args.includes("--pull=never"));
  else assert(args.includes("--rm") && args.includes("never"));
  if (mode === "create-failure") process.exit(125);
  const state = read();
  state.own = { id, running: false, name: zammad ? args[args.indexOf("--name") + 1] : name };
  save(state);
  if (creating) {
    if (mode === "zammad-create-known") process.stdout.write(id + "\\n");
    process.stderr.write("CREATING\\n");
    watch(dirname(path), () => {});
  } else process.stdout.write(mode === "malformed-id" ? "bad-id\\n" : id + "\\n");
} else if (args[0] === "start") {
  assert.deepEqual(args, ["start", "--attach", id]);
  const state = read();
  state.own.running = !starting;
  save(state);
  if (mode === "auto-removed") { state.own = null; save(state); }
  if (mode === "cli-failure") process.exit(42);
  if (["auto-removed", "exit-zero-running", "stopped-retained", "wrong-name", "wrong-image", "inspect-failure", "remove-failure"].includes(mode)) process.exit(0);
  const watcher = watch(dirname(path), () => { if (!read().own?.running) { watcher.close(); process.exit(0); } });
  if (starting) process.stderr.write("START IN FLIGHT\\n");
  else if (mode === "zammad-startup") process.stderr.write("WAITING FOR ENDPOINT\\n");
  else if (mode === "zammad-connected" || mode.startsWith("zammad-census-")) process.stdout.write("ws://127.0.0.1:12345/fixture\\n");
  else process.stdout.write("RUNNING\\n");
} else if (args[0] === "inspect") {
  assert.equal(args.at(-1), id);
  if (args.includes("{{json .HostConfig.NanoCpus}}")) {
    if (mode === "slow-cpu-inspect") { process.stderr.write("CPU_INSPECTING\\n"); watch(dirname(path), () => {}); }
    else { process.stdout.write(mode === "invalid-cpu-metadata" ? "0\\n" : "6000000000\\n"); process.exit(0); }
  } else {
  if (mode === "inspect-failure") { process.stderr.write("daemon unavailable\\n"); process.exit(1); }
  const state = read();
  if (!state.own) { process.stderr.write("Error: No such object: " + id + "\\n"); process.exit(1); }
  const { running } = state.own;
  if (starting) {
    // The daemon accepts start just after inspect sampled the stopped state.
    state.own.running = true;
    save(state);
  }
  const identity = [id, mode === "wrong-name" ? "/foreign" : "/" + state.own.name, mode === "wrong-image" ? "foreign-image" : image];
  if (args[4].includes(".State.Running")) identity.push(running);
  process.stdout.write(JSON.stringify(identity));
  }
} else if (args[0] === "ps") {
  assert.deepEqual(args, ["ps", "--all", "--quiet", "--filter", "label=io.wasalx.ci-browser-owner=" + name]);
  if (mode === "slow-fixtures") watch(dirname(path), () => {});
  else process.stdout.write("e".repeat(64) + "\\n");
} else if (args[0] === "rm") {
  if (args.at(-1) === id) {
    assert.deepEqual(args, ["rm", "--force", id]);
    const state = read();
    if (starting) assert.equal(state.own.running, true);
    if (mode === "remove-failure") { process.stderr.write("daemon unavailable\\n"); process.exit(1); }
    state.own = null;
    save(state);
  } else assert.deepEqual(args, ["rm", "--force", "e".repeat(64)]);
} else assert.fail("unexpected Docker command");
`,
    { mode: 0o700 },
  );
  const warnings = join(root, "warnings.log");
  const entry = join(root, "entry.mjs");
  writeFileSync(
    entry,
    zammad
      ? `import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { launchPinnedZammadChromium } from ${JSON.stringify(new URL("../scripts/release/zammad-browser-runtime.mjs", import.meta.url).href)};
process.env.WASALX_CI_PLAYWRIGHT_IMAGE = ${JSON.stringify(PLAYWRIGHT_MIRROR)};
const cancelled = Promise.race(["SIGINT", "SIGTERM"].map(signal => once(process, signal).then(() => signal)));
let runtime;
try {
  runtime = await launchPinnedZammadChromium(({ url }) => {
    assert.equal(url, "ws://127.0.0.1:12345/fixture");
    return { close: async () => {} };
  });
  if (process.env.BROWSER_CASE.startsWith("zammad-census-")) {
    ${census}
  } else process.stdout.write("CONNECTED\\n");
} catch (error) {
  if (error.name !== "AbortError") throw error;
}
process.exitCode = await cancelled === "SIGINT" ? 130 : 143;
await runtime?.close();
`
      : `import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { runOwnedContainer } from ${JSON.stringify(new URL("../scripts/release/ci-browser-runtime.mjs", import.meta.url).href)};
const signals = ["SIGINT", "SIGTERM"];
for (const signal of signals) process.on(signal, () => {});
const before = signals.map(signal => process.listenerCount(signal));
if (process.env.BROWSER_CASE.startsWith("inventory-")) {
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...options) => {
    if (!(path instanceof URL) || !path.pathname.endsWith("/compose.full.yaml")
      || !JSON.parse(read(process.env.BROWSER_STATE, "utf8")).own?.running) return read(path, ...options);
    if (process.env.BROWSER_CASE === "inventory-unreadable") throw new Error("Fixture inventory became unreadable");
    return read(path, ...options).replace(
      /mcr\\.microsoft\\.com\\/playwright@sha256:[a-f0-9]{64}/u,
      "mcr.microsoft.com/playwright@sha256:" + "f".repeat(64),
    );
  };
  syncBuiltinESMExports();
}
try { process.exitCode = await runOwnedContainer(${JSON.stringify(["run", "--rm", "--name", name, "--pull", "never", PLAYWRIGHT_IMAGE])}, ${JSON.stringify(name)}, ${JSON.stringify(PLAYWRIGHT_IMAGE)}, 8); }
catch (error) { process.stderr.write(error.message + "\\n"); process.exitCode = 1; }
assert.deepEqual(signals.map(signal => process.listenerCount(signal)), before);
`,
  );
  const child = spawn(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-c",
      'exec "$1" "$2"',
      "wasalx-browser-test",
      process.execPath,
      entry,
    ],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --redirect-warnings=${JSON.stringify(warnings)}`,
        PATH: `${root}${delimiter}${process.env.PATH}`,
        BROWSER_CASE: mode,
        BROWSER_STATE: statePath,
        BROWSER_ACTIONS: actionsPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });
  let stdout = "";
  let stderr = "";
  let ready;
  const started = new Promise((done) => {
    ready = done;
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes(zammad ? "CONNECTED\n" : "RUNNING\n")) ready();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (
      (creating && stderr.includes("CREATING\n")) ||
      (mode === "slow-cpu-inspect" && stderr.includes("CPU_INSPECTING\n")) ||
      (mode === "zammad-startup" &&
        stderr.includes("WAITING FOR ENDPOINT\n")) ||
      (starting && stderr.includes("START IN FLIGHT\n"))
    )
      ready();
  });
  const exited = new Promise((done, reject) => {
    child.once("error", reject);
    child.once("close", (code, endedBy) => done({ code, signal: endedBy }));
  });
  let duration;
  if (signal) {
    await Promise.race([
      started,
      exited.then((result) =>
        assert.fail(
          `lifecycle exited before ready: ${JSON.stringify(result)} ${stderr}`,
        ),
      ),
    ]);
    const start = performance.now();
    assert(child.kill(signal));
    await exited;
    duration = performance.now() - start;
  }
  const result = await exited;
  try {
    assert.equal(
      fixtureStderr(readFileSync(warnings, "utf8")),
      "",
      "unknown Node warning from fake Docker",
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const actions = readFileSync(actionsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    state.foreign,
    foreign,
    "another job's container must remain untouched",
  );
  return { ...result, state, actions, stderr, duration, id };
}

export const native = { skip: process.platform !== "linux", timeout: 15_000 };
