import assert from "node:assert/strict";
import { readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { bracesPatchHash, verifyBracesRuntime } from "../verify-braces-patch.mjs";

const [imageReference, platform, modules = "/app/node_modules"] = process.argv.slice(2);
assert.match(imageReference ?? "", /^ghcr\.io\/wasalx\/wasalx\/[a-z-]+@sha256:[0-9a-f]{64}$/u);
assert.equal(platform, "linux/amd64");
const modulesRoot = resolve(modules);
const candidates = (await readdir(modulesRoot, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.name === "braces" && (entry.isDirectory() || entry.isSymbolicLink())
    && (entry.parentPath === modulesRoot || basename(entry.parentPath) === "node_modules"))
  .map(entry => join(entry.parentPath, entry.name))
  .sort();
assert.ok(candidates.length > 0, "No packaged braces copy found");
const copies = new Map();
for (const candidate of candidates) {
  const root = await realpath(candidate);
  let copy = copies.get(root);
  if (!copy) {
    copy = { ...await verifyBracesRuntime(root), packageJsonPaths: [] };
    copies.set(root, copy);
  }
  copy.packageJsonPaths.push(join(candidate, "package.json"));
}
process.stdout.write(`${JSON.stringify({
  schemaVersion: 1, status: "verified", imageReference, platform,
  patchHash: bracesPatchHash, copies: [...copies.values()],
})}\n`);
