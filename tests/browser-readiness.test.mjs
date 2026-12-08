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

// A viewport screenshot holds only what is on screen, so every Page screenshot
// in tests/e2e and tests/visual goes through captureViewport, which scrolls to
// the frame's subject and asserts that it and its details are in the viewport
// (#1450). The guard resolves each receiver's type, so a Page under any name
// counts: `invitePage`, `this.page`, `context.pages()[0]` or a destructured
// fixture, and `expect(page).toHaveScreenshot()` too. Only Playwright Locator
// and ElementHandle screenshots, which contain their element, pass. A receiver
// whose type does not resolve fails closed.
const viewportCaptureHelper = "tests/e2e/viewport-capture.ts";
const captureRoots = ["tests/e2e", "tests/visual"];
const elementScreenshots = new Set(["Locator", "ElementHandle"]);
const viewportMessage =
  "Use captureViewport so the frame proves its subject is on screen.";
const fullPageMessage =
  "Use captureViewport: a full-page frame still cuts off a subject inside an inner scroller. List the file in documentCaptures only when the subject is the whole document.";

// A full-page frame still cuts off content inside an inner scroller, such as a
// modal body or a table scroller. The in-viewport check in captureViewport
// fails on that clipping, so a full-page Page capture is allowed only where its
// subject is the whole document. Each file names how many it holds and why.
const documentCaptures = new Map([
  ["tests/e2e/keycloak-signin.spec.ts", { count: 2, reason: "Each sign-in state and its open preference menu are the page." }],
  ["tests/e2e/operations-screenshots.fixture.ts", { count: 2, reason: "List screens are captured from the top, and the routing field reference measures field ink in page coordinates." }],
  ["tests/e2e/public-site.spec.ts", { count: 1, reason: "The incomplete-invitation page is the subject." }],
  ["tests/e2e/workspace-access.fixture.ts", { count: 1, reason: "The support-scope routing editor is a panel in the page flow." }],
  ["tests/visual/storybook-ci.spec.ts", { count: 5, reason: "Each story renders as the document of its canvas." }],
]);

const captureRepoRoot = fileURLToPath(new URL("../", import.meta.url)).replaceAll(
  "\\",
  "/",
);
let captureOptions;

// One program over the given sources, with the repository's compiler options,
// so imports such as @playwright/test resolve to their declared types.
function captureProgram(sources) {
  if (!captureOptions) {
    const { config } = ts.readConfigFile(
      join(captureRepoRoot, "tsconfig.json"),
      ts.sys.readFile,
    );
    captureOptions = {
      ...ts.convertCompilerOptionsFromJson(
        config.compilerOptions,
        captureRepoRoot,
      ).options,
      incremental: false,
      noEmit: true,
    };
  }
  const host = ts.createCompilerHost(captureOptions, true);
  const { fileExists, getSourceFile, readFile } = host;
  host.fileExists = (name) => sources.has(name) || fileExists.call(host, name);
  host.readFile = (name) => sources.get(name) ?? readFile.call(host, name);
  host.getSourceFile = (name, version, ...rest) =>
    sources.has(name)
      ? ts.createSourceFile(name, sources.get(name), version, true)
      : getSourceFile.call(host, name, version, ...rest);
  return ts.createProgram([...sources.keys()], captureOptions, host);
}

// True only when every possible receiver is a Playwright Locator or
// ElementHandle, whose screenshot holds the element itself.
function isElementCapture(checker, receiver) {
  const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
  return (type.isUnion() ? type.types : [type]).every((part) => {
    const declarations =
      checker.getPropertyOfType(part, "screenshot")?.declarations ?? [];
    return (
      declarations.length > 0 &&
      declarations.every(
        (declaration) =>
          ts.isInterfaceDeclaration(declaration.parent) &&
          elementScreenshots.has(declaration.parent.name.text) &&
          /[\\/]playwright(?:-core)?[\\/]/u.test(
            declaration.getSourceFile().fileName,
          ),
      )
    );
  });
}

function isTrueType(checker, type) {
  return (
    (type.flags & ts.TypeFlags.BooleanLiteral) !== 0 &&
    checker.typeToString(type) === "true"
  );
}

// True only when the options' fullPage resolves to the literal true. The last
// property or spread that sets it wins; an unresolved spread counts as false.
function isFullPage(checker, options) {
  if (!ts.isObjectLiteralExpression(options)) {
    const type = checker.getTypeAtLocation(options);
    const fullPage = checker.getPropertyOfType(type, "fullPage");
    return Boolean(
      fullPage &&
        isTrueType(checker, checker.getTypeOfSymbolAtLocation(fullPage, options)),
    );
  }
  for (const property of [...options.properties].reverse()) {
    if (ts.isSpreadAssignment(property)) {
      const type = checker.getTypeAtLocation(property.expression);
      if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
      const fullPage = checker.getPropertyOfType(type, "fullPage");
      if (fullPage) {
        return isTrueType(
          checker,
          checker.getTypeOfSymbolAtLocation(fullPage, property.expression),
        );
      }
    } else if (
      property.name &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === "fullPage"
    ) {
      return (
        ts.isPropertyAssignment(property) &&
        property.initializer.kind === ts.SyntaxKind.TrueKeyword
      );
    }
  }
  return false;
}

// The value under test in expect(value).toHaveScreenshot(), through .not and
// expect.soft().
function expectedValue(expression) {
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === "not")
    return expectedValue(expression.expression);
  if (ts.isCallExpression(expression)) return expression.arguments[0];
}

// Each Page capture in source order, with whether it is full-page.
function pageCaptures(file, checker) {
  const captures = [];
  function add(node, call) {
    captures.push({
      node,
      fullPage: Boolean(
        call?.arguments.some((options) => isFullPage(checker, options)),
      ),
    });
  }
  function visit(node) {
    if (
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      member(node) === "screenshot" &&
      !isElementCapture(checker, node.expression)
    ) {
      const called =
        ts.isCallExpression(node.parent) && node.parent.expression === node;
      add(called ? node.parent : node, called ? node.parent : undefined);
    }
    if (
      ts.isCallExpression(node) &&
      member(node.expression) === "toHaveScreenshot"
    ) {
      const value = expectedValue(node.expression.expression);
      if (!value || !isElementCapture(checker, value)) add(node, node);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return captures;
}

// Findings for the given repository-relative paths and their source text.
function pageCaptureFindings(sources) {
  const names = new Map(
    [...sources.keys()].map((path) => [`${captureRepoRoot}${path}`, path]),
  );
  const program = captureProgram(
    new Map([...names].map(([name, path]) => [name, sources.get(path)])),
  );
  const checker = program.getTypeChecker();
  return [...names].flatMap(([name, path]) => {
    const file = program.getSourceFile(name);
    const at = (node) => {
      const { line, character } = file.getLineAndCharacterOfPosition(
        node.getStart(file),
      );
      return `${path}:${line + 1}:${character + 1}`;
    };
    const captures = pageCaptures(file, checker);
    const fullPage = captures.filter((capture) => capture.fullPage);
    const listed = documentCaptures.get(path);
    if (!listed) {
      return captures.map(
        (capture) =>
          `${at(capture.node)} ${capture.fullPage ? fullPageMessage : viewportMessage}`,
      );
    }
    return [
      ...captures
        .filter((capture) => !capture.fullPage)
        .map((capture) => `${at(capture.node)} ${viewportMessage}`),
      ...(fullPage.length === listed.count
        ? []
        : [
            `${path} has ${fullPage.length} full-page captures and documentCaptures lists ${listed.count} (${listed.reason}). Use captureViewport unless the subject is the whole document.`,
          ]),
    ];
  });
}

function rawViewportCaptures(path, source) {
  return pageCaptureFindings(new Map([[path, source]]));
}

test("viewport capture guard rejects a raw viewport page screenshot", () => {
  const source = `import type { Locator, Page } from "@playwright/test";
declare const page: Page, section: Locator, table: Locator, row: Locator, captureViewport: (page: Page, subject: Locator, details?: Locator[], options?: object) => Promise<unknown>;
await page.screenshot();
await page.screenshot({ path: "frame.png" });
await page.screenshot({ fullPage: false });
await page.screenshot({ fullPage: true, path: "page.png" });
await section.screenshot();
await captureViewport(page, table, [row], { path: "frame.png" });`;
  assert.deepEqual(rawViewportCaptures("tests/e2e/sample.spec.ts", source), [
    "tests/e2e/sample.spec.ts:3:7 Use captureViewport so the frame proves its subject is on screen.",
    "tests/e2e/sample.spec.ts:4:7 Use captureViewport so the frame proves its subject is on screen.",
    "tests/e2e/sample.spec.ts:5:7 Use captureViewport so the frame proves its subject is on screen.",
    `tests/e2e/sample.spec.ts:6:7 ${fullPageMessage}`,
  ]);
});

test("viewport capture guard finds a Page screenshot under any receiver", () => {
  const source = `import { expect, test, type BrowserContext, type ElementHandle, type Locator, type Page } from "@playwright/test";
declare const invitePage: Page, context: BrowserContext, panel: Locator, handle: ElementHandle;
class Tab { constructor(readonly page: Page) {} shoot() { return this.page.screenshot(); } }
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
});`;
  const message = "Use captureViewport so the frame proves its subject is on screen.";
  assert.deepEqual(rawViewportCaptures("tests/visual/sample.spec.ts", source), [
    `tests/visual/sample.spec.ts:3:66 ${message}`,
    `tests/visual/sample.spec.ts:5:9 ${message}`,
    `tests/visual/sample.spec.ts:6:9 ${message}`,
    `tests/visual/sample.spec.ts:7:9 ${message}`,
    `tests/visual/sample.spec.ts:8:9 ${message}`,
    `tests/visual/sample.spec.ts:9:9 ${message}`,
    `tests/visual/sample.spec.ts:10:17 ${message}`,
  ]);
});

test("viewport capture guard allows a full-page frame only where the document is the subject", () => {
  const source = `import type { Page } from "@playwright/test";
declare const page: Page;
const documentOptions = { fullPage: true, scale: "css" } as const;
await page.screenshot({ fullPage: true });
await page.screenshot({ ...documentOptions, path: "page.png" });
await page.screenshot({ ...documentOptions, fullPage: false });`;
  const fullPage =
    "Use captureViewport: a full-page frame still cuts off a subject inside an inner scroller. List the file in documentCaptures only when the subject is the whole document.";
  assert.deepEqual(rawViewportCaptures("tests/e2e/sample.spec.ts", source), [
    `tests/e2e/sample.spec.ts:4:7 ${fullPage}`,
    `tests/e2e/sample.spec.ts:5:7 ${fullPage}`,
    "tests/e2e/sample.spec.ts:6:7 Use captureViewport so the frame proves its subject is on screen.",
  ]);

  const listed = `import type { Page } from "@playwright/test";
declare const page: Page;
await page.screenshot({ fullPage: true });`;
  assert.deepEqual(rawViewportCaptures("tests/e2e/public-site.spec.ts", listed), []);
  assert.deepEqual(
    rawViewportCaptures(
      "tests/e2e/public-site.spec.ts",
      `${listed}\nawait page.screenshot({ fullPage: true });`,
    ),
    [
      "tests/e2e/public-site.spec.ts has 2 full-page captures and documentCaptures lists 1 (The incomplete-invitation page is the subject.). Use captureViewport unless the subject is the whole document.",
    ],
  );
});

test("every viewport capture in tests/e2e and tests/visual asserts its subject is on screen", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const paths = captureRoots
    .flatMap((captureRoot) =>
      globSync(`${captureRoot}/**/*.{ts,js,mjs}`, { cwd: root }),
    )
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path !== viewportCaptureHelper)
    .sort();
  for (const expected of [
    "tests/e2e/team-actions.fixture.ts",
    "tests/visual/storybook-ci.spec.ts",
    ...documentCaptures.keys(),
  ]) {
    assert(paths.includes(expected), `${expected} is not among the scanned captures`);
  }
  assert.match(
    readFileSync(join(root, viewportCaptureHelper), "utf8"),
    /toBeInViewport\(\)/u,
  );
  const raw = pageCaptureFindings(
    new Map(
      paths.map((path) => [path, readFileSync(join(root, path), "utf8")]),
    ),
  );
  assert.deepEqual(raw, []);
});

for (const [kind, producer] of [
  ["standalone .mjs", "tests/group-inbox-browser.mjs"],
  ["release driver", "scripts/release/access-ui.mjs"],
]) {
  test(`viewport guard includes a ${kind} producer`, () => {
    const scanned = captureRoots.flatMap((captureRoot) =>
      globSync(`${captureRoot}/**/*.{ts,js,mjs}`, { cwd: captureRepoRoot }),
    );
    assert(scanned.includes(producer), `Screenshot producer is outside the guard: ${producer}`);
  });
}
