import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import { controlInventory, controlLocator, exercisedControl, matchControl } from "./ui-controls.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const parse = (file, text) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
function property(node, name) {
  const entry = node?.properties?.find((entry) => entry.name?.text === name);
  if (entry && ts.isShorthandPropertyAssignment(entry)) return entry.name;
  return entry?.initializer;
}
const unwrap = (node) =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isNonNullExpression(node)
    ? unwrap(node.expression)
    : node;

function value(node, bindings) {
  if (!node) return;
  node = unwrap(node);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll("_", ""));
  if (ts.isRegularExpressionLiteral(node)) {
    const delimiter = node.text.lastIndexOf("/");
    return new RegExp(node.text.slice(1, delimiter), node.text.slice(delimiter + 1));
  }
  if (ts.isElementAccessExpression(node)) {
    const target = value(node.expression, bindings);
    const name = value(node.argumentExpression, bindings);
    if (target && typeof target === "object" && Object.hasOwn(target, name)) return target[name];
  }
  if (ts.isNewExpression(node) && node.expression.getText() === "URLSearchParams") {
    const options = node.arguments?.[0];
    if (options && ts.isObjectLiteralExpression(options)) {
      const entries = options.properties.flatMap((entry) => {
        const result = value(entry.initializer, bindings);
        return entry.name && typeof result === "string" ? [[entry.name.text, result]] : [];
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
    const path = pathname(whenTrue);
    if (whenTrue === whenFalse || (path && path === pathname(whenFalse))) return whenTrue;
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
    if (operator === ts.SyntaxKind.QuestionQuestionToken) return left ?? right;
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
  return bindings.get(node.getText());
}

function propertyAccess(call, name) {
  return (
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === name
  );
}

function pathname(url) {
  if (typeof url !== "string") return;
  const path = url.split(/[?#]/u, 1)[0];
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

function bind(bindings, name, value) {
  if (ts.isIdentifier(name)) {
    bindings.set(name.text, value);
    bindings.set("@page:" + name.text, Symbol(name.text));
  } else if (ts.isArrayBindingPattern(name) || ts.isObjectBindingPattern(name)) {
    for (const [index, entry] of name.elements.entries()) {
      if (!ts.isBindingElement(entry)) continue;
      const key = ts.isArrayBindingPattern(name) ? index : (entry.propertyName ?? entry.name).text;
      const member = !entry.dotDotDotToken && value && typeof value === "object" && Object.hasOwn(value, key)
        ? value[key] : undefined;
      bind(bindings, entry.name, member);
    }
  }
}

const navigationMethods = new Set([
  "click", "dblclick", "tap", "press", "pressSequentially", "goBack", "goForward",
  "goto", "reload", "setContent", "waitForURL", "waitForNavigation", "evaluate",
]);

function collectEvidence(sources, file, project, role, locale, messages, record) {
  const active = new Set();

  const pageName = (name, bindings) => bindings.get("@page:" + name) ?? name;
  function receiver(node, bindings) {
    node = unwrap(node);
    const alias = bindings.get(node.getText());
    if (alias && typeof alias === "object" && "locator" in alias) return pageName(alias.origin, bindings);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression))
      return receiver(node.expression.expression, bindings);
    if (ts.isPropertyAccessExpression(node)) return receiver(node.expression, bindings);
    return pageName(node.getText(), bindings);
  }
  function mayNavigate(node) {
    if (!node) return false;
    if (ts.isCallExpression(node)) {
      const method = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text;
      if (navigationMethods.has(method)
        || sources.get(node.getSourceFile().fileName).helpers.has(node.expression.getText())) return true;
    }
    return ts.forEachChild(node, mayNavigate);
  }
  function visit(node, bindings, state) {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const scope = new Map(bindings);
      for (const statement of node.statements) {
        if (ts.isReturnStatement(statement)) {
          if (statement.expression) visit(statement.expression, scope, state);
          return;
        }
        if (
          ts.isIfStatement(statement) &&
          ts.isReturnStatement(statement.thenStatement) &&
          value(statement.expression, scope) === true
        )
          return;
        let call = ts.isExpressionStatement(statement) && statement.expression;
        if (call && ts.isAwaitExpression(call)) call = call.expression;
        if (call && ts.isCallExpression(call)) {
          if (
            call.expression.getText() === "test.skip" &&
            (!call.arguments.length ||
              value(call.arguments[0], scope) !== false)
          )
            return;
        }
        visit(statement, scope, state);
      }
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      const result = value(node.initializer, bindings) ?? controlLocator(node.initializer, bindings, value);
      const alias = node.initializer && ts.isIdentifier(unwrap(node.initializer)) && pageName(unwrap(node.initializer).text, bindings);
      bind(bindings, node.name, result);
      if (alias && ts.isIdentifier(node.name)) bindings.set("@page:" + node.name.text, alias);
      if (node.initializer && !ts.isArrowFunction(node.initializer))
        visit(node.initializer, bindings, state);
      return;
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const condition = value(node.condition ?? node.expression, bindings);
      const yes = node.thenStatement ?? node.whenTrue;
      const no = node.elseStatement ?? node.whenFalse;
      if (condition === undefined) {
        if (mayNavigate(yes) || mayNavigate(no)) state.pages.clear();
      } else {
        const branch = condition === true ? yes : condition === false && no;
        if (branch) visit(branch, new Map(bindings), state);
      }
      return;
    }
    if (ts.isForOfStatement(node)) {
      const items = value(node.expression, bindings);
      const name = node.initializer.declarations?.[0]?.name;
      for (const item of Array.isArray(items) ? items : [undefined]) {
        const scope = new Map(bindings);
        if (name) bind(scope, name, item);
        visit(node.statement, scope, state);
      }
      return;
    }
    if (ts.isFunctionDeclaration(node) || ts.isImportDeclaration(node)) return;
    if (ts.isCallExpression(node)) {
      if (propertyAccess(node, "setViewportSize"))
        state.viewport = project.viewports.get(value(property(node.arguments[0], "width"), bindings));
      const directNavigation = propertyAccess(node, "goto") || propertyAccess(node, "waitForURL");
      if (directNavigation) {
        const url = value(node.arguments[0], bindings);
        const target = propertyAccess(node, "waitForURL") && /[{}*]/u.test(url) ? undefined : navigation(url);
        const page = receiver(node.expression.expression, bindings);
        state.pages.set(page, target);
        if (target && state.viewport) record(state.viewport, target);
      }
      const action = exercisedControl(node, bindings, value);
      const targetPage = action && state.pages.get(pageName(action.origin, bindings));
      if (targetPage && state.viewport) record(state.viewport, targetPage, action);
      // A locator's action may navigate even when its target cannot be matched.
      if (!directNavigation && ts.isPropertyAccessExpression(node.expression)
        && navigationMethods.has(node.expression.name.text)
        && !state.pages.delete(receiver(node.expression.expression, bindings))) state.pages.clear();

      if (propertyAccess(node, "toHaveURL")) {
        const expect = node.expression.expression;
        if (ts.isCallExpression(expect) && expect.expression.getText() === "expect" && expect.arguments[0]) {
          const page = receiver(expect.arguments[0], bindings);
          state.pages.set(page, navigation(value(node.arguments[0], bindings)));
        }
      }
      let target = node.expression;
      if (ts.isConditionalExpression(unwrap(target))) {
        target = unwrap(target);
        const enabled = value(target.condition, bindings);
        if (enabled === undefined) return;
        target = enabled ? target.whenTrue : target.whenFalse;
      }
      const name = target.getText();
      if (/^test(?:\.describe)?\.(?:skip|fixme|fail)$/u.test(name)) return;
      if (name === "test") {
        const tag = value(property(node.arguments[1], "tag"), bindings);
        const tags = [value(node.arguments[0], bindings), tag].flat().join(" ");
        if (project.exclude.test(tags)) return;
        const callback = node.arguments.at(-1);
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)))
          visit(callback.body, new Map(bindings), { viewport: state.viewport, pages: new Map(state.pages) });
        return;
      }
      const source = sources.get(node.getSourceFile().fileName);
      const helper = source.helpers.get(name);
      if (helper?.body && !active.has(helper)) {
        const context = new Map(bindings);
        for (const [index, parameter] of helper.parameters.entries()) {
          const argument = node.arguments[index];
          const result = value(argument, bindings) ?? controlLocator(argument, bindings, value);
          bind(context, parameter.name, result);
          if (argument && ts.isIdentifier(argument) && ts.isIdentifier(parameter.name))
            context.set("@page:" + parameter.name.text, pageName(argument.text, bindings));
        }
        active.add(helper);
        visit(helper.body, context, state);
        active.delete(helper);
      }
    }
    ts.forEachChild(node, (child) => visit(child, bindings, state));
  }

  const bindings = new Map([
    ["process.env.WASALX_E2E_ROLE", role],
    ["process.env.WASALX_E2E_LOCALE", locale],
    ["testInfo.project.name", project.name],
    ["@messages", messages],
    ["supportedLocales", Object.keys(messages)],
    ["en", messages.en],
    ["ar", messages.ar],
    ["process.env.WASALX_E2E_PLATFORM_URL", project.platformUrl],
  ]);
  visit(sources.get(file).ast, bindings, { viewport: project.viewport, pages: new Map() });
}

export function uiCoverage({ files, read, messages = { en: englishMessages, ar: arabicMessages } }) {
  const screens = [...new Set(files.map(pageRoute).filter(Boolean))].sort();
  assert(screens.length, "No app page routes found");
  const inventory = controlInventory({ files, read, pageRoute, messages: Object.values(messages) });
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
    if (branch === undefined) return [...specs(node.whenTrue, locale), ...specs(node.whenFalse, locale)];
    return specs(branch ? node.whenTrue : node.whenFalse, locale);
  }
  const e2eSpecs = (node) => (locale) => specs(node, locale).map((name) => "tests/e2e/" + name);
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
  const groups = roles.map((role) => ({ role, specs: e2eSpecs(matches.whenFalse), projects }));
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
              sources, file, { ...project, viewports }, role, locale, messages,
              (viewport, { path, story }, locator) => {
                if (story) {
                  if (!locator) return;
                  const match = matchControl(inventory.stories.get(story) ?? [], locator);
                  if (match) for (const [screen, entries] of inventory.routes) {
                    if (entries.includes(match)) controls[viewport].add(screen + " " + match.source);
                  }
                  return;
                }
                const route = screens.includes(path)
                  ? path
                  : screens.find((route) => routeMatches(route, path));
                if (!route) return;
                if (!locator) covered[viewport].add(route);
                else {
                  const match = matchControl(inventory.routes.get(route) ?? [], locator);
                  if (match) controls[viewport].add(route + " " + match.source);
                }
              },
            );
          }
        }
      }
      if (role === visualGroups.role && !Object.values(covered).some((routes) => routes.size)
        && !Object.values(controls).some((entries) => entries.size)) return [];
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
  const total = [...inventory.values()].reduce((sum, controls) => sum + controls.length, 0);
  return [
    "## UI control coverage (static)",
    "",
    "Controls are source declarations reachable from an app page or its layouts. Repeated records from one JSX declaration count once per route. The denominator includes conditional controls across roles, viewports and page states.",
    "",
    "A Playwright action counts when exactly one control can match on a known route or Storybook story. An unresolved control that could match blocks credit. Actions that may navigate clear the route until a known URL is established. Story actions can credit the same app control in the visual fixture profile.",
    "",
    "| Role | Viewport | Covered/total | " + screens.map((route) => `\`${route}\``).join(" | ") + " |",
    "| --- | --- | ---: | " + screens.map(() => "---:").join(" | ") + " |",
    ...rows.map(({ role, viewport, coveredControls }) => {
      const cells = screens.map((route) => {
        const controls = inventory.get(route) ?? [];
        const covered = controls.filter(({ source }) => coveredControls.has(route + " " + source)).length;
        return `${covered}/${controls.length}`;
      });
      return `| ${role} | ${viewport} | ${coveredControls.size}/${total} | ${cells.join(" | ")} |`;
    }),
    "",
    "### Control inventory by route",
    "",
    "| Route | Control | Source | Automated test profiles |",
    "| --- | --- | --- | --- |",
    ...[...inventory].flatMap(([route, controls]) => controls.map(({ role, source }) => {
      const profiles = rows.filter(({ coveredControls }) => coveredControls.has(route + " " + source))
        .map(({ role, viewport }) => `${role}/${viewport}`);
      return `| \`${route}\` | ${role} | \`${source}\` | ${profiles.join(", ") || "—"} |`;
    })),
    "",
  ];
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.stdout.write(uiCoverageReport());
}
