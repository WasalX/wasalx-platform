import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { canAccessTenantView } from "../app/quick-jump-access.ts";
import { safeNavigationTarget } from "../app/url-view-state.ts";
import {
  languageTag,
  supportedLocales,
  textDirection,
} from "../lib/i18n/locales.ts";
import { arabicTenantMessages } from "../lib/i18n/messages/ar/tenant.ts";
import { interpolateMessage } from "../lib/i18n/translate.ts";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import {
  controlActions,
  controlInventory,
  controlLocator,
  exercisedControl,
  controlEvidence,
} from "./ui-controls.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
// Locale catalogues that test sources import directly, keyed by module path.
const catalogRoot = new URL("../lib/i18n/messages/", import.meta.url);

// Maps a recursive listing of the catalogue folder, with either path separator,
// to [module path, file relative to the folder] pairs.
export function catalogFiles(listing) {
  return listing
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /^[a-z]+\/[\w-]+\.ts$/u.test(file))
    .map((file) => [
      "lib/i18n/messages/" + file.replace(/(?:\/index)?\.ts$/u, ""),
      file,
    ]);
}

const catalogModules = new Map(
  await Promise.all(
    catalogFiles(readdirSync(catalogRoot, { recursive: true })).map(
      async ([module, file]) => [
        module,
        { ...(await import(new URL(file, catalogRoot))) },
      ],
    ),
  ),
);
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
const collectionValues = new WeakMap();
const collectionMethods = new Map([
  ["Map", new Set(["get", "set", "has", "delete", "clear"])],
  ["WeakMap", new Set(["get", "set", "has", "delete"])],
]);
const unknownContainers = new WeakSet();
const messagesFunction = Object.freeze({});
const localeReaders = new Set([messagesFunction, languageTag, textDirection]);
const navigationResponse = Object.freeze({});
const translatorFactory = Object.freeze({});
const translators = new WeakSet();

function translator(dictionary) {
  const translate = (key, values = {}) =>
    typeof key === "string" &&
    Object.hasOwn(dictionary, key) &&
    typeof dictionary[key] === "string" &&
    values &&
    typeof values === "object" &&
    Object.values(values).every((entry) =>
      ["string", "number"].includes(typeof entry),
    )
      ? interpolateMessage(dictionary[key], values)
      : undefined;
  translators.add(translate);
  return translate;
}

// Playwright pages, locators and callbacks can reach a page.
const pageValue = (result) =>
  typeof result === "symbol" ||
  Boolean(functionValue(result)) ||
  typeof result?.origin === "symbol";

function originOf(node, scope) {
  const result = value(node, scope);
  if (typeof result === "symbol") return result;
  if (typeof result?.origin === "symbol") return result.origin;
}

function functionValue(helper) {
  const declaration =
    helper?.kind === ts.SyntaxKind.FunctionDeclaration
      ? helper
      : helper?.callback;
  if (declaration?.body) return declaration;
}

const locatorBuilders = new Set([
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
]);

const stringMethods = new Set([
  "at",
  "endsWith",
  "includes",
  "padStart",
  "replace",
  "replaceAll",
  "slice",
  "split",
  "startsWith",
  "toLowerCase",
  "toString",
  "toUpperCase",
  "trim",
]);

function pureReceiver(node, scope) {
  if (!ts.isPropertyAccessExpression(node)) return false;
  const receiver = node.expression;
  const method = node.name.text;
  return (
    (stringMethods.has(method) &&
      (ts.isStringLiteralLike(receiver) ||
        ts.isTemplateExpression(receiver) ||
        typeof value(receiver, scope) === "string")) ||
    (locatorBuilders.has(method) && Boolean(originOf(receiver, scope)))
  );
}

function returnedExpression(declaration) {
  const { body } = declaration;
  if (
    !body ||
    declaration.asteriskToken ||
    declaration.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
    )
  )
    return;
  if (!ts.isBlock(body)) return body;
  const [statement] = body.statements;
  if (body.statements.length === 1 && ts.isReturnStatement(statement))
    return statement.expression;
}

// A helper is pure when its only statement returns an expression without page effects.
function pureHelper(helper, scope, seen = new Set()) {
  if (translators.has(helper) || localeReaders.has(helper)) return true;
  if (helper === translatorFactory) return true;
  const declaration = functionValue(helper);
  const body = declaration && returnedExpression(declaration);
  if (!body || seen.has(declaration)) return false;
  seen.add(declaration);
  const closure = helperScope(helper, scope);
  let pure = Boolean(closure);
  const check = (node) => {
    if (!pure || isFunction(node)) return;
    if (
      ts.isAwaitExpression(node) ||
      ts.isYieldExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isDeleteExpression(node) ||
      ts.isTaggedTemplateExpression(node) ||
      (ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      ((ts.isPrefixUnaryExpression(node) ||
        ts.isPostfixUnaryExpression(node)) &&
        [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(
          node.operator,
        ))
    ) {
      pure = false;
      return;
    }
    if (
      ts.isCallExpression(node) &&
      !pureReceiver(node.expression, closure) &&
      !pureHelper(value(node.expression, closure), closure, seen)
    ) {
      pure = false;
      return;
    }
    ts.forEachChild(node, check);
  };
  check(body);
  seen.delete(declaration);
  return pure;
}

function helperScope(helper, scope) {
  return (
    helper.closure ??
    scope.get("@moduleScope")?.(functionValue(helper).getSourceFile())
  );
}

const activeHelpers = new Set();

// Evaluates a pure helper's returned value or locator for the given call.
function helperResult(helper, call, scope) {
  const declaration = functionValue(helper);
  const body = declaration && returnedExpression(declaration);
  if (
    !body ||
    activeHelpers.has(declaration) ||
    call.arguments.some(ts.isSpreadElement) ||
    !pureHelper(helper, scope)
  )
    return;
  const frame = new Scope(helperScope(helper, scope), true);
  for (const [index, parameter] of declaration.parameters.entries()) {
    if (parameter.dotDotDotToken) return;
    const argument = call.arguments[index];
    const result = argument
      ? (value(argument, scope) ??
        controlLocator(argument, scope, value, originOf))
      : parameter.initializer && value(parameter.initializer, frame);
    writeBinding(frame, parameter.name, result, true);
  }
  activeHelpers.add(declaration);
  try {
    return (
      value(body, frame) ?? controlLocator(unwrap(body), frame, value, originOf)
    );
  } finally {
    activeHelpers.delete(declaration);
  }
}

function invalidateContainer(value) {
  if (isRecord(value) || Array.isArray(value)) unknownContainers.add(value);
}

function knownValue(result) {
  return result && typeof result === "object" && unknownContainers.has(result)
    ? undefined
    : result;
}

function value(node, bindings) {
  if (!node) return;
  node = unwrap(node);
  if (isFunction(node)) return { callback: node, closure: bindings };
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll("_", ""));
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken
  ) {
    const operand = value(node.operand, bindings);
    if (typeof operand === "number") return -operand;
  }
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
  if (
    ts.isNewExpression(node) &&
    ts.isIdentifier(node.expression) &&
    !node.arguments?.length &&
    !bindings.has(node.expression.text) &&
    collectionMethods.has(node.expression.text)
  ) {
    const collection = {};
    collectionValues.set(
      collection,
      collectionMethods.get(node.expression.text),
    );
    return collection;
  }
  if (ts.isObjectLiteralExpression(node)) {
    const object = Object.create(null);
    for (const entry of node.properties) {
      if (ts.isSpreadAssignment(entry)) {
        const source = value(entry.expression, bindings);
        if (!isRecord(source)) return;
        Object.assign(object, source);
      } else if (ts.isShorthandPropertyAssignment(entry))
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
    const args = node.arguments.map((argument) =>
      ts.isSpreadElement(argument) ? undefined : value(argument, bindings),
    );
    if (args.every((argument) => argument !== undefined)) {
      if (reader === translatorFactory && args.length === 1)
        return args[0] && typeof args[0] === "object"
          ? translator(args[0])
          : undefined;
      if (translators.has(reader)) return reader(...args);
    }
    const result = helperResult(reader, node, bindings);
    if (result !== undefined) return result;
  }
  return knownValue(bindings.get(node.getText()));
}

function calleeName(node) {
  if (ts.isPropertyAccessExpression(node))
    return calleeName(node.expression) + "." + node.name.text;
  return node.getText();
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

function navigation(url, role) {
  const path = pathname(url);
  if (path === "/app") {
    const query = new URL(url, platformOrigin).searchParams;
    const view = query.get("view") ?? "overview";
    const mode =
      view === "inbox"
        ? query.get("workspace") === "groups" ||
          safeNavigationTarget(query.get("group"), "group")
          ? "groups"
          : "tickets"
        : undefined;
    // A view has to be accessible in both portal modes for the URL to prove it.
    if (
      canAccessTenantView(view, role, false) &&
      canAccessTenantView(view, role, true)
    )
      return { path, view, mode };
    return { path, mode };
  }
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

function hoistVars(root, scope) {
  function visit(node) {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (isVar(node)) {
      for (const { name } of node.declarations)
        writeBinding(scope, name, undefined, "hoist");
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
}

const navigationMethods = new Set([
  ...controlActions,
  "goBack",
  "goForward",
  "goto",
  "reload",
  "setContent",
  "scrollIntoViewIfNeeded",
  "waitForURL",
  "waitForNavigation",
  "dispatchEvent",
  "evaluate",
  "evaluateAll",
  "evaluateHandle",
  "waitForFunction",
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
  "viewportSize",
  "boundingBox",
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

// Application modules cannot reach a test page unless a call passes one.
const appExport = Object.freeze({});
const builtinNamespaces = new Set([
  "Array",
  "Date",
  "Intl",
  "JSON",
  "Math",
  "Number",
  "Object",
  "String",
]);
// Array and string methods whose result is again plain data.
const dataMethods = new Set([
  "concat",
  "filter",
  "flat",
  "flatMap",
  "map",
  "slice",
  "split",
  "toLowerCase",
  "toUpperCase",
  "trim",
]);
const browserMethods = new Set([
  "$eval",
  "$$eval",
  "addInitScript",
  "evaluate",
  "evaluateAll",
  "evaluateHandle",
  "waitForFunction",
]);

const listenerMethods = new Set([
  "addListener",
  "exposeBinding",
  "exposeFunction",
  "on",
  "once",
  "route",
]);

// Browser callbacks are opaque unless their operations are known reads.
const browserReadCalls = new Set([
  "Date.now",
  "Math.ceil",
  "Math.floor",
  "Math.max",
  "Math.min",
  "Math.round",
  "document.getAnimations",
  "document.querySelector",
  "document.querySelectorAll",
  "getComputedStyle",
  "localStorage.getItem",
  "sessionStorage.getItem",
  "matchMedia",
  "navigator.language.split",
  "Number",
  "parseFloat",
  "parseInt",
  "window.getComputedStyle",
  "window.matchMedia",
]);
const domReadMethods = new Set([
  "closest",
  "contains",
  "getAttribute",
  "getBoundingClientRect",
  "getClientRects",
  "hasAttribute",
  "matches",
  "querySelector",
  "querySelectorAll",
]);
const browserArrayReads = new Set([
  "every",
  "filter",
  "find",
  "flatMap",
  "map",
  "some",
]);
const scrollEvents = ["Scroll", "ScrollEnd"];

function browserOperation(call, locator) {
  const events = new Set();
  const script = call.arguments.find(isFunction);
  if (!script) return false;
  const locals = new Map();
  function remember(node) {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      const name = node.name.text;
      locals.set(name, locals.has(name) ? undefined : node);
    }
    ts.forEachChild(node, remember);
  }
  remember(script);
  const head = (node) =>
    ts.isPropertyAccessExpression(node)
      ? head(node.expression)
      : ts.isIdentifier(node)
        ? node.text
        : undefined;
  const animations = (node) =>
    node &&
    ts.isCallExpression(node) &&
    propertyAccess(node, "getAnimations") &&
    node.expression.expression.getText() === "document" &&
    !locals.has("document");

  function receiverType(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return;
    const next = new Set([...seen, node]);
    if (animations(node)) return "animations";
    if (ts.isArrayLiteralExpression(node)) return "array";
    if (ts.isStringLiteralLike(node)) return "string";
    if (ts.isIdentifier(node)) {
      if (node.text === "document" && !locals.has(node.text)) return "element";
      const binding = locals.get(node.text);
      if (binding === script.parameters[0] && binding && locator)
        return propertyAccess(call, "evaluateAll") ? "elements" : "element";
      if (
        binding &&
        ts.isVariableDeclaration(binding) &&
        binding.parent.flags & ts.NodeFlags.Const
      ) {
        if (ts.isForOfStatement(binding.parent.parent)) {
          const sequence = receiverType(binding.parent.parent.expression, next);
          return sequence === "animations"
            ? "animation"
            : sequence === "elements"
              ? "element"
              : undefined;
        }
        return receiverType(binding.initializer, next);
      }
      if (
        binding &&
        ts.isParameter(binding) &&
        binding === binding.parent.parameters[0]
      ) {
        const collectionCall = binding.parent.parent;
        if (
          ts.isCallExpression(collectionCall) &&
          ts.isPropertyAccessExpression(collectionCall.expression) &&
          browserArrayReads.has(collectionCall.expression.name.text)
        ) {
          if (
            receiverType(collectionCall.expression.expression, next) ===
            "elements"
          )
            return "element";
        }
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const type = receiverType(node.expression, next);
      if (
        type === "element" &&
        ["body", "documentElement", "parentElement"].includes(node.name.text)
      )
        return "element";
      if (type === "animation" && node.name.text === "effect") return "effect";
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      receiverType(node.expression.expression, next) === "element"
    ) {
      if (["closest", "querySelector"].includes(node.expression.name.text))
        return "element";
      if (node.expression.name.text === "querySelectorAll") return "elements";
    }
  }

  function unsafe(node) {
    if (ts.isTypeNode(node)) return false;
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      const name =
        ts.isPropertyAccessExpression(target) &&
        ts.isIdentifier(target.expression)
          ? target.expression.text + "." + target.name.text
          : target.getText();
      if (!locals.has("window") && name === "window.scrollTo") {
        scrollEvents.forEach((event) => events.add(event));
      } else if (locals.has(head(target)) || !browserReadCalls.has(name)) {
        if (!ts.isPropertyAccessExpression(target)) return true;
        const method = target.name.text;
        const type = receiverType(target.expression);
        if (type === "animation" && method === "cancel") {
          events.add("AnimationCancel");
          events.add("TransitionCancel");
          events.add("Cancel");
        } else if (!(
          (type === "element" && domReadMethods.has(method)) ||
          (["elements", "animations", "array"].includes(type) &&
            browserArrayReads.has(method)) ||
          (type === "string" && stringMethods.has(method)) ||
          (type === "effect" && method === "getComputedTiming")
        ))
          return true;
      }
    }
    if (
      ts.isNewExpression(node) ||
      ts.isDeleteExpression(node) ||
      ts.isTaggedTemplateExpression(node) ||
      ts.isThrowStatement(node) ||
      (ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
      ((ts.isPrefixUnaryExpression(node) ||
        ts.isPostfixUnaryExpression(node)) &&
        [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(
          node.operator,
        ))
    )
      return true;
    return ts.forEachChild(node, unsafe) === true;
  }
  if (!unsafe(script.body)) return [...events];
}

// Statement results: control leaves the function on every path, or on some paths.
const exits = "exits";
const mayExit = "may exit";
const possibleExit = (results) => (results.some(Boolean) ? mayExit : undefined);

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
    expectFactories.has(calleeName(node.expression))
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
  const contexts = new Map();
  const callResults = new Map();
  const modules = new Map();
  const fixturePage = Symbol("Playwright page");
  const fixtures = Object.assign(Object.create(null), { page: fixturePage });
  const testInfo = { project: { name: project.name } };
  const environment = new Scope();
  environment.bindings = new Map([
    ["process.env.WASALX_E2E_ROLE", role],
    ["process.env.WASALX_E2E_LOCALE", locale],
    ["@messages", messages],
    ["@moduleScope", (sourceFile) => moduleScope(sourceFile)],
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
    ["lib/i18n/translate", { createTranslator: translatorFactory }],
    ["lib/i18n/messages/en/tenant", { englishTenantMessages }],
    ["lib/i18n/messages/ar/tenant", { arabicTenantMessages }],
  ]);

  function expressionValue(node, scope) {
    const expression = unwrap(node);
    if (!expression) return;
    if (callResults.has(expression)) return callResults.get(expression);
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
    if (result !== undefined) return result;
    const locator = controlLocator(expression, scope, value, originOf);
    if (locator) return locator;
    if (
      !ts.isCallExpression(expression) ||
      !ts.isPropertyAccessExpression(expression.expression)
    )
      return;
    const { name, expression: receiver } = expression.expression;
    if (
      !["context", "page"].includes(name.text) &&
      !locatorBuilders.has(name.text)
    )
      return;
    const target = expressionValue(receiver, scope);
    if (name.text === "context" && typeof target === "symbol") {
      if (!contexts.has(target)) contexts.set(target, { contextFor: target });
      return contexts.get(target);
    }
    const origin = typeof target === "symbol" ? target : target?.origin;
    if (origin && locatorBuilders.has(name.text)) return { origin };
    if (target?.origin && name.text === "page") return origin;
  }

  function pageContext(node, scope) {
    return expressionValue(node, scope)?.contextFor;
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
            .replace(/(?:\/index)?\.[cm]?[jt]sx?$|\/index$/u, "");
          scope.bindings.set(
            entry.name.text,
            specifier === "@playwright/test"
              ? playwrightBindings.get(imported)
              : specifier.startsWith(".")
                ? ((i18nImports.get(importedModule) ??
                    catalogModules.get(importedModule))?.[imported] ??
                  (/^(?:app|lib|packages)\//u.test(importedModule)
                    ? appExport
                    : undefined))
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

  // Returns each value the call returned; undefined marks an unknown return.
  function callback(node, args, scope, state, proven) {
    const frame = new Scope(scope, true);
    frame.returns = [];
    for (const [index, parameter] of node.parameters.entries())
      writeBinding(
        frame,
        parameter.name,
        parameter.dotDotDotToken ? args?.slice(index) : args?.[index],
        true,
      );
    hoistVars(node.body, frame);
    visit(node.body, frame, state, proven);
    if (!ts.isBlock(node.body))
      frame.returns.push(
        proven ? expressionValue(node.body, frame) : undefined,
      );
    return frame.returns;
  }

  function callHelper(helper, declaration, args, state, proven) {
    if (active.has(declaration)) return false;
    active.add(declaration);
    const returns = callback(
      declaration,
      args,
      helper.closure ?? moduleScope(declaration.getSourceFile()),
      state,
      proven,
    );
    active.delete(declaration);
    return returns;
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
    let exit;
    for (const node of nodes) {
      if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
        visit(node.expression, scope, state, proven);
        if (ts.isReturnStatement(node))
          scope.varScope?.returns?.push(
            proven ? expressionValue(node.expression, scope) : undefined,
          );
        return proven ? exits : mayExit;
      }
      if (ts.isBreakStatement(node) || ts.isContinueStatement(node))
        return exit;
      const call = ts.isExpressionStatement(node) && unwrap(node.expression);
      if (
        proven &&
        call &&
        ts.isCallExpression(call) &&
        call.expression.getText() === "test.skip" &&
        isPlaywrightBinding(scope, "test") &&
        (!call.arguments.length || value(call.arguments[0], scope) !== false)
      )
        return exits;
      const result = visit(node, scope, state, proven);
      if (result === exits) return exits;
      // Statements after a possible return run only on some paths.
      if (result === mayExit) {
        exit = mayExit;
        proven = false;
      }
    }
    return exit;
  }

  function visitCall(node, scope, state, proven) {
    callResults.delete(node);
    let target = unwrap(node.expression);
    if (ts.isConditionalExpression(target)) {
      const condition = value(target.condition, scope);
      if (condition !== undefined)
        target = unwrap(condition ? target.whenTrue : target.whenFalse);
    }
    const name = calleeName(target);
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
          : {
              ...state,
              pages: new Map(state.pages),
              listeners: [...(state.listeners ?? [])],
            };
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
      : ts.isElementAccessExpression(target)
        ? value(target.argumentExpression, scope)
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
    const helper = value(target, scope);
    const receiverValue = expressionValue(receiver, scope);
    const page = typeof receiverValue === "symbol" ? receiverValue : undefined;
    const locatorPage = page ?? receiverValue?.origin;
    const browser = Boolean(locatorPage && browserMethods.has(method));
    const listenerPage = page ?? receiverValue?.contextFor;
    const event = argumentsAtCall[0];
    const callback = argumentsAtCall.at(-1);
    if (listenerPage && ["off", "removeListener", "unroute"].includes(method)) {
      const kind = method === "unroute" ? "route" : "event";
      if (proven && event !== undefined)
        state.listeners = state.listeners?.filter(
          (entry) =>
            entry.receiver !== receiverValue ||
            entry.kind !== kind ||
            entry.event !== event ||
            (kind === "route" && argumentsAtCall.length === 1
              ? false
              : !functionValue(callback) || entry.callback !== callback),
        );
      return;
    }
    if (listenerPage && listenerMethods.has(method)) {
      const declaration = functionValue(callback);
      const shadow = {
        ...state,
        pages: new Map(state.pages),
        listeners: [...(state.listeners ?? [])],
        listenerNavigation: new Set(),
      };
      const analyzed =
        declaration &&
        callHelper(callback, declaration, undefined, shadow, false);
      if (!analyzed || shadow.listenerNavigation.size) {
        (state.listeners ??= []).push({
          receiver: receiverValue,
          event,
          callback,
          kind:
            method === "route"
              ? "route"
              : ["exposeBinding", "exposeFunction"].includes(method)
                ? "binding"
                : "event",
          pages: analyzed ? shadow.listenerNavigation : undefined,
        });
      }
      return;
    }
    if (
      browser &&
      method === "evaluate" &&
      readsBrowserLanguage(node.arguments)
    )
      return;
    for (const arg of browser ? [] : argumentsAtCall) {
      const declaration = functionValue(arg);
      if (declaration && !callHelper(arg, declaration, undefined, state, false))
        state.pages.clear();
    }
    if (
      receiverValue === navigationResponse &&
      ["ok", "status"].includes(method)
    )
      return;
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
          : navigation(url, role);
      const interrupted = state.listeners?.some(
        (entry) =>
          (entry.pages?.has(page) ?? true) &&
          (entry.kind === "route" ||
            (entry.kind === "event" &&
              [
                undefined,
                "load",
                "domcontentloaded",
                "framenavigated",
                "request",
                "response",
                "requestfinished",
                "requestfailed",
              ].includes(entry.event))),
      );
      if (proven && awaited(node) && destination && !interrupted) {
        state.pages.set(page, destination);
        if (state.viewport) record(state.viewport, destination);
      } else state.pages.delete(page);
      state.listenerNavigation?.add(page);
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
          navigation(value(node.arguments[0], scope), role),
        );
      return;
    }
    if (
      method === "toHaveAttribute" &&
      proven &&
      awaited(node) &&
      ts.isCallExpression(receiver) &&
      receiver.expression.getText() === "expect" &&
      isPlaywrightBinding(scope, "expect") &&
      argumentsAtCall[0] === "data-workspace-view-ready" &&
      typeof argumentsAtCall[1] === "string"
    ) {
      const target = expressionValue(receiver.arguments[0], scope);
      const destination =
        target?.locator === "locator" && target.selector === "#main-content"
          ? state.pages.get(target.origin)
          : undefined;
      if (destination?.path === "/app")
        state.pages.set(target.origin, {
          ...destination,
          view: argumentsAtCall[1],
        });
      return;
    }
    const action =
      proven &&
      awaited(node) &&
      !unresolvedSpread &&
      exercisedControl(node, scope, value, originOf);
    const pendingNavigation =
      locatorPage &&
      state.listeners?.some((entry) => entry.pages?.has(locatorPage) ?? true);
    const destination =
      action && !pendingNavigation && state.pages.get(action.origin);
    const control =
      destination && state.viewport
        ? record(state.viewport, destination, {
            ...action,
            view: destination.view,
            mode: destination.mode,
          })
        : undefined;
    if (locatorPage && (navigationMethods.has(method) || browser)) {
      const events =
        method === "scrollIntoViewIfNeeded"
          ? scrollEvents
          : browser && method !== "addInitScript"
            ? browserOperation(node, receiverValue?.origin)
            : undefined;
      const current = state.pages.get(locatorPage);
      const effects =
        control ??
        (events &&
          current &&
          (events.length
            ? record(state.viewport, current, { events })
            : { staysOnRoute: true }));
      if (!effects?.staysOnRoute) {
        state.pages.delete(locatorPage);
        state.listenerNavigation?.add(locatorPage);
      } else if (effects.changesView)
        state.pages.set(locatorPage, {
          path: current.path,
          story: current.story,
        });
      return;
    }
    if (
      action ||
      (member && pureReceiver(target, scope)) ||
      collectionValues.get(receiverValue)?.has(method) ||
      // API requests share cookies with the page but never navigate it.
      (receiver &&
        ts.isPropertyAccessExpression(receiver) &&
        receiver.name.text === "request" &&
        typeof value(receiver.expression, scope) === "symbol") ||
      (locatorPage && routeNeutralMethods.has(method)) ||
      (method === "page" && receiverValue?.origin) ||
      (localeReaders.has(helper) &&
        supportedLocales.includes(argumentsAtCall[0])) ||
      (!unresolvedSpread && pureHelper(helper, scope)) ||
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
      // A call that completes before the next statement runs in order with it.
      const complete = !unresolvedSpread && (!async || awaited(node));
      const isolated =
        ts.isFunctionDeclaration(helper) &&
        helper.getSourceFile().fileName !== file &&
        !unresolvedSpread &&
        !argumentsAtCall.some(pageValue);
      const helperState = isolated
        ? {
            ...state,
            pages: new Map(state.pages),
            listenerNavigation: new Set(),
          }
        : state;
      const returns = callHelper(
        helper,
        declaration,
        unresolvedSpread ? undefined : argumentsAtCall,
        helperState,
        proven && complete,
      );
      if (isolated) {
        for (const page of helperState.listenerNavigation) {
          state.pages.delete(page);
          state.listenerNavigation?.add(page);
        }
      }
      if (returns && !unresolvedSpread) {
        if (complete && returns.length === 1 && returns[0] !== undefined)
          callResults.set(node, returns[0]);
        return;
      }
    }
    argumentsAtCall.forEach(invalidateContainer);
    // A method of known data navigates only through a page or locator it is given.
    // Its callback arguments were already visited above.
    const knownData =
      (receiverValue !== undefined &&
        receiverValue !== null &&
        !pageValue(receiverValue)) ||
      dataNode(receiver, scope) ||
      helper === appExport;
    const passedPage = node.arguments.some(
      (argument) => !isFunction(argument) && reachesPage(argument, scope),
    );
    if (passedPage || locatorPage)
      for (const origin of state.pages.keys())
        state.listenerNavigation?.add(origin);
    if (declaration || !knownData || passedPage) {
      if (state.listenerNavigation && (locatorPage || passedPage))
        state.listenerNavigation.add(locatorPage ?? fixturePage);
      state.pages.clear();
    }
  }

  // Strings, arrays, records and builtin namespaces, even with unknown contents.
  function dataNode(node, scope) {
    node = unwrap(node);
    if (!node) return false;
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateExpression(node) ||
      ts.isArrayLiteralExpression(node) ||
      ts.isObjectLiteralExpression(node)
    )
      return true;
    if (ts.isIdentifier(node)) {
      if (!scope.has(node.text)) return builtinNamespaces.has(node.text);
      const raw = scope.get(node.text);
      return typeof raw === "string" || Array.isArray(raw) || isRecord(raw);
    }
    return (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      dataMethods.has(node.expression.name.text) &&
      dataNode(node.expression.expression, scope)
    );
  }

  function reachesPage(node, scope) {
    node = unwrap(node);
    while (
      node &&
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node) ||
        ts.isCallExpression(node))
    ) {
      if (pageValue(expressionValue(node, scope))) return true;
      node = unwrap(node.expression);
    }
    if (!node) return false;
    if (isFunction(node) || ts.isSpreadElement(node)) return true;
    if (ts.isIdentifier(node)) return pageValue(value(node, scope));
    if (ts.isArrayLiteralExpression(node))
      return node.elements.some((entry) => reachesPage(entry, scope));
    if (ts.isObjectLiteralExpression(node))
      return node.properties.some((entry) =>
        ts.isPropertyAssignment(entry)
          ? reachesPage(entry.initializer, scope)
          : ts.isShorthandPropertyAssignment(entry)
            ? reachesPage(entry.name, scope)
            : ts.isSpreadAssignment(entry)
              ? reachesPage(entry.expression, scope)
              : true,
      );
    return false;
  }

  function visit(node, scope, state, proven = true) {
    if (
      !node ||
      ts.isTypeNode(node) ||
      isFunction(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isImportDeclaration(node)
    )
      return;
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node))
      return statements([node], scope, state, proven);
    if (ts.isBlock(node) || ts.isSourceFile(node))
      return statements(
        node.statements,
        ts.isBlock(node) ? new Scope(scope) : scope,
        state,
        proven,
      );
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
      if (proven && condition !== undefined)
        return visit(condition ? yes : no, new Scope(scope), state, true);
      return possibleExit([
        visit(yes, new Scope(scope), state, false),
        visit(no, new Scope(scope), state, false),
      ]);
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
      const results = [];
      for (const item of items ?? [undefined]) {
        const frame = new Scope(scope);
        writeBinding(
          isVar(node.initializer) ? scope.varScope : frame,
          target,
          proven ? item : undefined,
          declaration,
        );
        results.push(
          visit(node.statement, frame, state, proven && items !== undefined),
        );
      }
      return possibleExit(results);
    }
    if (
      ts.isForStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      const frame = new Scope(scope);
      const results = [];
      ts.forEachChild(node, (child) => {
        results.push(visit(child, frame, state, false));
      });
      return possibleExit(results);
    }
    if (ts.isSwitchStatement(node)) {
      visit(node.expression, scope, state, proven);
      return possibleExit(
        node.caseBlock.clauses.map((clause) => {
          const frame = new Scope(scope);
          if (ts.isCaseClause(clause))
            visit(clause.expression, frame, state, false);
          return statements(clause.statements, frame, state, false);
        }),
      );
    }
    if (ts.isTryStatement(node)) {
      const { tryBlock, catchClause, finallyBlock } = node;
      const results = [visit(tryBlock, scope, state, proven && !catchClause)];
      if (results[0] === exits && !catchClause) results.push(exits);
      if (catchClause) {
        const frame = new Scope(scope);
        if (catchClause.variableDeclaration)
          writeBinding(
            frame,
            catchClause.variableDeclaration.name,
            undefined,
            true,
          );
        results.push(visit(catchClause.block, frame, state, false));
      }
      // A finally block also runs when the try or catch exits partway through.
      const final = visit(
        finallyBlock,
        scope,
        state,
        Boolean(catchClause && proven),
      );
      return final === exits || results.at(-1) === exits
        ? exits
        : possibleExit([...results, final]);
    }
    if (ts.isCallExpression(node)) {
      visitCall(node, scope, state, proven);
      return;
    }
    const results = [];
    ts.forEachChild(node, (child) => {
      results.push(visit(child, scope, state, proven));
    });
    return possibleExit(results);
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
    [...inventory.routes].map(([route, { controls: candidates }]) => [
      route,
      candidates.filter(({ role }) => role),
    ]),
  );
  const sources = new Map(
    files
      .filter((file) =>
        /^tests\/(?:e2e|visual|helpers)\/.*\.[cm]?[jt]sx?$/u.test(file),
      )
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
    specs: e2eSpecs(matches.whenFalse, role),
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
                  const evidence = controlEvidence(
                    inventory.stories.get(story),
                    locator,
                  );
                  if (evidence.match)
                    for (const [screen, entries] of publishedControls) {
                      if (
                        entries.some(
                          ({ source }) => source === evidence.match.source,
                        )
                      )
                        controls[viewport].add(
                          screen + " " + evidence.match.source,
                        );
                    }
                  return evidence;
                }
                const route = screens.includes(path)
                  ? path
                  : screens.find((route) => routeMatches(route, path));
                if (!route) return;
                if (!locator) {
                  covered[viewport].add(route);
                  return;
                }
                const evidence = controlEvidence(
                  inventory.routes.get(route),
                  locator,
                );
                if (evidence.match)
                  controls[viewport].add(route + " " + evidence.match.source);
                return evidence;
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
  return { screens, rows, controls: publishedControls };
}

export function repositoryUiCoverage(root = projectRoot) {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "app",
      "lib",
      "tests/e2e",
      "tests/visual",
      "tests/helpers",
    ],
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
    "A Playwright action counts when the query proves its rendered target on a known route or story, the element supports the action, and the route remains established. A page-wide strict query can rule out an alternate when a matching element is guaranteed to be present. Positional queries require a proven index. Known workspace views narrow the candidates until an operation may change the view. Layout operations retain route evidence when their events cannot navigate. Native activation or callbacks that may navigate clear route evidence until the journey establishes a known URL. Story actions can credit the same app control in the visual fixture profile.",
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
