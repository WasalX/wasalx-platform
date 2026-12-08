import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const budgetsUrl = new URL("../../.github/test-budgets.json", import.meta.url);
const { tests } = JSON.parse(readFileSync(budgetsUrl, "utf8"));

// Options for a test listed in .github/test-budgets.json: a row with
// timeoutSeconds sets that test's timeout; other tests keep the runner's.
export function budget(fileUrl, name) {
  const file = relative(root, fileURLToPath(fileUrl)).replaceAll(sep, "/");
  const hit = tests.find((t) => t.file === file && t.name === name);
  return hit?.timeoutSeconds ? { timeout: hit.timeoutSeconds * 1000 } : {};
}
