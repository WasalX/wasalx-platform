import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";

function unescapedDollarPositions(source) {
  const positions = [];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "$") continue;
    if (source[index + 1] === "$") {
      index += 1;
      continue;
    }
    if (source[index + 1] === "{") {
      const lineEnd = source.indexOf("\n", index + 2);
      const end = lineEnd < 0 ? source.length : lineEnd;
      let depth = 1;
      let cursor = index + 2;
      for (; cursor < end; cursor += 1) {
        if (source[cursor] === "$" && source[cursor + 1] === "{") {
          depth += 1;
          cursor += 1;
        } else if (source[cursor] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (depth === 0) {
        index = cursor;
        continue;
      }
      positions.push(index);
      index = end - 1;
      continue;
    }
    if (/[A-Za-z_]/u.test(source[index + 1] ?? "")) {
      index += 1;
      while (/[A-Za-z0-9_]/u.test(source[index + 1] ?? "")) index += 1;
      continue;
    }
    positions.push(index);
  }
  return positions;
}

async function composeFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (
        [
          ".git",
          ".next",
          "dist",
          "node_modules",
          "output",
          "storybook-static",
          "test-results",
        ].includes(entry.name)
      )
        continue;
      files.push(...(await composeFiles(path, name)));
    } else if (
      /^compose.*\.yaml$/u.test(entry.name) ||
      (name.startsWith("scripts/release/") &&
        /\.compose\.yaml$/u.test(entry.name))
    ) {
      files.push(path);
    }
  }
  return files;
}

test("Compose interpolation scanner handles braced nesting and line bounds", async (t) => {
  for (const [name, source, expected] of [
    ["malformed opening", "${A", [0]],
    ["malformed nested default", "${A:-${B}", [0]],
    ["nested default", "${A:-${B}}", []],
    ["unescaped command substitution", "$(printf 'ok')", [0]],
    ["braced expression cannot cross a newline", "${A\n}", [0]],
  ]) {
    await t.test(name, () =>
      assert.deepEqual(unescapedDollarPositions(source), expected),
    );
  }
});

test("all Compose files have no unescaped shell dollar interpolation", async () => {
  const root = new URL("../", import.meta.url);
  const files = (await composeFiles(root.pathname)).sort();
  assert.ok(files.length > 0, "repository contains Compose files to scan");
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const invalid = unescapedDollarPositions(source);
    assert.deepEqual(
      invalid,
      [],
      `unescaped dollar in ${relative(root.pathname, file)} at lines ${invalid.map((position) => source.slice(0, position).split("\n").length).join(", ")}`,
    );
  }
});
