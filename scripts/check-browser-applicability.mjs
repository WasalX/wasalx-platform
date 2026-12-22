import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";

const planPath = ".github/ci-evidence/plan.json";
const fields = new Map([
  ["role", "roles"],
  ["role()", "roles"],
  ["locale()", "locales"],
  ["testInfo.project.name", "projects"],
]);

// A registration names the tests to run. A direct skip names the opposite.
function applicability(condition, skip, universe) {
  if (!condition) return;
  if (ts.isBinaryExpression(condition)) {
    const { left, operatorToken, right } = condition;
    if (skip && operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const a = applicability(left, skip, universe);
      const b = applicability(right, skip, universe);
      if (a && b && !Object.keys(a).some((key) => key in b))
        return { ...a, ...b };
      return;
    }
    const field = fields.get(left.getText());
    const operator = operatorToken.getText();
    if (
      !field ||
      !ts.isStringLiteral(right) ||
      !["===", "!=="].includes(operator)
    )
      return;
    if (skip === (operator === "!==")) return { [field]: [right.text] };
    const values = universe[field];
    if (values.includes(right.text))
      return { [field]: values.filter((value) => value !== right.text) };
    return;
  }

  if (
    skip &&
    ts.isPrefixUnaryExpression(condition) &&
    condition.operator === ts.SyntaxKind.ExclamationToken
  ) {
    condition = condition.operand;
  } else if (skip) return;
  if (!ts.isCallExpression(condition) || condition.arguments.length !== 1)
    return;
  const member = condition.expression;
  const field = fields.get(condition.arguments[0].getText());
  if (
    !field ||
    !ts.isPropertyAccessExpression(member) ||
    member.name.text !== "includes"
  )
    return;
  const array = member.expression;
  if (
    ts.isArrayLiteralExpression(array) &&
    array.elements.every(ts.isStringLiteral)
  ) {
    return { [field]: array.elements.map((value) => value.text).sort() };
  }
}

function skipSites(file, text, universe) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) {
    const { start, messageText } = source.parseDiagnostics[0];
    const { line } = source.getLineAndCharacterOfPosition(start);
    throw new Error(
      `${file}:${line + 1} ${ts.flattenDiagnosticMessageText(messageText, " ")}`,
    );
  }
  const sites = [];
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isExpressionStatement(node.parent)) {
      const callee = node.expression;
      const choice = ts.isParenthesizedExpression(callee) && callee.expression;
      const direct = callee.getText() === "test.skip";
      if (
        direct ||
        (choice &&
          ts.isConditionalExpression(choice) &&
          choice.whenTrue.getText() === "test" &&
          choice.whenFalse.getText() === "test.skip")
      ) {
        const line =
          source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const condition = direct ? node.arguments[0] : choice.condition;
        sites.push({ line, rule: applicability(condition, direct, universe) });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sites;
}

export function checkBrowserApplicability(
  rules,
  read = (file) => readFileSync(file, "utf8"),
) {
  if (!rules.length) throw new Error("Empty browserApplicability plan");
  // For exclusions such as role !== "agent", compare the remaining planned values.
  const universe = {};
  for (const field of new Set(fields.values())) {
    universe[field] = [
      ...new Set(rules.flatMap((rule) => rule[field] ?? [])),
    ].sort();
  }
  const files = new Map();
  for (const { sites, ...rule } of rules) {
    if (!sites.length) throw new Error("Empty browserApplicability sites");
    for (const key of Object.keys(rule)) rule[key] = rule[key].toSorted();
    for (const site of sites) {
      const match = /^([\w.-]+\.ts):([1-9]\d*)$/u.exec(site);
      if (!match) throw new Error(`Invalid browserApplicability site: ${site}`);
      const file = `tests/e2e/${match[1]}`;
      if (!files.has(file)) files.set(file, []);
      files.get(file).push({ line: Number(match[2]), rule });
    }
  }
  const errors = [];
  for (const [file, expected] of files) {
    const actual = skipSites(file, read(file), universe);
    for (const site of expected) {
      const lines = actual
        .filter((entry) => isDeepStrictEqual(entry.rule, site.rule))
        .map((entry) => entry.line);
      if (!lines.includes(site.line)) {
        errors.push(
          `${file}:${site.line} expected ${JSON.stringify(site.rule)}, actual matching lines: ${lines.join(", ") || "none"}`,
        );
      }
    }
    for (const site of actual) {
      if (!expected.some((entry) => entry.line === site.line))
        errors.push(`${file}:${site.line} unplanned skip`);
      if (actual.some((entry) => entry !== site && entry.line === site.line))
        errors.push(`${file}:${site.line} ambiguous skips`);
    }
  }
  return errors;
}

if (import.meta.main) {
  const errors = checkBrowserApplicability(
    JSON.parse(readFileSync(planPath, "utf8")).browserApplicability,
  );
  if (errors.length) {
    console.error(
      `Review browserApplicability in ${planPath} against the Playwright sources:\n${errors.join("\n")}`,
    );
    process.exitCode = 1;
  }
}
