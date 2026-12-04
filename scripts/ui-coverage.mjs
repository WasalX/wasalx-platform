import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import {
  controlActions,
  controlInventory,
  controlLocator,
  exercisedControl,
  matchControl,
} from "./ui-controls.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const parse = (file, text) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
function property(node, name) {
  const entry = node?.properties?.find((entry) => entry.name?.text === name);
  if (entry && ts.isShorthandPropertyAssignment(entry)) return entry.name;
  return entry?.initializer;
}
const unwrap = (node) =>
  node &&
  (ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isAwaitExpression(node))
    ? unwrap(node.expression)
    : node;

const platformOrigin = "http://127.0.0.1";
const isRecord = (value) =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === null;
const isFunction = (node) =>
  node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
const unknownContainers = new WeakSet();

function knownValue(result) {
  return result && typeof result === "object" && unknownContainers.has(result)
    ? undefined
    : result;
}

function value(node, bindings) {
  if (!node) return;
  node = unwrap(node);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll("_", ""));
  if (ts.isRegularExpressionLiteral(node)) {
    const delimiter = node.text.lastIndexOf("/");
    return new RegExp(
      node.text.slice(1, delimiter),
      node.text.slice(delimiter + 1),
    );
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node)
  ) {
    const name = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : value(node.argumentExpression, bindings);
    const target = value(node.expression, bindings);
    if (target instanceof URL && ["origin", "pathname", "href"].includes(name))
      return target[name];
    if (target && typeof target === "object" && Object.hasOwn(target, name))
      return knownValue(target[name]);
    return bindings.get(node.getText());
  }
  if (
    ts.isNewExpression(node) &&
    node.expression.getText() === "URL" &&
    !bindings.has("URL")
  ) {
    const [input, base] = node.arguments ?? [];
    const url = value(input, bindings);
    const baseUrl = base && value(base, bindings);
    if (
      typeof url === "string" &&
      !url.includes("\0") &&
      (!base || typeof baseUrl === "string")
    )
      return URL.parse(url, baseUrl) ?? undefined;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const object = Object.create(null);
    for (const entry of node.properties) {
      if (ts.isShorthandPropertyAssignment(entry))
        object[entry.name.text] = value(entry.name, bindings);
      else if (
        ts.isPropertyAssignment(entry) &&
        !ts.isComputedPropertyName(entry.name)
      )
        object[entry.name.text] = value(entry.initializer, bindings);
      else return;
    }
    return object;
  }
  if (
    ts.isNewExpression(node) &&
    node.expression.getText() === "URLSearchParams" &&
    !bindings.has("URLSearchParams")
  ) {
    const options = node.arguments?.[0];
    if (options && ts.isObjectLiteralExpression(options)) {
      const entries = options.properties.flatMap((entry) => {
        const result = value(entry.initializer, bindings);
        return entry.name && typeof result === "string"
          ? [[entry.name.text, result]]
          : [];
      });
      return new URLSearchParams(entries).toString();
    }
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isArrayLiteralExpression(node))
    return node.elements.map((element) => value(element, bindings));
  if (ts.isTemplateExpression(node)) {
    return (
      node.head.text +
      node.templateSpans
        .map(
          ({ expression, literal }) =>
            (value(expression, bindings) ?? "\0") + literal.text,
        )
        .join("")
    );
  }
  if (ts.isConditionalExpression(node)) {
    const condition = value(node.condition, bindings);
    if (condition !== undefined)
      return value(condition ? node.whenTrue : node.whenFalse, bindings);
    const whenTrue = value(node.whenTrue, bindings);
    const whenFalse = value(node.whenFalse, bindings);
    if (whenTrue === whenFalse) return whenTrue;
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.ExclamationToken
  ) {
    const operand = value(node.operand, bindings);
    if (operand !== undefined) return !operand;
  }
  if (ts.isBinaryExpression(node)) {
    const left = value(node.left, bindings);
    const right = value(node.right, bindings);
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.QuestionQuestionToken)
      return left === undefined ? undefined : (left ?? right);
    if (operator === ts.SyntaxKind.PlusToken && typeof left === "string")
      return left + (right ?? "\0");
    if (operator === ts.SyntaxKind.BarBarToken) {
      if (left === true || right === true) return true;
      if (left === false && right === false) return false;
    }
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (left === false || right === false) return false;
      if (left === true && right === true) return true;
    }
    if (left !== undefined && right !== undefined) {
      if (operator === ts.SyntaxKind.EqualsEqualsEqualsToken)
        return left === right;
      if (operator === ts.SyntaxKind.ExclamationEqualsEqualsToken)
        return left !== right;
    }
  }
  if (ts.isCallExpression(node) && propertyAccess(node, "includes")) {
    const list = value(node.expression.expression, bindings);
    const member = value(node.arguments[0], bindings);
    if (Array.isArray(list) && member !== undefined)
      return list.includes(member);
  }
  if (ts.isCallExpression(node) && node.expression.getText() === "getMessages")
    return bindings.get("@messages")?.[value(node.arguments[0], bindings)];
  return knownValue(bindings.get(node.getText()));
}

function propertyAccess(call, name) {
  return (
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === name
  );
}

function pathname(url) {
  if (typeof url !== "string") return;
  const relative = url.startsWith(platformOrigin + "/")
    ? url.slice(platformOrigin.length)
    : url;
  const path = relative.split(/[?#]/u, 1)[0];
  if (path.startsWith("/") && !path.startsWith("//") && !path.includes("\0"))
    return path.replace(/\/$/u, "") || "/";
}

function pageRoute(file) {
  if (!/^app\/(?:.*\/)?page\.[jt]sx?$/u.test(file)) return;
  const segments = file.split("/").slice(1, -1);
  if (segments.some((part) => /^(?:@|_|\(\.)/u.test(part))) return;
  return "/" + segments.filter((part) => !part.startsWith("(")).join("/");
}

function routeMatches(route, path) {
  const segments = path.split("/").slice(1).filter(Boolean);
  const pattern = route.split("/").slice(1).filter(Boolean);
  for (const [index, part] of pattern.entries()) {
    if (part.startsWith("[[...")) return true;
    if (part.startsWith("[...")) return index < segments.length;
    if (!segments[index] || (!part.startsWith("[") && part !== segments[index]))
      return false;
  }
  return segments.length === pattern.length;
}

function navigation(url) {
  const path = pathname(url);
  if (path !== "/iframe.html") return path && { path };
  const story = new URLSearchParams(url.split("?", 2)[1]).get("id");
  return story && { story };
}

class Scope {
  bindings = new Map();

  constructor(parent) {
    this.parent = parent;
  }

  get(name) {
    return this.bindings.has(name)
      ? this.bindings.get(name)
      : this.parent?.get(name);
  }

  has(name) {
    return this.bindings.has(name) || this.parent?.has(name);
  }

  assign(name, value) {
    if (this.bindings.has(name)) this.bindings.set(name, value);
    else this.parent?.assign(name, value);
  }
}

function writeBinding(scope, target, result, declare = false) {
  target = unwrap(target);
  const member = (key) =>
    result && typeof result === "object" && Object.hasOwn(result, key)
      ? result[key]
      : undefined;
  const write = (target, value) => writeBinding(scope, target, value, declare);
  if (ts.isIdentifier(target)) {
    if (declare) scope.bindings.set(target.text, result);
    else scope.assign(target.text, result);
  } else if (ts.isBindingElement(target)) {
    write(target.name, target.dotDotDotToken ? undefined : result);
  } else if (
    ts.isArrayBindingPattern(target) ||
    ts.isArrayLiteralExpression(target)
  ) {
    target.elements.forEach((entry, index) => write(entry, member(index)));
  } else if (
    ts.isObjectBindingPattern(target) ||
    ts.isObjectLiteralExpression(target)
  ) {
    for (const entry of target.elements ?? target.properties) {
      const key = entry.propertyName ?? entry.name;
      write(
        entry,
        member(
          key && ts.isComputedPropertyName(key)
            ? value(key.expression, scope)
            : key?.text,
        ),
      );
    }
  } else if (
    ts.isPropertyAssignment(target) ||
    ts.isShorthandPropertyAssignment(target)
  ) {
    write(target.initializer ?? target.name, result);
  } else if (
    ts.isBinaryExpression(target) &&
    target.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    write(target.left, result);
  } else if (ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) {
    write(target.expression, undefined);
  } else if (
    !declare &&
    (ts.isPropertyAccessExpression(target) ||
      ts.isElementAccessExpression(target))
  ) {
    const object = value(target.expression, scope);
    // Aliases share the same object and can no longer rely on its original contents.
    if (isRecord(object) || Array.isArray(object))
      unknownContainers.add(object);
  }
}

const navigationMethods = new Set([
  ...controlActions,
  "goBack",
  "goForward",
  "goto",
  "reload",
  "setContent",
  "waitForURL",
  "waitForNavigation",
  "dispatchEvent",
  "evaluate",
  "evaluateHandle",
  "submit",
  "dragTo",
  "dragAndDrop",
  "close",
  "focus",
  "blur",
  "selectText",
  "type",
  "insertText",
  "down",
  "up",
  "move",
  "wheel",
]);
const routeNeutralMethods = new Set([
  "getByRole",
  "getByLabel",
  "getByTestId",
  "getByPlaceholder",
  "getByTitle",
  "getByText",
  "getByAltText",
  "locator",
  "frameLocator",
  "filter",
  "first",
  "last",
  "nth",
  "and",
  "or",
  "count",
  "isVisible",
  "isHidden",
  "isEnabled",
  "isDisabled",
  "isChecked",
  "isEditable",
  "getAttribute",
  "innerText",
  "textContent",
  "inputValue",
  "waitFor",
  "url",
  "context",
  "newPage",
  "route",
  "unroute",
  "waitForRequest",
  "waitForResponse",
  "addCookies",
  "screenshot",
]);
function awaited(node) {
  let expression = node;
  while (
    expression.parent &&
    (ts.isParenthesizedExpression(expression.parent) ||
      ts.isAsExpression(expression.parent) ||
      ts.isNonNullExpression(expression.parent) ||
      ts.isSatisfiesExpression(expression.parent))
  )
    expression = expression.parent;
  return expression.parent && ts.isAwaitExpression(expression.parent);
}

const parallelCalls = new Set([
  "Promise.all",
  "Promise.allSettled",
  "Promise.any",
  "Promise.race",
]);
const fixtureCalls = new Set(["test", "test.beforeEach", "test.describe"]);

function collectEvidence(
  sources,
  file,
  project,
  role,
  locale,
  messages,
  record,
) {
  const active = new Set();
  const modules = new Map();
  const fixturePage = Symbol("Playwright page");
  const fixtures = Object.assign(Object.create(null), { page: fixturePage });
  const testInfo = { project: { name: project.name } };
  const environment = new Scope();
  environment.bindings = new Map([
    ["process.env.WASALX_E2E_ROLE", role],
    ["process.env.WASALX_E2E_LOCALE", locale],
    ["@messages", messages],
    ["supportedLocales", Object.keys(messages)],
    ["en", messages.en],
    ["ar", messages.ar],
    [
      "process.env.WASALX_E2E_PLATFORM_URL",
      project.platformUrl && platformOrigin + project.platformUrl,
    ],
  ]);

  function originOf(node, scope) {
    const result = value(node, scope);
    if (typeof result === "symbol") return result;
    if (typeof result?.origin === "symbol") return result.origin;
  }

  function expressionValue(node, scope) {
    const expression = unwrap(node);
    if (!expression) return;
    if (isFunction(expression)) return { callback: expression, closure: scope };
    if (
      ts.isCallExpression(expression) &&
      propertyAccess(expression, "newPage") &&
      awaited(expression)
    )
      return Symbol("Playwright page");
    return (
      value(expression, scope) ??
      controlLocator(expression, scope, value, originOf)
    );
  }

  function moduleScope(sourceFile) {
    const path = sourceFile.fileName;
    if (modules.has(path)) return modules.get(path);
    const scope = new Scope(environment);
    modules.set(path, scope);
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !statement.importClause)
        continue;
      const { name, namedBindings } = statement.importClause;
      if (name) scope.bindings.set(name.text, undefined);
      if (namedBindings && ts.isNamespaceImport(namedBindings))
        scope.bindings.set(namedBindings.name.text, undefined);
      if (namedBindings && ts.isNamedImports(namedBindings))
        for (const entry of namedBindings.elements)
          scope.bindings.set(entry.name.text, undefined);
    }
    for (const [name, helper] of sources.get(path).helpers)
      scope.bindings.set(name, helper);
    if (path !== file) {
      for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations)
          writeBinding(
            scope,
            declaration.name,
            expressionValue(declaration.initializer, scope),
            true,
          );
      }
    }
    return scope;
  }

  function referencedPages(node, scope, pages = new Set()) {
    function add(value) {
      if (typeof value === "symbol") pages.add(value);
      else if (typeof value?.origin === "symbol") pages.add(value.origin);
      else if (Array.isArray(value) || isRecord(value))
        Object.values(value).forEach(add);
    }
    if (!node || isFunction(node)) return pages;
    add(value(node, scope));
    ts.forEachChild(node, (child) => {
      referencedPages(child, scope, pages);
    });
    return pages;
  }

  function forget(state, pages) {
    if (!pages.size) state.pages.clear();
    else for (const page of pages) state.pages.delete(page);
  }

  function callback(node, args, scope, state, proven) {
    const frame = new Scope(scope);
    for (const [index, parameter] of node.parameters.entries())
      writeBinding(frame, parameter.name, args[index], true);
    visit(node.body, frame, state, proven);
  }

  function statements(nodes, scope, state, proven) {
    // A block-local declaration shadows its outer name even before initialization.
    for (const node of nodes) {
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations)
          writeBinding(scope, declaration.name, undefined, true);
      } else if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        !ts.isSourceFile(node.parent)
      )
        scope.bindings.set(node.name.text, { callback: node, closure: scope });
    }
    for (const node of nodes) {
      if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
        visit(node.expression, scope, state, proven);
        return;
      }
      if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) return;
      if (
        ts.isIfStatement(node) &&
        ts.isReturnStatement(node.thenStatement) &&
        value(node.expression, scope) === true
      )
        return;
      const call = ts.isExpressionStatement(node) && unwrap(node.expression);
      if (
        proven &&
        call &&
        ts.isCallExpression(call) &&
        call.expression.getText() === "test.skip" &&
        (!call.arguments.length || value(call.arguments[0], scope) !== false)
      )
        return;
      visit(node, scope, state, proven);
    }
  }

  function visitCall(node, scope, state, proven) {
    let target = unwrap(node.expression);
    if (ts.isConditionalExpression(target)) {
      const condition = value(target.condition, scope);
      if (condition === undefined) {
        visit(target, scope, state, false);
        forget(state, referencedPages(node, scope));
        return;
      }
      target = condition ? target.whenTrue : target.whenFalse;
    }
    const name = target.getText();
    if (/^test(?:\.describe)?\.(?:skip|fixme|fail)$/u.test(name)) return;
    if (fixtureCalls.has(name)) {
      const testCallback = node.arguments.at(-1);
      if (!isFunction(testCallback)) return;
      const tag = value(property(node.arguments[1], "tag"), scope);
      const tags = [value(node.arguments[0], scope), tag].flat().join(" ");
      if (name === "test" && project.exclude.test(tags)) return;
      const nested =
        name === "test.beforeEach"
          ? state
          : { ...state, pages: new Map(state.pages) };
      const args = name === "test.describe" ? [] : [fixtures, testInfo];
      callback(testCallback, args, scope, nested, proven);
      return;
    }
    if (parallelCalls.has(name)) {
      // Concurrent arguments can complete in any order.
      for (const arg of node.arguments) visit(arg, scope, state, false);
      return;
    }

    const method = ts.isPropertyAccessExpression(target)
      ? target.name.text
      : undefined;
    const receiver = method ? target.expression : undefined;
    visit(receiver, scope, state, proven);
    for (const arg of node.arguments) {
      if (isFunction(unwrap(arg)))
        callback(unwrap(arg), [], scope, state, false);
      else visit(arg, scope, state, proven);
    }
    const page = originOf(receiver, scope);
    if (
      method === "newPage" &&
      ts.isCallExpression(receiver) &&
      propertyAccess(receiver, "context") &&
      originOf(receiver.expression.expression, scope)
    )
      return;
    if (method === "setViewportSize") {
      state.viewport =
        proven && page
          ? project.viewports.get(
              value(property(node.arguments[0], "width"), scope),
            )
          : undefined;
      return;
    }
    if (method === "goto" || method === "waitForURL") {
      const url = value(node.arguments[0], scope);
      const destination =
        method === "waitForURL" && /[{}*]/u.test(url)
          ? undefined
          : navigation(url);
      if (page && proven && awaited(node) && destination) {
        state.pages.set(page, destination);
        if (state.viewport) record(state.viewport, destination);
      } else forget(state, referencedPages(receiver, scope));
      return;
    }
    if (
      method === "toHaveURL" &&
      ts.isCallExpression(receiver) &&
      receiver.expression.getText() === "expect"
    ) {
      const assertedPage = originOf(receiver.arguments[0], scope);
      if (proven && assertedPage && awaited(node))
        state.pages.set(
          assertedPage,
          navigation(value(node.arguments[0], scope)),
        );
      return;
    }
    const action =
      proven && awaited(node) && exercisedControl(node, scope, value, originOf);
    const destination = action && state.pages.get(action.origin);
    if (destination && state.viewport)
      record(state.viewport, destination, action);
    if (navigationMethods.has(method)) {
      forget(state, referencedPages(receiver, scope));
      return;
    }
    const locatorPage =
      page ?? controlLocator(receiver, scope, value, originOf)?.origin;
    if (
      action ||
      (locatorPage && routeNeutralMethods.has(method)) ||
      name === "expect" ||
      name.startsWith("test.")
    )
      return;

    const helper = value(target, scope);
    const declaration =
      helper?.kind === ts.SyntaxKind.FunctionDeclaration
        ? helper
        : helper?.callback;
    if (declaration?.body && !active.has(declaration)) {
      const closure =
        helper.closure ?? moduleScope(declaration.getSourceFile());
      const async = declaration.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
      );
      active.add(declaration);
      callback(
        declaration,
        node.arguments.map((arg) => expressionValue(arg, scope)),
        closure,
        state,
        proven && !helper.closure && (!async || awaited(node)),
      );
      active.delete(declaration);
      if (!helper.closure) return;
    }
    // An unresolved helper can navigate a passed page or locator. A local callable
    // with an unresolved body can also close over a page without an argument.
    const pages = referencedPages(node, scope);
    if (
      pages.size ||
      (ts.isIdentifier(target) && scope.has(name)) ||
      (receiver && ts.isIdentifier(receiver) && scope.has(receiver.text))
    )
      forget(state, pages);
  }

  function visit(node, scope, state, proven = true) {
    if (
      !node ||
      ts.isTypeNode(node) ||
      isFunction(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isImportDeclaration(node)
    )
      return;
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      statements(
        node.statements,
        ts.isBlock(node) ? new Scope(scope) : scope,
        state,
        proven,
      );
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      visit(node.initializer, scope, state, proven);
      writeBinding(
        scope,
        node.name,
        proven ? expressionValue(node.initializer, scope) : undefined,
        true,
      );
      return;
    }
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (
        operator >= ts.SyntaxKind.FirstAssignment &&
        operator <= ts.SyntaxKind.LastAssignment
      ) {
        visit(node.right, scope, state, proven);
        let result =
          proven && operator === ts.SyntaxKind.EqualsToken
            ? expressionValue(node.right, scope)
            : undefined;
        if (proven && operator === ts.SyntaxKind.PlusEqualsToken) {
          const left = value(node.left, scope);
          const right = value(node.right, scope);
          if (typeof left === "string" && typeof right === "string")
            result = left + right;
        }
        writeBinding(scope, node.left, result);
        return;
      }
      if (
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken,
        ].includes(operator)
      ) {
        visit(node.left, scope, state, proven);
        const left = value(node.left, scope);
        if (left === undefined) visit(node.right, scope, state, false);
        else if (
          operator === ts.SyntaxKind.AmpersandAmpersandToken
            ? left
            : operator === ts.SyntaxKind.BarBarToken
              ? !left
              : left === null
        )
          visit(node.right, scope, state, proven);
        return;
      }
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(
        node.operator,
      )
    ) {
      writeBinding(scope, node.operand, undefined);
      return;
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const conditionNode = ts.isIfStatement(node)
        ? node.expression
        : node.condition;
      visit(conditionNode, scope, state, proven);
      const condition = value(conditionNode, scope);
      const yes = node.thenStatement ?? node.whenTrue;
      const no = node.elseStatement ?? node.whenFalse;
      if (!proven || condition === undefined) {
        visit(yes, new Scope(scope), state, false);
        visit(no, new Scope(scope), state, false);
      } else visit(condition ? yes : no, new Scope(scope), state, true);
      return;
    }
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      visit(node.expression, scope, state, proven);
      const iterable = value(node.expression, scope);
      const items = ts.isForOfStatement(node)
        ? Array.isArray(iterable)
          ? iterable
          : undefined
        : isRecord(iterable) || Array.isArray(iterable)
          ? Object.keys(iterable)
          : undefined;
      const declaration = ts.isVariableDeclarationList(node.initializer);
      const target = declaration
        ? node.initializer.declarations[0].name
        : node.initializer;
      for (const item of items ?? [undefined]) {
        const frame = new Scope(scope);
        writeBinding(frame, target, proven ? item : undefined, declaration);
        visit(node.statement, frame, state, proven && items !== undefined);
      }
      return;
    }
    if (
      ts.isForStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      const frame = new Scope(scope);
      ts.forEachChild(node, (child) => visit(child, frame, state, false));
      return;
    }
    if (ts.isSwitchStatement(node)) {
      visit(node.expression, scope, state, proven);
      for (const clause of node.caseBlock.clauses) {
        const frame = new Scope(scope);
        if (ts.isCaseClause(clause))
          visit(clause.expression, frame, state, false);
        statements(clause.statements, frame, state, false);
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      visitCall(node, scope, state, proven);
      return;
    }
    ts.forEachChild(node, (child) => visit(child, scope, state, proven));
  }

  const source = sources.get(file).ast;
  visit(source, moduleScope(source), {
    viewport: project.viewport,
    pages: new Map(),
  });
}

export function uiCoverage({
  files,
  read,
  messages = { en: englishMessages, ar: arabicMessages },
}) {
  const screens = [...new Set(files.map(pageRoute).filter(Boolean))].sort();
  assert(screens.length, "No app page routes found");
  const inventory = controlInventory({
    files,
    read,
    pageRoute,
    messages: Object.values(messages),
  });
  const sources = new Map(
    files
      .filter((file) => /^tests\/(?:e2e|visual)\/.*\.[cm]?[jt]sx?$/u.test(file))
      .map((file) => [
        file,
        { ast: parse(file, read(file)), helpers: new Map() },
      ]),
  );
  for (const [file, { ast, helpers }] of sources) {
    for (const node of ast.statements) {
      if (ts.isFunctionDeclaration(node) && node.name)
        helpers.set(node.name.text, node);
      if (
        !ts.isImportDeclaration(node) ||
        !node.moduleSpecifier.text.startsWith(".")
      )
        continue;
      const bindings = node.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const path = posix.join(posix.dirname(file), node.moduleSpecifier.text);
      const imported =
        sources.get(path) ??
        sources.get(path + ".ts") ??
        sources.get(path + ".mjs");
      for (const { name, propertyName } of bindings.elements) {
        const helper = imported?.ast.statements.find(
          (statement) =>
            ts.isFunctionDeclaration(statement) &&
            statement.name?.text === (propertyName ?? name).text,
        );
        if (helper) helpers.set(name.text, helper);
      }
    }
  }

  const config = parse(
    "playwright.application.config.ts",
    read("playwright.application.config.ts"),
  );
  const declarations = new Map(
    config.statements
      .flatMap((statement) => statement.declarationList?.declarations ?? [])
      .map(({ name, initializer }) => [name.getText(), initializer]),
  );
  const roles = value(declarations.get("tenantRoles"), new Map());
  const options = config.statements.find(ts.isExportAssignment)?.expression
    .arguments?.[0];
  const matches = property(options, "testMatch");
  assert(
    matches && ts.isConditionalExpression(matches),
    "Expected platform and tenant Playwright test matches",
  );
  function specs(node, locale) {
    if (!ts.isConditionalExpression(node)) return value(node, new Map());
    const branch = value(node.condition, new Map([["language", locale]]));
    if (branch === undefined)
      return [
        ...specs(node.whenTrue, locale),
        ...specs(node.whenFalse, locale),
      ];
    return specs(branch ? node.whenTrue : node.whenFalse, locale);
  }
  const e2eSpecs = (node) => (locale) =>
    specs(node, locale).map((name) => "tests/e2e/" + name);
  const projectsOption = property(options, "projects");
  const projectList = projectsOption?.expression?.expression ?? projectsOption;
  const projects = projectList?.elements.flatMap((entry) => {
    const name = property(entry, "name")?.text;
    const viewport =
      name === "desktop"
        ? "desktop"
        : name?.startsWith("mobile-")
          ? "phone"
          : undefined;
    if (!viewport) return [];
    const exclude = property(entry, "grepInvert");
    const regex = (declarations.get(exclude?.getText()) ?? exclude)?.getText();
    const width = value(
      property(property(property(entry, "use"), "viewport"), "width"),
      new Map(),
    );
    const delimiter = regex?.lastIndexOf("/");
    assert(
      Number.isFinite(width) && (!regex || delimiter > 0),
      `Unsupported Playwright project ${name}`,
    );
    return [
      {
        name,
        viewport,
        width,
        exclude: regex
          ? new RegExp(regex.slice(1, delimiter), regex.slice(delimiter + 1))
          : /(?!)/u,
      },
    ];
  });
  assert(
    roles?.length && projects?.length,
    "No Playwright tenant roles or desktop/phone projects found",
  );
  const viewports = new Map(
    projects.map(({ width, viewport }) => [width, viewport]),
  );
  const groups = roles.map((role) => ({
    role,
    specs: e2eSpecs(matches.whenFalse),
    projects,
  }));
  const platformFixture = read("tests/hosted-platform-operator.mjs");
  const platformUrl =
    /WASALX_E2E_PLATFORM_URL:\s*\w+\s*\+\s*["']([^"']+)["']/u.exec(
      platformFixture,
    )?.[1];
  assert(platformUrl, "No fixed path in the hosted platform fixture URL");
  groups.push({
    role: "platform_operator",
    specs: e2eSpecs(matches.whenTrue),
    projects: projects.map((project) => ({ ...project, platformUrl })),
  });
  const visualSpecs = [...sources.keys()].filter((file) =>
    /^tests\/visual\/.*\.spec\.[jt]s$/u.test(file),
  );
  const visualConfig = parse(
    "playwright.storybook.config.ts",
    read("playwright.storybook.config.ts"),
  );
  const visualOptions = visualConfig.statements.find(ts.isExportAssignment)
    ?.expression.arguments?.[0];
  const visualWidth = property(
    property(property(visualOptions, "use"), "viewport"),
    "width",
  );
  const visualProject = {
    name: "visual",
    viewport: viewports.get(value(visualWidth, new Map())),
    exclude: /(?!)/u,
  };
  const visualGroups = {
    role: "visual_fixture",
    specs: () => visualSpecs,
    projects: [visualProject],
  };

  const rows = [...groups, visualGroups].flatMap(
    ({ role, specs, projects: selected }) => {
      const covered = { desktop: new Set(), phone: new Set() };
      const controls = { desktop: new Set(), phone: new Set() };
      for (const project of selected) {
        for (const locale of Object.keys(messages)) {
          for (const file of new Set(specs(locale))) {
            assert(sources.has(file), `Missing Playwright spec ${file}`);
            collectEvidence(
              sources,
              file,
              { ...project, viewports },
              role,
              locale,
              messages,
              (viewport, { path, story }, locator) => {
                if (story) {
                  if (!locator) return;
                  const match = matchControl(
                    inventory.stories.get(story) ?? [],
                    locator,
                  );
                  if (match)
                    for (const [screen, entries] of inventory.routes) {
                      if (entries.some(({ source }) => source === match.source))
                        controls[viewport].add(screen + " " + match.source);
                    }
                  return;
                }
                const route = screens.includes(path)
                  ? path
                  : screens.find((route) => routeMatches(route, path));
                if (!route) return;
                if (!locator) covered[viewport].add(route);
                else {
                  const match = matchControl(
                    inventory.routes.get(route) ?? [],
                    locator,
                  );
                  if (match) controls[viewport].add(route + " " + match.source);
                }
              },
            );
          }
        }
      }
      if (
        role === visualGroups.role &&
        !Object.values(covered).some((routes) => routes.size) &&
        !Object.values(controls).some((entries) => entries.size)
      )
        return [];
      return Object.entries(covered).map(([viewport, routes]) => ({
        role,
        viewport,
        covered: [...routes].sort(),
        uncovered: screens.filter((screen) => !routes.has(screen)),
        coveredControls: controls[viewport],
      }));
    },
  );
  return { screens, rows, controls: inventory.routes };
}

export function uiCoverageReport(root = projectRoot) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "app", "tests/e2e", "tests/visual"],
    {
      cwd: root,
      encoding: "utf8",
    },
  ).split("\0");
  const { screens, rows, controls } = uiCoverage({
    files,
    read: (file) => readFileSync(resolve(root, file), "utf8"),
  });
  return [
    "## UI screen coverage (static)",
    "",
    "Counts app page routes visited in Playwright test source. Query-string views share their page route. Each profile uses the full route inventory.",
    "",
    "| Role | Viewport | Covered/total | Uncovered routes |",
    "| --- | --- | ---: | --- |",
    ...rows.map(
      ({ role, viewport, covered, uncovered }) =>
        `| ${role} | ${viewport} | ${covered.length}/${screens.length} | ${uncovered.map((route) => `\`${route}\``).join(", ") || "—"} |`,
    ),
    "",
    ...controlReport(screens, rows, controls),
  ].join("\n");
}

function controlReport(screens, rows, inventory) {
  const total = [...inventory.values()].reduce(
    (sum, controls) => sum + controls.length,
    0,
  );
  return [
    "## UI control coverage (static)",
    "",
    "Controls are source declarations reachable from an app page or its layouts. Repeated records from one JSX declaration count once per route. The denominator includes conditional controls across roles, viewports and page states.",
    "",
    "A Playwright action counts when exactly one control can match on a known route or Storybook story. An unresolved control that could match blocks credit. Actions that may navigate clear the route until a known URL is established. Story actions can credit the same app control in the visual fixture profile.",
    "",
    "| Role | Viewport | Covered/total | " +
      screens.map((route) => `\`${route}\``).join(" | ") +
      " |",
    "| --- | --- | ---: | " + screens.map(() => "---:").join(" | ") + " |",
    ...rows.map(({ role, viewport, coveredControls }) => {
      const cells = screens.map((route) => {
        const controls = inventory.get(route) ?? [];
        const covered = controls.filter(({ source }) =>
          coveredControls.has(route + " " + source),
        ).length;
        return `${covered}/${controls.length}`;
      });
      return `| ${role} | ${viewport} | ${coveredControls.size}/${total} | ${cells.join(" | ")} |`;
    }),
    "",
    "### Control inventory by route",
    "",
    "| Route | Control | Source | Automated test profiles |",
    "| --- | --- | --- | --- |",
    ...[...inventory].flatMap(([route, controls]) =>
      controls.map(({ role, source }) => {
        const profiles = rows
          .filter(({ coveredControls }) =>
            coveredControls.has(route + " " + source),
          )
          .map(({ role, viewport }) => `${role}/${viewport}`);
        return `| \`${route}\` | ${role} | \`${source}\` | ${profiles.join(", ") || "—"} |`;
      }),
    ),
    "",
  ];
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.stdout.write(uiCoverageReport());
}
