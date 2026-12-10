import { posix } from "node:path";
import ts from "typescript";

const nativeRoles = new Map([
  ["button", "button"],
  ["a", "link"],
  ["textarea", "textbox"],
  ["summary", "button"],
  ["audio", "media"],
  ["video", "media"],
]);
const inputRoles = new Map([
  ["button", "button"],
  ["checkbox", "checkbox"],
  ["image", "button"],
  ["number", "spinbutton"],
  ["radio", "radio"],
  ["range", "slider"],
  ["reset", "button"],
  ["search", "searchbox"],
  ["submit", "button"],
  ["text", "textbox"],
  ["email", "textbox"],
  ["tel", "textbox"],
  ["url", "textbox"],
]);
const interactiveRoles = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);
export const controlActions = new Set([
  "check",
  "clear",
  "click",
  "dblclick",
  "fill",
  "hover",
  "press",
  "pressSequentially",
  "selectOption",
  "setChecked",
  "setInputFiles",
  "tap",
  "uncheck",
]);

const normalize = (value) => value.replace(/\s+/gu, " ").trim();
const jsx = (node) => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node);
const opening = (node) => (ts.isJsxElement(node) ? node.openingElement : node);
const children = (node) =>
  ts.isJsxElement(node) || ts.isJsxFragment(node) ? node.children : [];
const attribute = (node, name) =>
  opening(node).attributes.properties.findLast(
    (entry) => ts.isJsxAttribute(entry) && entry.name.getText() === name,
  );

function unwrap(node) {
  while (
    node &&
    (ts.isJsxExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node))
  )
    node = node.expression;
  return node;
}

function literal(node) {
  node = unwrap(node);
  if (!node) return;
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node))
    return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
}

function attr(node, name) {
  const entry = attribute(node, name);
  return entry && (entry.initializer ? literal(entry.initializer) : true);
}

function literalAlternatives(node) {
  node = unwrap(node);
  if (!node) return [];
  if (ts.isConditionalExpression(node))
    return [
      ...literalAlternatives(node.whenTrue),
      ...literalAlternatives(node.whenFalse),
    ];
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken)
      return [null, ...literalAlternatives(node.right)];
    if (
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.QuestionQuestionToken
    )
      return [
        ...literalAlternatives(node.left),
        ...literalAlternatives(node.right),
      ];
  }
  if (
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) && node.text === "undefined")
  )
    return [null];
  return [literal(node)];
}

const omittedRole = Symbol("omitted JSX role");

function jsxRoles(properties, spreadRoles) {
  let roles = [omittedRole];
  for (const entry of properties) {
    if (ts.isJsxSpreadAttribute(entry)) {
      const next = spreadRoles(entry);
      roles = next.includes(omittedRole)
        ? [...roles, ...next.filter((role) => role !== omittedRole)]
        : next;
    } else if (entry.name.getText() === "role") {
      roles = entry.initializer
        ? literalAlternatives(entry.initializer)
        : [null];
    }
  }
  return roles;
}

function readAttributes(
  node,
  spreadMaySet = () => true,
  spreadRoles = (spread) => [
    spreadMaySet(spread, "role") ? undefined : omittedRole,
  ],
) {
  const props = opening(node).attributes.properties;
  const lastSpread = props.findLastIndex(ts.isJsxSpreadAttribute);
  const attrs = new Map(
    props
      .filter(ts.isJsxAttribute)
      .map((entry) => [entry.name.getText(), attr(node, entry.name.getText())]),
  );
  const spreadOverrides = (name) => {
    const explicit = props.findLastIndex(
      (entry) => ts.isJsxAttribute(entry) && entry.name.getText() === name,
    );
    return (
      explicit < lastSpread &&
      props
        .slice(explicit + 1)
        .some(
          (entry) =>
            ts.isJsxSpreadAttribute(entry) && spreadMaySet(entry, name),
        )
    );
  };
  const uncertainAttr = (name) =>
    spreadOverrides(name) || (attrs.has(name) && attrs.get(name) === undefined);
  const roles = new Set(
    jsxRoles(props, spreadRoles).map((role) =>
      role === omittedRole ? null : role,
    ),
  );
  return { attrs, spreadOverrides, uncertainAttr, roles };
}

function forwardedAttributes(declaration) {
  const [parameter] = declaration.parameters;
  const pattern = parameter?.name;
  if (!pattern || !declaration.body) return [];
  const rest = ts.isObjectBindingPattern(pattern)
    ? pattern.elements.find((part) => part.dotDotDotToken)
    : undefined;
  const name = ts.isIdentifier(pattern) ? pattern.text : rest?.name.getText();
  if (!name) return [];
  const spreads = [];
  function visit(node) {
    if (ts.isFunctionLike(node)) return;
    if (
      ts.isJsxSpreadAttribute(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === name
    )
      spreads.push(node);
    ts.forEachChild(node, visit);
  }
  visit(declaration.body);
  return spreads;
}

function moduleProgram(files, read) {
  const sources = new Set(
    files
      .filter((file) => /^(?:app|lib)\/.*\.[cm]?[jt]sx?$/u.test(file))
      .map((file) => "/" + file),
  );
  const directories = new Set(["/"]);
  for (const file of sources) {
    for (
      let dir = posix.dirname(file);
      !directories.has(dir);
      dir = posix.dirname(dir)
    )
      directories.add(dir);
  }
  const { config } = ts.parseConfigFileTextToJson(
    "tsconfig.json",
    read("tsconfig.json") ?? "{}",
  );
  const options = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    types: [],
    baseUrl: "/",
    paths: config?.compilerOptions?.paths,
  };
  const readFile = (file) =>
    sources.has(file) ? read(file.slice(1)) : undefined;
  const host = {
    ...ts.createCompilerHost(options),
    getCurrentDirectory: () => "/",
    getSourceFile: (file, version) =>
      sources.has(file)
        ? ts.createSourceFile(file, readFile(file), version, true)
        : undefined,
    directoryExists: (directory) => directories.has(directory),
    fileExists: (file) => sources.has(file),
    realpath: (file) => file,
    readFile,
  };
  const program = ts.createProgram(
    [...sources].filter((file) => file.startsWith("/app/")),
    options,
    host,
  );
  const cache = ts.createModuleResolutionCache(
    "/",
    host.getCanonicalFileName,
    options,
  );
  function importedSource(call) {
    const specifier = call.arguments[0];
    if (!specifier || !ts.isStringLiteralLike(specifier)) return;
    const { resolvedModule } = ts.resolveModuleName(
      specifier.text,
      call.getSourceFile().fileName,
      options,
      host,
      cache,
    );
    if (resolvedModule)
      return program.getSourceFile(resolvedModule.resolvedFileName);
  }
  return { program, importedSource };
}

function selectedExports(importCall) {
  let target = importCall;
  while (
    ts.isAwaitExpression(target.parent) ||
    ts.isParenthesizedExpression(target.parent)
  )
    target = target.parent;
  const parent = target.parent;
  if (
    ts.isVariableDeclaration(parent) &&
    ts.isObjectBindingPattern(parent.name)
  ) {
    return parent.name.elements.map(({ propertyName, name }) =>
      (propertyName ?? name).getText(),
    );
  }
  if (!ts.isPropertyAccessExpression(parent)) return ["default"];
  if (parent.name.text !== "then") return [parent.name.text];
  const callback = parent.parent.arguments?.[0];
  const parameter = callback?.parameters?.[0]?.name;
  if (!parameter || !callback.body) return [];
  const exports = new Set();
  function visit(node) {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.expression.getText() === parameter.getText()
    )
      exports.add(node.name.text);
    ts.forEachChild(node, visit);
  }
  visit(callback.body);
  return [...exports];
}

function liveTag(node, checker) {
  const name = opening(node).tagName;
  const tag = name.getText();
  if (/^[a-z][a-z\d-]*$/u.test(tag)) return tag;
  const declaration = checker.getSymbolAtLocation(name)?.declarations?.[0];
  const importNode = declaration?.parent;
  if (
    importNode &&
    ts.isImportDeclaration(importNode) &&
    importNode.moduleSpecifier.text === "next/link"
  )
    return "a";
}

function hidden({ attrs, uncertainAttr }, tag) {
  return (
    (Boolean(attrs.get("hidden")) && !uncertainAttr("hidden")) ||
    ([true, "true"].includes(attrs.get("aria-hidden")) &&
      !uncertainAttr("aria-hidden")) ||
    (tag === "input" &&
      attrs.get("type") === "hidden" &&
      !uncertainAttr("type"))
  );
}

function controlRole(tag, { attrs, uncertainAttr, roles }) {
  const explicit = roles.size === 1 ? [...roles][0] : undefined;
  if (interactiveRoles.has(explicit)) return explicit;
  if (tag === "a" && !attrs.has("href"))
    return attrs.has("onClick") ? "interactive" : undefined;
  if (
    (tag === "audio" || tag === "video") &&
    !attrs.get("controls") &&
    (!attrs.has("controls") || !uncertainAttr("controls"))
  )
    return;
  if (tag === "input") {
    const type = attrs.has("type") ? attrs.get("type") : "text";
    return inputRoles.get(type) ?? "input";
  }
  if (tag === "select")
    return attrs.get("multiple") || Number(attrs.get("size")) > 1
      ? "listbox"
      : "combobox";
  if (nativeRoles.has(tag)) return nativeRoles.get(tag);
  if (
    attrs.has("onClick") ||
    [true, "true", "plaintext-only"].includes(attrs.get("contentEditable")) ||
    (attrs.has("tabIndex") && Number(attrs.get("tabIndex")) >= 0)
  )
    return "interactive";
}

function possibleRole(tag, { roles, uncertainAttr }) {
  return (
    roles.has(undefined) ||
    [...roles].some((role) => interactiveRoles.has(role)) ||
    (tag === "a" && uncertainAttr("href")) ||
    ((tag === "audio" || tag === "video") && uncertainAttr("controls"))
  );
}

// Playwright's implicit input roles; an unresolved type may take any of them.
const anyInputRole = new Set([
  "button",
  "checkbox",
  "combobox",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "textbox",
]);

// Roles a control can take; null when a role expression or spread is unresolved.
function possibleRoles(tag, role, { roles, uncertainAttr }) {
  if (roles.has(undefined)) return null;
  const explicit = [...roles].filter((entry) => entry !== null);
  if (roles.size === 1 && explicit.length === 1 && role === explicit[0])
    return new Set(explicit);
  const implicit =
    tag === "a"
      ? uncertainAttr("href") || role === "link"
        ? ["link"]
        : []
      : tag === "input" && (uncertainAttr("type") || role === "input")
        ? [...anyInputRole]
        : tag === "select" &&
            (uncertainAttr("multiple") || uncertainAttr("size"))
          ? ["listbox", "combobox"]
          : role
            ? [role]
            : [];
  return new Set([
    ...explicit,
    ...(!roles.size || roles.has(null) ? implicit : []),
  ]);
}

const unknownTextPart = "\0";

function boundedText(node, resolve) {
  node = unwrap(node);
  if (!node) return [undefined];
  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node)
  ) {
    const keys = ts.isPropertyAccessExpression(node)
      ? [node.name.text]
      : literalAlternatives(node.argumentExpression);
    return boundedText(node.expression, resolve).flatMap((object) => {
      if (!object || !ts.isObjectLiteralExpression(object)) return [undefined];
      if (
        object.properties.some(
          (field) =>
            !ts.isPropertyAssignment(field) ||
            ts.isComputedPropertyName(field.name),
        )
      )
        return [undefined];
      const fields = keys.includes(undefined)
        ? object.properties
        : keys.map((key) =>
            object.properties.findLast((field) => field.name.text === key),
          );
      return fields.map((field) => unwrap(field?.initializer));
    });
  }
  if (ts.isIdentifier(node)) {
    const [binding] = resolve(node);
    // A const assertion exposes a finite readonly table. Include every key for
    // a computed index, since a selector may run in either locale.
    if (
      binding &&
      ts.isVariableDeclaration(binding) &&
      binding.parent.flags & ts.NodeFlags.Const
    ) {
      let initializer = binding.initializer;
      while (
        initializer &&
        (ts.isSatisfiesExpression(initializer) ||
          ts.isParenthesizedExpression(initializer))
      )
        initializer = initializer.expression;
      if (
        initializer &&
        ts.isAsExpression(initializer) &&
        initializer.type.getText() === "const"
      )
        return [unwrap(initializer)];
    }
  }
  return [undefined];
}

function textValues(node, messages, resolve) {
  if (!node) return [undefined];
  if (ts.isJsxExpression(node))
    return textValues(node.expression, messages, resolve);
  if (
    ts.isJsxText(node) ||
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node)
  )
    return [node.text];
  if (ts.isConditionalExpression(node))
    return [
      ...textValues(node.whenTrue, messages, resolve),
      ...textValues(node.whenFalse, messages, resolve),
    ];
  const key = unwrap(node.arguments?.[0]);
  if (
    ts.isCallExpression(node) &&
    node.expression.getText() === "t" &&
    key &&
    ts.isTemplateExpression(key) &&
    key.head.text.includes(".")
  ) {
    // A typed key with a fixed namespace limits the name to the catalogue entries it can form.
    // Any other template stays an unknown name, so it neither earns nor blocks credit.
    const shape = idShape(key);
    return messages.flatMap((dictionary) => {
      const texts = Object.keys(dictionary)
        .filter((entry) => idMatches(shape, entry))
        .map((entry) =>
          node.arguments.length > 1
            ? dictionary[entry].replace(/\{\w+\}/gu, unknownTextPart)
            : dictionary[entry],
        );
      return texts.length ? texts : [undefined];
    });
  }
  if (ts.isCallExpression(node)) {
    const keys = literalAlternatives(node.arguments[0]);
    if (keys.length)
      return keys.flatMap((key) =>
        typeof key === "string"
          ? messages.map((dictionary) => {
              const text = dictionary[key];
              return node.arguments.length > 1
                ? text?.replace(/\{\w+\}/gu, unknownTextPart)
                : text;
            })
          : [undefined],
      );
  }
  if (jsx(node)) {
    const attributes = readAttributes(node);
    if (hidden(attributes)) return [""];
    const [component] = resolve(opening(node).tagName);
    if (
      component &&
      ts.isFunctionDeclaration(component) &&
      component.body?.statements.length === 1 &&
      ts.isReturnStatement(component.body.statements[0])
    ) {
      const root = unwrap(component.body.statements[0].expression);
      if (root && jsx(root) && hidden(readAttributes(root))) return [""];
    }
    if (
      ["input", "select", "textarea"].includes(opening(node).tagName.getText())
    )
      return [""];
    if (
      attributes.uncertainAttr("aria-hidden") ||
      attributes.uncertainAttr("hidden")
    )
      return [undefined];
  }
  if (!children(node).length)
    return boundedText(node, resolve).map((entry) => {
      const value = literal(entry);
      return typeof value === "string" ? value : undefined;
    });
  return children(node).reduce(
    (prefixes, child) => {
      const values = textValues(child, messages, resolve);
      return [
        ...new Set(
          prefixes.flatMap((prefix) =>
            values.map(
              (value) =>
                (prefix ?? unknownTextPart) + (value ?? unknownTextPart),
            ),
          ),
        ),
      ];
    },
    [""],
  );
}

function controlDetails(
  node,
  tag,
  role,
  labels,
  messages,
  resolve,
  { attrs, spreadOverrides, uncertainAttr, roles },
) {
  const file = node.getSourceFile();
  const { line, character } = file.getLineAndCharacterOfPosition(
    node.getStart(),
  );
  const describeText = (entry) => {
    if (!entry) return { known: [], prefixes: [], unknown: false };
    const values = messages.flatMap((dictionary) =>
      textValues(entry, [dictionary], resolve),
    );
    const names = [
      ...new Set(values.filter((value) => value !== undefined).map(normalize)),
    ].filter(Boolean);
    return {
      known: names.filter((name) => !name.includes(unknownTextPart)),
      prefixes: names.filter((name) => name.includes(unknownTextPart)),
      unknown: values.includes(undefined),
    };
  };
  const hasText = ({ known, prefixes }) => known.length || prefixes.length;
  const ariaLabel = describeText(attribute(node, "aria-label")?.initializer);
  const labelledBy = labels.ids.get(attrs.get("aria-labelledby"));
  let parent = node.parent;
  while (
    parent &&
    !(jsx(parent) && opening(parent).tagName.getText() === "label")
  )
    parent = parent.parent;
  const id = attrs.get("id");
  const label = describeText(labelledBy ?? parent ?? labels.for.get(id));
  const text = describeText(node);
  const value = describeText(attribute(node, "value")?.initializer);
  const name =
    hasText(label) && labelledBy
      ? label
      : hasText(ariaLabel)
        ? ariaLabel
        : hasText(label)
          ? label
          : hasText(text)
            ? text
            : value;
  const unknownLabel =
    ariaLabel.unknown ||
    label.unknown ||
    spreadOverrides("aria-label") ||
    (uncertainAttr("aria-label") && !hasText(ariaLabel)) ||
    uncertainAttr("aria-labelledby") ||
    (uncertainAttr("id") &&
      labels.dynamicTarget(
        node,
        attributeExpression(node, "id"),
        spreadOverrides("id"),
      )) ||
    (attrs.has("aria-labelledby") && !labelledBy) ||
    (typeof id === "string" &&
      (labels.dynamicFor.some((shape) => idMatches(shape, id)) ||
        (labels.for.has(id) && !labels.for.get(id))));
  return {
    source: `${file.fileName.slice(1)}:${line + 1}:${character + 1}`,
    tag,
    role,
    attrs,
    uncertainAttr,
    idPattern:
      !spreadOverrides("id") && idShape(attributeExpression(node, "id")),
    name: name.known,
    namePrefixes: name.prefixes,
    text: text.known,
    labels: label.known.concat(ariaLabel.known),
    unknownName:
      !hasText(name) ||
      name.unknown ||
      unknownLabel ||
      (!hasText(label) && !hasText(ariaLabel) && text.unknown),
    unknownText: text.unknown || text.prefixes.length > 0,
    unknownLabel:
      unknownLabel ||
      ariaLabel.prefixes.length > 0 ||
      label.prefixes.length > 0,
    possibleRoles: possibleRoles(tag, role, { roles, uncertainAttr }),
    unknownRole:
      !role ||
      roles.has(undefined) ||
      roles.size > 1 ||
      (tag === "a" && uncertainAttr("href")) ||
      (tag === "input" && uncertainAttr("type")) ||
      (tag === "select" &&
        (uncertainAttr("multiple") || uncertainAttr("size"))),
  };
}

const attributeExpression = (node, name) => {
  const initializer = attribute(node, name)?.initializer;
  return initializer && ts.isJsxExpression(initializer)
    ? unwrap(initializer.expression)
    : undefined;
};

function enclosingFunction(node) {
  while (node && !ts.isFunctionLike(node)) node = node.parent;
  return node;
}

const equalityOperators = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function navigationDetector(checker, declarations, componentCallers) {
  const symbol = (node) => node && checker.getSymbolAtLocation(node);
  const target = (node) => declarations(symbol(node));
  const global = (node, name) =>
    node && ts.isIdentifier(node) && node.text === name && !symbol(node);
  const globalObject = (node) =>
    ["window", "document", "globalThis", "self", "top", "parent"].some((name) =>
      global(node, name),
    );
  const member = (node) => {
    node = unwrap(node);
    if (node && ts.isPropertyAccessExpression(node))
      return { receiver: unwrap(node.expression), names: [node.name.text] };
    if (node && ts.isElementAccessExpression(node))
      return {
        receiver: unwrap(node.expression),
        names: literalAlternatives(node.argumentExpression),
      };
    return { names: [] };
  };
  const nextNavigationImport = (node, names) =>
    symbol(node)?.declarations?.some(
      (entry) =>
        ts.isImportSpecifier(entry) &&
        names.includes((entry.propertyName ?? entry.name).text) &&
        ["next/navigation", "next/router"].includes(
          entry.parent.parent.parent.moduleSpecifier?.text,
        ),
    );
  const browserApis = new Map([
    ["location", ["assign", "replace", "reload"]],
    ["history", ["pushState", "replaceState", "back", "forward", "go"]],
    ["navigation", ["navigate", "traverseTo", "back", "forward", "reload"]],
    ["router", ["push", "replace", "back", "forward", "reload", "refresh"]],
  ]);
  function memberBinding(binding, names) {
    if (!binding) return;
    if (binding.api === "window") {
      const apis = names.filter(
        (name) => browserApis.has(name) && name !== "router",
      );
      if (names.includes(undefined) || apis.length > 1)
        return { api: "unknown", stable: false };
      if (apis.length)
        return { api: apis[0], stable: binding.stable && names.length === 1 };
      return;
    }
    if (!binding.names) return { ...binding, names };
  }
  function browserBinding(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return;
    const next = new Set([...seen, node]);
    if (globalObject(node)) return { api: "window", stable: true };
    for (const api of ["location", "history", "navigation"])
      if (global(node, api)) return { api, stable: true };
    if (
      ts.isCallExpression(node) &&
      nextNavigationImport(node.expression, ["useRouter"])
    )
      return { api: "router", stable: true };
    const { receiver, names } = member(node);
    if (receiver) return memberBinding(browserBinding(receiver, next), names);
    for (const declaration of target(node)) {
      let binding;
      if (ts.isVariableDeclaration(declaration)) {
        binding = browserBinding(declaration.initializer, next);
      } else if (
        ts.isBindingElement(declaration) &&
        ts.isObjectBindingPattern(declaration.parent)
      ) {
        const property = declaration.propertyName ?? declaration.name;
        const keys = ts.isComputedPropertyName(property)
          ? literalAlternatives(property.expression)
          : [property.text];
        binding = memberBinding(
          browserBinding(declaration.parent.parent.initializer, next),
          keys,
        );
      }
      if (binding) {
        const variable = ts.isBindingElement(declaration)
          ? declaration.parent.parent
          : declaration;
        return {
          ...binding,
          stable:
            binding.stable &&
            Boolean(variable.parent.flags & ts.NodeFlags.Const),
        };
      }
    }
  }
  const onBrowser = (node, api) => {
    const binding = browserBinding(node);
    return binding?.stable && binding.api === api && !binding.names;
  };
  const writes = (node) =>
    node.parent &&
    ts.isBinaryExpression(node.parent) &&
    node.parent.left === node &&
    node.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

  function isStableUrlBinding(declaration) {
    const binding = symbol(declaration.name);
    if (!binding) return false;
    function mayChangePath(entry) {
      if (
        ts.isIdentifier(entry) &&
        entry !== declaration.name &&
        symbol(entry) === binding
      ) {
        const parent = entry.parent;
        if (ts.isReturnStatement(parent) || ts.isTemplateSpan(parent))
          return false;
        if (
          ts.isBinaryExpression(parent) &&
          equalityOperators.has(parent.operatorToken.kind)
        )
          return false;
        if (
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === entry
        )
          return (
            !["search", "hash", "searchParams"].includes(parent.name.text) &&
            writes(parent)
          );
        if (ts.isNewExpression(parent) && global(parent.expression, "URL"))
          return false;
        if (ts.isCallExpression(parent)) {
          const call = member(parent.expression);
          return (
            !onBrowser(call.receiver, "history") ||
            !call.names.every(
              (name) => name === "pushState" || name === "replaceState",
            )
          );
        }
        return true;
      }
      return !ts.isTypeNode(entry) && ts.forEachChild(entry, mayChangePath);
    }
    return !mayChangePath(
      enclosingFunction(declaration) ?? declaration.getSourceFile(),
    );
  }

  // A history state update can keep the pathname. Follow the URL builders
  // that edit search parameters on a copy of the current URL.
  function keepsPath(node, current = new Set(), seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return false;
    const next = new Set([...seen, node]);
    const keeps = (value) => keepsPath(value, current, next);
    const value = literal(node);
    if (typeof value === "string") return /^(?:[?#]|$)/u.test(value);
    const { receiver, names } = member(node);
    if (
      names.length &&
      names.every((name) => name === "pathname" || name === "href")
    )
      return onBrowser(receiver, "location") || keeps(receiver);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const suffix = unwrap(node.right);
      const prefix = ts.isTemplateExpression(suffix)
        ? suffix.head.text
        : literal(suffix);
      return (
        typeof prefix === "string" && /^[?#]/u.test(prefix) && keeps(node.left)
      );
    }
    if (ts.isTemplateExpression(node)) {
      if (/^[?#]/u.test(node.head.text)) return true;
      const [first, ...rest] = node.templateSpans;
      return (
        node.head.text === "" &&
        keeps(first.expression) &&
        (/^[?#]/u.test(first.literal.text) ||
          (first.literal.text === "" &&
            rest.every((span) => {
              const suffix = member(span.expression);
              return (
                suffix.names.length &&
                suffix.names.every(
                  (name) => name === "search" || name === "hash",
                ) &&
                (onBrowser(suffix.receiver, "location") ||
                  keeps(suffix.receiver)) &&
                span.literal.text === ""
              );
            })))
      );
    }
    if (ts.isNewExpression(node) && global(node.expression, "URL"))
      return node.arguments?.length === 1 && keeps(node.arguments[0]);
    if (ts.isCallExpression(node)) {
      return target(node.expression).some((declaration) => {
        if (!ts.isFunctionDeclaration(declaration) || !declaration.body)
          return false;
        const parameters = new Set(current);
        declaration.parameters.forEach((parameter, index) => {
          if (keeps(node.arguments[index]) && isStableUrlBinding(parameter))
            parameters.add(symbol(parameter.name));
        });
        const returns = [];
        function collectReturns(entry) {
          if (ts.isReturnStatement(entry)) returns.push(entry.expression);
          else if (!ts.isFunctionLike(entry))
            ts.forEachChild(entry, collectReturns);
        }
        collectReturns(declaration.body);
        return (
          returns.length > 0 &&
          returns.every((entry) => keepsPath(entry, parameters, next))
        );
      });
    }
    if (!ts.isIdentifier(node)) return false;
    if (current.has(symbol(node))) return true;
    return target(node).some((declaration) => {
      if (ts.isBindingElement(declaration)) {
        return (
          (declaration.propertyName ?? declaration.name).getText() ===
            "pathname" &&
          onBrowser(unwrap(declaration.parent.parent.initializer), "location")
        );
      }
      return (
        ts.isVariableDeclaration(declaration) &&
        Boolean(declaration.parent.flags & ts.NodeFlags.Const) &&
        keeps(declaration.initializer) &&
        isStableUrlBinding(declaration)
      );
    });
  }

  function navigationCall(call, includeHistory) {
    if (
      nextNavigationImport(call.expression, ["redirect", "permanentRedirect"])
    )
      return true;
    const binding = browserBinding(call.expression);
    if (!binding) return false;
    const { api, names, stable } = binding;
    if (api === "unknown" || !names || names.includes(undefined)) return true;
    return names.some((name) => {
      if (!browserApis.get(api)?.includes(name)) return false;
      if (
        !stable ||
        api !== "history" ||
        !["pushState", "replaceState"].includes(name)
      )
        return true;
      const url = call.arguments[2];
      return Boolean(url && (includeHistory || !keepsPath(url)));
    });
  }

  const paths = new WeakMap();
  const urls = new WeakMap();
  return function mayNavigate(handler, includeHistory = false) {
    if (!handler) return false;
    const cache = includeHistory ? urls : paths;
    if (cache.has(handler)) return cache.get(handler);
    const seen = new Set();
    function follow(node) {
      node = unwrap(node);
      if (!node || seen.has(node)) return false;
      if (ts.isPropertyAccessExpression(node)) {
        seen.add(node);
        const fromProp = target(node.expression).some(
          (declaration) =>
            ts.isParameter(declaration) &&
            followProp(declaration, node.name.text),
        );
        return fromProp || target(node).some(scan);
      }
      if (ts.isIdentifier(node)) {
        seen.add(node);
        return target(node).some(scan);
      }
      return scan(node);
    }
    function followProp(parameter, name) {
      return [...(componentCallers.get(parameter.parent) ?? [])].some(
        (caller) => follow(attributeExpression(caller, name)),
      );
    }
    function scan(node) {
      if (!node || seen.has(node) || ts.isTypeNode(node) || jsx(node))
        return false;
      seen.add(node);
      if (ts.isVariableDeclaration(node)) return follow(node.initializer);
      if (ts.isBindingElement(node) && ts.isParameter(node.parent.parent))
        return followProp(
          node.parent.parent,
          (node.propertyName ?? node.name).getText(),
        );
      if (ts.isConditionalExpression(node))
        return (
          follow(node.whenTrue) ||
          follow(node.whenFalse) ||
          scan(node.condition)
        );
      if (
        ts.isCallExpression(node) &&
        (navigationCall(node, includeHistory) ||
          follow(node.expression) ||
          node.arguments.some((argument) => {
            const binding = browserBinding(argument);
            return (
              binding &&
              (binding.api === "unknown" ||
                (!binding.names && binding.api !== "window") ||
                binding.names?.some(
                  (name) =>
                    name === undefined ||
                    browserApis.get(binding.api)?.includes(name),
                ))
            );
          }))
      )
        return true;
      if (writes(node)) {
        const binding = browserBinding(node);
        if (
          binding?.api === "unknown" ||
          (binding?.api === "location" &&
            (!binding.names ||
              binding.names.some(
                (name) =>
                  [
                    "href",
                    "pathname",
                    "protocol",
                    "host",
                    "hostname",
                    "port",
                    "search",
                  ].includes(name) || name === undefined,
              )))
        )
          return true;
      }
      return Boolean(ts.forEachChild(node, scan));
    }
    const result = follow(handler);
    cache.set(handler, result);
    return result;
  };
}

// A dynamic id keeps its template's literal head and tail; anything else is unbounded.
function idShape(expression) {
  return expression && ts.isTemplateExpression(expression)
    ? {
        head: expression.head.text,
        tail: expression.templateSpans.at(-1).literal.text,
      }
    : { head: "", tail: "" };
}

const idMatches = ({ head, tail }, id) =>
  id.length >= head.length + tail.length &&
  id.startsWith(head) &&
  id.endsWith(tail);

const shapesOverlap = (a, b) =>
  (a.head.startsWith(b.head) || b.head.startsWith(a.head)) &&
  (a.tail.endsWith(b.tail) || b.tail.endsWith(a.tail));

const dynamicKey = (node, expression) =>
  `${enclosingFunction(node)?.pos}:${expression.getText()}`;

function labelIndex(elements) {
  const ids = new Map();
  const forId = new Map();
  const dynamicFor = [];
  const dynamicIds = new Set();
  const paired = new Set();
  for (const { node, attributes } of elements) {
    const expression = attributeExpression(node, "id");
    if (attributes.uncertainAttr("id") && expression)
      dynamicIds.add(dynamicKey(node, expression));
  }
  for (const {
    node,
    tag,
    attributes: { attrs, uncertainAttr },
  } of elements) {
    const id = attrs.get("id");
    if (typeof id === "string")
      ids.set(id, ids.has(id) || uncertainAttr("id") ? undefined : node);
    if (tag !== "label") continue;
    const htmlFor = attrs.get("htmlFor");
    const expression = attributeExpression(node, "htmlFor");
    // Unique ids let a label that shares a dynamic id expression name only that control.
    if (
      uncertainAttr("htmlFor") &&
      expression &&
      dynamicIds.has(dynamicKey(node, expression))
    )
      paired.add(dynamicKey(node, expression));
    else if (uncertainAttr("htmlFor")) dynamicFor.push(idShape(expression));
    else if (typeof htmlFor === "string")
      forId.set(htmlFor, forId.has(htmlFor) ? undefined : node);
  }
  // Whether a label outside the control's own pair can name a control with this id.
  const dynamicTarget = (node, expression, spread) => {
    if (spread || !expression || paired.has(dynamicKey(node, expression)))
      return true;
    const shape = idShape(expression);
    return (
      dynamicFor.some((entry) => shapesOverlap(entry, shape)) ||
      [...forId.keys()].some((id) => idMatches(shape, id))
    );
  };
  return { ids, for: forId, dynamicFor, dynamicTarget };
}

const activationEvents = [
  "Click",
  "AuxClick",
  "MouseDown",
  "MouseUp",
  "PointerDown",
  "PointerUp",
  "Focus",
  "Blur",
  "Input",
  "Change",
];
const keyEvents = [
  "KeyDown",
  "KeyUp",
  "KeyPress",
  "Focus",
  "Blur",
  "Input",
  "Change",
];
const actionEvents = {
  click: activationEvents,
  dblclick: [...activationEvents, "DoubleClick"],
  tap: [...activationEvents, "TouchStart", "TouchEnd"],
  check: activationEvents,
  uncheck: activationEvents,
  setChecked: activationEvents,
  fill: ["Input", "Change", "Focus", "Blur"],
  clear: ["Input", "Change", "Focus", "Blur"],
  selectOption: ["Input", "Change", "Focus", "Blur"],
  setInputFiles: ["Input", "Change"],
  hover: [
    "MouseOver",
    "MouseEnter",
    "MouseMove",
    "PointerOver",
    "PointerEnter",
    "PointerMove",
  ],
  press: keyEvents,
  pressSequentially: keyEvents,
};
const pointerActivation = new Set(["click", "dblclick", "tap"]);
const keyboardActivation = (locator) =>
  locator.action === "press" &&
  (locator.key === undefined ||
    /(?:^|\+)(?:Enter|Space| )$/u.test(locator.key));

// Walk event ancestry in JSX, crossing component boundaries at known callers.
function eventPath(node, callers, seen = new Set()) {
  if (!node || seen.has(node)) return [];
  seen.add(node);
  const parents = ts.isFunctionLike(node)
    ? callers.has(node)
      ? [...callers.get(node)].map((caller) => caller.parent)
      : (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
          ts.isCallExpression(node.parent)
        ? [node.parent]
        : []
    : [node.parent];
  return [
    ...(jsx(node) ? [node] : []),
    ...parents.flatMap((parent) => eventPath(parent, callers, seen)),
  ];
}

function viewGuards(node, callers, seen = new Set()) {
  if (!node || seen.has(node)) return [undefined];
  seen.add(node);
  if (
    jsx(node) &&
    node.getSourceFile().fileName === "/app/InboxWorkspace.tsx"
  ) {
    const hidden = attributeExpression(node, "hidden");
    if (
      hidden &&
      ts.isBinaryExpression(hidden) &&
      hidden.operatorToken.kind ===
        ts.SyntaxKind.ExclamationEqualsEqualsToken &&
      hidden.left.getText() === "mode" &&
      typeof literal(hidden.right) === "string"
    )
      return ["inbox/" + literal(hidden.right)];
  }
  if (jsx(node) && node.getSourceFile().fileName === "/app/WasalXApp.tsx") {
    const tag = opening(node).tagName.getText();
    if (tag === "ConnectionDetail") return ["connections"];
    if (tag === "ConnectionModal") return ["connections", "overview"];
  }
  if (jsx(node) && opening(node).tagName.getText() === "WorkspaceView") {
    const view = attributeExpression(node, "view");
    let branch = node;
    while (branch.parent && ts.isParenthesizedExpression(branch.parent))
      branch = branch.parent;
    const guard = branch.parent;
    const condition = (entry) => {
      entry = unwrap(entry);
      if (!ts.isBinaryExpression(entry)) return;
      if (entry.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
        return condition(entry.left) ?? condition(entry.right);
      if (
        entry.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        entry.left.getText() === view?.getText()
      )
        return literal(entry.right);
    };
    if (
      guard &&
      ts.isBinaryExpression(guard) &&
      guard.right === branch &&
      guard.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      const name = condition(guard.left);
      if (typeof name === "string") return [name];
    }
  }
  const owners = callers.get(node);
  return owners?.size
    ? [...owners].flatMap((caller) =>
        viewGuards(
          ts.isJsxOpeningElement(caller) ? caller.parent : caller,
          callers,
          new Set(seen),
        ),
      )
    : viewGuards(node.parent, callers, seen);
}

function alwaysRendered(node, roots, callers, attributes, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (jsx(node)) {
    const props = attributes.get(node);
    if (
      props &&
      ["hidden", "aria-hidden", "disabled", "aria-disabled", "inert"].some(
        (name) =>
          props.uncertainAttr(name) ||
          [true, "true"].includes(props.attrs.get(name)),
      )
    )
      return false;
  }
  if (ts.isFunctionLike(node)) {
    return (
      roots.includes(node) ||
      roots.includes(node.parent) ||
      [...(callers.get(node) ?? [])].some((caller) =>
        alwaysRendered(
          caller.parent,
          roots,
          callers,
          attributes,
          new Set(seen),
        ),
      )
    );
  }
  if (ts.isReturnStatement(node) && ts.isBlock(node.parent)) {
    // A prior branch that can return may omit the later JSX.
    const prior = node.parent.statements.slice(
      0,
      node.parent.statements.indexOf(node),
    );
    const canReturn = (entry) =>
      ts.isReturnStatement(entry) ||
      (!ts.isFunctionLike(entry) && ts.forEachChild(entry, canReturn));
    if (prior.some(canReturn)) return false;
  }
  if (
    ts.isConditionalExpression(node) ||
    ts.isBinaryExpression(node) ||
    ts.isIfStatement(node) ||
    ts.isCaseBlock(node) ||
    ts.isIterationStatement(node, true)
  )
    return false;
  return alwaysRendered(node.parent, roots, callers, attributes, seen);
}

function storyId(part) {
  return part
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/gu, "");
}

export function controlInventory({ files, read, pageRoute, messages }) {
  const { program, importedSource } = moduleProgram(files, read);
  const checker = program.getTypeChecker();
  function declarations(symbol) {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias)
      symbol = checker.getAliasedSymbol(symbol);
    return symbol?.declarations ?? [];
  }
  function importedDeclarations(call) {
    const source = importedSource(call);
    const symbol = source && checker.getSymbolAtLocation(source);
    if (!symbol) return [];
    const names = selectedExports(call);
    return checker
      .getExportsOfModule(symbol)
      .filter((entry) => names.includes(entry.name))
      .flatMap(declarations);
  }
  function collect(roots) {
    const visited = new Set();
    const elements = [];
    const forwarded = new Map();
    const forwarders = new Map();
    const componentCallers = new Map();
    const jsxNames = new Set();
    function visit(node, caller) {
      if (!node || !node.getSourceFile().fileName.startsWith("/app/")) return;
      if (caller && ts.isFunctionLike(node)) {
        if (!componentCallers.has(node)) componentCallers.set(node, new Set());
        componentCallers.get(node).add(caller);
      }
      if (caller && ts.isVariableDeclaration(node)) {
        const init = unwrap(node.initializer);
        if (init && ts.isFunctionLike(init)) visit(init, caller);
        if (
          init &&
          ts.isCallExpression(init) &&
          init.expression.getText() === "lazy"
        ) {
          function visitLazy(entry) {
            if (
              ts.isCallExpression(entry) &&
              entry.expression.kind === ts.SyntaxKind.ImportKeyword
            )
              for (const declaration of importedDeclarations(entry))
                visit(declaration, caller);
            ts.forEachChild(entry, visitLazy);
          }
          ts.forEachChild(init, visitLazy);
        }
      }
      if (ts.isFunctionDeclaration(node)) {
        if (!forwarders.has(node))
          forwarders.set(node, forwardedAttributes(node));
        for (const spread of forwarders.get(node)) {
          if (!forwarded.has(spread)) forwarded.set(spread, new Set());
          forwarded.get(spread).add(caller);
        }
      }
      if (visited.has(node)) return;
      visited.add(node);
      if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
      if (jsx(node)) {
        const tag = liveTag(node, checker);
        elements.push({ node, tag });
        jsxNames.add(opening(node).tagName);
        if (ts.isJsxElement(node)) jsxNames.add(node.closingElement.tagName);
        for (const declaration of declarations(
          checker.getSymbolAtLocation(opening(node).tagName),
        ))
          visit(declaration, opening(node));
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        for (const declaration of importedDeclarations(node))
          visit(declaration);
      }
      if (ts.isCallExpression(node) || ts.isJsxExpression(node)) {
        const target = node.expression;
        if (
          target &&
          (ts.isIdentifier(target) || ts.isPropertyAccessExpression(target))
        ) {
          for (const declaration of declarations(
            checker.getSymbolAtLocation(target),
          )) {
            if (
              ts.isFunctionDeclaration(declaration) ||
              ts.isVariableDeclaration(declaration)
            )
              visit(declaration);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    for (const root of roots) visit(root);
    if (forwarded.size)
      for (const node of visited) {
        if (!ts.isIdentifier(node)) continue;
        const reference =
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node
            ? node.parent
            : node;
        if (jsxNames.has(reference)) continue;
        for (const declaration of declarations(
          checker.getSymbolAtLocation(node),
        )) {
          if (node === declaration.name) continue;
          for (const spread of forwarders.get(declaration) ?? [])
            forwarded.get(spread)?.add(undefined);
        }
      }
    // Prove an attribute absent only when every reachable caller omits it.
    function spreadMaySet(spread, name, seen = new Set()) {
      if (seen.has(spread)) return true;
      const next = new Set([...seen, spread]);
      const callers = forwarded.get(spread);
      if (callers)
        return [...callers].some(
          (caller) =>
            !caller ||
            caller.attributes.properties.some((entry) =>
              ts.isJsxSpreadAttribute(entry)
                ? spreadMaySet(entry, name, next)
                : entry.name.getText() === name,
            ),
        );
      let source = unwrap(spread.expression);
      if (ts.isIdentifier(source)) {
        const [binding] = declarations(checker.getSymbolAtLocation(source));
        if (
          binding &&
          ts.isVariableDeclaration(binding) &&
          binding.parent.flags & ts.NodeFlags.Const
        )
          source = unwrap(binding.initializer);
      }
      return (
        !source ||
        !ts.isObjectLiteralExpression(source) ||
        source.properties.some((field) =>
          ts.isSpreadAssignment(field)
            ? spreadMaySet(field, name, next)
            : ts.isComputedPropertyName(field.name) || field.name.text === name,
        )
      );
    }
    function spreadRoles(spread, seen = new Set()) {
      if (seen.has(spread)) return [undefined];
      const callers = forwarded.get(spread);
      if (!callers)
        return [spreadMaySet(spread, "role") ? undefined : omittedRole];
      const next = new Set([...seen, spread]);
      return [...callers].flatMap((caller) =>
        !caller
          ? [undefined]
          : jsxRoles(caller.attributes.properties, (entry) =>
              spreadRoles(entry, next),
            ),
      );
    }
    const attributed = elements.map(({ node, tag }) => ({
      node,
      tag,
      attributes: readAttributes(node, spreadMaySet, spreadRoles),
    }));
    const labels = labelIndex(attributed);
    const mayNavigate = navigationDetector(
      checker,
      declarations,
      componentCallers,
    );
    const elementAttributes = new Map(
      attributed.map(({ node, attributes }) => [node, attributes]),
    );
    const resolve = (node) => declarations(checker.getSymbolAtLocation(node));
    const pathEvents = [new Map(), new Map()];
    function navigatingEvents(node, includeHistory = false) {
      const cache = pathEvents[Number(includeHistory)];
      if (!cache.has(node))
        cache.set(
          node,
          opening(node)
            .attributes.properties.filter(
              (entry) =>
                ts.isJsxAttribute(entry) &&
                /^on[A-Z]/u.test(entry.name.getText()) &&
                mayNavigate(
                  attributeExpression(node, entry.name.getText()),
                  includeHistory,
                ),
            )
            .map(({ name }) =>
              name
                .getText()
                .slice(2)
                .replace(/Capture$/u, ""),
            ),
        );
      return cache.get(node);
    }
    const forms = new Map(
      attributed
        .filter(
          ({ tag, attributes }) => tag === "form" && attributes.attrs.has("id"),
        )
        .map(({ node, attributes }) => [attributes.attrs.get("id"), node]),
    );
    return attributed
      .flatMap(({ node, tag, attributes }) => {
        if (!tag || hidden(attributes, tag)) return [];
        const role = controlRole(tag, attributes);
        if (!role && !possibleRole(tag, attributes)) return [];
        const details = controlDetails(
          node,
          tag,
          role,
          labels,
          messages,
          resolve,
          attributes,
        );
        const path = eventPath(node, componentCallers);
        details.alwaysRendered = alwaysRendered(
          node,
          roots,
          componentCallers,
          elementAttributes,
        );
        details.views = new Set(viewGuards(node, componentCallers));
        details.navigationEvents = new Set(
          path.flatMap((entry) => navigatingEvents(entry)),
        );
        details.locationEvents = new Set(
          path.flatMap((entry) => navigatingEvents(entry, true)),
        );
        const formId = attributes.attrs.get("form");
        const associatedForms = attributes.uncertainAttr("form")
          ? [...forms.values()]
          : formId
            ? [forms.get(formId)]
            : path;
        const type = attributes.attrs.get("type");
        const canSubmit =
          (tag === "button" && !["button", "reset"].includes(type)) ||
          (tag === "input" &&
            (["submit", "image"].includes(type) ||
              attributes.uncertainAttr("type")));
        const fieldCanSubmit =
          tag === "input" &&
          (["textbox", "searchbox", "spinbutton"].includes(role) ||
            attributes.uncertainAttr("type"));
        const submitterAction = attributes.attrs.get("formAction");
        const submitNavigation = (includeHistory) =>
          (canSubmit || fieldCanSubmit) &&
          associatedForms.some((form) => {
            if (!form || opening(form).tagName.getText() !== "form")
              return false;
            const { attrs, uncertainAttr } = elementAttributes.get(form);
            return (
              eventPath(form, componentCallers).some((entry) =>
                navigatingEvents(entry, includeHistory).includes("Submit"),
              ) ||
              (canSubmit && attributes.uncertainAttr("formAction")) ||
              (typeof submitterAction === "string"
                ? submitterAction !== ""
                : uncertainAttr("action") || Boolean(attrs.get("action")))
            );
          });
        details.submitNavigation = submitNavigation(false);
        details.submitChangesLocation = submitNavigation(true);
        details.submitOnClick = canSubmit;
        return [details];
      })
      .sort((a, b) =>
        a.source.localeCompare(b.source, "en", { numeric: true }),
      );
  }

  const layouts = new Map();
  const pages = [];
  const stories = new Map();
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.startsWith("/app/")) continue;
    const symbol = checker.getSymbolAtLocation(source);
    if (!symbol) continue;
    const exports = checker.getExportsOfModule(symbol);
    const roots = declarations(exports.find(({ name }) => name === "default"));
    const file = source.fileName.slice(1);
    const route = pageRoute(file);
    if (route) pages.push({ file, route, roots });
    if (/\/layout\.[jt]sx?$/u.test(file))
      layouts.set(posix.dirname(file), roots);
    if (!/\.stories\.[jt]sx?$/u.test(file)) continue;
    const defaultExport = source.statements.find(
      (statement) =>
        ts.isExportAssignment(statement) && !statement.isExportEquals,
    );
    let meta = unwrap(defaultExport?.expression);
    if (meta && ts.isIdentifier(meta)) {
      const symbol = checker.getSymbolAtLocation(meta);
      const [binding] = declarations(symbol);
      const hasRuntimeUse = (node) => {
        if (node === meta || node === binding?.name || ts.isTypeNode(node))
          return false;
        return (
          (ts.isIdentifier(node) &&
            checker.getSymbolAtLocation(node) === symbol) ||
          ts.forEachChild(node, hasRuntimeUse)
        );
      };
      if (
        symbol &&
        binding &&
        ts.isVariableDeclaration(binding) &&
        binding.getSourceFile() === source &&
        binding.parent.flags & ts.NodeFlags.Const &&
        !hasRuntimeUse(source)
      )
        meta = unwrap(binding.initializer);
    }
    const title = meta?.properties?.find(
      (entry) => entry.name?.getText() === "title",
    )?.initializer;
    if (!ts.isStringLiteralLike(title ?? source)) continue;
    const field = (object, name) =>
      object?.properties?.find((entry) => entry.name?.getText() === name);
    const component = field(meta, "component")?.initializer;
    const defaultRoots = field(meta, "render")
      ? [field(meta, "render")]
      : component
        ? declarations(checker.getSymbolAtLocation(component))
        : [];
    for (const entry of exports.filter(({ name }) => name !== "default")) {
      const [story] = declarations(entry);
      if (story && ts.isVariableDeclaration(story)) {
        const render = field(unwrap(story.initializer), "render");
        const name = entry.name
          .replace(/([a-z\d])([A-Z])/gu, "$1 $2")
          .replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2");
        stories.set(
          storyId(title.text) + "--" + storyId(name),
          collect(render ? [render] : defaultRoots),
        );
      }
    }
  }

  const routeRoots = new Map();
  for (const { file, route, roots } of pages) {
    const scope = [...roots];
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir))
      scope.push(...(layouts.get(dir) ?? []));
    routeRoots.set(route, [...(routeRoots.get(route) ?? []), ...scope]);
  }
  return {
    routes: new Map(
      [...routeRoots].map(([route, roots]) => [route, collect(roots)]),
    ),
    stories,
  };
}

// Locator options the matcher models; text queries default to exact only.
const modelledOptions = {
  getByRole: ["name", "exact", "includeHidden"],
  getByTestId: [],
  locator: [],
};

export function controlLocator(node, bindings, value, originOf) {
  if (!node) return;
  const alias =
    ts.isCallExpression(node) && !ts.isPropertyAccessExpression(node.expression)
      ? value(node, bindings)
      : bindings.get(node.getText());
  if (alias && typeof alias === "object" && "locator" in alias) return alias;
  if (
    !ts.isCallExpression(node) ||
    !ts.isPropertyAccessExpression(node.expression)
  )
    return;
  const { name, expression } = node.expression;
  const method = name.text;
  // Picking one of several matches skips Playwright's one-element check.
  if (["first", "last", "nth"].includes(method)) {
    const picked = controlLocator(expression, bindings, value, originOf);
    const index =
      method === "first"
        ? 0
        : method === "last"
          ? -1
          : value(node.arguments[0], bindings);
    return (
      picked && {
        ...picked,
        unchecked: true,
        positions: [...(picked.positions ?? []), index],
      }
    );
  }
  if (
    ![
      "getByRole",
      "getByLabel",
      "getByTestId",
      "getByPlaceholder",
      "getByTitle",
      "getByText",
      "locator",
    ].includes(method)
  )
    return;
  const [argument, options] = node.arguments;
  if (
    options &&
    (!ts.isObjectLiteralExpression(options) ||
      options.properties.some(
        (entry) =>
          !ts.isPropertyAssignment(entry) &&
          !ts.isShorthandPropertyAssignment(entry),
      ) ||
      options.properties.some(({ name }) => ts.isComputedPropertyName(name)))
  )
    return;
  const option = (key) =>
    options?.properties.findLast((entry) => entry.name.text === key);
  const optionValue = (entry) =>
    entry && value(entry.initializer ?? entry.name, bindings);
  // Any other option (has, hasText, hasNot, hasNotText, checked, level…) narrows
  // the query beyond the model, so such a query earns no credit, like filter().
  if (
    options?.properties.some(
      ({ name }) => !(modelledOptions[method] ?? ["exact"]).includes(name.text),
    )
  )
    return;
  const includeHidden = option("includeHidden");
  if (
    method === "getByRole" &&
    includeHidden &&
    optionValue(includeHidden) !== false
  )
    return;
  const selector = value(argument, bindings);
  if (typeof selector !== "string" && !(selector instanceof RegExp)) return;
  const nameOption = option("name");
  const accessibleName = optionValue(nameOption);
  if (
    nameOption &&
    typeof accessibleName !== "string" &&
    !(accessibleName instanceof RegExp)
  )
    return;
  const exactOption = option("exact");
  const exact = optionValue(exactOption);
  if (exactOption && typeof exact !== "boolean") return;
  const scope = controlLocator(expression, bindings, value, originOf);
  const origin = scope?.origin ?? originOf(expression, bindings);
  if (!origin) return;
  // Inside another locator the one-element check covers only that container.
  return {
    locator: method,
    origin,
    selector,
    accessibleName,
    exact,
    unchecked: Boolean(scope),
  };
}

function matchingName(names, unknown, expected, exact, all = false) {
  if (unknown) return;
  if (expected instanceof RegExp)
    return (
      names.length > 0 &&
      names[all ? "every" : "some"]((name) => {
        expected.lastIndex = 0;
        return expected.test(name);
      })
    );
  if (typeof expected !== "string") return;
  const text = normalize(expected);
  return (
    names.length > 0 &&
    names[all ? "every" : "some"]((name) =>
      exact ? text === name : name.toLowerCase().includes(text.toLowerCase()),
    )
  );
}

// An undefined result is a possible match whose JSX cannot establish the value.
function selectorMatch(control, locator, all = false) {
  const { selector, accessibleName, exact } = locator;
  const { attrs, uncertainAttr } = control;
  const matchingAttr = (name, exactMatch = exact) =>
    matchingName(
      [attrs.get(name)].filter((value) => typeof value === "string"),
      uncertainAttr(name),
      selector,
      exactMatch,
    );
  switch (locator.locator) {
    case "getByRole": {
      const roles = control.possibleRoles;
      if (roles && !roles.has(selector)) return false;
      if (!control.unknownRole && control.role !== selector) return false;
      // Interpolation can rule out a disjoint exact name, never prove a match.
      const named =
        accessibleName === undefined
          ? true
          : control.namePrefixes.some(
                (prefix) =>
                  exact !== true ||
                  typeof accessibleName !== "string" ||
                  new RegExp(
                    "^" +
                      prefix
                        .split(unknownTextPart)
                        .map((part) =>
                          part.trim().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
                        )
                        .join(".*") +
                      "$",
                    "u",
                  ).test(normalize(accessibleName)),
              )
            ? undefined
            : matchingName(
                control.name,
                control.unknownName,
                accessibleName,
                exact,
                all,
              );
      if (named === false) return false;
      if (
        control.unknownRole ||
        uncertainAttr("hidden") ||
        uncertainAttr("aria-hidden")
      )
        return;
      return named;
    }
    case "getByLabel":
      return matchingName(
        control.labels,
        control.unknownLabel,
        selector,
        exact,
        all,
      );
    case "getByText":
      // Substring text can land on any element, so only exact text is modelled.
      if (exact !== true) return;
      return matchingName(
        control.text,
        control.unknownText,
        selector,
        true,
        all,
      );
    case "getByTitle":
      return matchingAttr("title");
    case "getByPlaceholder":
      return matchingAttr("placeholder");
    case "getByTestId":
      return matchingAttr("data-testid", true);
    case "locator": {
      if (typeof selector !== "string") return;
      const css =
        /^(?<tag>[a-z][\w-]*)?(?:#(?<id>[\w-]+))?(?:\[(?<attr>[\w-]+)(?:=(?:"(?<quoted>[^"]+)"|'(?<single>[^']+)'|(?<bare>[\w-]+)))?\])?$/u.exec(
          selector,
        )?.groups;
      // CSS outside tag#id[attr=value] (classes, descendants, pseudo-classes,
      // engines such as xpath= or text=) is not modelled, so it may match anything.
      if (!css || !(css.tag || css.id || css.attr)) return;
      if (css.tag && css.tag !== control.tag) return false;
      const expected = css.quoted ?? css.single ?? css.bare;
      const id =
        !css.id ||
        (uncertainAttr("id")
          ? control.idPattern && !idMatches(control.idPattern, css.id)
            ? false
            : undefined
          : css.id === attrs.get("id"));
      const field =
        !css.attr ||
        (uncertainAttr(css.attr)
          ? undefined
          : attrs.has(css.attr) &&
            (expected === undefined
              ? attrs.get(css.attr) !== false
              : expected === attrs.get(css.attr)));
      if (id === false || field === false) return false;
      if (id === undefined || field === undefined) return;
      return true;
    }
    default:
      return;
  }
}

export function exercisedControl(call, bindings, value, originOf) {
  if (
    !ts.isPropertyAccessExpression(call.expression) ||
    !controlActions.has(call.expression.name.text)
  )
    return;
  const locator = controlLocator(
    call.expression.expression,
    bindings,
    value,
    originOf,
  );
  const action = call.expression.name.text;
  const options = call.arguments[0];
  if (
    options &&
    ts.isObjectLiteralExpression(options) &&
    options.properties.some(
      (entry) =>
        ts.isPropertyAssignment(entry) &&
        entry.name.getText() === "trial" &&
        value(entry.initializer, bindings) !== false,
    )
  )
    return;
  return (
    locator && {
      ...locator,
      action,
      key: action === "press" ? value(options, bindings) : undefined,
    }
  );
}

function mayChangeRoute(control, locator, includeHistory) {
  const keyActivation = keyboardActivation(locator);
  const pointer = pointerActivation.has(locator.action);
  const activates = pointer || keyActivation;
  const events = includeHistory
    ? control.locationEvents
    : control.navigationEvents;
  const submits = includeHistory
    ? control.submitChangesLocation
    : control.submitNavigation;
  return (
    (activates && (control.possibleRoles?.has("link") ?? true)) ||
    (submits && (keyActivation || (pointer && control.submitOnClick))) ||
    actionEvents[locator.action]?.some((event) => events.has(event)) ||
    (keyActivation && events.has("Click"))
  );
}

function locatorMatch(controls, locator) {
  const definite = [];
  const possible = [];
  for (const control of controls) {
    if (
      locator.view &&
      !control.views.has(undefined) &&
      !control.views.has(locator.view) &&
      ![...control.views].some(
        (view) =>
          view.startsWith(locator.view + "/") &&
          (!locator.mode || view === locator.view + "/" + locator.mode),
      )
    )
      continue;
    if (
      locator.action === "selectOption" &&
      !["select", "label"].includes(control.tag)
    )
      continue;
    if (
      ["fill", "clear"].includes(locator.action) &&
      !["input", "textarea", "label"].includes(control.tag) &&
      !control.attrs.has("contentEditable") &&
      !control.uncertainAttr("contentEditable")
    )
      continue;
    const result = selectorMatch(control, locator);
    if (result === true) definite.push(control);
    else if (result === undefined) possible.push(control);
  }
  const present = definite.some(
    (control) =>
      control.alwaysRendered && selectorMatch(control, locator, true) === true,
  );
  const strict = !locator.unchecked;
  const positionFits =
    locator.positions?.every((index) => index === 0 || index === -1) ?? true;
  const match =
    definite.length === 1 &&
    positionFits &&
    (!possible.length || (strict && present))
      ? definite[0]
      : undefined;
  return { match, definite, possible, present, strict };
}

// An eligible definite match can rule out alternate targets only when
// Playwright requires a single result for the whole page.
export function controlEvidence(controls, locator) {
  const { match, definite, possible, present, strict } = locatorMatch(
    controls,
    locator,
  );
  const directlyTargetsControl =
    locator.locator === "getByRole" && interactiveRoles.has(locator.selector);
  const activates =
    pointerActivation.has(locator.action) || keyboardActivation(locator);
  function mayNavigate(includeHistory) {
    const canNavigate = (control) =>
      mayChangeRoute(control, locator, includeHistory);
    if (strict && present && definite.every((control) => !canNavigate(control)))
      return false;
    if (definite.some(canNavigate) || possible.some(canNavigate)) return true;
    return !directlyTargetsControl && activates && controls.some(canNavigate);
  }
  return {
    match: match?.role ? match : undefined,
    staysOnRoute: !mayNavigate(false),
    changesView: Boolean((locator.view || locator.mode) && mayNavigate(true)),
  };
}
