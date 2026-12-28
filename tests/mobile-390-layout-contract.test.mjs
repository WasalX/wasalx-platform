import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const usage = await readFile("app/MetaCostUsage.tsx", "utf8");
const statements = await readFile("app/MetaCostStatements.tsx", "utf8");
const styles = await readFile("app/MetaCostUsage.module.css", "utf8");

test("cost tables keep the 390px stacked-card contract", () => {
  for (const source of [usage, statements]) {
    assert(source.includes("className={`stacked-table "));
    assert(source.includes("${styles."));
  }

  const phone =
    styles.match(/@media\(max-width:760px\)\{([\s\S]*)\}\s*$/u)?.[1] ?? "";
  assert.match(
    phone,
    /\.usageTable td,\.statementTable td,\.adjustmentTable td\{min-width:0/u,
  );
  assert(
    phone.includes(
      ".usageTable tbody tr,.statementTable tbody tr{grid-template-columns:repeat(2,minmax(0,1fr))",
    ),
  );
  assert.doesNotMatch(phone, /min-width:(?:[1-9][0-9]*|[1-9]\.[0-9]+)rem/u);
});
