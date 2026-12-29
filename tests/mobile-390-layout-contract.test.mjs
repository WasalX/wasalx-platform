import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const usage = await readFile("app/MetaCostUsage.tsx", "utf8");
const statements = await readFile("app/MetaCostStatements.tsx", "utf8");
const styles = await readFile("app/MetaCostUsage.module.css", "utf8");
const deliveriesStyles = await readFile("app/Deliveries.module.css", "utf8");
const casesStyles = await readFile("app/CaseLifecycle.module.css", "utf8");
const reportsStyles = await readFile("app/Reports.module.css", "utf8");
const inboxStyles = await readFile("app/Inbox.module.css", "utf8");
const shellStyles = await readFile("app/Shell.module.css", "utf8");
const automationStyles = await readFile(
  "app/AutomationLibrary.module.css",
  "utf8",
);
const automation = await readFile("app/AutomationLibrary.tsx", "utf8");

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

test("shell action rows stay inside a 390px RTL or LTR viewport", () => {
  assert.match(
    shellStyles,
    /\.actions \{[\s\S]*?min-inline-size: 0;[\s\S]*?max-inline-size: 100%;/u,
  );
  assert.match(
    shellStyles,
    /\.shell\[data-settings="section"\] \.actions \{[\s\S]*?flex: 1 1 auto;[\s\S]*?min-inline-size: 0;[\s\S]*?flex-wrap: wrap;/u,
  );
  assert.match(
    automationStyles,
    /\.bar > :last-child \{[\s\S]*?min-inline-size: 0;[\s\S]*?max-inline-size: 100%;/u,
  );
  assert.match(
    automation,
    /<Segmented<Filter>\s+className=\{styles\.filters\}/u,
  );
  assert.match(
    automationStyles,
    /\.filters \{[\s\S]*?overflow: visible;[\s\S]*?flex-wrap: wrap;/u,
  );
  assert.match(
    shellStyles,
    /\.tabs \{[\s\S]*?overflow: visible;[\s\S]*?flex-wrap: wrap;/u,
  );
  assert.doesNotMatch(shellStyles, /:global\(\.bot-tabs\)/u);
});

test("operational mobile controls wrap without a horizontal filter scroller", () => {
  assert.match(
    deliveriesStyles,
    /\.controls > :global\(\[role="group"\]\) \{[\s\S]*?inline-size: 100%;[\s\S]*?flex-wrap: wrap;[\s\S]*?overflow: visible;/u,
  );
  assert.match(
    deliveriesStyles,
    /\.controls > :global\(\[role="group"\]\) > button \{[\s\S]*?min-inline-size: 0;[\s\S]*?white-space: normal;/u,
  );
  assert.match(
    casesStyles,
    /\.filters \{[\s\S]*?inline-size: 100%;[\s\S]*?flex-wrap: wrap;[\s\S]*?overflow: visible;/u,
  );
  assert.match(casesStyles, /\.filters button \{[\s\S]*?flex: 1 1 7rem;/u);
  assert.match(reportsStyles, /@media \(width <= 760px\)[\s\S]*?\.filters \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\);/u);
  assert.match(inboxStyles, /\.chips > \* \{ min-inline-size: 0; max-inline-size: 100%; \}/u);
});
