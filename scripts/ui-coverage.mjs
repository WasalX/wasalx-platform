import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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
    return pathname(whenTrue) === pathname(whenFalse) ? whenTrue : undefined;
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

function pageRoutes(files) {
  return [
    ...new Set(
      files.flatMap((file) => {
        if (!/^app\/(?:.*\/)?page\.[jt]sx?$/u.test(file)) return [];
        const segments = file.split("/").slice(1, -1);
        if (segments.some((part) => /^(?:@|_|\(\.)/u.test(part))) return [];
        return [
          "/" + segments.filter((part) => !part.startsWith("(")).join("/"),
        ];
      }),
    ),
  ].sort();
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

function collectVisits(sources, file, project, role, record) {
  const active = new Set();

  function visit(node, bindings, viewport) {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const scope = new Map(bindings);
      for (const statement of node.statements) {
        if (ts.isReturnStatement(statement)) return;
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
          if (propertyAccess(call, "setViewportSize"))
            viewport = project.viewports.get(
              value(property(call.arguments[0], "width"), scope),
            );
        }
        visit(statement, scope, viewport);
      }
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      const result = value(node.initializer, bindings);
      bindings.set(
        node.name.getText(),
        result ?? bindings.get(node.name.getText()),
      );
      if (node.initializer && !ts.isArrowFunction(node.initializer))
        visit(node.initializer, bindings, viewport);
      return;
    }
    if (ts.isIfStatement(node)) {
      const condition = value(node.expression, bindings);
      const branch =
        condition === true
          ? node.thenStatement
          : condition === false && node.elseStatement;
      if (branch) visit(branch, new Map(bindings), viewport);
      return;
    }
    if (ts.isForOfStatement(node)) {
      const items = value(node.expression, bindings);
      const name = node.initializer.declarations?.[0]?.name.getText();
      for (const item of Array.isArray(items) ? items : [undefined])
        visit(node.statement, new Map(bindings).set(name, item), viewport);
      return;
    }
    if (ts.isFunctionDeclaration(node) || ts.isImportDeclaration(node)) return;
    if (ts.isCallExpression(node)) {
      if (propertyAccess(node, "goto") && viewport) {
        const path = pathname(value(node.arguments[0], bindings));
        if (path) record(viewport, path);
      }
      let target = node.expression;
      if (ts.isConditionalExpression(unwrap(target))) {
        target = unwrap(target);
        const enabled = value(target.condition, bindings);
        if (enabled === undefined) return;
        target = enabled ? target.whenTrue : target.whenFalse;
      }
      const name = target.getText();
      if (["test.skip", "test.fixme", "test.fail"].includes(name)) return;
      if (name === "test") {
        const tag = value(property(node.arguments[1], "tag"), bindings);
        const tags = [value(node.arguments[0], bindings), tag].flat().join(" ");
        if (project.exclude.test(tags)) return;
      }
      const source = sources.get(node.getSourceFile().fileName);
      const helper = source.helpers.get(name);
      if (helper?.body && !active.has(helper)) {
        const context = new Map(bindings);
        for (const [index, parameter] of helper.parameters.entries())
          context.set(
            parameter.name.getText(),
            value(node.arguments[index], bindings),
          );
        active.add(helper);
        visit(helper.body, context, viewport);
        active.delete(helper);
      }
    }
    ts.forEachChild(node, (child) => visit(child, bindings, viewport));
  }

  const bindings = new Map([
    ["process.env.WASALX_E2E_ROLE", role],
    ["testInfo.project.name", project.name],
    ["process.env.WASALX_E2E_PLATFORM_URL", project.platformUrl],
  ]);
  if (project.platformUrl) {
    bindings.set("origin", "");
  }
  visit(sources.get(file).ast, bindings, project.viewport);
}

export function uiCoverage({ files, read }) {
  const screens = pageRoutes(files);
  assert(screens.length, "No app page routes found");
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
  const specs = (node) =>
    ts.isConditionalExpression(node)
      ? [...specs(node.whenTrue), ...specs(node.whenFalse)]
      : value(node, new Map());
  const fixtureSpecs = specs(matches.whenFalse).map(
    (name) => "tests/e2e/" + name,
  );
  const platformSpecs = specs(matches.whenTrue).map(
    (name) => "tests/e2e/" + name,
  );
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
  const groups = roles.map((role) => ({ role, specs: fixtureSpecs, projects }));
  const platformFixture = read("tests/hosted-platform-operator.mjs");
  const platformUrl =
    /WASALX_E2E_PLATFORM_URL:\s*\w+\s*\+\s*["']([^"']+)["']/u.exec(
      platformFixture,
    )?.[1];
  assert(platformUrl, "No fixed path in the hosted platform fixture URL");
  groups.push({
    role: "platform_operator",
    specs: platformSpecs,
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
    specs: visualSpecs,
    projects: [visualProject],
  };

  const rows = [...groups, visualGroups].flatMap(
    ({ role, specs, projects: selected }) => {
      const covered = { desktop: new Set(), phone: new Set() };
      for (const project of selected) {
        for (const file of new Set(specs)) {
          assert(sources.has(file), `Missing Playwright spec ${file}`);
          collectVisits(
            sources,
            file,
            { ...project, viewports },
            role,
            (viewport, path) => {
              const route = screens.includes(path)
                ? path
                : screens.find((route) => routeMatches(route, path));
              if (route) covered[viewport].add(route);
            },
          );
        }
      }
      if (
        role === visualGroups.role &&
        !covered.desktop.size &&
        !covered.phone.size
      )
        return [];
      return Object.entries(covered).map(([viewport, routes]) => ({
        role,
        viewport,
        covered: [...routes].sort(),
        uncovered: screens.filter((screen) => !routes.has(screen)),
      }));
    },
  );
  return { screens, rows };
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
  const { screens, rows } = uiCoverage({
    files,
    read: (file) => readFileSync(resolve(root, file), "utf8"),
  });
  return [
    "## UI screen coverage (static)",
    "",
    "Counts app page routes visited in Playwright test source. Query-string views, Storybook stories, controls and manual walks are outside this map. Rows describe test profiles; all use the full route inventory as denominator.",
    "",
    "| Role | Viewport | Covered/total | Uncovered routes |",
    "| --- | --- | ---: | --- |",
    ...rows.map(
      ({ role, viewport, covered, uncovered }) =>
        `| ${role} | ${viewport} | ${covered.length}/${screens.length} | ${uncovered.map((route) => `\`${route}\``).join(", ") || "—"} |`,
    ),
    "",
  ].join("\n");
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.stdout.write(uiCoverageReport());
}
