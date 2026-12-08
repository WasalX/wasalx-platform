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

function readAttributes(node, spreadMaySet = () => true) {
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
  const roles = spreadOverrides("role")
    ? new Set([undefined])
    : new Set(literalAlternatives(attribute(node, "role")?.initializer));
  return { attrs, spreadOverrides, uncertainAttr, roles };
}

function forwardedAttributes(declaration) {
  const [parameter] = declaration.parameters;
  const statements = declaration.body?.statements;
  const statement = statements?.length === 1 && statements[0];
  const element =
    statement &&
    ts.isReturnStatement(statement) &&
    unwrap(statement.expression);
  if (
    !element ||
    !parameter ||
    !ts.isIdentifier(parameter.name) ||
    !jsx(element)
  )
    return;
  const [first] = opening(element).attributes.properties;
  if (
    first &&
    ts.isJsxSpreadAttribute(first) &&
    ts.isIdentifier(first.expression) &&
    first.expression.text === parameter.name.text
  )
    return first;
}

function moduleProgram(files, read) {
  const sources = new Set(
    files
      .filter((file) => /^app\/.*\.[cm]?[jt]sx?$/u.test(file))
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
  const program = ts.createProgram([...sources], options, host);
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

function textValues(node, messages) {
  if (!node) return [undefined];
  if (ts.isJsxExpression(node)) return textValues(node.expression, messages);
  if (
    ts.isJsxText(node) ||
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node)
  )
    return [node.text];
  if (ts.isConditionalExpression(node))
    return [
      ...textValues(node.whenTrue, messages),
      ...textValues(node.whenFalse, messages),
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
  if (!children(node).length) return [undefined];
  return children(node).reduce(
    (prefixes, child) => {
      const values = textValues(child, messages);
      return [
        ...new Set(
          prefixes.flatMap((prefix) =>
            values.map((value) =>
              prefix === undefined || value === undefined
                ? undefined
                : prefix + value,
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
  { attrs, spreadOverrides, uncertainAttr, roles },
) {
  const file = node.getSourceFile();
  const { line, character } = file.getLineAndCharacterOfPosition(
    node.getStart(),
  );
  const describeText = (entry) => {
    if (!entry) return { known: [], prefixes: [], unknown: false };
    const values = messages.flatMap((dictionary) =>
      textValues(entry, [dictionary]),
    );
    const names = [
      ...new Set(values.filter((value) => value !== undefined).map(normalize)),
    ].filter(Boolean);
    return {
      known: names.filter((name) => !name.includes(unknownTextPart)),
      prefixes: names
        .filter((name) => name.includes(unknownTextPart))
        .map((name) => name.split(unknownTextPart)[0].trimEnd()),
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
    ariaLabel.prefixes.length > 0 ||
    label.prefixes.length > 0 ||
    spreadOverrides("aria-label") ||
    (uncertainAttr("aria-label") && !ariaLabel.known.length) ||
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
    name: name.known,
    namePrefixes: name.prefixes,
    text: text.known,
    labels: label.known.concat(ariaLabel.known),
    unknownName:
      !hasText(name) ||
      name.unknown ||
      unknownLabel ||
      (!label.known.length && !ariaLabel.known.length && text.unknown),
    unknownText: text.unknown || text.prefixes.length > 0,
    unknownLabel,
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
  function collect(roots) {
    const visited = new Set();
    const elements = [];
    const forwarded = new Map();
    const forwarders = new Map();
    const jsxNames = new Set();
    function visit(node, caller) {
      if (node && ts.isFunctionDeclaration(node)) {
        if (!forwarders.has(node))
          forwarders.set(node, forwardedAttributes(node));
        const spread = forwarders.get(node);
        if (spread) {
          if (!forwarded.has(spread)) forwarded.set(spread, new Set());
          forwarded.get(spread).add(caller);
        }
      }
      if (!node || visited.has(node)) return;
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
        const source = importedSource(node);
        const symbol = source && checker.getSymbolAtLocation(source);
        if (symbol) {
          const names = selectedExports(node);
          for (const entry of checker.getExportsOfModule(symbol)) {
            if (names.includes(entry.name))
              for (const declaration of declarations(entry)) visit(declaration);
          }
        }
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
          forwarded.get(forwarders.get(declaration))?.add(undefined);
        }
      }
    // Prove an attribute absent only when every reachable caller omits it.
    const spreadMaySet = (spread, name) => {
      const callers = forwarded.get(spread);
      return (
        !callers ||
        [...callers].some(
          (caller) =>
            !caller ||
            caller.attributes.properties.some(
              (entry) =>
                ts.isJsxSpreadAttribute(entry) || entry.name.getText() === name,
            ),
        )
      );
    };
    const attributed = elements.map(({ node, tag }) => ({
      node,
      tag,
      attributes: readAttributes(node, spreadMaySet),
    }));
    const labels = labelIndex(attributed);
    return attributed
      .flatMap(({ node, tag, attributes }) => {
        if (!tag || hidden(attributes, tag)) return [];
        const role = controlRole(tag, attributes);
        if (!role && !possibleRole(tag, attributes)) return [];
        return [controlDetails(node, tag, role, labels, messages, attributes)];
      })
      .sort((a, b) =>
        a.source.localeCompare(b.source, "en", { numeric: true }),
      );
  }

  const layouts = new Map();
  const pages = [];
  const stories = new Map();
  for (const source of program.getSourceFiles()) {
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
    return picked && { ...picked, unchecked: true };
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

function matchingName(names, unknown, expected, exact) {
  if (unknown) return;
  if (expected instanceof RegExp)
    return names.some((name) => {
      expected.lastIndex = 0;
      return expected.test(name);
    });
  if (typeof expected !== "string") return;
  const text = normalize(expected);
  return names.some((name) =>
    exact ? text === name : name.toLowerCase().includes(text.toLowerCase()),
  );
}

// An undefined result is a possible match whose JSX cannot establish the value.
function selectorMatch(control, locator) {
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
                  normalize(accessibleName).startsWith(prefix),
              )
            ? undefined
            : matchingName(
                control.name,
                control.unknownName,
                accessibleName,
                exact,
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
      );
    case "getByText":
      // Substring text can land on any element, so only exact text is modelled.
      if (exact !== true) return;
      return matchingName(control.text, control.unknownText, selector, true);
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
        (uncertainAttr("id") ? undefined : css.id === attrs.get("id"));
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
  return controlLocator(call.expression.expression, bindings, value, originOf);
}

// Whether the locator can reach a link, the controls that change the page route.
// Only a definite answer keeps the route.
export function mayMatchLink(controls, locator) {
  // A page-wide query that definitely matches only non-link controls lands on
  // one of them (Playwright's one-element check), the premise matchControl
  // credits on. Unknown controls cannot outweigh that.
  if (!locator.unchecked) {
    const definite = controls.filter(
      (control) => selectorMatch(control, locator) === true,
    );
    if (
      definite.length &&
      definite.every((control) => control.possibleRoles?.has("link") === false)
    )
      return false;
  }
  // Without that proof, a control whose role is unknown may be a link.
  const links = controls.filter(
    (control) => control.possibleRoles?.has("link") ?? true,
  );
  if (!links.length) return false;
  if (links.some((control) => selectorMatch(control, locator) !== false))
    return true;
  // The inventory holds every element with an interactive role, and none sits
  // inside a link, so such a role query hits one of the controls above.
  if (locator.locator === "getByRole" && interactiveRoles.has(locator.selector))
    return false;
  // Other queries (text, label, title, test id, CSS, other roles) can hit an
  // element inside a link, and nothing proved where this one landed.
  return true;
}

// Exactly one definite match counts. A control whose JSX cannot settle the
// match (data-driven names, spread attributes) neither earns nor blocks credit.
// Without a page-wide one-element check (scoped or positional locators), any
// control that may match, data-named included, blocks credit.
export function matchControl(controls, locator) {
  let match;
  for (const control of controls) {
    const result = selectorMatch(control, locator);
    if (result === undefined && locator.unchecked) return;
    if (result !== true) continue;
    if (match) return;
    match = control;
  }
  return match?.role ? match : undefined;
}
