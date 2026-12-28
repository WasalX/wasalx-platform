import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import ts from "typescript";
import { canonicalCss } from "./helpers/css-source.mjs";

const root = new URL("../", import.meta.url);
const readRaw = (path) => readFile(new URL(path, root), "utf8");

function parseCssRules(source) {
  const clean = source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gu, '""');
  const rules = [];
  const walk = (text, media = "") => {
    let i = 0;
    while (i < text.length) {
      while (i < text.length && /\s/u.test(text[i])) i++;
      if (i >= text.length) break;
      const start = i;
      while (i < text.length && text[i] !== "{" && text[i] !== ";") i++;
      if (i >= text.length) break;
      const prelude = text.slice(start, i).trim();
      if (text[i] === ";") {
        i++;
        continue;
      }
      let depth = 1;
      let j = i + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") depth--;
        j++;
      }
      const body = text.slice(i + 1, j - 1).trim();
      if (prelude.startsWith("@media") || prelude.startsWith("@supports")) {
        walk(body, media ? `${media} && ${prelude}` : prelude);
      } else if (!prelude.startsWith("@keyframes")) {
        rules.push({ media, selector: prelude, body });
      }
      i = j;
    }
  };
  walk(clean);
  return rules;
}

test("governed stylesheets avoid transition: all and layout-triggering transitions", async () => {
  const forbiddenTransitionProps = new Set([
    "all",
    "width",
    "height",
    "inline-size",
    "block-size",
    "top",
    "bottom",
    "left",
    "right",
    "inset",
    "margin",
    "margin-top",
    "margin-bottom",
    "margin-inline",
    "margin-block",
    "padding",
    "padding-top",
    "padding-bottom",
    "padding-inline",
    "padding-block",
  ]);
  const sheets = [
    "app/globals.css",
    "app/design-system/primitives.css",
    "app/design-system/kit.module.css",
  ];
  const violations = [];
  for (const path of sheets) {
    const rules = parseCssRules(await readRaw(path));
    for (const rule of rules) {
      for (const decl of rule.body.split(";")) {
        const idx = decl.indexOf(":");
        if (idx === -1) continue;
        const prop = decl.slice(0, idx).trim().toLowerCase();
        const val = decl.slice(idx + 1).trim();
        if (prop === "transition-property") {
          for (const item of val
            .split(",")
            .map((s) => s.trim().toLowerCase())) {
            if (forbiddenTransitionProps.has(item)) {
              violations.push(
                `${path} (${rule.selector}): transition-property: ${item}`,
              );
            }
          }
        } else if (prop === "transition") {
          const normalized = val
            .replace(/!important$/iu, "")
            .trim()
            .toLowerCase();
          if (normalized === "none") continue;
          for (const layer of normalized.split(",")) {
            const firstToken = layer.trim().split(/\s+/u)[0] ?? "";
            // A shorthand transition starting with a duration (e.g. `.16s ease`) implicitly animates `all`.
            if (
              /^(?:\d|\.)/u.test(firstToken) ||
              forbiddenTransitionProps.has(firstToken)
            ) {
              violations.push(
                `${path} (${rule.selector}): transition: ${layer.trim()}`,
              );
            }
          }
        }
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    "transitions must target compositor or paint-only properties, never all or layout geometry",
  );

  const globals = canonicalCss(await readRaw("app/globals.css"));
  assert.match(
    globals,
    /\.switch span\{[^}]*transition:translate var\(--wx-duration-default\) var\(--wx-ease-enter\)/u,
    ".switch span transitions compositor-only translate using governed motion tokens",
  );
  assert.doesNotMatch(
    globals,
    /\.theme-(?:dark|light|system)\b[^{]*\{[^}]*transition\s*:/u,
    "theme switches must never carry transitions",
  );
  assert.match(
    globals,
    /@media\(prefers-reduced-motion:reduce\)\{[^}]*transition:none!important/u,
    "reduced-motion guard remains intact",
  );
});

test("heavy operational containers and mobile stacked cards apply CSS containment and content-visibility", async () => {
  const globals = canonicalCss(await readRaw("app/globals.css"));
  const primitives = await readRaw("app/design-system/primitives.css");
  const kitCss = await readRaw("app/design-system/kit.module.css");

  assert.match(
    globals,
    /\.panel,\.table-scroll,[^}]*\{contain:layout style\}/u,
    "globals.css isolates layout and style recalculation on heavy operational containers",
  );
  assert.match(
    globals,
    /\.connection-detail-section,[^}]*content-visibility:auto;contain-intrinsic-size:auto /u,
    "globals.css defers offscreen paint on heavy operational sections",
  );
  assert.match(
    globals,
    /\.data-connection-list li,[^}]*content-visibility:auto;contain-intrinsic-size:auto /u,
    "globals.css defers offscreen paint on repeating operational list cards",
  );
  assert.match(
    globals,
    /\.stacked-table tbody tr\{[^}]*content-visibility:auto;contain-intrinsic-size:auto /u,
    "mobile stacked table cards use content-visibility: auto for 60fps scrolling",
  );
  // The Storybook-pinned panels keep `contain: layout` alone. Chromium isolates
  // paint for `layout` and `style` together, which snaps panels at fractional
  // offsets to whole pixels and shifts their text; `content-visibility: auto`
  // sizes them to an estimate. Both break the full-page screenshots.
  for (const panel of ["wx-data-panel", "wx-state-panel"]) {
    const rule =
      primitives.match(new RegExp(`\\.${panel}\\s*\\{([^}]*)\\}`, "u"))?.[1] ??
      "";
    assert.match(
      rule,
      /contain:\s*layout;/u,
      `primitives.css applies layout containment to .${panel}`,
    );
    assert.doesNotMatch(
      rule,
      /content-visibility|contain-intrinsic-size/u,
      `.${panel} always paints at its true height`,
    );
  }
  assert.match(
    kitCss,
    /\.card\.flush\s*\{[^}]*contain:\s*layout style;/su,
    "kit.module.css applies containment to flush cards",
  );
});

test("app/globals.css stays within trimmed raw, gzip, and brotli budgets without duplicate top-level selectors", async () => {
  const rawBuf = await readFile(new URL("app/globals.css", root));
  const rawBytes = rawBuf.length;
  const gzipBytes = gzipSync(rawBuf, { level: 9 }).length;
  const brotliBytes = brotliCompressSync(rawBuf, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  }).length;

  assert.ok(
    rawBytes <= 128_000,
    `app/globals.css raw size ${rawBytes} B exceeds 128,000 B budget (was 134,241 B)`,
  );
  assert.ok(
    gzipBytes <= 19_200,
    `app/globals.css gzip size ${gzipBytes} B exceeds 19,200 B budget (was 20,879 B)`,
  );
  assert.ok(
    brotliBytes <= 16_200,
    `app/globals.css brotli size ${brotliBytes} B exceeds 16,200 B budget (was 17,658 B)`,
  );

  // Verify no exact duplicate top-level selectors exist in root scope.
  const rootRules = parseCssRules(rawBuf.toString("utf8")).filter(
    (rule) => rule.media === "",
  );
  const seen = new Map();
  const duplicates = [];
  for (const rule of rootRules) {
    const key = rule.selector.replace(/\s+/gu, " ").trim();
    if (seen.has(key)) duplicates.push(key);
    seen.set(key, true);
  }
  assert.deepEqual(
    duplicates,
    [],
    "app/globals.css must not regress duplicate exact root selectors",
  );
});

test("design-system kit memoizes leaf primitives and exports WCAG 2.2 AA InfoHint progressive disclosure", async () => {
  const kitSource = await readRaw("app/design-system/kit.tsx");
  const kitCss = await readRaw("app/design-system/kit.module.css");
  const sf = ts.createSourceFile(
    "kit.tsx",
    kitSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  const memoizedDecls = new Set();
  const exportedNames = new Set();

  const unwrapMemo = (expr) => {
    let current = expr;
    while (
      current &&
      (ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isParenthesizedExpression(current))
    ) {
      current = current.expression;
    }
    if (!current || !ts.isCallExpression(current)) return false;
    const callee = current.expression.getText(sf);
    return callee === "memo" || callee === "React.memo";
  };

  for (const stmt of sf.statements) {
    const isExported = Boolean(
      ts.canHaveModifiers(stmt) &&
      ts
        .getModifiers(stmt)
        ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    );
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        if (isExported) exportedNames.add(decl.name.text);
        if (decl.initializer && unwrapMemo(decl.initializer)) {
          memoizedDecls.add(decl.name.text);
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && isExported) {
      exportedNames.add(stmt.name.text);
    }
  }

  for (const name of [
    "Tag",
    "IconButton",
    "SectionHead",
    "Card",
    "Row",
    "Segmented",
    "EmptyNote",
    "InfoHint",
  ]) {
    assert.ok(exportedNames.has(name), `kit.tsx exports ${name}`);
    assert.ok(memoizedDecls.has(name), `kit.tsx wraps ${name} with React.memo`);
  }
  assert.ok(
    exportedNames.has("InfoPopover"),
    "kit.tsx exports InfoPopover alias",
  );
  assert.ok(
    exportedNames.has("Avatar") && memoizedDecls.has("AvatarView"),
    "Avatar delegates to memoized AvatarView",
  );
  assert.ok(
    exportedNames.has("IconTile") && memoizedDecls.has("IconTileView"),
    "IconTile delegates to memoized IconTileView",
  );

  // InfoHint progressive disclosure accessibility contract (WCAG 1.4.13 & 2.2 AA).
  const infoSection = kitSource.slice(
    kitSource.indexOf("export const InfoHint"),
  );
  assert.match(infoSection, /aria-label=\{label\}/u);
  assert.match(infoSection, /aria-expanded=\{open\}/u);
  assert.match(infoSection, /aria-controls=\{panelId\}/u);
  assert.match(
    infoSection,
    /aria-describedby=\{open \? panelId : undefined\}/u,
  );
  assert.match(infoSection, /type="button"/u);
  assert.match(infoSection, /role="tooltip"/u);
  assert.match(infoSection, /hidden=\{!open\}/u);
  assert.match(
    infoSection,
    /event\.pointerType === "mouse"/u,
    "hover reveal is scoped to mouse pointers",
  );
  assert.match(
    infoSection,
    /event\.key === "Escape"/u,
    "Escape dismisses the disclosure",
  );
  assert.match(
    infoSection,
    /triggerRef\.current\?\.focus\(\)/u,
    "Escape restores keyboard focus to trigger",
  );
  assert.match(
    infoSection,
    /document\.addEventListener\("pointerdown"/u,
    "outside tap/click dismisses pinned popover",
  );

  // RTL logical positioning + 44px coarse pointer touch target + forced-colors support.
  assert.match(
    kitCss,
    /\.infoTrigger\s*\{[^}]*min-inline-size:\s*24px;\s*min-block-size:\s*24px;/su,
  );
  assert.match(
    kitCss,
    /\.infoPopover\s*\{[^}]*inset-block-start:[^;]+;[^}]*max-inline-size:\s*min\(18rem,\s*calc\(100vw - 2 \* var\(--wx-space-4\)\)\);[^}]*text-align:\s*start;/su,
  );
  assert.match(kitCss, /\.infoStart\s*\{\s*inset-inline-start:\s*0;\s*\}/u);
  assert.match(kitCss, /\.infoEnd\s*\{\s*inset-inline-end:\s*0;\s*\}/u);
  assert.match(
    kitCss,
    /@media \(any-pointer: coarse\)\s*\{\s*\.infoTrigger\s*\{\s*inline-size:\s*var\(--wx-control-height-touch\);\s*block-size:\s*var\(--wx-control-height-touch\);\s*\}\s*\}/u,
  );
  assert.match(
    kitCss,
    /@media \(forced-colors: active\)\s*\{[^}]*\.infoPopover/su,
  );
});
