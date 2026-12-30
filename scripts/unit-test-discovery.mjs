import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

const unitTestPattern = /^tests\/.*\.test\.(?:mjs|cjs|js|ts|mts|cts|tsx)$/u;

// These files have dedicated runners and must stay out of the unit lane.
// Keep this small set as the only unit exclusion source. New unit tests are
// discovered from the tests tree automatically.
export const nonUnitTestFiles = new Set([
  "tests/installer-dev-recreatability.test.mjs",
  "tests/installer-nightly-grafana.test.mjs",
  "tests/installer-preimage.test.mjs",
  "tests/multitenant-e2e.test.mjs",
  "tests/platform-invitation-e2e.test.mjs",
  "tests/portal-security-headers.test.mjs",
  "tests/postgres-load-recovery.test.mjs",
  "tests/pull-verify.test.mjs",
  "tests/rendered-html.test.mjs",
  "tests/storybook-static-contract.test.mjs",
  "tests/zammad-image-browser-compat.test.mjs",
  "tests/zammad-sidebar-component-harness.test.mjs",
]);

function normalize(file) {
  return file.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function filesystemTests(cwd) {
  const root = join(cwd, "tests");
  const files = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(normalize(relative(cwd, path)));
    }
  };
  walk(root);
  return files;
}

function trackedTests(cwd) {
  try {
    return execFileSync("git", ["ls-files", "-z", "--", "tests"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter(Boolean)
      .map(normalize);
  } catch {
    return filesystemTests(cwd);
  }
}

export function isUnitTestFile(file) {
  const normalized = normalize(file);
  return (
    unitTestPattern.test(normalized) &&
    !normalized.startsWith("tests/zammad-sidebar-component/") &&
    !nonUnitTestFiles.has(normalized)
  );
}

export function discoverUnitTests(cwd = process.cwd(), tracked) {
  const candidates = tracked
    ? [...tracked]
    : [...new Set([...trackedTests(cwd), ...filesystemTests(cwd)])];
  return [...new Set(candidates.filter(isUnitTestFile))].sort((a, b) =>
    a.localeCompare(b, "en"),
  );
}
