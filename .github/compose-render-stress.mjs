import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { spawnSync } = childProcess;
const maxRenders = 200;
const deadline = performance.now() + 11 * 60_000;
let measured = false;

function pressure(resource) {
  const match = readFileSync("/proc/pressure/" + resource, "utf8").match(/^some .* total=(\d+)$/mu);
  return Number(match[1]);
}

childProcess.spawnSync = function (file, args, options) {
  const render = (file === "docker" || file === process.env.WASALX_DEV_COMPOSE_BINARY) &&
    Array.isArray(args) && args.includes("config") && args.at(-2) === "--format" && args.at(-1) === "json";
  if (measured || !render) return spawnSync(...arguments);

  measured = true;
  assert.equal(options.timeout, 10_000);
  let last;
  let firstFailure;
  for (let index = 1; index <= maxRenders && (index === 1 || performance.now() < deadline); index++) {
    const cpu = pressure("cpu");
    const io = pressure("io");
    const started = performance.now();
    last = spawnSync(file, args, options);
    const elapsed_ms = performance.now() - started;
    appendFileSync(process.env.COMPOSE_MEASUREMENT_SAMPLES, JSON.stringify({
      index, pid: last.pid, elapsed_ms, status: last.status,
      timed_out: last.error?.code === "ETIMEDOUT", signal: last.signal,
      cpu_stall_us: pressure("cpu") - cpu, io_stall_us: pressure("io") - io,
    }) + "\n");
    if (last.error || last.status !== 0) firstFailure ??= last;
  }
  return firstFailure ?? last;
};
syncBuiltinESMExports();
