import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import { caseWorkspaceHealth } from "../lib/operator-ui.ts";

// #1491 (option 4): nothing re-checks the case workspace after setup or resume
// yet (#1511), so a healthy state is "verified at setup", never a live "Working".

test("only a failing case workspace state needs attention", () => {
  for (const state of [
    "WORKING",
    "working",
    " Working ",
    "",
    null,
    undefined,
  ]) {
    assert.equal(caseWorkspaceHealth(state), "verifiedAtSetup", String(state));
  }
  for (const state of [
    "FAILED",
    "SUSPENDED",
    "PROVISIONING",
    "DEGRADED",
    "unknown",
  ]) {
    assert.equal(caseWorkspaceHealth(state), "attention", state);
  }
});

test("the verified-at-setup copy exists in both catalogues and is not the Working label", () => {
  assert.equal(
    englishTenantMessages["tenant.health.verifiedAtSetup"],
    "Verified at setup",
  );
  assert.equal(
    arabicTenantMessages["tenant.health.verifiedAtSetup"],
    "تم التحقق عند الإعداد",
  );
  assert.notEqual(
    englishTenantMessages["tenant.health.verifiedAtSetup"],
    englishTenantMessages["tenant.status.working"],
  );
  assert.notEqual(
    arabicTenantMessages["tenant.health.verifiedAtSetup"],
    arabicTenantMessages["tenant.status.working"],
  );
});

type HealthProps = {
  name: string;
  value?: string;
  detail: React.ReactNode;
  warn?: boolean;
  neutral?: boolean;
};

async function overviewSource() {
  return readFile(new URL("../app/WasalXApp.tsx", import.meta.url), "utf8");
}

async function healthComponent() {
  const source = await overviewSource();
  const ast = ts.createSourceFile(
    "WasalXApp.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const declaration = ast.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "Health",
  );
  assert.ok(declaration, "WasalXApp declares the Health row");
  const compiled = ts.transpileModule(declaration.getText(ast), {
    compilerOptions: { jsx: ts.JsxEmit.React },
  }).outputText;
  return new Function("React", `${compiled};return Health;`)(React) as (
    props: HealthProps,
  ) => React.ReactElement;
}

test("the Health row renders the verified-at-setup state with a neutral dot and no Working value", async () => {
  const Health = await healthComponent();
  const html = renderToStaticMarkup(
    React.createElement(Health, {
      name: "Case workspace",
      detail: "Verified at setup · 6 hours ago",
      neutral: true,
    }),
  );
  assert.match(
    html,
    /<span class="health-icon neutral" aria-hidden="true"><i><\/i><\/span>/u,
  );
  assert.match(html, /<small>Verified at setup · 6 hours ago<\/small>/u);
  assert.doesNotMatch(html, /✓|<strong>/u);
});

test("the Health row still renders a failing state as Needs attention", async () => {
  const Health = await healthComponent();
  const html = renderToStaticMarkup(
    React.createElement(Health, {
      name: "Case workspace",
      value: "Needs attention",
      detail: "Last healthy 6 hours ago",
      warn: true,
    }),
  );
  assert.match(
    html,
    /<span class="health-icon warn" aria-hidden="true">!<\/span>/u,
  );
  assert.match(html, /<strong>Needs attention<\/strong>/u);
});

test("Overview never labels the case workspace Working from its setup reading", async () => {
  const source = await overviewSource();
  const start = source.indexOf('name={t("tenant.health.caseWorkspace")}');
  const end = source.indexOf(
    'name={t("tenant.health.pendingDeliveries")}',
    start,
  );
  assert.ok(
    start > 0 && end > start,
    "the case workspace row precedes pending deliveries",
  );
  const row = source.slice(start, end);
  assert.doesNotMatch(row, /tenant\.status\.working/u);
  assert.match(
    row,
    /t\("tenant\.health\.verifiedAtSetup"\)\}\{" · "\}<RelativeTime value=\{zammadHealth\.last_healthy_at\} pastOnly\/>/u,
  );
  assert.match(row, /neutral\/>/u);
  assert.match(
    source,
    /const zammadIssue=caseWorkspaceHealth\(zammadState\)==="attention";/u,
  );
});
