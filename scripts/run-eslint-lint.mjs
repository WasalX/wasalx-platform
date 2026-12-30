import { availableParallelism } from "node:os";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

const lintableExtensions = /\.(?:[cm]?[jt]sx?)$/u;
const ignoredPath =
  /^(?:\.next|dist|out|build|storybook-static|test-results|output|\.zammad-addon)(?:\/|$)/u;
const workerCount = Math.min(4, Math.max(1, availableParallelism()));

const trackedFiles = await new Promise((resolve, reject) => {
  const child = spawn(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.on("error", reject);
  child.on("exit", (code, signal) => {
    if (signal || code !== 0)
      reject(
        new Error(
          `git ls-files failed${signal ? ` (${signal})` : `: ${stderr.trim()}`}`,
        ),
      );
    else
      resolve(
        stdout
          .split(/\r?\n/u)
          .filter(
            (file) => lintableExtensions.test(file) && !ignoredPath.test(file),
          ),
      );
  });
});

const partitions = Array.from(
  { length: Math.min(workerCount, trackedFiles.length || 1) },
  () => [],
);
for (const [index, file] of trackedFiles.entries())
  partitions[index % partitions.length].push(file);
await mkdir("node_modules/.cache/eslint", { recursive: true });

const runWorker = (files, index) =>
  new Promise((resolve, reject) => {
    if (!files.length) return resolve(0);
    const child = spawn(
      process.platform === "win32" ? "eslint.cmd" : "eslint",
      [
        ...files,
        "--cache",
        "--cache-location",
        `node_modules/.cache/eslint/worker-${index}`,
        "--ignore-pattern",
        "dist",
        "--ignore-pattern",
        ".next",
        "--ignore-pattern",
        "storybook-static",
        "--ignore-pattern",
        "test-results",
        "--ignore-pattern",
        "output",
      ],
      { stdio: "inherit" },
    );
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });

const results = await Promise.all(partitions.map(runWorker));
if (results.some((code) => code !== 0)) process.exit(1);
