import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const readinessTimeoutMs = 30_000;
const readinessByInvocation = new Map();

export function formatComposeFailure(result, elapsed) {
  const outcome =
    result.status === null
      ? (result.error?.code ?? result.signal ?? "unknown")
      : `exit=${result.status}`;
  const stderr = result.stderr ?? "";
  // Only recognized Docker wording can be included in public logs.
  const reasons = stderr
    .toLowerCase()
    .match(
      /unable to resolve docker endpoint|context not found|failed to fetch metadata|is not a docker command|cannot connect to the docker daemon|connection refused|permission denied|context deadline exceeded|no such file or directory|no configuration file provided|invalid interpolation format/gu,
    );
  const recognized = reasons ? ` (${[...new Set(reasons)].join("; ")})` : "";
  const stderrSummary = stderr
    ? `${Buffer.byteLength(stderr)} bytes, sha256=${createHash("sha256").update(stderr).digest("hex")}${recognized}`
    : "empty";
  return `(${outcome}, ${elapsed} ms), stderr ${stderrSummary}`;
}

export function waitForComposeBinary(invocation, { cwd, env }) {
  const key = JSON.stringify(invocation);
  if (!readinessByInvocation.has(key)) {
    const [binary, ...prefix] = invocation;
    const started = performance.now();
    const result = spawnSync(binary, [...prefix, "version"], {
      cwd,
      env,
      encoding: "utf8",
      timeout: readinessTimeoutMs,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    const elapsed = Math.round(performance.now() - started);
    const failure =
      result.error || result.status !== 0
        ? new Error(
            `Docker Compose binary-readiness wait failed ${formatComposeFailure(result, elapsed)}`,
          )
        : null;
    readinessByInvocation.set(key, failure);
  }
  const failure = readinessByInvocation.get(key);
  if (failure) throw failure;
}
