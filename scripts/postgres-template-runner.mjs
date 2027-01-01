import os from "node:os";
import { migrationKind } from "./release/migration-format.mjs";

const DEFAULT_WORKERS = 4;

export function postgresMigrationFiles(names) {
  const files = [...names];
  const seen = new Set();
  for (const name of files) {
    const kind = migrationKind(name);
    if (!kind) throw new Error(`invalid migration filename: ${name}`);
    // The timestamp orders migrations. The slug distinguishes parallel merges.
    const id = kind === "legacy" ? name.slice(0, 4) : name;
    if (seen.has(id)) throw new Error(`duplicate migration ID: ${id}`);
    seen.add(id);
  }
  return files.sort();
}

export function postgresWorkerCount(
  value = process.env.WASALX_PG_WORKERS,
  cpuCount = os.cpus().length,
) {
  const available = Math.max(
    1,
    Number.isFinite(cpuCount) ? Math.trunc(cpuCount) : 1,
  );
  if (value === undefined || value === "")
    return Math.min(DEFAULT_WORKERS, available);
  const workers = Number(value);
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("WASALX_PG_WORKERS must be a positive integer");
  }
  return workers;
}

export function quotePostgresIdentifier(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 63 ||
    value.includes("\0")
  ) {
    throw new Error("Invalid PostgreSQL identifier");
  }
  return `"${value.replaceAll('"', '""')}"`;
}

export function databaseUrlFor(url, database) {
  const result = new URL(url);
  result.pathname = `/${encodeURIComponent(database)}`;
  return result.toString();
}

export async function runBoundedScenarioPool(scenarios, workerCount, run) {
  if (!Array.isArray(scenarios))
    throw new TypeError("scenarios must be an array");
  if (!Number.isInteger(workerCount) || workerCount < 1)
    throw new TypeError("workerCount must be a positive integer");
  const results = new Array(scenarios.length);
  let next = 0;
  let active = 0;
  let firstError;
  await new Promise((resolve, reject) => {
    const pump = () => {
      if (next === scenarios.length && active === 0) {
        if (firstError) reject(firstError);
        else resolve();
        return;
      }
      while (active < workerCount && next < scenarios.length) {
        const index = next++;
        active++;
        Promise.resolve()
          .then(() => run(scenarios[index], index))
          .then(
            (result) => {
              results[index] = result;
            },
            (error) => {
              firstError ??= error;
            },
          )
          .finally(() => {
            active--;
            pump();
          });
      }
    };
    pump();
  });
  return results;
}
