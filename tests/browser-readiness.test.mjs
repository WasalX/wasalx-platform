import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

function member(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteral(node.argumentExpression)
  ) {
    return node.argumentExpression.text;
  }
}

function awaitedCall(statement) {
  if (!statement || !ts.isExpressionStatement(statement)) return;
  const expression = statement.expression;
  if (
    ts.isAwaitExpression(expression) &&
    ts.isCallExpression(expression.expression)
  ) {
    return expression.expression;
  }
}

function isKeyboardActivation(call) {
  if (
    !call ||
    member(call.expression) !== "press" ||
    member(call.expression.expression) !== "keyboard"
  ) {
    return false;
  }
  const [key] = call.arguments;
  return (
    key &&
    ts.isStringLiteral(key) &&
    (key.text === "Enter" || key.text === "Space")
  );
}

const axeModule = /^(?:@axe-core\/|axe-core(?:\/|$))/u;

function isTypeOnly(declaration) {
  if (declaration.isTypeOnly || declaration.importClause?.isTypeOnly) return true;
  const clause = declaration.importClause;
  const bindings = clause?.namedBindings;
  return Boolean(
    clause &&
      !clause.name &&
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every((element) => element.isTypeOnly),
  );
}

// Runtime loads only: static imports and re-exports, import = require(),
// import(), require(), require.resolve() and createRequire(...)(...).
function isAxeModuleReference(node) {
  if (!ts.isStringLiteralLike(node) || !axeModule.test(node.text)) return false;
  const parent = node.parent;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) {
    return !isTypeOnly(parent);
  }
  if (ts.isExternalModuleReference(parent)) {
    return !parent.parent.isTypeOnly;
  }
  if (!ts.isCallExpression(parent) || parent.arguments[0] !== node) {
    return false;
  }
  const callee = parent.expression;
  return (
    callee.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(callee) && callee.text === "require") ||
    (member(callee) === "resolve" &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "require") ||
    ts.isCallExpression(callee)
  );
}

function activatesKeyboard(callback) {
  if (
    !callback ||
    !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
  ) {
    return false;
  }
  const [first] = ts.isBlock(callback.body) ? callback.body.statements : [];
  const expression = !ts.isBlock(callback.body)
    ? callback.body
    : first && (ts.isExpressionStatement(first) || ts.isReturnStatement(first))
      ? first.expression
      : undefined;
  const call =
    expression && ts.isAwaitExpression(expression)
      ? expression.expression
      : expression;
  return Boolean(call && ts.isCallExpression(call) && isKeyboardActivation(call));
}

function previousStatement(node) {
  let statement = node;
  while (
    statement.parent &&
    !ts.isBlock(statement.parent) &&
    !ts.isSourceFile(statement.parent)
  ) {
    statement = statement.parent;
  }
  const siblings = statement.parent?.statements;
  return siblings?.[siblings.indexOf(statement) - 1];
}

// Frozen release drivers run outside node_modules and cannot import the
// shared helper; Playwright's own stable-and-visible wait on the same locator
// immediately before the read is their ready signal.
function releaseDriverScrolledFirst(path, file, call) {
  if (!path.startsWith("scripts/release/")) return false;
  const receiver = call.expression.expression;
  const previous = awaitedCall(previousStatement(call));
  return (
    previous &&
    member(previous.expression) === "scrollIntoViewIfNeeded" &&
    previous.expression.expression.getText(file) === receiver.getText(file)
  );
}

function violationsIn(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  assert.equal(
    file.parseDiagnostics.length,
    0,
    `Cannot inspect browser readiness in ${path}: invalid syntax`,
  );
  const violations = [];
  function report(node, message) {
    const { line, character } = file.getLineAndCharacterOfPosition(
      node.getStart(file),
    );
    violations.push(`${path}:${line + 1}:${character + 1} ${message}`);
  }
  function visit(node) {
    if (isAxeModuleReference(node)) {
      report(
        node,
        "Import axe only through axeOnReady so every audit waits for the page to settle.",
      );
    }
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "AxeBuilder"
    ) {
      report(
        node,
        "Use axeOnReady to wait for the audit scope and page to settle.",
      );
    }
    if (ts.isCallExpression(node)) {
      const method = member(node.expression);
      if (
        method === "boundingBox" &&
        !releaseDriverScrolledFirst(path, file, node)
      ) {
        report(
          node,
          "Use readyBoundingBox to measure a visible, stable element.",
        );
      }
      if (
        method === "then" &&
        ts.isCallExpression(node.expression.expression) &&
        member(node.expression.expression.expression) === "focus" &&
        activatesKeyboard(node.arguments[0])
      ) {
        report(
          node,
          "Use pressWhenReady to wait for keyboard activation to be actionable.",
        );
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Promise" &&
        method === "all" &&
        node.arguments[0] &&
        ts.isArrayLiteralExpression(node.arguments[0])
      ) {
        const calls = node.arguments[0].elements.filter(ts.isCallExpression);
        if (
          calls.some(isKeyboardActivation) &&
          calls.some(
            (call) =>
              member(call.expression) === "waitForEvent" &&
              call.arguments[0] &&
              ts.isStringLiteral(call.arguments[0]) &&
              call.arguments[0].text === "filechooser",
          )
        ) {
          report(
            node,
            "Use pressWhenReady with the focused file input while waiting for the chooser.",
          );
        }
      }
    }
    if (ts.isBlock(node)) {
      for (const [index, statement] of node.statements.entries()) {
        const focus = awaitedCall(statement);
        if (
          focus &&
          member(focus.expression) === "focus" &&
          isKeyboardActivation(awaitedCall(node.statements[index + 1]))
        ) {
          report(
            focus,
            "Use pressWhenReady to wait for keyboard activation to be actionable.",
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return violations;
}

function assertReady(violations) {
  assert.equal(violations.length, 0, violations.join("\n"));
}

test("browser readiness guard rejects direct async UI operations", () => {
  const fixture = `async function journey(page, button, panel, upload) {
  await button.focus();
  await page.keyboard.press("Enter");
  const box = await panel["boundingBox"]();
  const audit = await new AxeBuilder({ page }).withTags(tags).include(".panel").analyze();
  await Promise.all([page.waitForEvent("filechooser"), page.keyboard.press("Space")]);
  await new AxeBuilder({ page }).analyze();
}`;
  const violations = violationsIn("fixture.ts", fixture);
  assert.deepEqual(violations, [
    "fixture.ts:2:9 Use pressWhenReady to wait for keyboard activation to be actionable.",
    "fixture.ts:4:21 Use readyBoundingBox to measure a visible, stable element.",
    "fixture.ts:5:23 Use axeOnReady to wait for the audit scope and page to settle.",
    "fixture.ts:6:9 Use pressWhenReady with the focused file input while waiting for the chooser.",
    "fixture.ts:7:9 Use axeOnReady to wait for the audit scope and page to settle.",
  ]);
  assert.throws(() => assertReady(violations), { code: "ERR_ASSERTION" });
  const readyFixture = `async function journey(page, button, panel, upload) {
  await pressWhenReady(button, "Enter");
  const box = await readyBoundingBox(panel);
  const audit = await (await axeOnReady(page, ".panel")).withTags(tags).analyze();
  await Promise.all([page.waitForEvent("filechooser"), pressWhenReady(upload, "Space", { alreadyFocused: true })]);
  await upload.focus();
  await page.keyboard.press("Tab");
  await expect(panel).toBeVisible();
  await (await axeOnReady(page)).analyze();
}`;
  assertReady(violationsIn("fixture.ts", readyFixture));
});

test("browser readiness guard rejects wrapped audits, chained focus and release-driver reads", () => {
  const wrapped = `import Audit from "@axe-core/playwright";
import * as axe from "axe-core";
export { default as Wrapped } from "@axe-core/playwright";
async function journey(page, button) {
  const { default: Lazy } = await import("@axe-core/playwright");
  const audit = createRequire(import.meta.url)("axe-core/axe.min.js");
  await new Audit({ page }).analyze();
  await Promise.all([page.waitForResponse(url), button.focus().then(() => page.keyboard.press("Enter"))]);
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
}`;
  const axe = "Import axe only through axeOnReady so every audit waits for the page to settle.";
  const violations = violationsIn("tests/wrapped.test.mjs", wrapped);
  assert.deepEqual(violations, [
    `tests/wrapped.test.mjs:1:19 ${axe}`,
    `tests/wrapped.test.mjs:2:22 ${axe}`,
    `tests/wrapped.test.mjs:3:36 ${axe}`,
    `tests/wrapped.test.mjs:5:42 ${axe}`,
    `tests/wrapped.test.mjs:6:48 ${axe}`,
    "tests/wrapped.test.mjs:8:49 Use pressWhenReady to wait for keyboard activation to be actionable.",
    "tests/wrapped.test.mjs:10:21 Use readyBoundingBox to measure a visible, stable element.",
  ]);
  assert.throws(() => assertReady(violations), { code: "ERR_ASSERTION" });
  const driver = `async function driver(page, button, other) {
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  await other.scrollIntoViewIfNeeded();
  const late = await button.boundingBox();
  const raw = await button.boundingBox();
}`;
  assert.deepEqual(violationsIn("scripts/release/driver.mjs", driver), [
    "scripts/release/driver.mjs:5:22 Use readyBoundingBox to measure a visible, stable element.",
    "scripts/release/driver.mjs:6:21 Use readyBoundingBox to measure a visible, stable element.",
  ]);
  assert.equal(violationsIn("tests/driver.test.mjs", driver).length, 3);
  const ready = `import { axeOnReady, pressWhenReady, readyBoundingBox } from "./helpers/browser-readiness.mjs";
import { expect } from "@playwright/test";
async function journey(page, button) {
  const audit = await (await axeOnReady(page)).analyze();
  await Promise.all([page.waitForResponse(url), pressWhenReady(button, "Enter")]);
  await button.focus().then(() => expect(button).toBeFocused());
  const box = await readyBoundingBox(button);
  const pinned = packageJson.devDependencies["@axe-core/playwright"];
}`;
  assertReady(violationsIn("tests/ready.test.mjs", ready));
});

// Each rule needs one of these tokens in the source, so a file without them
// cannot violate a rule and every file with them is checked, wrappers included.
const guardedOperation = /axe|boundingBox|keyboard|filechooser/iu;

test("guard selects wrapper modules by what they do", () => {
  const auditWrapper = `import AxeBuilder from "@axe-core/playwright";
export const audit = (page) => new AxeBuilder({ page }).analyze();`;
  const measureWrapper = `export const measure = (element) => element.boundingBox();`;
  for (const source of [auditWrapper, measureWrapper]) {
    assert(guardedOperation.test(source), "Wrapper module not selected");
  }
  assert.deepEqual(violationsIn("tests/support/audit.mjs", auditWrapper), [
    "tests/support/audit.mjs:1:24 Import axe only through axeOnReady so every audit waits for the page to settle.",
    "tests/support/audit.mjs:2:32 Use axeOnReady to wait for the audit scope and page to settle.",
  ]);
  assert.deepEqual(violationsIn("tests/support/measure.mjs", measureWrapper), [
    "tests/support/measure.mjs:1:37 Use readyBoundingBox to measure a visible, stable element.",
  ]);
  const readyAudit = `import { axeOnReady } from "../helpers/browser-readiness.mjs";
export const audit = async (page) => (await axeOnReady(page)).analyze();`;
  const readyMeasure = `import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
export const measure = (element) => readyBoundingBox(element);`;
  for (const source of [readyAudit, readyMeasure]) {
    assert(guardedOperation.test(source), "Ready wrapper not selected");
    assertReady(violationsIn("tests/support/ready.mjs", source));
  }
});

test("axe rule ignores type-only references and package names in data", () => {
  const typed = `import type { AxeResults } from "@axe-core/playwright";
import { type Result } from "axe-core";
export type { RunOptions } from "axe-core";
type Audit = import("@axe-core/playwright").default;
function check(pkg: { name: string }, deps: string[]) {
  assert.equal(pkg.name, "axe-core");
  return deps.includes("@axe-core/playwright");
}`;
  assertReady(violationsIn("tests/types.test.ts", typed));
  const loaded = `const a = require("axe-core");
const b = require.resolve("axe-core/axe.min.js");
import c = require("@axe-core/playwright");`;
  assert.equal(violationsIn("tests/loaded.test.ts", loaded).length, 3);
});

test("browser specs and fixtures wait for async UI readiness", (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const browserSuites = new Set(
    globSync(["tests/{e2e,visual}/**/*.{ts,js,mjs}", "tests/*-browser.mjs"], {
      cwd: root,
    }).map((path) => path.replaceAll("\\", "/")),
  );
  // Every other test or script whose source contains a guarded operation,
  // minus the helper itself.
  const sources = new Map(
    globSync(["tests/**/*.{ts,js,mjs}", "scripts/**/*.mjs"], { cwd: root })
      .map((path) => path.replaceAll("\\", "/"))
      .filter(
        (path) =>
          !path.includes("node_modules/") &&
          path !== "tests/helpers/browser-readiness.mjs",
      )
      .map((path) => [path, readFileSync(join(root, path), "utf8")]),
  );
  const files = [...sources.keys()]
    .filter(
      (path) =>
        browserSuites.has(path) || guardedOperation.test(sources.get(path)),
    )
    .sort();
  for (const directory of ["tests/e2e/", "tests/visual/"]) {
    assert(
      files.some(
        (path) => path.startsWith(directory) && path.endsWith(".spec.ts"),
      ),
      `No specs found in ${directory}`,
    );
  }
  for (const path of [
    "tests/zammad-image-browser-compat.test.mjs",
    "tests/multitenant-e2e.test.mjs",
    "tests/design-system-governance.test.mjs",
    "scripts/release/access-ui.mjs",
    "scripts/release/simulation-email-stages.mjs",
  ]) {
    assert(files.includes(path), `Guarded file not scanned: ${path}`);
  }
  assert(!files.includes("tests/pr-size.test.mjs"), "Unguarded test scanned");
  const violations = files.flatMap((path) =>
    violationsIn(path, sources.get(path)),
  );
  t.diagnostic(
    `${violations.length} browser readiness violations across ${files.length} files`,
  );
  assertReady(violations);
});
