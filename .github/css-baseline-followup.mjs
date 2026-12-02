import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import prettier from "prettier";
import stylelint from "stylelint";

const require = createRequire(import.meta.url);
const tooling = createRequire(require.resolve("stylelint"));
const { parse } = tooling("postcss");
const select = tooling("postcss-selector-parser");
const { tokenize, TokenType } = tooling("@csstools/css-tokenizer");
const [prior, out] = process.argv.slice(2);
const read = (path) => readFileSync(path, "utf8");
const digest = (text) => createHash("sha256").update(text).digest("hex");
const receipt = JSON.parse(read(join(prior, "files.json")));
const format = async (file, css) => prettier.format(css, {
  ...await prettier.resolveConfig(file),
  filepath: file,
});

const literalParts = (text) => text?.match(
  /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[^\s]/gu,
);
const lexical = (text) => tokenize({ css: text }).filter(([type]) =>
  type !== TokenType.Whitespace && type !== TokenType.EOF,
);
const tokens = (text) => lexical(text).map(([type, raw, , , data]) => [type, data ?? raw]);
const selectorNodes = (tree) => tree.nodes.map((node) => [
  node.type, node.type === "combinator" ? node.value.trim() : node.value,
  node.attribute, node.operator, node.insensitive, node.namespace,
  node.nodes && selectorNodes(node),
]);
const selector = (text) => selectorNodes(select().astSync(text));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const simpleLeadingZero = /^([+-]?)\.(\d+)([A-Za-z%]*)$/;
const leadingZeroOnly = (first, second) => {
  const a = lexical(first), b = lexical(second);
  return a.length === b.length && a.every(([type, raw], i) =>
    type === b[i][0] && (raw === b[i][1] ||
      ([TokenType.Number, TokenType.Dimension, TokenType.Percentage].includes(type) &&
        simpleLeadingZero.test(raw) && raw.replace(simpleLeadingZero,
          (_, sign, digits, unit) => sign + "0." + digits + unit) === b[i][1])),
  );
};

function compare(before, after, path = [], differences = []) {
  if (before.nodes?.length !== after.nodes?.length) {
    differences.push({ path, kind: "node-count", before: before.nodes?.length, after: after.nodes?.length });
    return differences;
  }
  for (const key of ["type", "prop", "name", "important", "text"]) {
    if (before[key] !== after[key]) differences.push({ path, key, kind: "node-field", before: before[key], after: after[key] });
  }
  for (const key of ["selector", "params", "value"]) {
    const a = before[key], b = after[key];
    if (equal(literalParts(a), literalParts(b))) continue;
    let kind = "unresolved-token-change";
    if (a !== undefined && b !== undefined) {
      if (key === "selector" && equal(selector(a), selector(b))) kind = "same-selector-parser-structure";
      else if (leadingZeroOnly(a, b) && equal(tokens(a), tokens(b))) kind = "same-numeric-token-leading-zero";
      else if (equal(tokens(a), tokens(b))) kind = "same-token-data-different-spelling";
    }
    differences.push({ path, key, kind, before: a, after: b });
  }
  before.nodes?.forEach((node, index) => compare(node, after.nodes[index], [...path, index], differences));
  return differences;
}

const rejected = receipt.filter((entry) => !entry.equivalent);
assert.equal(rejected.length, 11);
const report = [];
for (const { file, before, after } of rejected) {
  const source = read(file);
  assert.equal(digest(source), before, file);
  const generated = await format(file, source);
  assert.equal(digest(generated), after, file);
  const differences = compare(parse(source), parse(generated));
  assert(differences.length, file);
  const summary = Object.groupBy(differences, (difference) => difference.kind);
  console.log(file, JSON.stringify(Object.fromEntries(Object.entries(summary).map(([kind, rows]) => [kind, rows.length]))));
  report.push({ file, before, after, differences });
}
writeFileSync(join(out, "diagnosis.json"), JSON.stringify(report, null, 2) + "\n");

const slice = ".storybook/storybook.css";
const retained = receipt.find((entry) => entry.file === slice && entry.equivalent);
const source = read(slice);
assert.equal(digest(source), retained.before);
const expanded = await format(slice, source);
assert.equal(digest(expanded), retained.after);
const pair = "padding: var(--wx-space-4);\n  }\n  .wx-state-showcase {";
assert.equal(expanded.split(pair).length, 2);
const candidate = expanded.replace(pair, pair.replace("\n  .wx-", "\n\n  .wx-"));
assert.equal(await format(slice, candidate), candidate);
assert.deepEqual(compare(parse(source), parse(candidate)), []);
const diagnostics = async (code) => (await stylelint.lint({ code, codeFilename: slice })).results[0].warnings
  .map(({ rule, severity, text }) => ({ rule, severity, text }));
const baselineWarnings = await diagnostics(source);
assert.equal(baselineWarnings.length, 3);
assert.deepEqual(await diagnostics(candidate), baselineWarnings);
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
try {
  writeFileSync(slice, candidate);
  writeFileSync(join(out, "storybook.patch"), git("diff", "--binary", "--", slice));
} finally {
  writeFileSync(slice, source);
}
const evidence = { file: slice, before: digest(source), after: digest(candidate), diagnostics: baselineWarnings };
writeFileSync(join(out, "storybook.json"), JSON.stringify(evidence, null, 2) + "\n");
console.log(JSON.stringify(evidence));
