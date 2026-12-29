import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const childPath = fileURLToPath(
  new URL("./isolated-postgres-scenario-child.mjs", import.meta.url),
);

export async function runIsolatedPostgresScenario(
  moduleUrl,
  exportName,
  options,
  args = [],
) {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [childPath],
    {
      env: {
        ...process.env,
        WASALX_ISOLATED_SCENARIO: JSON.stringify({
          modulePath: moduleUrl,
          exportName,
          options,
          args,
        }),
      },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  process.stderr.write(stderr);
  const lines = stdout.trim().split("\n");
  return JSON.parse(lines.at(-1));
}
