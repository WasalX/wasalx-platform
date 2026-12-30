import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolveCompiler } from "./typescript-compiler.mjs";

export const projects = [
  "packages/observability/tsconfig.json",
  "packages/core/tsconfig.package.json",
  "packages/core/tsconfig.domain.json",
  "services/control-api/tsconfig.json",
  "services/connector-worker/tsconfig.json",
  "services/tenant-provisioner/tsconfig.json",
  "services/invitation-mailer/tsconfig.json",
  "services/identity-policy-activator/tsconfig.json",
  "services/workspace-provider/tsconfig.json",
  "services/workspace-configurator/tsconfig.json",
];

// The first wave contains only workspace packages. Every service in the second
// wave consumes observability and/or core outputs, so it must start after those
// package declarations and outputs are available.
export const projectWaves = [
  [projects[0], projects[1], projects[2]],
  [
    projects[3],
    projects[4],
    projects[5],
    projects[6],
    projects[7],
    projects[8],
    projects[9],
  ],
];

export const compiler = resolveCompiler();
export const tsc = compiler.cli;
const defaultConcurrency = 5;

export function parseConcurrency(
  value = process.env.WASALX_SERVICE_BUILD_CONCURRENCY,
) {
  if (value === undefined || value === "") return defaultConcurrency;
  if (!/^\d+$/.test(value)) {
    throw new Error(
      "WASALX_SERVICE_BUILD_CONCURRENCY must be an integer from 1 to 10",
    );
  }
  const concurrency = Number(value);
  if (concurrency < 1 || concurrency > 10) {
    throw new Error(
      "WASALX_SERVICE_BUILD_CONCURRENCY must be an integer from 1 to 10",
    );
  }
  return concurrency;
}

export function runProject(
  project,
  flags = [],
  { spawnProcess = spawn, build = false } = {},
) {
  const command = build
    ? [tsc, "--build", "--stopBuildOnErrors", ...flags, project]
    : [tsc, "--project", project, ...flags];
  const child = spawnProcess(process.execPath, command, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const promise = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status, signal) =>
      resolve({ project, status: status ?? 1, signal, stdout, stderr }),
    );
  });
  return { promise, cancel: () => child.kill("SIGTERM") };
}

function printResult(result, print) {
  const output = [result.stdout, result.stderr].filter(Boolean).join("");
  if (output) print(`[${result.project}]\n${output.trimEnd()}\n`);
}

export async function runProjectWave(
  wave,
  {
    concurrency = parseConcurrency(),
    flags = [],
    run = (project, runFlags) => runProject(project, runFlags),
    print = (text) => process.stdout.write(text),
  } = {},
) {
  const limit = Math.min(concurrency, wave.length);
  const results = [];
  let failure;

  // Complete each bounded batch before starting the next one. This preserves
  // serial fail-fast semantics while allowing independent projects to overlap.
  for (let index = 0; index < wave.length && !failure; index += limit) {
    const batch = wave
      .slice(index, index + limit)
      .map((project) => ({ project, task: run(project, flags) }));
    const batchResults = [];
    await Promise.all(
      batch.map(async ({ project, task }) => {
        try {
          const result = await task.promise;
          batchResults.push(result);
          if (result.status !== 0 && !failure) {
            failure = result;
            for (const active of batch)
              if (active.project !== project) active.task.cancel?.();
          }
        } catch (error) {
          if (!failure) failure = error;
          for (const active of batch)
            if (active.project !== project) active.task.cancel?.();
          throw error;
        }
      }),
    );
    results.push(...batchResults);
  }

  for (const result of results.sort(
    (a, b) => wave.indexOf(a.project) - wave.indexOf(b.project),
  )) {
    printResult(result, print);
  }
  if (failure) {
    throw Object.assign(
      new Error(`TypeScript project failed: ${failure.project}`),
      {
        project: failure.project,
        status: failure.status,
      },
    );
  }
  return results;
}

export async function buildServices({
  waves = projectWaves,
  flags = [],
  concurrency = parseConcurrency(),
  run,
  print,
} = {}) {
  for (const wave of waves) {
    await runProjectWave(wave, { concurrency, flags, run, print });
  }
}

export async function runBuildMode(
  mode,
  { waves = projectWaves, concurrency = parseConcurrency(), run, print } = {},
) {
  if (mode === "--build") {
    await buildServices({
      waves,
      concurrency,
      flags: ["--incremental"],
      run:
        run ??
        ((project, projectFlags) =>
          runProject(project, projectFlags, { build: true })),
      print,
    });
    return;
  }
  if (mode === "--force") {
    await buildServices({
      waves,
      concurrency,
      run:
        run ??
        ((project) =>
          runProject(project, ["--incremental", "--force"], { build: true })),
      print,
    });
    return;
  }
  throw new Error(`Unsupported service build mode: ${mode}`);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const mode = process.argv[2] ?? process.env.WASALX_SERVICE_BUILD_MODE;
    if (mode === "--force" || mode === "--build") {
      await runBuildMode(mode);
    } else {
      await buildServices({
        flags: mode === "--incremental" ? ["--incremental"] : [],
      });
    }
  } catch (error) {
    if (typeof error.status === "number") process.exitCode = error.status;
    else throw error;
  }
}
