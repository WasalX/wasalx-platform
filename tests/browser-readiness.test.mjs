import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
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

const root = fileURLToPath(new URL("../", import.meta.url));
const normalized = path => path.replaceAll("\\", "/");
const sharedCapture = "tests/helpers/browser-readiness.mjs";
const screenshotMethods = ["screenshot", "toHaveScreenshot"];
const scriptFile = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const externalPath = /(?:^|\/)(?:node_modules|vendor|vendored|dist|build|output|coverage|storybook-static|\.next)(?:\/|$)/u;

function screenshotSources() {
  const paths = new Set(execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, encoding: "utf8", env: { ...process.env, TZ: "UTC" },
  }).split("\0"));
  return new Map([...paths].filter(path => scriptFile.test(path) && !externalPath.test(path))
    .map(path => [path, readFileSync(join(root, path), "utf8")]));
}

const documentCaptures = {
  "tests/e2e/keycloak-signin.spec.ts": {
    "sign-in-state": "The authentication document is the subject",
    "sign-in-menu": "The authentication document and preference menu are the subject",
  },
  "tests/e2e/public-site.spec.ts": {
    "incomplete-invitation": "The incomplete-invitation document is the subject",
  },
  "tests/e2e/operations-screenshots.fixture.ts": {
    "operations-list": "The list document is the subject",
    "routing-pixel-reference": "Full-page pixels in document coordinates measure routing-field ink",
    "routing-editor-pixels": "Full-page pixels in document coordinates measure live routing-field ink",
  },
  "tests/visual/storybook-ci.spec.ts": {
    "story-recovery": "The ready or recovered story is the canvas document",
    "story-canvas": "The entire isolated story canvas is the subject",
    "story-rtl-baseline": "The entire isolated canvas is compared with its RTL baseline",
    "signup-pending-canvas": "The pending-authorization story is the canvas document",
    "signup-ready-canvas": "The ready-authorization story is the canvas document",
  },
};
const nonDesignCaptures = {
  "tests/zammad-image-browser-compat.test.mjs": {
    "desktop-ticket-failure": "Diagnostic screenshot on failure",
    "mobile-ticket-failure": "Diagnostic screenshot on failure",
    "native-groups-failure": "Diagnostic screenshot on failure",
  },
};
const simulationRoster = "Selected simulation manifest files (recursive stage imports)";
const boundDriverCaptures = {
  "scripts/release/access-ui.mjs": { count: 4, roster: "P10 driverFiles and composed P09/P11 roster", issue: 1484 },
  "scripts/release/simulation-direct-quality.mjs": { count: 1, roster: simulationRoster, issue: 1484 },
  "scripts/release/simulation-meta-status.mjs": { count: 1, roster: simulationRoster, issue: 1484 },
  "scripts/release/simulation-native-mail-browser.mjs": { count: 1, roster: simulationRoster, issue: 1484 },
  "scripts/release/simulation-pinned-media.mjs": { count: 1, roster: simulationRoster, issue: 1484 },
};

let options;
const declarationFiles = new Map();
function createProgram(sources, roots) {
  if (!options) {
    const { config, error } = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
    assert(!error, "Cannot read compiler options for screenshot guard");
    options = { ...ts.convertCompilerOptionsFromJson(config.compilerOptions, root).options,
      allowJs: true, checkJs: true, incremental: false, noEmit: true };
  }
  const host = ts.createCompilerHost(options, true);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = path => sources.has(path) || fileExists(path);
  host.readFile = path => sources.get(path) ?? readFile(path);
  host.getSourceFile = (path, version, ...rest) => {
    if (sources.has(path)) return ts.createSourceFile(path, sources.get(path), version, true);
    if (declarationFiles.has(path)) return declarationFiles.get(path);
    const file = getSourceFile(path, version, ...rest);
    if (file?.isDeclarationFile) declarationFiles.set(path, file);
    return file;
  };
  return ts.createProgram(roots, options, host);
}

const fromPlaywright = declaration => declaration &&
  /[\\/]playwright(?:-core)?[\\/]types[\\/]/u.test(declaration.getSourceFile().fileName);
const browserTypes = new Set(["Page", "Frame", "Locator", "FrameLocator", "ElementHandle", "JSHandle"]);
const unwrap = node => {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node))) node = node.expression;
  return node;
};

function inspect(file, path, checker, bound) {
  const findings = [];
  const allowed = { ...documentCaptures[path], ...nonDesignCaptures[path] };
  const seenSites = new Set();
  let boundCount = 0;
  const report = (node, message) => {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    findings.push(`${path}:${line + 1}:${character + 1} ${message}`);
  };
  function declaration(node) {
    if (node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
      return checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration;
    }
    let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node);
    if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration;
  }
  function constant(node) {
    const value = declaration(node);
    if (value && ts.isVariableDeclaration(value) && value.parent.flags & ts.NodeFlags.Const) return value.initializer;
  }
  function literal(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return;
    seen = new Set(seen).add(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = literal(node.left, seen);
      const right = literal(node.right, seen);
      if (typeof left === "string" && typeof right === "string") return left + right;
    }
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) {
        const part = literal(span.expression, seen);
        if (part === undefined) return;
        value += String(part) + span.literal.text;
      }
      return value;
    }
    return literal(constant(node), seen);
  }
  function key(name) {
    if (!name) return;
    if (ts.isIdentifier(name)) return name.text;
    return literal(ts.isComputedPropertyName(name) ? name.expression : name);
  }
  const accessName = node => ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) ? literal(node.argumentExpression) : undefined;
  let identifiers;
  function references(declared) {
    if (!identifiers) {
      identifiers = new Map();
      function collect(node) {
        if (ts.isIdentifier(node)) {
          if (!identifiers.has(node.text)) identifiers.set(node.text, []);
          identifiers.get(node.text).push(node);
        }
        ts.forEachChild(node, collect);
      }
      collect(file);
    }
    return (identifiers.get(declared.name.text) ?? []).filter(node => node !== declared.name && declaration(node) === declared);
  }
  // A const binding can still hold a mutable object. Trace a record only when
  // its uses cannot change its properties or escape to code that could.
  function unescapedConstant(node, readOnlyUse) {
    const declared = declaration(node);
    const initializer = constant(node);
    if (!initializer || declared.getSourceFile() !== file || !ts.isIdentifier(declared.name) ||
      ts.getCombinedModifierFlags(declared.parent.parent) & ts.ModifierFlags.Export) return;
    if (references(declared).every(readOnlyUse)) return initializer;
  }
  function optionUse(node) {
    const parent = node.parent;
    if (ts.isSpreadAssignment(parent)) return true;
    if (!ts.isCallExpression(parent)) return false;
    if (parent.arguments.includes(node) && screenshotMethods.includes(accessName(parent.expression))) return true;
    if (parent.arguments[3] !== node) return false;
    const helper = declaration(unwrap(parent.expression));
    return helper?.name?.getText() === "captureViewport" &&
      normalized(relative(root, helper.getSourceFile().fileName)) === sharedCapture;
  }
  const unknownOption = Symbol("unknown screenshot option");
  const absentOption = Symbol("absent screenshot option");
  function optionValue(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return unknownOption;
    seen = new Set(seen).add(node);
    if (ts.isVoidExpression(node) || ts.isIdentifier(node) && node.text === "undefined" && !declaration(node)) return undefined;
    return literal(node) ?? optionValue(constant(node), seen);
  }
  function screenshotOption(node, option, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return unknownOption;
    seen = new Set(seen).add(node);
    if (!ts.isObjectLiteralExpression(node)) return screenshotOption(unescapedConstant(node, optionUse), option, seen);
    for (const property of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const value = screenshotOption(property.expression, option, seen);
        if (value !== absentOption) return value;
        continue;
      }
      const name = key(property.name);
      if (name === undefined) return unknownOption;
      if (name !== option) continue;
      if (ts.isPropertyAssignment(property)) return optionValue(property.initializer);
      if (ts.isShorthandPropertyAssignment(property)) {
        const declared = checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration;
        return declared && ts.isVariableDeclaration(declared) && declared.parent.flags & ts.NodeFlags.Const
          ? optionValue(declared.initializer) : unknownOption;
      }
      return unknownOption;
    }
    return absentOption;
  }
  function writeTarget(node) {
    // An assignment target can also sit inside an assignment pattern.
    for (let target = node, use = target.parent; use; target = use, use = target.parent) {
      if (ts.isDeleteExpression(use) || ts.isPostfixUnaryExpression(use) ||
        ts.isPrefixUnaryExpression(use) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(use.operator)) return true;
      if (ts.isBinaryExpression(use) && use.left === target &&
        use.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        use.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
      if ((ts.isForInStatement(use) || ts.isForOfStatement(use)) && use.initializer === target) return true;
      if (!(ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use) ||
        ts.isParenthesizedExpression(use) || ts.isObjectLiteralExpression(use) ||
        ts.isArrayLiteralExpression(use) || ts.isPropertyAssignment(use) ||
        ts.isAsExpression(use) || ts.isNonNullExpression(use))) break;
    }
    return false;
  }
  function constObject(node) {
    node = unwrap(node);
    if (ts.isObjectLiteralExpression(node)) return node;
    return unwrap(unescapedConstant(node, reference => {
      const parent = reference.parent;
      return isAccess(parent) && parent.expression === reference && !writeTarget(parent) &&
        !(ts.isCallExpression(parent.parent) && parent.parent.expression === parent) ||
        ts.isVariableDeclaration(parent) && ts.isBindingPattern(parent.name) ||
        ts.isCallExpression(parent) && parent.arguments[0] === reference && reflectMember(parent.expression) === "get";
    }));
  }
  function dataField(receiver, name) {
    // Only a record whose source is an ordinary object literal can exempt a
    // field. An apparent type could come from a cast over a browser receiver.
    const object = receiver && constObject(receiver);
    if (!object || !ts.isObjectLiteralExpression(object)) return false;
    for (const field of [...object.properties].reverse()) {
      if (ts.isSpreadAssignment(field) || key(field.name) === undefined) return false;
      if (key(field.name) !== name) continue;
      if (!ts.isPropertyAssignment(field)) return false;
      const type = checker.getTypeAtLocation(unwrap(field.initializer));
      return typeParts(type).every(part => !ambiguous(part) && !part.getCallSignatures().length);
    }
    return false;
  }

  const typeParts = type => type.isUnion() || type.isIntersection() ? type.types : [type];
  const ambiguous = type => Boolean(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter));
  const isAccess = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
  const indirectCall = new Set(["apply", "bind", "call"]);
  const invocation = node => ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
  const hasBrowserType = (node, names = browserTypes) => node && typeParts(checker.getTypeAtLocation(unwrap(node))).some(type => {
    const symbol = type.getSymbol();
    return names.has(symbol?.name) && symbol.declarations.some(fromPlaywright);
  });
  function browserReceiver(node) {
    node = unwrap(node);
    return hasBrowserType(node) || hasBrowserType(constant(node));
  }
  function unknownReceiver(node) {
    return node && path.startsWith("tests/") && typeParts(checker.getTypeAtLocation(unwrap(node))).some(ambiguous);
  }
  function wrappedAccess(node) {
    const inner = node;
    while (node.parent && unwrap(node.parent) === inner) node = node.parent;
    return node;
  }
  function asMethod(node) {
    node = wrappedAccess(node);
    if (invocation(node)) return true;
    const use = node.parent;
    return isAccess(use) && use.expression === node && indirectCall.has(accessName(use));
  }
  function uncheckedMethodRead(node) {
    if (asMethod(node)) return true;
    node = wrappedAccess(node);
    const binding = node.parent;
    if (ts.isVariableDeclaration(binding) && binding.initializer === node && ts.isIdentifier(binding.name)) {
      // A computed method can be extracted before invocation. Reject its
      // escape at this binding, without trying to resolve later aliases.
      return references(binding).some(ref => asMethod(ref) ||
        ts.isVariableDeclaration(ref.parent) && ref.parent.initializer === ref);
    }
    return false;
  }
  function finiteNonCaptureKey(node) {
    const binding = declaration(unwrap(node));
    if (!binding) return false;
    if (ts.isParameter(binding)) {
      const callback = binding.parent;
      const call = callback.parent;
      return callback.parameters[0] === binding && ts.isCallExpression(call) &&
        member(call.expression) === "map" && ts.isArrayLiteralExpression(call.expression.expression) &&
        call.expression.expression.elements.every(row => ts.isStringLiteralLike(row) && !screenshotMethods.includes(row.text));
    }
    const destructured = ts.isBindingElement(binding) && ts.isArrayBindingPattern(binding.parent);
    const variable = destructured ? binding.parent.parent : binding;
    if (!ts.isVariableDeclaration(variable) || !(variable.parent.flags & ts.NodeFlags.Const)) return false;
    const loop = variable.parent.parent;
    if (!ts.isForOfStatement(loop) || !ts.isArrayLiteralExpression(loop.expression)) return false;
    const index = destructured ? binding.parent.elements.indexOf(binding) : undefined;
    return loop.expression.elements.every(row => {
      const value = index === undefined ? row : ts.isArrayLiteralExpression(row) ? row.elements[index] : undefined;
      return value && ts.isStringLiteralLike(value) && !screenshotMethods.includes(value.text);
    });
  }
  function documentPage(node) {
    // A named exception must use a direct Page binding, a Playwright fixture
    // Page, or the result of a Playwright Page factory.
    if (!node || !hasBrowserType(node, new Set(["Page"])) || !ts.isIdentifier(node)) return false;
    const declared = declaration(node);
    if (!declared || !ts.isIdentifier(declared.name) || references(declared).some(writeTarget)) return false;
    if (ts.isBindingElement(declared)) {
      const parameter = declared.parent.parent;
      const call = parameter.parent.parent;
      return ts.isParameter(parameter) && ts.isCallExpression(call) &&
        fromPlaywright(checker.getResolvedSignature(call)?.declaration);
    }
    if (ts.isParameter(declared) || !declared.initializer) return true;
    const value = ts.isAwaitExpression(declared.initializer) ? declared.initializer.expression : declared.initializer;
    return Boolean(constant(node)) && ts.isCallExpression(value) &&
      fromPlaywright(checker.getResolvedSignature(value)?.declaration);
  }
  function approved(node, name, receiver) {
    const call = invocation(node);
    if (!call || !ts.isPropertyAccessExpression(node)) return false;
    const marker = /\/\* capture: ([\w-]+) \*\/\s*$/u.exec(file.text.slice(node.getFullStart(), node.getStart(file)))?.[1];
    if (!marker || !Object.hasOwn(allowed, marker) || seenSites.has(marker)) return false;
    if (Object.hasOwn(nonDesignCaptures[path] ?? {}, marker)) {
      seenSites.add(marker);
      return true;
    }
    const [first, second] = call.arguments;
    let page = receiver;
    let options = first;
    if (name === "toHaveScreenshot") {
      if (!ts.isCallExpression(receiver) || !fromPlaywright(declaration(receiver.expression)) ||
        receiver.expression.getText() !== "expect") return false;
      page = receiver.arguments[0];
      const type = first && checker.getTypeAtLocation(unwrap(first));
      if (type && (type.flags & ts.TypeFlags.StringLike || checker.isArrayType(type) || checker.isTupleType(type))) options = second;
    }
    if (!documentPage(page) || screenshotOption(options, "fullPage") !== true ||
      ["clip", "style", "mask", "maskColor"].some(option => {
        const value = screenshotOption(options, option);
        return value !== absentOption && value !== undefined;
      })) return false;
    seenSites.add(marker);
    return true;
  }
  function reflectObject(node) {
    if (!node || !(ts.isIdentifier(node) && node.text === "Reflect" ||
      isAccess(node) && ts.isIdentifier(node.expression) && node.expression.text === "globalThis" &&
      accessName(node) === "Reflect")) return false;
    const declared = declaration(node);
    return declared?.getSourceFile().isDeclarationFile && declared.name?.getText() === "Reflect";
  }
  function reflectMember(node) {
    return isAccess(node) && reflectObject(node.expression) ? accessName(node) : undefined;
  }
  function reportCapture(node) {
    if (bound) boundCount++;
    else report(node, "Use captureViewport or an approved capture helper, or prove this is a named document or diagnostic capture.");
  }
  function visit(node) {
    if (path === sharedCapture && ts.isFunctionDeclaration(node) &&
      ["captureViewport", "captureElement", "expectElementScreenshot"].includes(node.name?.text)) return;
    if (isAccess(node)) {
      const name = accessName(node);
      const { expression } = node;
      const reflection = reflectMember(node);
      if (reflection === "get") {
        const call = invocation(node);
        const receiver = call?.arguments[0];
        const key = literal(call?.arguments[1]);
        if (!call || browserReceiver(receiver) || screenshotMethods.includes(key) && !dataField(receiver, key) ||
          key === undefined && unknownReceiver(receiver)) reportCapture(node);
      } else if (reflection === "apply" && (path.startsWith("tests/") || invocation(node)?.arguments.some(browserReceiver)) ||
        reflectObject(expression) && name === undefined) {
        reportCapture(node);
      } else if (screenshotMethods.includes(name)) {
        if (!dataField(expression, name) && !approved(node, name, expression)) reportCapture(node);
      } else if (ts.isElementAccessExpression(node) && (browserReceiver(expression) ||
        name === undefined && unknownReceiver(expression) && uncheckedMethodRead(node) &&
        !finiteNonCaptureKey(node.argumentExpression))) {
        reportCapture(node);
      }
    }
    if (reflectObject(node) && !(isAccess(node.parent) &&
      (node.parent.expression === node || node.parent.name === node))) reportCapture(node);
    if (ts.isObjectBindingPattern(node)) {
      for (const property of node.elements) {
        const name = key(property.propertyName ?? property.name);
        const container = node.parent;
        const receiver = ts.isParameter(container) ? container : container.initializer;
        if (!property.dotDotDotToken && (screenshotMethods.includes(name) &&
          // Frozen release drivers may destructure artifact path fields from untyped options.
          !(bound && ts.isParameter(container) && !container.type) && !dataField(receiver, name) ||
          name === undefined && (browserReceiver(receiver) || unknownReceiver(receiver) ||
            ts.isParameter(container) && !container.type))) reportCapture(property);
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isObjectLiteralExpression(node.left)) {
      for (const property of node.left.properties) {
        const name = key(property.name);
        if (screenshotMethods.includes(name) && !dataField(node.right, name) ||
          name === undefined && browserReceiver(node.right)) reportCapture(property);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (bound && boundCount !== bound.count) {
    findings.push(`${path} has ${boundCount} captures; boundDriverCaptures requires ${bound.count} (${bound.roster}, #${bound.issue}).`);
  }
  for (const name of Object.keys(allowed)) {
    if (!seenSites.has(name)) findings.push(`${path} is missing approved capture ${name}: ${allowed[name]}.`);
  }
  return findings;
}

function screenshotFindings(sources, {
  bound = boundDriverCaptures,
  roots = [...sources.keys()],
  repository = false,
} = {}) {
  const program = createProgram(
    new Map([...sources].map(([path, source]) => [normalized(resolve(root, path)), source])),
    roots.map(path => normalized(resolve(root, path))),
  );
  const checker = program.getTypeChecker();
  const files = program.getSourceFiles().filter(file => {
    const path = normalized(relative(root, file.fileName));
    return !path.startsWith("../") && !file.isDeclarationFile && !externalPath.test(path) &&
      (!repository || sources.has(path));
  });
  const findings = [];
  const scanned = new Set();
  for (const file of files) {
    const path = normalized(relative(root, file.fileName));
    assert.equal(file.parseDiagnostics.length, 0, `Cannot inspect screenshots in ${path}: invalid syntax`);
    scanned.add(path);
    findings.push(...inspect(file, path, checker, bound[path]));
  }
  for (const path of [...Object.keys(bound), ...Object.keys(documentCaptures), ...Object.keys(nonDesignCaptures)]) {
    if ((repository || sources.has(path)) && !scanned.has(path)) findings.push(`${path} is missing from the screenshot scan.`);
  }
  return findings;
}

const capturePrelude = `import { expect, test, type BrowserContext, type ElementHandle, type Locator, type Page } from "@playwright/test"; import { captureElement, expectElementScreenshot } from "../helpers/browser-readiness.mjs";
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
await captureElement(panel);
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
  await captureElement(panel);
  await handle.screenshot();
  await expectElementScreenshot(panel, "panel.png");
});`, [1, 3, 4, 5, 6, 7, 8, 10]);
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
const alias = panel; await alias[key]();
const reflector = globalThis.Reflect["get"]; await reflector(page, key).call(page);
function wrapped({ screenshot }: Page) { return screenshot.call(page); }
const { screenshot: label } = { screenshot: "frame.png" };
void label;`,
  [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 15, 16, 17]);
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
const genuine = choice ? panel : page.locator("main"); await captureElement(genuine);
const structural: Locator = panel; await captureElement(structural);
const alias = expect; const match = alias(panel); await match.toHaveScreenshot();
await expect.soft(panel).not.toHaveScreenshot();
await wrap(panel).toHaveScreenshot();
const makeFake = (): Locator => page as unknown as Locator; await makeFake().screenshot();`,
  [3, 4, 5, 6, 7, 8, 10, 12, 14, 17, 18, 19, 20]);
});

test("viewport capture guard follows reflected methods and computed parameter bindings", () => {
  rejectedLines(`declare const dynamic: string;
const api = globalThis.Reflect;
const { get: readProperty } = api;
await readProperty(page, "screenshot").call(page);
function typed({ [dynamic]: shoot }: Page) { return shoot(); }
function inferred({ [dynamic]: shoot }) { return shoot(); }
await inferred(page);
function lookup(tab) { return tab[dynamic](); }
await lookup(page);
const { get } = Reflect;
await captureElement(panel);
function text({ [dynamic]: field }: Record<string, string>) { return field; }
function element(target: Locator) { return captureElement(target); }
await element(panel);`, [2, 5, 6, 8, 10]);
});

test("viewport capture guard proves element origins through immutable bindings and properties", () => {
  rejectedLines(`const [notAnElement] = [page as unknown as Locator];
await notAnElement.screenshot();
await expect(notAnElement).toHaveScreenshot();
const { child: anotherPage } = { child: page as unknown as Locator };
await anotherPage.screenshot();
const changed = { subject: panel };
changed.subject = page as unknown as Locator;
await changed.subject.screenshot();
await expect(changed.subject).toHaveScreenshot();
const aliased = { subject: panel };
const writable = aliased;
writable.subject = page as unknown as Locator;
await aliased.subject.screenshot();
const values = [panel] as const;
const [element] = values;
const { child: real } = { child: element };
const record = { subject: real };
await captureElement(record.subject);
await expectElementScreenshot(real, "panel.png");
const match = { assertion: expect(real) };
const { assertion } = match;
await assertion.toHaveScreenshot();`, [2, 3, 5, 8, 9, 13, 22]);
});

test("viewport capture guard traces parameters that are cast or reassigned to a Page", () => {
  rejectedLines(`function shoot(subject: Locator) { return subject.screenshot(); }
await shoot(page as unknown as Locator);
function match({ subject }: { subject: Locator }) { return expect(subject).toHaveScreenshot(); }
await match({ subject: page as unknown as Locator });
function reassigned(subject: Locator) {
  subject = page as unknown as Locator;
  return expect(subject).toHaveScreenshot();
}
await reassigned(panel);
function valid(subject: Locator) { return captureElement(subject); }
await valid(panel);
function validMatch({ subject }: { subject: Locator }) { return expectElementScreenshot(subject, "panel.png"); }
await validMatch({ subject: panel });`, [1, 3, 7]);
});

test("viewport capture guard traces browser arguments and Reflect aliases across modules", () => {
  const helper = "tests/helpers/indirect-screenshot.mjs";
  const reader = "tests/helpers/reflection.mjs";
  const sources = new Map([
    [captureFixture, `${capturePrelude}
import { probe as check } from "../helpers/indirect-screenshot.mjs";
import { read } from "../helpers/reflection.mjs";
declare const key: string;
await check(page, key);
await read(page, "screenshot").call(page);
await captureElement(panel);`],
    [helper, "export function probe(tab, key) { return tab[key](); }"],
    [reader, "export const { get: read } = Reflect;"],
  ]);
  assert.deepEqual(screenshotFindings(sources).map(finding => finding.split(":").slice(0, 2).join(":")),
    [`${helper}:1`, `${reader}:1`]);
});

test("viewport capture guard ignores non-callable screenshot fields", () => {
  const source = `const artifact = { screenshot: "frame.png", toHaveScreenshot: 3 };
declare function write(value: unknown): void;
write(artifact.screenshot);
write(artifact["screenshot"]);
write(Reflect.get(artifact, "screenshot"));
const { toHaveScreenshot } = artifact; write(toHaveScreenshot);
write(Reflect.get(page, "screenshot"));
const shot = page.screenshot;
declare const ambiguous: { screenshot: string | (() => void) };
write(ambiguous.screenshot);`;
  rejectedLines(source, [7, 8, 10]);
  assert.deepEqual(screenshotFindings(new Map([[captureFixture, `${capturePrelude}\n${source}`]]), {
    bound: { [captureFixture]: { count: 3 } },
  }), []);
});

test("viewport capture guard rejects unprovable screenshot access", () => {
  for (const [label, source] of [
    ["Reflect.apply on a Page", 'Reflect.apply(Reflect.get, Reflect, [page, "screenshot"]).call(page);'],
    ["Reflect.apply on a Locator", 'Reflect.apply(Reflect.get, Reflect, [panel, "screenshot"]).call(panel);'],
    ["Reflect.get.apply with tuple", 'const args = [page, "screenshot"] as const; Reflect.get.apply(Reflect, args).call(page);'],
    ["computed Frame access", 'declare const key: string; page.mainFrame()[key]();'],
    ["untyped parameter destructuring", 'declare const key: string; function shoot({ tab }) { return tab[key](); } shoot({ tab: page });'],
    ["untyped assignment", 'declare const key: string; let tab: any; tab = page; tab[key]();'],
    ["untyped extracted method", 'declare const key: string; let tab: any; tab = page; const shoot = tab[key] as () => void; const alias = shoot; alias();'],
    ["awaited cast", 'const subject = await Promise.resolve(page as unknown as Locator); subject.screenshot();'],
    ["matcher on awaited cast", 'const subject = await Promise.resolve(page as unknown as Locator); expect(subject).toHaveScreenshot();'],
    ["fallback cast", 'declare const chosen: Locator | undefined; const subject = chosen ?? (page as unknown as Locator); subject.screenshot();'],
    ["writable child binding", 'const holder = { child: { subject: panel } }; const { child } = holder; child.subject = page as unknown as Locator; const { child: { subject } } = holder; subject.screenshot();'],
    ["writable child matcher", 'const holder = { child: { matcher: expect(panel) } }; const { child } = holder; child.matcher = expect(page); const { child: { matcher } } = holder; matcher.toHaveScreenshot();'],
    ["Page cast to metadata", 'const artifact = page as unknown as { screenshot: string }; (artifact.screenshot as unknown as Page["screenshot"]).call(page);'],
  ]) {
    assert(rawViewportCaptures(source).length > 0, label);
  }
});

test("viewport capture guard allows object-valued metadata and captures through the helper", () => {
  rejectedLines(`import { captureViewport } from "../helpers/browser-readiness.mjs";
const artifact = { screenshot: new URL("https://example.com/frame.png") };
void artifact.screenshot;
const fromAwait = await Promise.resolve(panel);
const fromFallback = fromAwait ?? panel;
const { subject } = { subject: fromFallback };
function capture(target = subject) { return captureViewport(page, target); }
await capture();
await captureViewport(page, panel);`, []);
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
    "{ ...unknown, [property]: true, clip: undefined, style: undefined, mask: undefined, maskColor: undefined }",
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
  assert.deepEqual(rawViewportCaptures(`await /* capture: incomplete-invitation */ expect(page).toHaveScreenshot("invitation.png", { fullPage: true });`, path), []);
  assert.equal(rawViewportCaptures(`await /* capture: incomplete-invitation */ expect(page).toHaveScreenshot({ fullPage: false }, { fullPage: true });`, path).length, 2);
  assert.equal(rawViewportCaptures(`const changed = { fullPage: true }; changed.fullPage = false;
  ${named("page", "{ ...changed }")}`, path).length, 2);
});

test("viewport capture guard requires uncropped document evidence and routing measurements", () => {
  const crop = "clip: { x: 0, y: 0, width: 2, height: 2 }";
  const prelude = `const cropped = { fullPage: true, ${crop} };
const hidden = { style: "body { visibility: hidden }" };
const masked = { mask: [panel] };
declare const unknown: Record<string, unknown>, property: string;`;
  const operation = "tests/e2e/operations-screenshots.fixture.ts";
  const sites = [
    ["tests/e2e/public-site.spec.ts", "incomplete-invitation"],
    [operation, "operations-list"],
    [operation, "routing-pixel-reference"],
    [operation, "routing-editor-pixels"],
  ];
  const named = (site, options) => `await /* capture: ${site} */ page.screenshot(${options});`;
  for (const [path, site] of sites) {
    const otherSites = sites.filter(([file, name]) => file === path && name !== site)
      .map(([, name]) => named(name, "{ fullPage: true }")).join("\n");
    for (const args of [
      `{ fullPage: true, ${crop} }`, "{ ...cropped }", "{ ...unknown, fullPage: true }",
      "{ fullPage: true, [property]: undefined }", "{ fullPage: false }",
      '{ fullPage: true, style: "body { visibility: hidden }" }',
      "{ fullPage: true, mask: [panel] }", "{ ...hidden, fullPage: true }", "{ ...masked, fullPage: true }",
    ]) {
      assert.equal(rawViewportCaptures(`${prelude}\n${otherSites}\n${named(site, args)}`, path).length, 2, `${site} ${args}`);
    }
    for (const args of ["{ fullPage: true }", "{ ...cropped, clip: undefined }"]) {
      assert.deepEqual(rawViewportCaptures(`${prelude}\n${otherSites}\n${named(site, args)}`, path), [], `${site} ${args}`);
    }
  }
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
