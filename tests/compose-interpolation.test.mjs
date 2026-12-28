import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
      const close = source.indexOf("}", index + 2);
      if (close >= 0) {
        index = close;
        continue;
      }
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

test("compose.full.yaml has no unescaped shell dollar interpolation", async () => {
  const source = await readFile(
    new URL("../compose.full.yaml", import.meta.url),
    "utf8",
  );
  const invalid = unescapedDollarPositions(source);
  assert.deepEqual(
    invalid,
    [],
    `unescaped dollar at lines ${invalid.map((position) => source.slice(0, position).split("\n").length).join(", ")}`,
  );
});
