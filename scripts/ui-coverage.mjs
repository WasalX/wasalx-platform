import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  languageTag,
  supportedLocales,
  textDirection,
} from "../lib/i18n/locales.ts";
import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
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
const messagesFunction = Object.freeze({});
const localeReaders = new Set([messagesFunction, languageTag, textDirection]);
const navigationResponse = Object.freeze({});

function invalidateContainer(value) {
  if (isRecord(value) || Array.isArray(value)) unknownContainers.add(value);
}

function knownValue(result) {
  return result && typeof result === "object" && unknownContainers.has(result)
    ? undefined
    : result;
}

function dottedName(node) {
  if (!node) return "";
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) {
    const left = dottedName(node.expression);
    return left ? `${left}.${node.name.text}` : "";
  }
  return "";
}

function value(node, bindings) {
  if (!node) return;
  node = unwrap(node);
  if (ts.isIdentifier(node)) return knownValue(bindings.get(node.text));
  if (isFunction(node)) return { callback: node, closure: bindings };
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
    const path = dottedName(node);
    return path ? bindings.get(path) : undefined;
  }
  if (
    ts.isNewExpression(node) &&
    dottedName(node.expression) === "URL" &&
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
        (ts.isPropertyAssignment(entry) || ts.isMethodDeclaration(entry)) &&
        !ts.isComputedPropertyName(entry.name)
      )
        object[entry.name.text] = ts.isMethodDeclaration(entry)
          ? { callback: entry, closure: bindings }
          : value(entry.initializer, bindings);
      else return;
    }
    return object;
  }
  if (
    ts.isNewExpression(node) &&
    dottedName(node.expression) === "URLSearchParams" &&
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
  if (ts.isArrayLiteralExpression(node)) {
    const items = [];
    for (const element of node.elements) {
      if (ts.isSpreadElement(element)) {
        const spread = value(element.expression, bindings);
        if (!Array.isArray(spread)) return;
        items.push(...spread);
      } else {
        items.push(value(element, bindings));
      }
    }
    return items;
  }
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
  if (ts.isCallExpression(node)) {
    const reader = value(node.expression, bindings);
    if (localeReaders.has(reader)) {
      const locale = value(node.arguments[0], bindings);
      if (reader === messagesFunction)
        return bindings.get("@messages")?.[locale];
      if (supportedLocales.includes(locale)) return reader(locale);
    }
  }
  return undefined;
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

  constructor(parent, functionBoundary = false) {
    this.parent = parent;
    this.varScope = functionBoundary ? this : parent?.varScope;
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
    if (declare === "hoist") {
      if (!scope.bindings.has(target.text))
        scope.bindings.set(target.text, undefined);
    } else if (declare) scope.bindings.set(target.text, result);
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
    // Aliases share the same object and can no longer rely on its original contents.
    invalidateContainer(value(target.expression, scope));
  }
}

const isVar = (node) =>
  ts.isVariableDeclarationList(node) &&
  !(node.flags & ts.NodeFlags.BlockScoped);

const hoistedVarCache = new WeakMap();

function hoistedVarTargets(root) {
  let targets = hoistedVarCache.get(root);
  if (targets) return targets;
  targets = [];
  function visit(node) {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (isVar(node)) {
      for (const { name } of node.declarations) targets.push(name);
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
  hoistedVarCache.set(root, targets);
  return targets;
}

function hoistVars(root, scope) {
  for (const name of hoistedVarTargets(root)) {
    writeBinding(scope, name, undefined, "hoist");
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

function readsBrowserLanguage(args) {
  const [callback] = args;
  if (
    args.length !== 1 ||
    !ts.isArrowFunction(callback) ||
    callback.parameters.length
  )
    return false;
  const body = unwrap(callback.body);
  if (body.getText() === "navigator.language") return true;
  if (
    !ts.isElementAccessExpression(body) ||
    !ts.isNumericLiteral(body.argumentExpression)
  )
    return false;
  const split = body.expression;
  return (
    ts.isCallExpression(split) &&
    split.expression.getText() === "navigator.language.split" &&
    split.arguments.length === 1 &&
    ts.isStringLiteralLike(split.arguments[0])
  );
}

const parallelCalls = new Set([
  "Promise.all",
  "Promise.allSettled",
  "Promise.any",
  "Promise.race",
]);
const fixtureCalls = new Set(["test", "test.beforeEach", "test.describe"]);
const readOnlyArrayMethods = new Set([
  "at",
  "concat",
  "includes",
  "indexOf",
  "join",
  "lastIndexOf",
  "slice",
]);
const assertionMethods = new Set([
  "toBe",
  "toBeAttached",
  "toBeChecked",
  "toBeCloseTo",
  "toBeDefined",
  "toBeDisabled",
  "toBeEditable",
  "toBeEnabled",
  "toBeFocused",
  "toBeGreaterThan",
  "toBeGreaterThanOrEqual",
  "toBeHidden",
  "toBeInViewport",
  "toBeLessThan",
  "toBeLessThanOrEqual",
  "toBeNull",
  "toBeTruthy",
  "toBeUndefined",
  "toBeVisible",
  "toContain",
  "toContainEqual",
  "toContainText",
  "toEqual",
  "toHaveAccessibleDescription",
  "toHaveAccessibleName",
  "toHaveAttribute",
  "toHaveCSS",
  "toHaveClass",
  "toHaveCount",
  "toHaveJSProperty",
  "toHaveLength",
  "toHaveProperty",
  "toHaveScreenshot",
  "toHaveText",
  "toHaveTitle",
  "toHaveURL",
  "toHaveValue",
  "toMatch",
  "toMatchObject",
]);
const expectFactories = new Set(["expect", "expect.soft", "expect.poll"]);
const expectUtilities = new Set([
  ...expectFactories,
  "expect.any",
  "expect.anything",
  "expect.arrayContaining",
  "expect.objectContaining",
  "expect.stringContaining",
  "expect.stringMatching",
]);
const neutralBuiltins = new Set([
  "Boolean",
  "Number",
  "String",
  "console.debug",
  "console.error",
  "console.info",
  "console.log",
  "console.warn",
]);
const neutralTestCalls = new Set(["test.use", "test.setTimeout"]);
const playwrightBindings = new Map([
  ["expect", {}],
  ["test", {}],
]);

function isPlaywrightBinding(scope, name) {
  return !scope.has(name) || scope.get(name) === playwrightBindings.get(name);
}

function assertionReceiver(node, scope) {
  while (
    node &&
    ts.isPropertyAccessExpression(node) &&
    ["not", "rejects", "resolves"].includes(node.name.text)
  )
    node = node.expression;
  return (
    node &&
    ts.isCallExpression(node) &&
    isPlaywrightBinding(scope, "expect") &&
    expectFactories.has(node.expression.getText())
  );
}

const logicalAssignments = new Map([
  [
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandToken,
  ],
  [ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.BarBarToken],
  [
    ts.SyntaxKind.QuestionQuestionEqualsToken,
    ts.SyntaxKind.QuestionQuestionToken,
  ],
]);

function evaluateRight(operator, left) {
  if (left === undefined) return;
  switch (operator) {
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return Boolean(left);
    case ts.SyntaxKind.BarBarToken:
      return !left;
    case ts.SyntaxKind.QuestionQuestionToken:
      return left === null;
  }
}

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
    [
      "process.env.WASALX_E2E_PLATFORM_URL",
      project.platformUrl && platformOrigin + project.platformUrl,
    ],
  ]);
  const i18nImports = new Map([
    [
      "lib/i18n/locales",
      { supportedLocales: Object.keys(messages), languageTag, textDirection },
    ],
    [
      "lib/i18n/messages",
      {
        getMessages: messagesFunction,
        englishMessages: messages.en,
        arabicMessages: messages.ar,
      },
    ],
    ["lib/i18n/messages/en/tenant", { englishTenantMessages }],
    ["lib/i18n/messages/ar/tenant", { arabicTenantMessages }],
  ]);

  function originOf(node, scope) {
    const result = value(node, scope);
    if (typeof result === "symbol") return result;
    if (typeof result?.origin === "symbol") return result.origin;
  }

  function expressionValue(node, scope) {
    const expression = unwrap(node);
    if (!expression) return;
    if (
      ts.isCallExpression(expression) &&
      propertyAccess(expression, "newPage") &&
      pageContext(expression.expression.expression, scope) &&
      awaited(expression)
    )
      return Symbol("Playwright page");
    if (
      ts.isCallExpression(expression) &&
      propertyAccess(expression, "goto") &&
      typeof value(expression.expression.expression, scope) === "symbol" &&
      awaited(expression)
    )
      return navigationResponse;
    const result = value(expression, scope);
    return result === undefined
      ? controlLocator(expression, scope, value, originOf)
      : result;
  }

  function pageContext(node, scope) {
    return (
      node &&
      ts.isCallExpression(node) &&
      propertyAccess(node, "context") &&
      typeof value(node.expression.expression, scope) === "symbol"
    );
  }

  function moduleScope(sourceFile) {
    const path = sourceFile.fileName;
    if (modules.has(path)) return modules.get(path);
    const scope = new Scope(environment, true);
    modules.set(path, scope);
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !statement.importClause)
        continue;
      const { name, namedBindings } = statement.importClause;
      if (name) scope.bindings.set(name.text, undefined);
      if (namedBindings && ts.isNamespaceImport(namedBindings))
        scope.bindings.set(namedBindings.name.text, undefined);
      if (namedBindings && ts.isNamedImports(namedBindings))
        for (const entry of namedBindings.elements) {
          const specifier = statement.moduleSpecifier.text;
          const imported = (entry.propertyName ?? entry.name).text;
          const importedModule = posix
            .join(posix.dirname(path), specifier)
            .replace(/(?:\/index)?\.ts$|\/index$/u, "");
          scope.bindings.set(
            entry.name.text,
            specifier === "@playwright/test"
              ? playwrightBindings.get(imported)
              : specifier.startsWith(".")
                ? i18nImports.get(importedModule)?.[imported]
                : undefined,
          );
        }
    }
    for (const [name, helper] of sources.get(path).helpers)
      scope.bindings.set(name, helper);
    hoistVars(sourceFile, scope);
    if (path !== file)
      visit(sourceFile, scope, { viewport: undefined, pages: new Map() });
    return scope;
  }

  function callback(node, args, scope, state, proven) {
    const frame = new Scope(scope, true);
    for (const [index, parameter] of node.parameters.entries())
      writeBinding(
        frame,
        parameter.name,
        parameter.dotDotDotToken ? args?.slice(index) : args?.[index],
        true,
      );
    hoistVars(node.body, frame);
    visit(node.body, frame, state, proven);
  }

  function functionValue(helper) {
    const declaration =
      helper?.kind === ts.SyntaxKind.FunctionDeclaration
        ? helper
        : helper?.callback;
    if (declaration?.body) return declaration;
  }

  function callHelper(helper, declaration, args, state, proven) {
    if (active.has(declaration)) return false;
    active.add(declaration);
    callback(
      declaration,
      args,
      helper.closure ?? moduleScope(declaration.getSourceFile()),
      state,
      proven,
    );
    active.delete(declaration);
    return true;
  }

  function statements(nodes, scope, state, proven) {
    // A block-local declaration shadows its outer name even before initialization.
    for (const node of nodes) {
      if (ts.isVariableStatement(node) && !isVar(node.declarationList)) {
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
        isPlaywrightBinding(scope, "test") &&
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
      if (condition !== undefined)
        target = unwrap(condition ? target.whenTrue : target.whenFalse);
    }
    const name = dottedName(target);
    const playwrightTest = isPlaywrightBinding(scope, "test");
    if (
      playwrightTest &&
      /^test(?:\.describe)?\.(?:skip|fixme|fail)$/u.test(name)
    )
      return;
    if (playwrightTest && fixtureCalls.has(name)) {
      const testHelper = expressionValue(node.arguments.at(-1), scope);
      const testCallback = functionValue(testHelper);
      if (!testCallback) {
        state.pages.clear();
        return;
      }
      const tag = value(property(node.arguments[1], "tag"), scope);
      const tags = [value(node.arguments[0], scope), tag].flat().join(" ");
      if (name === "test" && project.exclude.test(tags)) return;
      const nested =
        name === "test.beforeEach"
          ? state
          : { ...state, pages: new Map(state.pages) };
      const args = name === "test.describe" ? [] : [fixtures, testInfo];
      callHelper(testHelper, testCallback, args, nested, proven);
      return;
    }
    if (parallelCalls.has(name) && !scope.has("Promise")) {
      // Concurrent arguments can complete in any order.
      for (const arg of node.arguments) visit(arg, scope, state, false);
      return;
    }

    const member =
      ts.isPropertyAccessExpression(target) ||
      ts.isElementAccessExpression(target);
    const method = ts.isPropertyAccessExpression(target)
      ? target.name.text
      : undefined;
    const receiver = member ? target.expression : undefined;
    visit(target, scope, state, proven);
    const argumentsAtCall = [];
    let unresolvedSpread = false;
    for (const arg of node.arguments) {
      visit(arg, scope, state, proven);
      if (ts.isSpreadElement(arg)) {
        const items = value(arg.expression, scope);
        if (Array.isArray(items)) argumentsAtCall.push(...items);
        else unresolvedSpread = true;
      } else argumentsAtCall.push(expressionValue(arg, scope));
    }
    if (
      method === "evaluate" &&
      typeof value(receiver, scope) === "symbol" &&
      readsBrowserLanguage(node.arguments)
    )
      return;
    for (const arg of argumentsAtCall) {
      const declaration = functionValue(arg);
      if (declaration && !callHelper(arg, declaration, undefined, state, false))
        state.pages.clear();
    }
    const receiverValue = value(receiver, scope);
    if (
      receiverValue === navigationResponse &&
      ["ok", "status"].includes(method)
    )
      return;
    const page = typeof receiverValue === "symbol" ? receiverValue : undefined;
    if (method === "newPage" && pageContext(receiver, scope)) return;
    if (method === "setViewportSize" && page) {
      state.viewport = proven
        ? project.viewports.get(
            value(property(node.arguments[0], "width"), scope),
          )
        : undefined;
      return;
    }
    if (page && (method === "goto" || method === "waitForURL")) {
      const url = value(node.arguments[0], scope);
      const destination =
        method === "waitForURL" && /[{}*]/u.test(url)
          ? undefined
          : navigation(url);
      if (proven && awaited(node) && destination) {
        state.pages.set(page, destination);
        if (state.viewport) record(state.viewport, destination);
      } else state.pages.delete(page);
      return;
    }
    if (
      method === "toHaveURL" &&
      ts.isCallExpression(receiver) &&
      receiver.expression.getText() === "expect" &&
      isPlaywrightBinding(scope, "expect")
    ) {
      const assertedPage = value(receiver.arguments[0], scope);
      if (proven && typeof assertedPage === "symbol" && awaited(node))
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
    const locatorPage =
      originOf(receiver, scope) ??
      controlLocator(receiver, scope, value, originOf)?.origin;
    if (locatorPage && navigationMethods.has(method)) {
      state.pages.delete(locatorPage);
      return;
    }
    const helper = value(target, scope);
    if (
      action ||
      (locatorPage && routeNeutralMethods.has(method)) ||
      (localeReaders.has(helper) &&
        supportedLocales.includes(argumentsAtCall[0])) ||
      (isPlaywrightBinding(scope, "expect") && expectUtilities.has(name)) ||
      (assertionMethods.has(method) && assertionReceiver(receiver, scope)) ||
      (neutralBuiltins.has(name) && !scope.has(name.split(".")[0])) ||
      (playwrightTest && neutralTestCalls.has(name))
    )
      return;

    if (Array.isArray(receiverValue) && readOnlyArrayMethods.has(method))
      return;
    invalidateContainer(receiverValue);
    const declaration = functionValue(helper);
    if (declaration) {
      const async = declaration.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
      );
      const tracked =
        !unresolvedSpread && !helper.closure && (!async || awaited(node));
      if (
        callHelper(
          helper,
          declaration,
          unresolvedSpread ? undefined : argumentsAtCall,
          state,
          proven && tracked,
        ) &&
        tracked
      )
        return;
    }
    // An unmodeled call can navigate even when it takes no page argument.
    argumentsAtCall.forEach(invalidateContainer);
    state.pages.clear();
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
      const varDeclaration = isVar(node.parent);
      if (varDeclaration && !node.initializer) return;
      visit(node.initializer, scope, state, proven);
      writeBinding(
        varDeclaration ? scope.varScope : scope,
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
        visit(node.left, scope, state, proven);
        const logical = logicalAssignments.get(operator);
        const right = logical
          ? evaluateRight(logical, value(node.left, scope))
          : true;
        if (right === false) return;
        visit(node.right, scope, state, proven && right === true);
        let result =
          proven &&
          right === true &&
          (logical || operator === ts.SyntaxKind.EqualsToken)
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
        const right = evaluateRight(operator, value(node.left, scope));
        if (right !== false)
          visit(node.right, scope, state, proven && right === true);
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
        writeBinding(
          isVar(node.initializer) ? scope.varScope : frame,
          target,
          proven ? item : undefined,
          declaration,
        );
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
    if (ts.isTryStatement(node)) {
      const { tryBlock, catchClause, finallyBlock } = node;
      visit(tryBlock, scope, state, proven && !catchClause);
      if (catchClause) {
        const frame = new Scope(scope);
        if (catchClause.variableDeclaration)
          writeBinding(
            frame,
            catchClause.variableDeclaration.name,
            undefined,
            true,
          );
        visit(catchClause.block, frame, state, false);
      }
      // A finally block also runs when the try or catch exits partway through.
      visit(finallyBlock, scope, state, Boolean(catchClause && proven));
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
  const publishedControls = new Map(
    [...inventory.routes].map(([route, candidates]) => [
      route,
      candidates.filter(({ role }) => role),
    ]),
  );
  const sources = new Map(
    files
      .filter((file) => /^tests\/(?:e2e|visual)\/.*\.[cm]?[jt]sx?$/u.test(file))
      .map((file) => {
        const text = read(file);
        return [
          file,
          {
            ast: parse(file, text),
            helpers: new Map(),
            deps: new Set(),
            usesRole: text.includes("WASALX_E2E_ROLE"),
            usesLocale: text.includes("WASALX_E2E_LOCALE"),
          },
        ];
      }),
  );
  for (const [file, { ast, helpers, deps }] of sources) {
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
      const importedPath = [path, path + ".ts", path + ".mjs"].find((candidate) =>
        sources.has(candidate),
      );
      const imported = importedPath && sources.get(importedPath);
      if (importedPath) deps.add(importedPath);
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
  const transitiveEnv = new Map();
  function envFlags(file, seen = new Set()) {
    if (transitiveEnv.has(file)) return transitiveEnv.get(file);
    if (seen.has(file)) return { usesRole: false, usesLocale: false };
    seen.add(file);
    const entry = sources.get(file);
    let usesRole = entry?.usesRole ?? false;
    let usesLocale = entry?.usesLocale ?? false;
    for (const dep of entry?.deps ?? []) {
      const child = envFlags(dep, seen);
      usesRole ||= child.usesRole;
      usesLocale ||= child.usesLocale;
    }
    const flags = { usesRole, usesLocale };
    transitiveEnv.set(file, flags);
    return flags;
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
  function specs(node, bindings) {
    node = unwrap(node);
    if (!ts.isConditionalExpression(node)) {
      const names = value(node, bindings);
      assert(
        Array.isArray(names) && names.every((name) => typeof name === "string"),
        `Unsupported Playwright test match: ${node.getText()}`,
      );
      return names;
    }
    const branch = value(node.condition, bindings);
    if (branch === undefined)
      return [
        ...specs(node.whenTrue, bindings),
        ...specs(node.whenFalse, bindings),
      ];
    return specs(branch ? node.whenTrue : node.whenFalse, bindings);
  }
  const e2eSpecs = (node, role) => (locale) => {
    const bindings = new Map(
      Object.entries(
        role === undefined ? { language: locale } : { language: locale, role },
      ),
    );
    for (const [name, initializer] of declarations) {
      if (!bindings.has(name)) bindings.set(name, value(initializer, bindings));
    }
    return specs(node, bindings).map((name) => "tests/e2e/" + name);
  };
  const projectsOption = property(options, "projects");
  const projectList = projectsOption?.expression?.expression ?? projectsOption;
  function projectsFor(role) {
    const platform = role === "platform_operator";
    const bindings = new Map([
      ["role", role],
      ["platformUrl", platform],
    ]);
    function entries(node) {
      node = unwrap(node);
      if (ts.isIdentifier(node)) return entries(declarations.get(node.text));
      if (ts.isConditionalExpression(node)) {
        const enabled = value(node.condition, bindings);
        assert.equal(
          typeof enabled,
          "boolean",
          `Unknown project condition: ${node.condition.getText()}`,
        );
        return entries(enabled ? node.whenTrue : node.whenFalse);
      }
      if (!ts.isArrayLiteralExpression(node)) return [node];
      return node.elements.flatMap((entry) =>
        entries(ts.isSpreadElement(entry) ? entry.expression : entry),
      );
    }
    return entries(projectList).flatMap((entry) => {
      const name = property(entry, "name")?.text;
      const viewport =
        name === "desktop" || name?.startsWith("desktop-")
          ? "desktop"
          : name?.startsWith("mobile-")
            ? "phone"
            : undefined;
      if (!viewport) return [];
      const exclude = property(entry, "grepInvert");
      const regex = value(
        declarations.get(exclude?.getText()) ?? exclude,
        bindings,
      );
      const use = property(entry, "use");
      const width = value(
        property(
          property(declarations.get(use?.getText()) ?? use, "viewport"),
          "width",
        ),
        bindings,
      );
      assert(
        Number.isFinite(width) && (!exclude || regex instanceof RegExp),
        `Unsupported Playwright project ${name}`,
      );
      const match =
        property(entry, "testMatch") ??
        (platform ? matches.whenTrue : matches.whenFalse);
      return [
        {
          name,
          viewport,
          width,
          exclude: regex ?? /(?!)/u,
          specs: e2eSpecs(match, role),
        },
      ];
    });
  }
  const groups = roles.map((role) => ({ role, projects: projectsFor(role) }));
  assert(
    groups.length && groups.every(({ projects }) => projects.length),
    "No Playwright tenant roles or desktop/phone projects found",
  );
  const viewports = new Map(
    groups.flatMap(({ projects }) =>
      projects.map(({ width, viewport }) => [width, viewport]),
    ),
  );
  const platformFixture = read("tests/hosted-platform-operator.mjs");
  const platformUrl =
    /WASALX_E2E_PLATFORM_URL:\s*\w+\s*\+\s*["']([^"']+)["']/u.exec(
      platformFixture,
    )?.[1];
  assert(platformUrl, "No fixed path in the hosted platform fixture URL");
  groups.push({
    role: "platform_operator",
    projects: projectsFor("platform_operator").map((project) => ({
      ...project,
      platformUrl,
    })),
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
    specs: () => visualSpecs,
    viewport: viewports.get(value(visualWidth, new Map())),
    exclude: /(?!)/u,
  };
  const visualGroups = {
    role: "visual_fixture",
    projects: [visualProject],
  };

  const evidenceCache = new Map();
  const rows = [...groups, visualGroups].flatMap(
    ({ role, projects: selected }) => {
      const covered = { desktop: new Set(), phone: new Set() };
      const controls = { desktop: new Set(), phone: new Set() };
      for (const project of selected) {
        for (const locale of Object.keys(messages)) {
          for (const file of new Set(project.specs(locale))) {
            assert(sources.has(file), `Missing Playwright spec ${file}`);
            const { usesRole, usesLocale } = envFlags(file);
            const cacheKey = `${file}\0${project.name}\0${project.viewport}\0${project.platformUrl ?? ""}\0${usesRole ? role : "*"}\0${usesLocale ? locale : "*"}`;
            let events = evidenceCache.get(cacheKey);
            if (!events) {
              events = [];
              collectEvidence(
                sources,
                file,
                { ...project, viewports },
                role,
                locale,
                messages,
                (viewport, destination, locator) => {
                  events.push([viewport, destination, locator]);
                },
              );
              evidenceCache.set(cacheKey, events);
            }
            for (const [viewport, { path, story }, locator] of events) {
              if (story) {
                if (!locator) continue;
                const match = matchControl(
                  inventory.stories.get(story) ?? [],
                  locator,
                );
                if (match)
                  for (const [screen, entries] of publishedControls) {
                    if (entries.some(({ source }) => source === match.source))
                      controls[viewport].add(screen + " " + match.source);
                  }
                continue;
              }
              const route = screens.includes(path)
                ? path
                : screens.find((route) => routeMatches(route, path));
              if (!route) continue;
              if (!locator) covered[viewport].add(route);
              else {
                const match = matchControl(
                  inventory.routes.get(route) ?? [],
                  locator,
                );
                if (match) controls[viewport].add(route + " " + match.source);
              }
            }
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
  return { screens, rows, controls: publishedControls };
}

export function repositoryUiCoverage(root = projectRoot) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "app", "tests/e2e", "tests/visual"],
    {
      cwd: root,
      encoding: "utf8",
    },
  ).split("\0");
  return uiCoverage({
    files,
    read: (file) => readFileSync(resolve(root, file), "utf8"),
  });
}

export function uiCoverageReport(root = projectRoot) {
  const { screens, rows, controls } = repositoryUiCoverage(root);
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
