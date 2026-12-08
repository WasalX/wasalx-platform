import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { boundDriverCaptures, screenshotFindings, screenshotSources } from "./helpers/screenshot-guard.mjs";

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

const activationKeys = new Set(["Enter", "Space", " "]);

// Enter, Space or " ", or a key the source does not spell out.
function mayActivate(key) {
  return (
    key !== undefined &&
    (!ts.isStringLiteralLike(key) || activationKeys.has(key.text))
  );
}

function isKeyboardActivation(call) {
  return Boolean(
    call &&
      member(call.expression) === "press" &&
      member(call.expression.expression) === "keyboard" &&
      mayActivate(call.arguments[0]),
  );
}

// A named key such as Tab, ArrowDown, F2 or Shift+Tab, as opposed to a selector.
const keyName = /^(?:(?:Shift|Control|Alt|Meta|ControlOrMeta)\+)*[A-Z][A-Za-z0-9]*$/u;

// locator.press(key, options) and elementHandle.press(key, options), or
// page.press(selector, key, options) and frame.press(selector, key, options).
// When neither form can be told apart, the second argument is the key, so an
// unknown key is still flagged.
function pressedKey(call) {
  const [first, second] = call.arguments;
  if (!second || ts.isObjectLiteralExpression(second)) return first;
  if (ts.isStringLiteralLike(second)) return second;
  if (ts.isStringLiteralLike(first) && keyName.test(first.text)) return first;
  return second;
}

const axeModule = /^(?:@axe-core\/|axe-core(?:\/|$))/u;

function allTypeOnly(elements) {
  return elements.length > 0 && elements.every((element) => element.isTypeOnly);
}

function isTypeOnly(declaration) {
  if (declaration.isTypeOnly || declaration.importClause?.isTypeOnly) return true;
  const exported = declaration.exportClause;
  if (exported) return ts.isNamedExports(exported) && allTypeOnly(exported.elements);
  const clause = declaration.importClause;
  const bindings = clause?.namedBindings;
  return Boolean(
    clause &&
      !clause.name &&
      bindings &&
      ts.isNamedImports(bindings) &&
      allTypeOnly(bindings.elements),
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

// The statement before the one holding this node. A node inside a callback
// has none there, so a press or read deferred into a callback is not excused
// by the wait before it.
function previousStatement(node) {
  let statement = node;
  while (
    statement.parent &&
    !ts.isBlock(statement.parent) &&
    !ts.isSourceFile(statement.parent)
  ) {
    statement = statement.parent;
    if (ts.isFunctionLike(statement)) return;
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

function isTrialClick(call, receiver, file) {
  return Boolean(
    call &&
      ts.isCallExpression(call) &&
      member(call.expression) === "click" &&
      call.expression.expression.getText(file) === receiver &&
      call.arguments.some(
        (argument) =>
          ts.isObjectLiteralExpression(argument) &&
          argument.properties.some(
            (property) =>
              ts.isPropertyAssignment(property) &&
              property.name.getText(file) === "trial" &&
              property.initializer.kind === ts.SyntaxKind.TrueKeyword,
          ),
      ),
  );
}

// Release drivers wait with a trial click on the same locator right before
// locator.press, as a statement or as the previous step of a .then chain.
function releaseDriverTrialFirst(path, file, call) {
  if (!path.startsWith("scripts/release/")) return false;
  const receiver = call.expression.expression.getText(file);
  if (isTrialClick(awaitedCall(previousStatement(call)), receiver, file)) {
    return true;
  }
  const callback = call.parent;
  const then = callback?.parent;
  if (
    !ts.isArrowFunction(callback) ||
    callback.body !== call ||
    !ts.isCallExpression(then) ||
    member(then.expression) !== "then"
  ) {
    return false;
  }
  const previous = then.expression.expression;
  if (isTrialClick(previous, receiver, file)) return true;
  const step =
    ts.isCallExpression(previous) && member(previous.expression) === "then"
      ? previous.arguments[0]
      : undefined;
  return Boolean(
    step && ts.isArrowFunction(step) && isTrialClick(step.body, receiver, file),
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
        method === "press" &&
        member(node.expression.expression) !== "keyboard" &&
        mayActivate(pressedKey(node)) &&
        !releaseDriverTrialFirst(path, file, node)
      ) {
        report(
          node,
          "Use pressWhenReady to wait for keyboard activation to be actionable.",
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

// Every rule needs one of these tokens in the source: axe module names and
// AxeBuilder contain "axe", measurements call boundingBox, and the keyboard,
// locator and file-chooser rules all need a press call. A file without them
// cannot violate a rule, and every file with them is checked.
const guardedTokens = ["axe", "boundingBox", "\\bpress\\b"];
const guardedOperation = new RegExp(guardedTokens.join("|"), "iu");

test("guard selects wrapper modules by what they do, pinned per token", () => {
  const press = "Use pressWhenReady to wait for keyboard activation to be actionable.";
  // Each wrapper contains exactly one token, so dropping or changing any
  // token fails here instead of silently leaving files unchecked.
  const wrappers = [
    [
      "axe",
      "tests/support/audit.mjs",
      `import AxeBuilder from "@axe-core/playwright";
export const audit = (page) => new AxeBuilder({ page }).analyze();`,
      [
        "tests/support/audit.mjs:1:24 Import axe only through axeOnReady so every audit waits for the page to settle.",
        "tests/support/audit.mjs:2:32 Use axeOnReady to wait for the audit scope and page to settle.",
      ],
    ],
    [
      "boundingBox",
      "tests/support/measure.mjs",
      `export const measure = (element) => element.boundingBox();`,
      [
        "tests/support/measure.mjs:1:37 Use readyBoundingBox to measure a visible, stable element.",
      ],
    ],
    [
      "\\bpress\\b",
      "tests/support/press.mjs",
      `export const go = (element) => element.press("Enter");`,
      [`tests/support/press.mjs:1:32 ${press}`],
    ],
    [
      "\\bpress\\b",
      "tests/support/activate.mjs",
      `export async function activate(page, element) {
  await element.focus();
  await page.keyboard.press("Space");
}`,
      [`tests/support/activate.mjs:2:9 ${press}`],
    ],
  ];
  for (const [token, path, source, expected] of wrappers) {
    assert(guardedOperation.test(source), `${path} not selected by the scan`);
    assert.deepEqual(
      guardedTokens.filter((candidate) =>
        new RegExp(candidate, "iu").test(source),
      ),
      [token],
      `${path} must be selected by ${token} alone`,
    );
    assert.deepEqual(violationsIn(path, source), expected);
  }
  assert.deepEqual(
    [...new Set(wrappers.map(([token]) => token))],
    guardedTokens,
    "Every selection token needs a wrapper that only it selects",
  );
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
export { type Spec, type Rule } from "axe-core";
type Audit = import("@axe-core/playwright").default;
function check(pkg: { name: string }, deps: string[]) {
  assert.equal(pkg.name, "axe-core");
  return deps.includes("@axe-core/playwright");
}`;
  assertReady(violationsIn("tests/types.test.ts", typed));
  const loaded = `const a = require("axe-core");
const b = require.resolve("axe-core/axe.min.js");
import c = require("@axe-core/playwright");
export { default as Wrapped, type Spec } from "@axe-core/playwright";`;
  assert.equal(violationsIn("tests/loaded.test.ts", loaded).length, 4);
});

test("guard rejects locator presses without a readiness wait", () => {
  const unready = `async function journey(page, frame, button, box, key, options) {
  await button.press("Enter");
  await box.press('Space');
  await button.focus().then(() => button.press("Enter"));
  await page.press("#save", "Enter");
  await frame.press("#save", " ");
  await button.press(key);
  await button.press(" ", { delay: 10 });
  await button.press("Enter", options);
  await button.press(key, options);
  await page.press("#save", key);
}`;
  const press = "Use pressWhenReady to wait for keyboard activation to be actionable.";
  const violations = violationsIn("tests/press.test.mjs", unready);
  assert.deepEqual(violations, [
    `tests/press.test.mjs:2:9 ${press}`,
    `tests/press.test.mjs:3:9 ${press}`,
    `tests/press.test.mjs:4:35 ${press}`,
    `tests/press.test.mjs:5:9 ${press}`,
    `tests/press.test.mjs:6:9 ${press}`,
    `tests/press.test.mjs:7:9 ${press}`,
    `tests/press.test.mjs:8:9 ${press}`,
    `tests/press.test.mjs:9:9 ${press}`,
    `tests/press.test.mjs:10:9 ${press}`,
    `tests/press.test.mjs:11:9 ${press}`,
  ]);
  assert.throws(() => assertReady(violations), { code: "ERR_ASSERTION" });
  const focusedKey = `async function journey(page, button, key) {
  await button.focus();
  await page.keyboard.press(key);
}`;
  assert.deepEqual(violationsIn("tests/key.test.mjs", focusedKey), [
    `tests/key.test.mjs:2:9 ${press}`,
  ]);
  const ready = `async function journey(page, button, key, options) {
  await pressWhenReady(button, "Enter");
  await pressWhenReady(button, "Space", { alreadyFocused: true });
  await pressWhenReady(button, " ");
  await pressWhenReady(button, key);
  await button.press("Tab");
  await button.press("Escape");
  await button.press("ArrowDown", { delay: 10 });
  await button.press("Tab", options);
  await button.press("Shift+Tab", options);
  await page.press("#search", "Tab");
  await page.keyboard.press(key);
}`;
  assertReady(violationsIn("tests/press.test.mjs", ready));
  const driver = `async function driver(wait, a, b) {
  await a.focus();
  await a.click({ trial: true });
  await a.press("Enter");
  await b.click({ trial: true });
  await a.press("Space");
  await b.press("Enter");
  await Promise.all([wait, a.focus().then(() => a.click({ trial: true })).then(() => a.press("Enter"))]);
  await Promise.all([wait, b.focus().then(() => b.press("Enter"))]);
  await Promise.all([wait, b.click({ trial: false }).then(() => b.press("Enter"))]);
  await b.click({ trial: true });
  await Promise.all([wait, b.focus().then(() => b.press("Enter"))]);
}`;
  assert.deepEqual(violationsIn("scripts/release/press.mjs", driver), [
    `scripts/release/press.mjs:6:9 ${press}`,
    `scripts/release/press.mjs:7:9 ${press}`,
    `scripts/release/press.mjs:9:49 ${press}`,
    `scripts/release/press.mjs:10:65 ${press}`,
    `scripts/release/press.mjs:12:49 ${press}`,
  ]);
  assert.equal(violationsIn("tests/press.test.mjs", driver).length, 7);
});

test("release-driver waits do not excuse a press or read deferred into a callback", () => {
  const deferred = `async function driver(later, a) {
  await a.click({ trial: true });
  await later(() => a.press("Enter"));
  await a.click({ trial: true });
  await later(async () => { await a.press("Space"); });
  await a.scrollIntoViewIfNeeded();
  await later(() => a.boundingBox());
  await later(async () => { await a.click({ trial: true }); await a.press("Enter"); });
  await later(async () => { await a.scrollIntoViewIfNeeded(); const box = (await a.boundingBox()).width; });
}`;
  const press = "Use pressWhenReady to wait for keyboard activation to be actionable.";
  assert.deepEqual(violationsIn("scripts/release/deferred.mjs", deferred), [
    `scripts/release/deferred.mjs:3:21 ${press}`,
    `scripts/release/deferred.mjs:5:35 ${press}`,
    "scripts/release/deferred.mjs:7:21 Use readyBoundingBox to measure a visible, stable element.",
  ]);
  assert.equal(violationsIn("tests/deferred.test.mjs", deferred).length, 5);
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
    "scripts/release/simulation-tenant-navigation.mjs",
    "scripts/release/meta-routing-setup-journey.mjs",
    "tests/support/workspace-picker.fixture.mjs",
    "scripts/ui-controls.mjs",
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

const capturePrelude = `import { expect, test, type BrowserContext, type ElementHandle, type Locator, type Page } from "@playwright/test";
declare const page: Page, invitePage: Page, context: BrowserContext, panel: Locator, handle: ElementHandle;`;
const captureFixture = "tests/e2e/sample-screenshot.spec.ts";
const rawViewportCaptures = (source, path = captureFixture) =>
  screenshotFindings(new Map([[path, `${capturePrelude}\n${source}`]]));

function rejectedLines(source, expected) {
  assert.deepEqual(
    rawViewportCaptures(source).map(finding => Number(finding.split(":")[1]) - 2),
    expected,
  );
}

test("viewport capture guard rejects a raw viewport page screenshot", () => {
  rejectedLines(`declare const captureViewport: (page: Page, subject: Locator, details?: Locator[], options?: object) => Promise<unknown>;
await page.screenshot();
await page.screenshot({ path: "frame.png" });
await page.screenshot({ fullPage: false });
await page.screenshot({ fullPage: true, path: "page.png" });
await panel.screenshot();
await captureViewport(page, panel, [panel], { path: "frame.png" });`, [2, 3, 4, 5]);
});

test("viewport capture guard finds a Page screenshot under any receiver", () => {
  rejectedLines(`class Tab { constructor(readonly page: Page) {} shoot() { return this.page.screenshot(); } }
test("sample", async ({ page: tab }) => {
  await invitePage.screenshot();
  await context.pages()[0].screenshot({ path: "first.png" });
  await tab.screenshot();
  await tab["screenshot"]({ fullPage: false });
  await expect(tab).toHaveScreenshot("frame.png");
  const shoot = invitePage.screenshot;
  await panel.screenshot();
  await handle.screenshot();
  await expect(panel).toHaveScreenshot("panel.png");
});`, [1, 3, 4, 5, 6, 7, 8]);
});

test("viewport capture guard catches indirect and unresolved screenshot access", () => {
  rejectedLines(`const key = "screenshot";
const shoot = page.screenshot;
await page.screenshot.call(page);
await page.screenshot.apply(page, []);
await page[\`screenshot\`]();
await page[key]();
await page[key].apply(page, []);
const { screenshot: detached } = page; await detached.call(page);
const { [key]: computed } = page; await computed.apply(page, []);
await Reflect.get(page, key).call(page);
let assigned; ({ screenshot: assigned } = page); await assigned.call(page);
declare const dynamic: string;
await page[dynamic]();
await (page as any).screenshot();
const alias = panel; await alias[key]();`, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14]);
});

test("viewport capture guard checks the origin of elements and Playwright assertions", () => {
  rejectedLines(`declare const choice: boolean;
const narrowed: Pick<Locator, "screenshot"> = page;
await narrowed.screenshot();
await (page as unknown as Locator).screenshot();
await (page as unknown as ElementHandle).screenshot();
const { toHaveScreenshot: detached } = expect(page); await detached();
const matcher = expect(page).toHaveScreenshot; await matcher.call(expect(page));
const matcherKey = "toHaveScreenshot"; await expect(page)[matcherKey]();
const wrong = (_subject: Locator) => expect(page);
await wrong(panel).toHaveScreenshot();
const wrap = (subject: Locator | Page) => expect(subject);
await wrap(page).toHaveScreenshot();
declare const mystery: ReturnType<typeof expect>;
await mystery.toHaveScreenshot();
const genuine = choice ? panel : handle; await genuine.screenshot();
const structural: Pick<Locator, "screenshot"> = panel; await structural.screenshot();
const alias = expect; const match = alias(panel); await match.toHaveScreenshot();
await expect.soft(panel).not.toHaveScreenshot();
await wrap(panel).toHaveScreenshot();
const makeFake = (): Locator => page as unknown as Locator; await makeFake().screenshot();`,
  [3, 4, 5, 6, 7, 8, 10, 12, 14, 20]);
});

test("viewport capture guard allows a full-page frame only where the document is the subject", () => {
  rejectedLines(`const documentOptions = { fullPage: true, scale: "css" } as const;
await page.screenshot({ fullPage: true });
await page.screenshot({ ...documentOptions, path: "page.png" });
await page.screenshot({ ...documentOptions, fullPage: false });`, [2, 3, 4]);

  const path = "tests/e2e/public-site.spec.ts";
  const named = (receiver, options) => `await /* capture: incomplete-invitation */ ${receiver}.screenshot(${options});`;
  const valid = [
    "{ fullPage: true }",
    "{ fullPage }",
    "{ fullPage: fullPage }",
    "{ fullPage: true as const }",
    "{ ...documentOptions }",
    "{ ...unknown, [property]: true }",
  ];
  const invalid = [
    "{ fullPage: true, [property]: false }",
    "{ fullPage: true, ...unknown }",
    "{ fullPage: true, [unresolved]: false }",
    "{ fullPage: asserted }",
  ];
  const prelude = `const fullPage = true, property = "fullPage", asserted = false as unknown as true;
const documentOptions = { fullPage: true, scale: "css" } as const;
declare const unknown: Record<string, boolean>, unresolved: string;
declare const untyped: any;`;
  for (const options of valid) {
    assert.deepEqual(rawViewportCaptures(`${prelude}\n${named("page", options)}`, path), [], options);
  }
  for (const options of invalid) {
    assert.equal(rawViewportCaptures(`${prelude}\n${named("page", options)}`, path).length, 2, options);
  }
  assert.equal(rawViewportCaptures(`${prelude}\n${named("untyped", valid[0])}`, path).length, 2);
  assert.match(rawViewportCaptures("", path)[0], /missing approved capture incomplete-invitation/u);
  assert.match(rawViewportCaptures(`await page.screenshot({ fullPage: true });`, path)[1], /missing approved capture/u);
  assert.equal(rawViewportCaptures(`${named("page", valid[0])}\n${named("page", valid[0])}`, path).length, 1);
  assert.equal(rawViewportCaptures(`await /* capture: incomplete-invitation */ expect(page).toHaveScreenshot("invitation.png", { fullPage: true });`, path).length, 0);
});

test("viewport capture guard follows a re-export to an unchecked JS helper", () => {
  const roots = ["tests/e2e/screenshot-entry.mts", "tests/e2e/screenshot-component.tsx",
    "tests/e2e/screenshot-common.cjs"];
  const sources = new Map([
    [roots[0], 'import { capture } from "../helpers/screenshot-barrel.mjs"; export { capture };'],
    [roots[1], 'import type { Page } from "@playwright/test"; export const capture = (page: Page) => page.screenshot();'],
    [roots[2], 'module.exports = page => page.screenshot();'],
    ["tests/helpers/screenshot-barrel.mjs", 'export { capture } from "./screenshot-inner.mjs";'],
    ["tests/helpers/screenshot-inner.mjs", 'export function capture(browserTab) { return browserTab.screenshot(); }'],
  ]);
  assert.deepEqual(screenshotFindings(sources, { roots }).map(line => line.split(":")[0]).sort(),
    [roots[1], roots[2], "tests/helpers/screenshot-inner.mjs"].sort());
});

test("viewport capture guard rejects drift and unlisted captures in bound drivers", () => {
  const [path, entry] = Object.entries(boundDriverCaptures).find(([name]) => name.endsWith("access-ui.mjs"));
  const source = "async function include(page) { await page.screenshot(); }";
  const exact = Array.from({ length: entry.count }, (_, i) => source.replace("include", `include${i}`)).join("\n");
  const scan = (body, file = path) => screenshotFindings(new Map([[file, body]]));
  assert.deepEqual(scan(exact), []);
  assert.match(scan(source)[0], /boundDriverCaptures requires 4/u);
  assert.match(scan(`${exact}\n${source}`)[0], /has 5 captures/u);
  assert.match(scan(source, "scripts/release/unlisted-driver.mjs")[0], /Use captureViewport/u);
});

for (const [kind, producer] of [
  ["standalone .mjs", "tests/group-inbox-browser.mjs"],
  ["release driver", "scripts/release/access-ui.mjs"],
]) {
  test(`viewport guard includes a ${kind} producer`, () => {
    assert(screenshotSources().has(producer), `Screenshot producer is outside the guard: ${producer}`);
    const unchecked = "export async function capture(page) { await page.screenshot(); }";
    assert.match(screenshotFindings(new Map([[producer, unchecked]]), { bound: {} })[0],
      /Use captureViewport/u);
  });
}

test("every repository viewport capture asserts its subject or has an explicit exception", () => {
  assert.deepEqual(screenshotFindings(screenshotSources(), { repository: true }), []);
});
