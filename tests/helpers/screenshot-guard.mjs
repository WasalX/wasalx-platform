import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const normalized = path => path.replaceAll("\\", "/");
const sharedCapture = "tests/helpers/viewport-capture.mjs";
const screenshotMethods = ["screenshot", "toHaveScreenshot"];
const scriptFile = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const externalPath = /(?:^|\/)(?:node_modules|vendor|vendored|dist|build|output|coverage|storybook-static|\.next)(?:\/|$)/u;

export function screenshotSources() {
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
  "tests/e2e/operations-screenshots.fixture.ts": {
    "routing-pixel-reference": "Full-page pixels in document coordinates measure routing-field ink",
    "routing-editor-pixels": "Full-page pixels in document coordinates measure live routing-field ink",
  },
  "tests/zammad-image-browser-compat.test.mjs": {
    "desktop-ticket-failure": "Diagnostic screenshot on failure",
    "mobile-ticket-failure": "Diagnostic screenshot on failure",
    "native-groups-failure": "Diagnostic screenshot on failure",
  },
};
const simulationRoster = "Selected simulation manifest files (recursive stage imports)";
export const boundDriverCaptures = {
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
const elementTypes = new Set(["Locator", "ElementHandle"]);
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
  function fullPage(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return "unknown";
    seen = new Set(seen).add(node);
    if (!ts.isObjectLiteralExpression(node)) return fullPage(constant(node), seen);
    for (const property of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const value = fullPage(property.expression, seen);
        if (value !== "absent") return value;
        continue;
      }
      const name = key(property.name);
      if (name === undefined) return "unknown";
      if (name !== "fullPage") continue;
      if (ts.isPropertyAssignment(property)) return literal(property.initializer);
      if (ts.isShorthandPropertyAssignment(property)) {
        const declared = checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration;
        return declared && ts.isVariableDeclaration(declared) && declared.parent.flags & ts.NodeFlags.Const
          ? literal(declared.initializer) : "unknown";
      }
      return "unknown";
    }
    return "absent";
  }
  function hasType(node, names) {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
    return (type.isUnion() ? type.types : [type]).every(part => {
      const symbol = part.getSymbol();
      return names.has(symbol?.name) && symbol.declarations.some(fromPlaywright);
    });
  }
  function callTarget(call) {
    const signature = checker.getResolvedSignature(call)?.declaration;
    if (fromPlaywright(signature)) return signature;
    return declaration(unwrap(call.expression)) ?? signature;
  }
  function returns(call, follow) {
    const callee = unwrap(call.expression);
    let target = callTarget(call);
    if (target && ts.isVariableDeclaration(target)) target = unwrap(target.initializer);
    if (!target?.body && ts.isFunctionLike(callee)) target = callee;
    if (!target?.body) return [];
    const bindings = new Map(target.parameters.map((p, i) => [p, call.arguments[i]]));
    if (!ts.isBlock(target.body)) return [follow(target.body, bindings)];
    const values = [];
    function visit(node) {
      if (ts.isReturnStatement(node)) values.push(follow(node.expression, bindings));
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    }
    visit(target.body);
    return values;
  }
  // Source initializers and local returns take precedence over apparent types,
  // so casts and structural annotations cannot turn a Page into a Locator.
  function proven(node, names, seen = new Set(), argumentsByParameter = new Map()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return false;
    seen = new Set(seen).add(node);
    const declared = declaration(node);
    const next = value => proven(value, names, seen, argumentsByParameter);
    if (argumentsByParameter.has(declared)) return next(argumentsByParameter.get(declared));
    if (ts.isConditionalExpression(node)) return next(node.whenTrue) && next(node.whenFalse);
    if (declared && ts.isVariableDeclaration(declared) && declared.initializer && declared.parent.flags & ts.NodeFlags.Const) {
      return next(declared.initializer);
    }
    if (declared && (ts.isPropertyAssignment(declared) || ts.isPropertyDeclaration(declared)) && declared.initializer) {
      return next(declared.initializer);
    }
    if (ts.isCallExpression(node) && !fromPlaywright(callTarget(node))) {
      const values = returns(node, (value, bindings) =>
        proven(value, names, seen, new Map([...argumentsByParameter, ...bindings])));
      if (values.length) return values.every(Boolean);
    }
    if (declared && ts.isVariableDeclaration(declared) && !(declared.parent.flags & ts.NodeFlags.Const)) return false;
    return hasType(node, names);
  }
  function playwrightExpect(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return false;
    seen = new Set(seen).add(node);
    const declared = declaration(node);
    if (fromPlaywright(declared) && declared.name?.getText() === "expect") return true;
    if (ts.isPropertyAccessExpression(node) && node.name.text === "soft") return playwrightExpect(node.expression, seen);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "configure") return playwrightExpect(node.expression.expression, seen);
    return playwrightExpect(constant(node), seen);
  }
  function assertionTargets(node, seen = new Set(), argumentsByParameter = new Map()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return [{}];
    seen = new Set(seen).add(node);
    const declared = declaration(node);
    if (argumentsByParameter.has(declared)) return assertionTargets(argumentsByParameter.get(declared), seen, argumentsByParameter);
    const initializer = constant(node);
    if (initializer) return assertionTargets(initializer, seen, argumentsByParameter);
    if (ts.isConditionalExpression(node)) {
      return [node.whenTrue, node.whenFalse].flatMap(value => assertionTargets(value, seen, argumentsByParameter));
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "not") {
      return assertionTargets(node.expression, seen, argumentsByParameter);
    }
    if (ts.isCallExpression(node)) {
      if (playwrightExpect(node.expression)) return [{ target: node.arguments[0], argumentsByParameter }];
      const values = returns(node, (value, bindings) =>
        assertionTargets(value, seen, new Map([...argumentsByParameter, ...bindings])));
      if (values.length) return values.flat();
    }
    return [{}];
  }
  const pageTypes = new Set(["Page"]);
  function access(node, receiver, name, call) {
    const targets = name === "toHaveScreenshot" ? assertionTargets(receiver) : [{ target: receiver }];
    const hasOrigin = types => targets.every(({ target, argumentsByParameter }) =>
      proven(target, types, new Set(), argumentsByParameter));
    if (bound) {
      boundCount++;
      return;
    }
    if (name && hasOrigin(elementTypes)) return;
    const marker = /\/\* capture: ([\w-]+) \*\/\s*$/u.exec(
      file.text.slice(node.getFullStart(), node.getStart(file)),
    )?.[1];
    const [first, second] = call?.arguments ?? [];
    const firstValue = unwrap(first);
    const firstType = firstValue && checker.getTypeAtLocation(firstValue);
    // The matcher takes options first, or a snapshot name (string or path
    // segments) followed by options. Page.screenshot always takes options first.
    const snapshotName = firstType && (Boolean(firstType.flags & ts.TypeFlags.StringLike) ||
      checker.isArrayType(firstType) || checker.isTupleType(firstType));
    const options = name === "toHaveScreenshot" && snapshotName ? second : first;
    const measurementOrFailure = marker && Object.hasOwn(nonDesignCaptures[path] ?? {}, marker);
    if (marker && Object.hasOwn(allowed, marker) && !seenSites.has(marker) && call &&
      (measurementOrFailure || name && hasOrigin(pageTypes) && fullPage(options) === true)) {
      seenSites.add(marker);
      return;
    }
    report(node, "Use captureViewport, or prove this is a named document or diagnostic capture.");
  }
  function mayBeScreenshot(receiver) {
    if (!receiver) return false;
    const type = checker.getTypeAtLocation(unwrap(receiver));
    return screenshotMethods.some(name => checker.getPropertyOfType(type, name) ||
      (type.isUnion() && type.types.some(part => checker.getPropertyOfType(part, name))));
  }
  function check(node, receiver, name, call) {
    if (screenshotMethods.includes(name) || name === undefined && mayBeScreenshot(receiver)) {
      access(node, receiver, name, call);
    }
  }
  const accessName = node => ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) ? literal(node.argumentExpression) : undefined;
  function reflectGet(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return false;
    if (accessName(node) === "get") {
      const receiver = node.expression;
      return ts.isIdentifier(receiver) && receiver.text === "Reflect" ||
        accessName(receiver) === "Reflect" && receiver.expression.getText() === "globalThis";
    }
    return reflectGet(constant(node), new Set(seen).add(node));
  }
  function visit(node) {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = accessName(node);
      const call = ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
      check(node, node.expression, name, call);
    }
    if (ts.isObjectBindingPattern(node)) {
      for (const property of node.elements) {
        if (!property.dotDotDotToken) check(property, node.parent.initializer, key(property.propertyName ?? property.name));
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isObjectLiteralExpression(node.left)) {
      for (const property of node.left.properties) {
        if (!ts.isSpreadAssignment(property)) check(property, node.right, key(property.name));
      }
    }
    if (ts.isCallExpression(node) && node.arguments[0] && reflectGet(node.expression)) {
      check(node, node.arguments[0], literal(node.arguments[1]));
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

export function screenshotFindings(sources, {
  bound = boundDriverCaptures,
  roots = [...sources.keys()],
  repository = false,
} = {}) {
  const program = createProgram(
    new Map([...sources].map(([path, source]) => [normalized(resolve(root, path)), source])),
    roots.map(path => normalized(resolve(root, path))),
  );
  const checker = program.getTypeChecker();
  const findings = [];
  const scanned = new Set();
  for (const file of program.getSourceFiles()) {
    const path = normalized(relative(root, file.fileName));
    if (path.startsWith("../") || file.isDeclarationFile || externalPath.test(path) || path === sharedCapture) continue;
    if (!sources.has(path) && repository) continue;
    assert.equal(file.parseDiagnostics.length, 0, `Cannot inspect screenshots in ${path}: invalid syntax`);
    scanned.add(path);
    findings.push(...inspect(file, path, checker, bound[path]));
  }
  for (const path of [...Object.keys(bound), ...Object.keys(documentCaptures), ...Object.keys(nonDesignCaptures)]) {
    if ((repository || sources.has(path)) && !scanned.has(path)) findings.push(`${path} is missing from the screenshot scan.`);
  }
  return findings;
}
