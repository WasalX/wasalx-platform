import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import { caseWorkspaceHealth, shellHealth } from "../lib/operator-ui.ts";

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

test("the shell status never turns green from the case workspace setup reading", async () => {
  // One decision drives the Overview row and the shell: a failing state is danger,
  // a clear live status with a setup-only case workspace is neutral, anything else is warning.
  for (const status of ["operational", "OK", "healthy"]) {
    assert.deepEqual(
      shellHealth(status, "WORKING"),
      { coreHealthy: true, tone: "neutral" },
      status,
    );
  }
  for (const state of ["FAILED", "SUSPENDED", "PROVISIONING"]) {
    assert.deepEqual(
      shellHealth("operational", state),
      { coreHealthy: false, tone: "danger" },
      state,
    );
    assert.deepEqual(
      shellHealth("degraded", state),
      { coreHealthy: false, tone: "danger" },
      state,
    );
  }
  assert.deepEqual(shellHealth("degraded", "WORKING"), {
    coreHealthy: false,
    tone: "warning",
  });
  assert.deepEqual(shellHealth(undefined, "WORKING"), {
    coreHealthy: false,
    tone: "warning",
  });
  assert.deepEqual(shellHealth("operational", ""), {
    coreHealthy: false,
    tone: "warning",
  });
  assert.deepEqual(shellHealth("operational", null), {
    coreHealthy: false,
    tone: "warning",
  });

  const source = await overviewSource();
  assert.match(
    source,
    /const \{ coreHealthy, tone: healthTone \} = shellHealth\(liveData\.health\?\.status, zammadState\);/u,
  );
  assert.doesNotMatch(source, /healthTone[^;\n]*"success"/u);
  assert.doesNotMatch(source, /t\("tenant\.environment\.live"\)/u);
  assert.match(
    source,
    /label: coreHealthy \? t\("tenant\.environment\.liveVerifiedAtSetup"\) : t\("tenant\.environment\.liveAttention"\), tone: healthTone/u,
  );
  assert.match(
    source,
    /coreHealthy\s*\?\s*t\("tenant\.health\.caseVerifiedAtSetup"\)\s*:\s*t\("tenant\.health\.reviewSystemHealth"\)/u,
  );
  assert.equal(
    englishTenantMessages["tenant.environment.liveVerifiedAtSetup"],
    "Live workspace · verified at setup",
  );
  assert.equal(
    arabicTenantMessages["tenant.environment.liveVerifiedAtSetup"],
    "مساحة عمل مباشرة · تم التحقق عند الإعداد",
  );
  assert.equal(
    englishTenantMessages["tenant.health.caseVerifiedAtSetup"],
    "Case workspace verified at setup",
  );
  assert.equal(
    arabicTenantMessages["tenant.health.caseVerifiedAtSetup"],
    "تم التحقق من مساحة عمل الحالات عند الإعداد",
  );
});
