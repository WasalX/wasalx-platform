import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";

export function requireFixtureInput(name) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing E2E prerequisite: ${name}.`);
  return value;
}

export async function requireFixtureFile(name) {
  const path = requireFixtureInput(name);
  try {
    if ((await stat(path)).isFile()) {
      await access(path, constants.R_OK);
      return path;
    }
  } catch {
    // Report the environment variable without exposing the fixture path.
  }
  throw new Error(`Invalid E2E prerequisite: ${name} must be a readable file.`);
}

export async function requireSignedOperatorFixture({
  tenantId = false,
  tenantName = false,
  worker = false,
} = {}) {
  requireFixtureInput("WASALX_E2E_PLATFORM_URL");
  if (process.env.WASALX_E2E_REUSE_SERVER !== "1") {
    throw new Error("Signed operator E2E requires WASALX_E2E_REUSE_SERVER=1.");
  }
  await requireFixtureFile("WASALX_E2E_PLATFORM_STORAGE_STATE");
  if (tenantName) requireFixtureInput("WASALX_E2E_PLATFORM_TENANT_NAME");
  if (tenantId) {
    const id = requireFixtureInput("WASALX_E2E_PLATFORM_TENANT_ID");
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id)) {
      throw new Error(
        "Invalid E2E prerequisite: WASALX_E2E_PLATFORM_TENANT_ID must be a seeded tenant ID.",
      );
    }
  }
  if (worker) requireFixtureInput("WASALX_E2E_PLATFORM_WORKER_KEY");
}
