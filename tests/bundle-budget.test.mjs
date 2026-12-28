import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");
const arabicFont = "/fonts/NotoSansArabic-Variable.woff2";

function parse(path, source) {
  return ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

// Relative modules a file loads when it runs. Type-only and dynamic imports cost the first load nothing.
function eagerImports(path, source) {
  return parse(path, source).statements.flatMap((statement) => {
    if (!(
      ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)
    ))
      return [];
    if (!statement.moduleSpecifier?.text.startsWith(".")) return [];
    const clause = statement.importClause;
    if (statement.isTypeOnly || clause?.isTypeOnly) return [];
    const named = clause?.namedBindings;
    if (
      clause &&
      !clause.name &&
      named &&
      ts.isNamedImports(named) &&
      named.elements.length > 0 &&
      named.elements.every((element) => element.isTypeOnly)
    )
      return [];
    return [statement.moduleSpecifier.text];
  });
}

async function resolveModule(from, specifier) {
  const base = fileURLToPath(new URL(specifier, new URL(from, root)));
  for (const suffix of ["", ".tsx", ".ts"]) {
    const file = base + suffix;
    if (!/\.tsx?$/u.test(file)) continue;
    try {
      await access(file);
      return relative(fileURLToPath(root), file);
    } catch {
      /* Try the next extension. */
    }
  }
  assert.match(
    specifier,
    /\.(?:css|json)$/u,
    `${from} imports ${specifier}, which does not resolve`,
  );
  return undefined;
}

async function eagerGraph(entry) {
  const seen = new Set([entry]);
  for (const path of seen) {
    for (const specifier of eagerImports(path, await read(path))) {
      const resolved = await resolveModule(path, specifier);
      if (resolved) seen.add(resolved);
    }
  }
  return seen;
}

test("the root layout preloads the Arabic font for every Arabic page, and only there", async () => {
  const layout = parse("app/layout.tsx", await read("app/layout.tsx"));
  const preloads = [];
  const visit = (node) => {
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText() === "link" &&
      node.getText().includes(arabicFont)
    )
      preloads.push(node);
    ts.forEachChild(node, visit);
  };
  visit(layout);
  assert.equal(preloads.length, 1, "the layout has one Arabic font preload");
  const [link] = preloads;
  const attributes = Object.fromEntries(
    link.attributes.properties.map((attribute) => [
      attribute.name.getText(),
      attribute.initializer.text,
    ]),
  );
  // Without crossOrigin the browser discards the preload and downloads the font twice.
  assert.deepEqual(attributes, {
    rel: "preload",
    href: arabicFont,
    as: "font",
    type: "font/woff2",
    crossOrigin: "anonymous",
  });
  let guard = link.parent;
  while (ts.isParenthesizedExpression(guard)) guard = guard.parent;
  assert.ok(ts.isBinaryExpression(guard));
  assert.equal(
    guard.left.getText(),
    'locale === "ar"',
    "other languages do not download the Arabic font",
  );
  assert.match(
    await read("app/design-system/tokens.css"),
    new RegExp(`src: url\\("${arabicFont}"\\)`, "u"),
    "the preload names the file the stylesheet uses",
  );
  await access(new URL(`public${arabicFont}`, root));
  assert.doesNotMatch(await read("app/page.tsx"), /rel="preload"/u);
});

test("the landing demo does not load the tenant app", async () => {
  const graph = await eagerGraph("app/MarketingInbox.tsx");
  assert.ok(
    graph.has("app/marketing-workspace.ts"),
    "the import walk follows the demo's own modules",
  );
  const tenantOnly = [...graph].filter((path) =>
    /^app\/(?:tenant-ui|I18nProvider|WasalXApp|platform\/|bots\/)|^lib\/i18n\/(?:format|messages\/)/u.test(
      path,
    ),
  );
  assert.deepEqual(tenantOnly, []);
});

test("below-the-fold landing sections skip rendering without moving the page", async () => {
  const css = await read("app/marketing.css");
  // public-site.spec.ts reads the rendered fonts of the workflows and contact sections off-screen, which needs layout.
  const sections = ["groups", "connected", "footer"].map(
    (name) => `.marketing-${name}`,
  );
  const [, selectors, body] =
    css.match(/^([^{}\n]+)\{([^}]*content-visibility: auto;[^}]*)\}/mu) ?? [];
  assert.deepEqual(
    selectors?.split(",").map((selector) => selector.trim()),
    sections,
  );
  assert.match(
    body,
    /contain-intrinsic-size: auto none auto var\(--marketing-section-size\)/u,
  );
  for (const section of sections)
    assert.match(
      css,
      new RegExp(
        `^\\${section} \\{ --marketing-section-size: [\\d.]+rem; \\}`,
        "mu",
      ),
      `${section} reserves its height`,
    );
  // The hero and the demo hold the first paint and the largest contentful paint.
  assert.doesNotMatch(
    css,
    /\.marketing-(?:hero|inbox|header)\b[^{}]*\{[^}]*content-visibility/u,
  );
});
