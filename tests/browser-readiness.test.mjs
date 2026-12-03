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

function isAxeBuilder(expression) {
  while (
    ts.isCallExpression(expression) &&
    member(expression.expression) !== undefined
  ) {
    expression = expression.expression.expression;
  }
  return (
    ts.isNewExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "AxeBuilder"
  );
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
    if (ts.isCallExpression(node)) {
      const method = member(node.expression);
      if (method === "boundingBox") {
        report(
          node,
          "Use readyBoundingBox to measure a visible, stable element.",
        );
      }
      if (method === "include" && isAxeBuilder(node.expression.expression)) {
        report(node, "Use axeOnReady to wait for each audit scope to mount.");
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
}`;
  const violations = violationsIn("fixture.ts", fixture);
  assert.deepEqual(violations, [
    "fixture.ts:2:9 Use pressWhenReady to wait for keyboard activation to be actionable.",
    "fixture.ts:4:21 Use readyBoundingBox to measure a visible, stable element.",
    "fixture.ts:5:23 Use axeOnReady to wait for each audit scope to mount.",
    "fixture.ts:6:9 Use pressWhenReady with the focused file input while waiting for the chooser.",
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
  await new AxeBuilder({ page }).analyze();
}`;
  assertReady(violationsIn("fixture.ts", readyFixture));
});

test("browser specs and fixtures wait for async UI readiness", (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = globSync(
    ["tests/{e2e,visual}/**/*.{ts,js,mjs}", "tests/*-browser.mjs"],
    { cwd: root },
  )
    .map((path) => path.replaceAll("\\", "/"))
    .sort();
  for (const directory of ["tests/e2e/", "tests/visual/"]) {
    assert(
      files.some(
        (path) => path.startsWith(directory) && path.endsWith(".spec.ts"),
      ),
      `No specs found in ${directory}`,
    );
  }
  const violations = files.flatMap((path) =>
    violationsIn(path, readFileSync(join(root, path), "utf8")),
  );
  t.diagnostic(
    `${violations.length} browser readiness violations across ${files.length} files`,
  );
  assertReady(violations);
});
