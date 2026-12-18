import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { unitAddonSources } from "../scripts/fetch-zammad-addon.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFile(join(repository, file), "utf8");
const cosignAction = "./.github/actions/cosign";
const zammadBrowserSpec = "tests/zammad-image-browser-compat.test.mjs";
const fullDispatch =
  "(github.event_name == 'workflow_dispatch' && !inputs.maintenance_only)";
const ciDiffEvents = "github.event_name == 'pull_request'";
const tier3Events = "github.event_name == 'schedule' || " + fullDispatch;
const fullSuiteEvents = "(" + tier3Events + ")";
const fullSuiteCondition = "${{ !cancelled() && " + fullSuiteEvents + " }}";
const requiredPrJobs = [
  "candidate-gate",
  "changes",
  "workflow-lint",
  "privacy",
  "dependency-review",
  "checks",
];
const selectedPrJobs = ["infra-validate", "dev-install-dryrun"];
const prOnlySelectedJobs = ["portal-http"];
const fullSuiteJobs = [
  "storybook",
  "integration",
  "portal-browser-build",
  "portal-integration",
  "application-e2e",
  "platform-operator-e2e",
  "keycloak-identity",
  "integration-coverage",
  "images",
  "installer-portal",
  "zammad-compatibility",
];
const qualificationJobs = ["clamav-runtime", "codeql", "code-scanning-gate"];
const gateJobs = [
  "unit-confirmation",
  ...requiredPrJobs,
  ...selectedPrJobs,
  ...prOnlySelectedJobs,
  ...fullSuiteJobs,
  ...qualificationJobs,
  "publish",
];
const applicationCapturePart =
  "${{ format('{0}-{1}', matrix.suite.roles == 'tenant_owner' && 'tenant-owner' || 'tenant-admin', matrix.suite.shard) }}";
const commands = (text) =>
  text
    .split(/\n|&&|;/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
const words = (text) =>
  Array.from(
    text.matchAll(/"([^"]*)"|'([^']*)'|([^\s"'()]+)/gu),
    ([, doubleQuoted, singleQuoted, bare]) =>
      doubleQuoted ?? singleQuoted ?? bare,
  );

const workflowTriggers = (on) =>
  typeof on === "string" || Array.isArray(on)
    ? Object.fromEntries([on].flat().map((event) => [event, null]))
    : on;
const workflowDirectory = ".github/workflows";
async function readWorkflows() {
  const files = (await readdir(join(repository, workflowDirectory))).filter(
    (file) => /\.ya?ml$/u.test(file),
  );
  return Object.fromEntries(
    await Promise.all(
      files.map(async (file) => {
        const workflow = parse(await read(join(workflowDirectory, file)));
        return [file, { ...workflow, on: workflowTriggers(workflow.on) }];
      }),
    ),
  );
}

const expression = (value) =>
  String(value ?? "true")
    .trim()
    .replace(/^\$\{\{\s*|\s*\}\}$/gu, "");
const eventContext = (event) => ({
  "github.event_name": event,
  ...(event !== "schedule" && { "github.event.schedule": "" }),
});

function expressionAtom(text, values) {
  if (Object.hasOwn(values, text)) return values[text];
  if (text === "null") return null;
  if (text === "true" || text === "false") return text === "true";
  if (/^'(?:[^']|'')*'$/u.test(text))
    return text.slice(1, -1).replaceAll("''", "'");
  if (/^-?\d+$/u.test(text)) return Number(text);
  return undefined;
}

// Actions folds case for two strings. Different scalar types compare numerically,
// so a missing output equals false but the string "false" becomes NaN.
function actionsEqual(left, right) {
  if (typeof left === "string" && typeof right === "string")
    return left.toLowerCase() === right.toLowerCase();
  if (typeof left === typeof right) return left === right;
  const numeric = (value) => {
    if (typeof value !== "string" || !value.trim()) return Number(value);
    return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(value.trim())
      ? Number(value)
      : NaN;
  };
  return numeric(left) === numeric(right);
}

// Prove conditions only from known event, matrix and input values. Leave runtime expressions unknown.
function evaluateExpression(condition, context) {
  const values = { ...context };
  let index = 0;
  const bind = (value) => {
    const key = `operand${index++}`;
    values[key] = value;
    return key;
  };
  const operand = (text) => {
    const match = /^((?:!\s*)*)([\w.-]+)$/u.exec(text);
    if (!match) return undefined;
    const value = expressionAtom(match[2], values);
    if (!match[1] || value === undefined) return value;
    return match[1].replaceAll(/\s/gu, "").length % 2 ? !value : Boolean(value);
  };
  const atom = (text) => {
    const parts = text.trim().split(/\s*(==|!=)\s*/u);
    if (parts.length === 1) return operand(parts[0]);
    if (parts.length !== 3) return undefined;
    const [left, operator, right] = parts;
    const actual = operand(left);
    const expected = operand(right);
    if (actual === undefined || expected === undefined) {
      const ref = actual === undefined ? left : right;
      const literal = actual === undefined ? expected : actual;
      const baseRef = [
        "github.base_ref",
        "github.event.pull_request.base.ref",
      ].includes(ref);
      return baseRef &&
        typeof literal === "string" &&
        values.baseFilters &&
        !possibleBaseRef(literal, values.baseFilters)
        ? operator === "!="
        : undefined;
    }
    return actionsEqual(actual, expected) === (operator === "==");
  };
  // Actions returns the selected operand. An unknown left operand cannot select a known string.
  const combine = (left, right, stop) => {
    if (left === undefined) return right === stop ? stop : undefined;
    return Boolean(left) === stop ? left : right;
  };
  const evaluate = (text) =>
    text
      .split("||")
      .map((group) =>
        group
          .split("&&")
          .map(atom)
          .reduce((a, b) => combine(a, b, false)),
      )
      .reduce((a, b) => combine(a, b, true));
  let text = expression(condition)
    .replace(/'(?:[^']|'')*'/gu, (literal) =>
      bind(expressionAtom(literal, values)),
    )
    .replace(/\b[\w.]+\([^()]*\)/gu, "unknown");
  while (/\([^()]*\)/u.test(text)) {
    text = text.replace(/\(([^()]*)\)/gu, (_, group) => bind(evaluate(group)));
  }
  return evaluate(text);
}

function conditionResult(condition, values) {
  const result = evaluateExpression(condition, values);
  return result === undefined ? undefined : Boolean(result);
}

function findExpressionClose(value, start) {
  let inString = false;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (char === "'") {
        if (value[index + 1] === "'") index += 1;
        else inString = false;
      }
      continue;
    }
    if (char === "'") inString = true;
    else if (char === "}" && value[index + 1] === "}") return index;
  }
  return -1;
}

function expressionValue(value, context) {
  if (typeof value !== "string" || !value.includes("${{")) return value;
  // A whole expression keeps its type. Embedded expressions form a string
  // only when every substitution is known for the current caller and row.
  let result = "";
  let cursor = 0;
  while (cursor < value.length) {
    const open = value.indexOf("${{", cursor);
    if (open === -1) return result + value.slice(cursor);
    const close = findExpressionClose(value, open + 3);
    if (close === -1) return undefined;
    const end = close + 2;
    const part = evaluateExpression(value.slice(open + 3, close), context);
    if (part === undefined || (typeof part === "object" && part !== null))
      return undefined;
    if (open === 0 && end === value.length) return part;
    result += value.slice(cursor, open) + String(part ?? "");
    cursor = end;
  }
  return result;
}

const mainRef = "refs/heads/main";
const mainRepository = "WasalX/wasalx-platform";
const defaultActivities = {
  pull_request: ["opened", "synchronize", "reopened"],
  pull_request_target: ["opened", "synchronize", "reopened"],
  merge_group: ["checks_requested"],
};
const literalRef = (pattern) =>
  !["!", "*", "+", "?", "[", "]", "\\"].some((char) => pattern.includes(char));

function branchFilter(branches, ignored) {
  const rules = (ignored ?? branches ?? []).map((pattern) => ({
    match: actionsBranchPattern(ignored ? pattern : pattern.replace(/^!/u, "")),
    include: !ignored && !pattern.startsWith("!"),
  }));
  return (branch) => {
    return rules.reduce(
      (included, rule) => (rule.match.test(branch) ? rule.include : included),
      !branches,
    );
  };
}

// Branch patterns are case-sensitive, Actions equality is not. Keep the route
// possible if spelling enumeration would require Unicode folding or >1024 cases.
function possibleBaseRef(literal, filters) {
  const matches = branchFilter(...filters);
  if (matches(literal)) return true;
  if (
    /[^\x20-\x7e]/u.test(literal) ||
    literal.replaceAll(/[^a-z]/giu, "").length > 10
  )
    return true;
  let spellings = [""];
  for (const char of literal) {
    const variants = new Set([char.toLowerCase(), char.toUpperCase()]);
    spellings = spellings.flatMap((prefix) =>
      [...variants].map((value) => prefix + value),
    );
  }
  return spellings.some(matches);
}

function actionsBranchPattern(pattern) {
  // Actions branch globs use + and ? to repeat the preceding match, and * excludes slash.
  const parts = pattern.match(/\\.|\*\*\/?|\[[^\]]+\]|./gu) ?? [];
  return new RegExp(
    "^" +
      parts
        .map((part) => {
          if (part === "**/") return "(?:.*/)?";
          if (part === "**") return ".*";
          if (part === "*") return "[^/]*";
          if (part === "+" || part === "?") return part;
          if (part.startsWith("[") && part.endsWith("]")) return part;
          return (part.startsWith("\\") ? part.slice(1) : part).replace(
            /[.*+?^${}()|[\]\\]/gu,
            "\\$&",
          );
        })
        .join("") +
      "$",
    "u",
  );
}

function triggerContexts(event, filters) {
  const context = {
    ...eventContext(event),
    "github.repository": mainRepository,
  };
  if (event === "schedule" && Array.isArray(filters)) {
    return filters.map(({ cron }) => ({
      ...context,
      "github.ref": mainRef,
      "github.event.schedule": cron,
    }));
  }
  const activities = filters?.types ?? defaultActivities[event];
  const {
    branches,
    "branches-ignore": ignored,
    tags,
    "tags-ignore": ignoredTags,
  } = filters ?? {};
  if (event === "pull_request" || event === "pull_request_target") {
    const base = branches?.every(literalRef)
      ? branches.map((ref) => ({
          "github.base_ref": ref,
          "github.event.pull_request.base.ref": ref,
        }))
      : [{}];
    return activities.flatMap((action) =>
      base.map((values) => ({
        ...context,
        ...values,
        "github.event.action": action,
        baseFilters: [branches, ignored],
      })),
    );
  }
  if (activities)
    return activities.map((action) => ({
      ...context,
      "github.event.action": action,
    }));
  if (event !== "push") return [context];
  const main =
    (branches || ignored || !(tags || ignoredTags)) &&
    branchFilter(branches, ignored)("main");
  if (
    !ignored &&
    !ignoredTags &&
    (branches || tags) &&
    [...(branches ?? []), ...(tags ?? [])].every(literalRef)
  ) {
    return [
      ...(branches ?? []).map((branch) => ({
        ...context,
        "github.ref": `refs/heads/${branch}`,
      })),
      ...(tags ?? []).map((tag) => ({
        ...context,
        "github.ref": `refs/tags/${tag}`,
      })),
    ];
  }
  return main ? [{ ...context, "github.ref": mainRef }, context] : [context];
}

function workflowContexts(workflows) {
  const contexts = Object.fromEntries(
    Object.keys(workflows).map((file) => [file, new Map()]),
  );
  const queue = [];
  const add = (file, context) => {
    const key = JSON.stringify(context);
    if (contexts[file].has(key)) return;
    contexts[file].set(key, context);
    queue.push({ file, context });
  };
  for (const [file, { name, on }] of Object.entries(workflows)) {
    for (const [event, filters] of Object.entries(on)) {
      if (event === "workflow_call") continue;
      for (const context of triggerContexts(event, filters))
        add(file, { ...context, "github.workflow": name ?? file });
    }
  }
  for (const { file, context } of queue) {
    for (const job of Object.values(workflows[file].jobs)) {
      const called = job.uses?.match(
        /^\.\/\.github\/workflows\/([^/]+)$/u,
      )?.[1];
      if (!called || conditionResult(job.if, context) === false) continue;
      assert(
        workflows[called] &&
          Object.hasOwn(workflows[called].on, "workflow_call"),
        `${file} calls ${called}`,
      );
      const event = Object.fromEntries(
        Object.entries(context).filter(([key]) => !key.startsWith("inputs.")),
      );
      for (const row of matrixRows(job.strategy?.matrix, context)) {
        const caller = { ...context, ...matrixContext(row) };
        const inputs = Object.entries(
          workflows[called].on.workflow_call?.inputs ?? {},
        ).map(([id, input]) => [
          `inputs.${id}`,
          expressionValue(
            job.with?.[id] ??
              input.default ??
              { boolean: false, number: 0, string: "" }[input.type],
            caller,
          ),
        ]);
        add(called, {
          ...event,
          ...Object.fromEntries(
            inputs.filter(([, value]) => value !== undefined),
          ),
        });
      }
    }
  }
  return contexts;
}

function workflowEvents(workflows) {
  return Object.fromEntries(
    Object.entries(workflowContexts(workflows)).map(([file, contexts]) => [
      file,
      new Set(
        [...contexts.values()].map((context) => context["github.event_name"]),
      ),
    ]),
  );
}

const localActionDirectory = "./.github/actions/";
const cacheRestore = (step) =>
  /^actions\/cache(?:\/restore)?@/u.test(step.uses ?? "");
const cacheSave = (step) =>
  /^actions\/cache(?:\/save)?@/u.test(step.uses ?? "");
const nodeSetup = (step) => step.uses?.startsWith("actions/setup-node@");
const outputReferences = (text) => [
  ...String(text ?? "").matchAll(/\bsteps\.([\w-]+)\.outputs\.([\w-]+)/gu),
];

async function readLocalActions() {
  const directories = await readdir(join(repository, localActionDirectory), {
    withFileTypes: true,
  });
  return Object.fromEntries(
    await Promise.all(
      directories
        .filter((entry) => entry.isDirectory())
        .map(async ({ name }) => {
          const path = localActionDirectory + name;
          return [path, parse(await read(`${path}/action.yml`))];
        }),
    ),
  );
}

// Keep caller and action scopes separate: step IDs and inputs inside an action are local to that call.
function expandedSteps(steps, actions, call) {
  return (steps ?? []).flatMap((step) => {
    const action = actions[step.uses];
    const entry = {
      step,
      call,
      action: actions[call?.step.uses],
      localCall: Boolean(action),
    };
    if (!action) return [entry];
    for (let parent = call; parent; parent = parent.call) {
      assert.notEqual(
        parent.step.uses,
        step.uses,
        "Recursive composite action " + step.uses,
      );
    }
    return [entry, ...expandedSteps(action.runs.steps, actions, entry)];
  });
}

function matrixContext(row, prefix = "matrix") {
  return Object.fromEntries(
    Object.entries(row).flatMap(([key, value]) => {
      const path = `${prefix}.${key}`;
      return value && typeof value === "object"
        ? Object.entries(matrixContext(value, path))
        : [[path, value]];
    }),
  );
}

function matrixRows(matrix = {}, context = {}) {
  if (typeof matrix === "string") return [{}];
  const { exclude: filter = [], ...dimensions } = matrix;
  const resolve = (value) => {
    if (Array.isArray(value)) return value.map(resolve);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, resolve(item)]),
      );
    }
    return expressionValue(value, context);
  };
  const { include = [], ...axes } = resolve(dimensions);
  if (
    !Array.isArray(matrix.include ?? []) ||
    Object.values(axes).some((axis) => !Array.isArray(axis))
  )
    return [{}];
  // A reusable workflow can select its exclusions from a caller input.
  // Only remove a leg when the exclusion is known for this call.
  const dynamic =
    typeof filter === "string" &&
    /^fromJSON\((.*)\)$/u.exec(expression(filter));
  const json = dynamic && evaluateExpression(dynamic[1], context);
  const exclude = Array.isArray(filter)
    ? resolve(filter)
    : typeof json === "string"
      ? JSON.parse(json)
      : [];
  assert(Array.isArray(exclude), "Matrix exclusions must be a list");
  const matches = (row, values) =>
    Object.entries(values).every(
      ([name, value]) =>
        value !== undefined && isDeepStrictEqual(row[name], value),
    );
  const combinations = Object.entries(axes).reduce(
    (rows, [name, values]) =>
      rows.flatMap((row) => values.map((value) => ({ ...row, [name]: value }))),
    [{}],
  );
  const base = Object.keys(axes).length
    ? combinations.filter(
        (row) => !exclude.some((values) => matches(row, values)),
      )
    : [];
  const fits = (row, values) =>
    Object.keys(axes).every(
      (name) =>
        !Object.hasOwn(values, name) ||
        isDeepStrictEqual(row[name], values[name]),
    );
  return [
    ...base.map((row) =>
      Object.assign({}, row, ...include.filter((values) => fits(row, values))),
    ),
    ...include.filter((values) => !base.some((row) => fits(row, values))),
    ...(!Object.keys(matrix).length ? [{}] : []),
  ];
}

// Entries and contexts are not changed once built (a new outcome makes a new
// context), so each pair's values are computed once. The cached object is
// frozen: a caller that wrote to it would throw instead of sharing the change.
const actionContexts = new WeakMap();
function actionContext(entry, context) {
  if (!entry.call) return context;
  let byContext = actionContexts.get(entry);
  if (!byContext) actionContexts.set(entry, (byContext = new WeakMap()));
  if (!byContext.has(context))
    byContext.set(context, Object.freeze(computeActionContext(entry, context)));
  return byContext.get(context);
}

function computeActionContext(entry, context) {
  const values = actionContext(entry.call, context);
  const inputs = Object.entries(entry.action?.inputs ?? {})
    .map(([id, input]) => {
      const value = entry.call.step.with?.[id] ?? input.default ?? "";
      const result = expressionValue(value, values);
      return [
        `inputs.${id}`,
        result === undefined ? undefined : String(result),
      ];
    })
    .filter(([, value]) => value !== undefined);
  const caller = Object.fromEntries(
    Object.entries(values).filter(
      ([key]) => !key.startsWith("inputs.") && !key.startsWith("steps."),
    ),
  );
  return {
    ...caller,
    ...Object.fromEntries(inputs),
    ...context.outcomes?.get(entry.call),
  };
}

function outputBinding(entries, scope, id, output) {
  const entry = entries.find(
    (item) => item.call === scope && item.step.id === id,
  );
  if (!entry?.localCall) return { producer: entry, output };
  const action = entries.find((item) => item.call === entry)?.action;
  const binding = expression(action?.outputs?.[output]?.value);
  const match = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/u.exec(binding);
  assert(match, `Unresolved ${id} output ${output}`);
  return outputBinding(entries, entry, match[1], match[2]);
}

function entryConditions(entry, context) {
  return [
    ...(entry.call ? entryConditions(entry.call, context) : []),
    {
      condition: entry.step.if,
      context: actionContext(entry, context),
      scope: entry.call,
    },
  ];
}

function topLevelSplit(text, operator) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && text.startsWith(operator, i)) {
      parts.push(text.slice(start, i).trim());
      i += operator.length - 1;
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function unwrapParens(text) {
  let s = text.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")" && --depth === 0) {
        balanced = false;
        break;
      }
    }
    if (!balanced) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function survivingTerms(expr, values) {
  const branches = topLevelSplit(unwrapParens(expr), "||").filter(
    (branch) => conditionResult(branch, values) !== false,
  );
  if (branches.length !== 1) return [];
  return topLevelSplit(unwrapParens(branches[0]), "&&").map(unwrapParens);
}

function runsWith(required, reference, context) {
  const referenceConditions = entryConditions(reference, context);
  return entryConditions(required, context).every(
    ({ condition, context: values, scope }) => {
      const result = conditionResult(condition, values);
      if (result === true) return true;
      if (result !== undefined) return false;
      const needed = expression(condition);
      const neededTerms = survivingTerms(needed, values).filter(
        (term) => conditionResult(term, values) !== true,
      );
      return referenceConditions.some((other) => {
        if (other.scope !== scope) return false;
        const expr = expression(other.condition);
        if (expr === needed) return true;
        const otherTerms = survivingTerms(expr, other.context);
        return (
          neededTerms.length > 0 &&
          neededTerms.every((term) => otherTerms.includes(term))
        );
      });
    },
  );
}

function inputValue(entry, text) {
  const input = String(text ?? "").match(
    /^\$\{\{\s*inputs\.([\w-]+)\s*\}\}$/u,
  )?.[1];
  return input
    ? (entry.call?.step.with?.[input] ?? entry.action?.inputs?.[input]?.default)
    : text;
}

function cacheKeySources(entries, entry, text) {
  const local = outputReferences(text).map(
    ([, id, output]) => outputBinding(entries, entry.call, id, output).producer,
  );
  const passed = entry.call
    ? [...String(text ?? "").matchAll(/\binputs\.([\w-]+)/gu)].flatMap(
        ([, input]) =>
          cacheKeySources(entries, entry.call, entry.call.step.with?.[input]),
      )
    : [];
  return [...local, ...passed];
}

function serviceBuildOperations(entries) {
  return entries.flatMap((entry) => {
    const { step } = entry;
    if (!cacheRestore(step) && !cacheSave(step)) return [];
    const keys = [step.with.key, step.with["restore-keys"]];
    const sources = [
      ...new Set(keys.flatMap((key) => cacheKeySources(entries, entry, key))),
    ];
    const prefix = /\bservices-build-/u;
    if (
      !keys.some((key) => prefix.test(inputValue(entry, key) ?? "")) &&
      !sources.some((source) => prefix.test(source?.step.run ?? ""))
    )
      return [];
    return [{ entry, sources }];
  });
}

function serviceBuildPins(job, contexts, actions, label) {
  const entries = expandedSteps(job.steps, actions);
  const operations = serviceBuildOperations(entries);
  if (!operations.length) return [];
  const pins = new Set();
  for (const eventValues of contexts) {
    const event = eventValues["github.event_name"];
    if (conditionResult(job.if, eventValues) === false) continue;
    for (const row of matrixRows(job.strategy?.matrix, eventValues)) {
      const context = { ...eventValues, ...matrixContext(row) };
      for (const { entry, sources } of operations) {
        const reachable = entryConditions(entry, context).every(
          ({ condition, context: values }) =>
            conditionResult(condition, values) !== false,
        );
        const lookup = conditionResult(
          entry.step.with["lookup-only"] ?? false,
          actionContext(entry, context),
        );
        if (!reachable || (!cacheSave(entry.step) && lookup === true)) continue;
        const setups = entries
          .slice(0, entries.indexOf(entry))
          .filter(
            (item) =>
              nodeSetup(item.step) &&
              entryConditions(item, context).every(
                ({ condition, context: values }) =>
                  conditionResult(condition, values) !== false,
              ),
          );
        const leg = `${label} (${event}, ${JSON.stringify(row)})`;
        assert.equal(
          setups.length,
          1,
          `${leg} needs one setup-node before the service-build cache`,
        );
        const [setup] = setups;
        const verifyOrder = (producer, consumer) => {
          assert(
            producer &&
              entries.indexOf(producer) < entries.indexOf(consumer) &&
              runsWith(producer, consumer, context),
            `${leg} needs ${producer?.step.id ?? "a producer"} before its cache key is used`,
          );
          assert(
            entries.indexOf(setup) < entries.indexOf(producer) &&
              runsWith(setup, producer, context),
            `${leg} needs setup-node before and whenever ${producer.step.id} computes the cache key`,
          );
        };
        assert(
          runsWith(setup, entry, context),
          `${leg} needs setup-node whenever it uses the cache`,
        );
        for (const source of sources) {
          verifyOrder(source, entry);
          for (const value of Object.values(source.step.env ?? {})) {
            for (const dependency of cacheKeySources(entries, source, value))
              verifyOrder(dependency, source);
          }
        }
        const version = inputValue(setup, setup.step.with?.["node-version"]);
        const matrixPin = String(version).match(
          /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/u,
        )?.[1];
        const pin = matrixPin ? row[matrixPin] : version;
        assert.match(
          String(pin),
          /^\d+\.\d+\.\d+$/u,
          `${leg} needs one explicit Node version`,
        );
        pins.add(String(pin));
      }
    }
  }
  return [...pins];
}

const cachePathTokens = (path) =>
  path
    .trim()
    .split(/\n\s*/u)
    .flatMap((location) => [
      location,
      location
        .replace(/^\$\{\{\s*runner\.temp\s*\}\}/u, "$RUNNER_TEMP")
        .replace(/^\$\{\{\s*github\.workspace\s*\}\}\//u, "")
        .replace(/^~\//u, "$HOME/"),
    ]);

const effectiveConditions = (entry) =>
  [
    ...new Set(
      entryConditions(entry, {})
        .map(({ condition }) => condition)
        .map(expression)
        .filter((condition) => condition !== "true"),
    ),
  ].sort();

function assertSeedStep(entry, label, miss) {
  assert(entry, label);
  assert.deepEqual(effectiveConditions(entry), miss ? [miss] : [], label);
}

const hitKey = (entry) => `steps.${entry.step.id}.outputs.cache-hit`;
function cacheOutcome(context, entry, result) {
  const outcomes = new Map(context.outcomes);
  const scope = entry.call;
  const outputs = { ...outcomes.get(scope), [hitKey(entry)]: result };
  outcomes.set(scope, outputs);
  return { ...context, outcomes, ...outcomes.get(undefined) };
}

// Branch only where a prior cache result can affect another operation. Own save guards are checked separately.
function cacheScenarios(entries, context) {
  let scenarios = [context];
  for (const restore of entries.filter(
    ({ step }) => cacheRestore(step) && step.id,
  )) {
    const references = entries
      .slice(entries.indexOf(restore) + 1)
      .filter(
        ({ step, call }) =>
          call === restore.call &&
          [step.if, ...Object.values(step.with ?? {})].some((value) =>
            String(value).includes(hitKey(restore)),
          ),
      );
    const affectsOthers = references.some(
      ({ step }) =>
        !cacheSave(step) || step.with.path !== restore.step.with.path,
    );
    scenarios = scenarios.flatMap((values) => {
      const results = [""];
      if (references.length && reachable(restore, values)) {
        if (affectsOthers) results.push("true");
        if (restore.step.with["restore-keys"]) results.push("false");
      }
      return results.map((result) => cacheOutcome(values, restore, result));
    });
  }
  return scenarios;
}

function lookupOnly(entry, context) {
  const input = entry.step.with["lookup-only"];
  if (input === undefined) return false;
  const value = String(
    expressionValue(input, actionContext(entry, context)),
  ).toLowerCase();
  if (value === "true" || value === "false") return value === "true";
  return undefined;
}
const stepLabel = ({ step }) => step.name ?? step.id ?? step.uses;
const stepEnvironment = (entry) => ({
  ...(entry.call && stepEnvironment(entry.call)),
  ...entry.step.env,
});
const reachable = (entry, context) =>
  entryConditions(entry, context).every(
    ({ condition, context: values }) =>
      conditionResult(condition, values) !== false,
  );

function cacheLegs(workflows, actions, storeSettings) {
  const contexts = workflowContexts(workflows);
  return Object.entries(workflows).flatMap(([file, workflow]) =>
    Object.entries(workflow.jobs).flatMap(([id, job]) => {
      const entries = expandedSteps(job.steps, actions);
      if (
        !entries.some(({ step }) => cacheRestore(step) || cacheSave(step)) &&
        !entries.some(addonStep)
      )
        return [];
      const env = Object.fromEntries(
        Object.entries({ ...workflow.env, ...job.env }).map(([key, value]) => [
          `env.${key}`,
          value,
        ]),
      );
      return [...contexts[file].values()].flatMap((event) => {
        if (conditionResult(job.if, event) === false) return [];
        return matrixRows(job.strategy?.matrix, event).flatMap((row) => {
          const values = { ...env, ...event, ...matrixContext(row) };
          return cacheScenarios(entries, values).map((context) => ({
            file,
            workflow,
            job,
            entries,
            storeSettings,
            context,
            label: `${file}:${id} (${event["github.event_name"]}, ${JSON.stringify(row)})`,
          }));
        });
      });
    }),
  );
}

const checkoutStep = ({ step }) => step.uses?.startsWith("actions/checkout@");
const containsPath = (parent, child) =>
  parent === "." || child === parent || child.startsWith(parent + "/");
const pathsOverlap = (a, b) => containsPath(a, b) || containsPath(b, a);

function cleansCache(entry, signature, context) {
  // Treat an explicit git clean as workspace-wide when its pathspec is unknown.
  const clean = /\bgit\s+(?:-C\s+\S+\s+)?clean\b/u.test(entry.step.run ?? "");
  if (!(checkoutStep(entry) || clean) || !reachable(entry, context))
    return false;
  const values = actionContext(entry, context);
  const inputs = entry.step.with ?? {};
  if (String(expressionValue(inputs.clean, values)).toLowerCase() === "false")
    return false;
  const target = expressionValue(inputs.path ?? ".", values);
  if (typeof target !== "string") return true;
  const root = posix.normalize(target).replace(/\/$/u, "");
  // The default store and runner-owned archives live outside the checkout.
  if (signature.store) return signature.store.settings.length > 0;
  return signature.path
    .trim()
    .split(/\n\s*/u)
    .some((path) => {
      const location = path.replace(
        /^\$\{\{\s*github\.workspace\s*\}\}\//u,
        "",
      );
      if (/^(?:~\/|\$\{\{\s*runner\.temp\s*\}\}\/)/u.test(location))
        return false;
      // A glob can match anywhere under its last literal parent.
      const literal = [];
      for (const part of location.split("/")) {
        if (["*", "?", "["].some((token) => part.includes(token))) break;
        literal.push(part);
      }
      const directory = posix.normalize(literal.join("/") || ".");
      return pathsOverlap(root, directory);
    });
}

function checkoutAt(entry, context, root) {
  if (!checkoutStep(entry)) return false;
  const input = entry.step.with?.path ?? ".";
  const path = expressionValue(input, actionContext(entry, context));
  return (
    typeof path === "string" &&
    posix.normalize(path).replace(/\/$/u, "") === posix.normalize(root || ".")
  );
}

function cacheCheckout(entry, context, root) {
  if (!checkoutAt(entry, context, root)) return false;
  const { with: inputs = {} } = entry.step;
  const defaultRef = !inputs.ref || expression(inputs.ref) === "github.sha";
  const actualRepo = expressionValue(
    inputs.repository,
    actionContext(entry, context),
  );
  const sameRepo =
    !inputs.repository || actualRepo === context["github.repository"];
  return defaultRef && sameRepo && !inputs["sparse-checkout"] && !inputs.filter;
}

const storeConfigKeys =
  /^(?:store-?dir|userconfig|globalconfig|global-?dir|prefix|workspace-?dir|dir|global)$/iu;
const storePathSetting = (key) =>
  /^(?:HOME|USERPROFILE|LOCALAPPDATA|APPDATA|PNPM_HOME|PNPM_STORE_DIR|XDG_(?:DATA|CONFIG|CACHE)_HOME)$/iu.test(
    key,
  ) ||
  (/^(?:NPM|PNPM)_CONFIG_/iu.test(key) &&
    storeConfigKeys.test(
      key.replace(/^(?:NPM|PNPM)_CONFIG_/iu, "").replaceAll("_", "-"),
    ));

function checkedInStoreSettings(configs) {
  const workspace = parse(configs["pnpm-workspace.yaml"] ?? "") ?? {};
  const manifest = JSON.parse(configs["package.json"] ?? "{}").pnpm ?? {};
  const npmrc = (configs[".npmrc"] ?? "").split(/\r?\n/u).flatMap((line) => {
    const match = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/u.exec(line);
    return match ? [[match[1], match[2]]] : [];
  });
  return Object.entries({
    ...manifest,
    ...Object.fromEntries(npmrc),
    ...workspace,
  }).filter(([key]) => storeConfigKeys.test(key));
}

const pnpmInstall = /\bpnpm\b[^\n]*?\binstall(?=[\s'"]|$)/u;
function supportedStoreInstall(line) {
  // Only the literal install flags used in CI are proven to leave the store unchanged.
  // Remove quotes around whole flags only. Dynamic arguments and split words fail closed.
  const command = line.trim().replace(/(['"])(--[\w=-]+)\1/gu, "$2");
  return /^(?:time |COREPACK_ENABLE_NETWORK=0 )?pnpm install --frozen-lockfile (?:--offline|--fetch-retries=\d+)(?: --cache-dir "\$PNPM_CACHE_DIR")?$/u.test(
    command,
  );
}

function storePathContext(leg, producer, root) {
  const { context, entries, label, storeSettings } = leg;
  const values = actionContext(producer, context);
  const command = producer.step.run ?? "";
  const changesStore =
    /(?:^|\s)(?:--(?:config\.)?(?:store-?dir|dir|workspace-dir|global-dir|userconfig|globalconfig|prefix)|-C)(?:=|\s|$)|\bpnpm\s+config\s+set\b/imu;
  const assignments = [...command.matchAll(/\b([\w-]+)=/gu)].map(
    (match) => match[1],
  );
  const installs = command.split("\n").filter((line) => pnpmInstall.test(line));
  assert(
    installs.every(supportedStoreInstall) &&
      !changesStore.test(command) &&
      !assignments.some(storePathSetting),
    `${label} must use the bootstrap store path in ${stepLabel(producer)}`,
  );
  const overrides = Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => {
      const name = key.slice("env.".length);
      return key.startsWith("env.") && storePathSetting(name)
        ? [[name.toUpperCase(), value]]
        : [];
    }),
  );
  for (const [key, value] of Object.entries(stepEnvironment(producer))) {
    if (storePathSetting(key)) overrides[key.toUpperCase()] = value;
  }
  const dynamic = entries
    .slice(0, entries.indexOf(producer))
    .filter((entry) => reachable(entry, context))
    .flatMap(({ step }) =>
      (step.run ?? "")
        .split("\n")
        .filter(
          (line) =>
            line.includes("GITHUB_ENV") &&
            (line.match(/[A-Z_][A-Z0-9_-]*/giu) ?? []).some(storePathSetting),
        ),
    );
  // Relative overrides are interpreted in the directory that runs pnpm. The default store is runner-wide.
  const settings = [...storeSettings, ...Object.entries(overrides)]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      const resolved = expressionValue(value, values) ?? value;
      return [
        key,
        resolved,
        typeof resolved === "string" && posix.isAbsolute(resolved) ? "" : root,
      ];
    });
  assert(
    !dynamic.length,
    `${label} has a dynamic pnpm cache path setting before ${stepLabel(producer)}`,
  );
  return settings;
}

function workingRoot({ context, job, workflow, label }, entry) {
  const directory =
    entry.step["working-directory"] ??
    (entry.call
      ? undefined
      : (job.defaults?.run?.["working-directory"] ??
        workflow.defaults?.run?.["working-directory"]));
  const root = expressionValue(directory ?? ".", actionContext(entry, context));
  assert(
    typeof root === "string" &&
      !posix.isAbsolute(root) &&
      !/^\.\.(?:\/|$)/u.test(posix.normalize(root)),
    `${label} must resolve the cache path inside the workspace`,
  );
  return posix.normalize(root).replace(/\/$/u, "");
}

function verifyStoreOutput(step, outputVariable) {
  const directory = mkdtempSync(join(tmpdir(), "pnpm-cache-path-"));
  try {
    const actionDir = join(directory, ".github", "actions", "ci-pnpm");
    mkdirSync(actionDir, { recursive: true });
    writeFileSync(
      join(actionDir, "bootstrap.sh"),
      'printf "%s\\n" "$FIXTURE_STORE_PATH"\n',
    );
    const output = join(directory, "output").replaceAll("\\", "/");
    const path = "/fixture/cache/store with spaces";
    const emit = (hash) => {
      writeFileSync(output, "");
      const result = runWorkflowScript(
        step.run,
        {
          GITHUB_ENV: output,
          GITHUB_OUTPUT: output,
          FIXTURE_STORE_PATH: path,
          MODULES_HASH: hash,
          RUNNER_PLATFORM: "Linux-X64",
        },
        directory,
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const lines = readFileSync(output, "utf8").trimEnd().split(/\r?\n/u);
      assert.deepEqual(
        lines.filter((line) => line.startsWith(outputVariable + "=")),
        [`${outputVariable}=${path}`],
        "The pnpm cache path must be the absolute path returned by bootstrap",
      );
      return Object.fromEntries(lines.map((line) => line.split("=")));
    };
    const first = emit("lockfile-a");
    if (outputVariable !== "store") return [first];
    assert.match(step.env.MODULES_HASH, /hashFiles\([^)]*'pnpm-lock\.yaml'/u);
    return [first, emit("lockfile-b")];
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// The root checkout and comparison checkout use the same bootstrap and versioned pnpm configuration.
function storeBootstrap(leg, entry, verifiedProducers) {
  const { context, entries, label } = leg;
  const path = expression(entry.step.with.path);
  const output = /^steps\.([\w-]+)\.outputs\.store$/u.exec(path);
  const variable = /^env\.(\w+)$/u.exec(path)?.[1];
  if (variable && Object.hasOwn(stepEnvironment(entry), variable))
    return undefined;
  const preceding = entries.slice(0, entries.indexOf(entry));
  const bootstrap =
    /\bstore=\$\(bash \.github\/actions\/ci-pnpm\/bootstrap\.sh\)/u;
  const producer = output
    ? outputBinding(preceding, entry.call, output[1], "store").producer
    : variable &&
      preceding.find(
        (item) =>
          item.call === entry.call &&
          bootstrap.test(item.step.run ?? "") &&
          item.step.run.includes(
            `printf '${variable}=%s\\n' "$store" >> "$GITHUB_ENV"`,
          ),
      );
  if (!bootstrap.test(producer?.step.run ?? "")) return undefined;
  if (output && !/printf ['"]store=%s\\n/u.test(producer.step.run))
    return undefined;
  if (variable) {
    // GITHUB_ENV updates take effect at the next step. Only accept intervening
    // writes that name a different variable explicitly.
    for (const item of preceding.slice(preceding.indexOf(producer) + 1)) {
      const run = item.step.run ?? "";
      if (!run.includes("GITHUB_ENV") || !reachable(item, context)) continue;
      for (const line of run
        .split("\n")
        .filter((line) => line.includes("GITHUB_ENV"))) {
        const name =
          /^\s*echo\s+["']?([A-Za-z_]\w*)=[\w./-]+["']?\s*>>\s*"?\$GITHUB_ENV"?\s*$/u.exec(
            line,
          )?.[1];
        assert(
          name && name.toUpperCase() !== variable.toUpperCase(),
          `${label} cannot prove ${variable} still holds the bootstrap store path at restore`,
        );
      }
    }
  }
  const root = workingRoot(leg, producer);
  const checkout = preceding.findLast(
    (item) => checkoutAt(item, context, root) && reachable(item, context),
  );
  assert(
    checkout &&
      preceding.indexOf(checkout) < preceding.indexOf(producer) &&
      cacheCheckout(checkout, context, root),
    `${label} needs a checkout of the current tree at ${root} before resolving its pnpm cache path`,
  );
  const settings = storePathContext(leg, producer, root);
  if (!verifiedProducers.has(producer.step)) {
    verifiedProducers.set(
      producer.step,
      verifyStoreOutput(producer.step, output ? "store" : variable),
    );
  }
  return { producer, root: root === "." ? "" : root, checkout, settings };
}

function serviceDependencies(leg, producer, verifiedProducers) {
  const { entries, context, label } = leg;
  const message = `${label} must bind the service dependency key from the install output`;
  const input = /^inputs\.([\w-]+)$/u.exec(
    expression(producer.step.env.DEPENDENCY_KEY),
  );
  assert(input, message);
  const binding = expression(producer.call.step.with?.[input[1]]);
  const reference = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/u.exec(binding);
  assert(reference, message);
  const { producer: install, output } = outputBinding(
    entries,
    producer.call.call,
    reference[1],
    reference[2],
  );
  assert(
    install &&
      actionContext(install, context)["inputs.task"] === "install" &&
      entries.indexOf(install) < entries.indexOf(producer) &&
      runsWith(install, producer, context),
    message,
  );
  if (!verifiedProducers.has(install.step))
    verifiedProducers.set(
      install.step,
      verifyStoreOutput(install.step, "store"),
    );
  const keys = verifiedProducers
    .get(install.step)
    .map((outputs) => outputs[output]);
  assert(
    keys.length === 2 && keys.every(Boolean) && keys[0] !== keys[1],
    message,
  );
  assert.match(
    producer.step.env.BUILD_CONFIG,
    /hashFiles\([^)]*'tsconfig\.json'/u,
  );
  return keys;
}

function verifyServiceFallback(producer, [initial, changed]) {
  const directory = mkdtempSync(join(tmpdir(), "service-cache-keys-"));
  try {
    const file = "fixture.ts";
    const output = join(directory, "outputs");
    const git = (args) =>
      execFileSync("git", args, { cwd: directory, windowsHide: true });
    git(["init", "--quiet", "--template="]);
    const emit = (
      name,
      source,
      {
        dependency = initial,
        config = "build-config",
        event = "pull_request",
      } = {},
    ) => {
      writeFileSync(join(directory, name), source);
      git(["add", "--", name]);
      writeFileSync(output, "");
      const result = runWorkflowScript(
        producer.step.run,
        {
          GITHUB_OUTPUT: output.replaceAll("\\", "/"),
          DEPENDENCY_KEY: dependency,
          BUILD_CONFIG: config,
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: event === "push" ? mainRef : "refs/pull/1/merge",
        },
        directory,
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return Object.fromEntries(
        readFileSync(output, "utf8")
          .trimEnd()
          .split(/\r?\n/u)
          .map((line) => line.split("=")),
      );
    };
    const main = emit(file, "export const value = 1;\n", { event: "push" });
    const pr = emit(file, "export const value = 2;\n");
    assert(
      [main, pr].every(
        ({ key, prefix }) =>
          prefix && key?.startsWith(prefix) && key.length > prefix.length,
      ),
      "The service fallback prefix must be emitted as a proper prefix of both cache keys",
    );
    assert.equal(
      pr.prefix,
      main.prefix,
      "The service fallback prefix stays compatible after a content-only change",
    );
    assert.notEqual(
      pr.key,
      main.key,
      "The service exact key changes with source content",
    );
    const layout = emit("another.ts", "export const added = true;\n");
    assert.notEqual(
      layout.prefix,
      pr.prefix,
      "The service fallback prefix changes with the source layout",
    );
    const dependencies = emit("another.ts", "export const added = true;\n", {
      dependency: changed,
    });
    assert.notEqual(
      dependencies.prefix,
      layout.prefix,
      "The service fallback prefix changes with dependencies",
    );
    const configuration = emit("another.ts", "export const added = true;\n", {
      dependency: changed,
      config: "other-config",
    });
    assert.notEqual(
      configuration.prefix,
      dependencies.prefix,
      "The service fallback prefix changes with build configuration",
    );
    return { main, pr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function cacheSignature(leg, entry, verifiedProducers) {
  const { context, entries, label } = leg;
  const store = storeBootstrap(leg, entry, verifiedProducers);
  const dependencies = [];
  // Keep the structural key check as well as comparing what distinct revisions can restore.
  const main =
    context["github.event_name"] === "push" &&
    context["github.ref"] === mainRef;
  const rendered = new Map([
    ["${{ github.sha }}", (main ? "a" : "b").repeat(40)],
  ]);
  const render = (template) => {
    for (const [token, value] of rendered)
      template = template.replaceAll(token, value);
    return template;
  };
  const resolve = (text, consumer) =>
    String(text ?? "").replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/gu, (_, source) => {
      const env = Object.fromEntries(
        Object.entries(stepEnvironment(consumer)).map(([key, value]) => [
          `env.${key}`,
          value,
        ]),
      );
      const values = { ...actionContext(consumer, context), ...env };
      const fallback =
        /^(.+?)\s*&&\s*(steps\.[\w-]+\.outputs\.[\w-]+)\s*\|\|\s*''$/u.exec(
          source,
        );
      if (fallback && conditionResult(fallback[1], values) === false) return "";
      const direct =
        fallback && conditionResult(fallback[1], values) === true
          ? fallback[2]
          : source;
      const known = expressionAtom(direct, values);
      if (known !== undefined) return String(known);
      const resolved = direct
        .replace(/\b(?:inputs|env|matrix)\.[\w-]+\b/gu, (key) => {
          if (Object.hasOwn(values, key)) return JSON.stringify(values[key]);
          if (key.startsWith("env."))
            assert.fail(
              `${label} cannot resolve ${key} in its cache key or path`,
            );
          const input = key.slice("inputs.".length);
          const fromCaller = consumer.call?.step.with?.[input];
          return key.startsWith("inputs.") && fromCaller !== undefined
            ? resolve(fromCaller, consumer.call)
            : key;
        })
        .replace(/\bsteps\.([\w-]+)\.outputs\.([\w-]+)/gu, (_, id, name) => {
          const { producer, output } = outputBinding(
            entries,
            consumer.call,
            id,
            name,
          );
          assert(
            producer && entries.indexOf(producer) < entries.indexOf(consumer),
            `${label} needs ${id} before ${stepLabel(consumer)}`,
          );
          dependencies.push({ producer, consumer });
          if (output === "cache-primary-key" && cacheRestore(producer.step))
            return resolve(producer.step.with.key, producer);
          const environment = Object.entries(producer.step.env ?? {}).map(
            ([key, value]) => [key, resolve(value, producer)],
          );
          const run = producer.step.run ?? producer.step.uses;
          let node;
          if (/\bnode --version\b/u.test(run)) {
            const setup = entries
              .slice(0, entries.indexOf(producer))
              .findLast(
                (item) => nodeSetup(item.step) && reachable(item, context),
              );
            assert(setup, `${label} needs setup-node before ${id}`);
            node = resolve(setup.step.with["node-version"], setup);
            assert.match(
              node,
              /^\d+\.\d+\.\d+$/u,
              `${label} needs an explicit Node version before ${id}`,
            );
            dependencies.push({ producer: setup, consumer: producer });
          }
          const digest = createHash("sha256")
            .update(JSON.stringify({ run, environment, node }))
            .digest("hex");
          if (run?.includes("services-build-")) {
            const keys = serviceDependencies(leg, producer, verifiedProducers);
            if (!verifiedProducers.has(producer.step))
              verifiedProducers.set(
                producer.step,
                verifyServiceFallback(producer, keys),
              );
            const { pr, main } = verifiedProducers.get(producer.step);
            const emitted =
              context["github.event_name"] === "pull_request" ? pr : main;
            assert(
              ["key", "prefix"].includes(output),
              `${label} needs the emitted service key or prefix`,
            );
            rendered.set(`<${digest}:${output}>`, emitted[output]);
          }
          return `<${digest}:${output}>`;
        });
      return resolved === direct || /^hashFiles\(/u.test(direct)
        ? `\${{ ${resolved} }}`
        : resolved;
    });
  const { key, path, "restore-keys": restoreKeys } = entry.step.with;
  let template = resolve(key, entry);
  let unchangedKey;
  if (store) {
    dependencies.push({ producer: store.producer, consumer: entry });
    dependencies.push({ producer: store.checkout, consumer: store.producer });
    // hashFiles starts at github.workspace, independently of working-directory.
    const prefix = store.root ? store.root + "/" : "";
    const inputs = [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "package.json",
      "patches/**",
    ];
    const hashes = [...template.matchAll(/\$\{\{ hashFiles\(([^)]*)\) \}\}/gu)];
    const message = `${label} needs hashFiles inputs under the bootstrap checkout at ${prefix || "."}`;
    assert.equal(hashes.length, 1, message);
    const [[token, args]] = hashes;
    assert.deepEqual(
      args.split(",").map((arg) => arg.trim()),
      inputs.map((input) => `'${prefix}${input}'`),
      message,
    );
    const hash = token.replaceAll(`'${prefix}`, "'");
    template = template.replace(token, hash);
    const digest = (revision) =>
      createHash("sha256")
        .update(hash + revision)
        .digest("hex");
    rendered.set(hash, digest("main"));
    unchangedKey = render(template);
    if (context["github.event_name"] === "pull_request")
      rendered.set(hash, digest("changed"));
  }
  const prefixes = render(resolve(restoreKeys, entry))
    .trim()
    .split(/\n\s*/u)
    .filter(Boolean);
  return {
    template,
    key: render(template),
    unchangedKey,
    store,
    path: store
      ? `pnpm store path ${JSON.stringify(store.settings)}`
      : render(resolve(path, entry)).trim(),
    prefixes,
    dependencies,
    name:
      key.match(/^[\w-]+/u)?.[0] ??
      dependencies
        .map(
          ({ producer }) =>
            producer.step.run?.match(/\b[a-z][\w-]*-v\d+-/u)?.[0],
        )
        .find(Boolean) ??
      path,
    runner: resolve(leg.job["runs-on"], entry),
  };
}

// `text.includes(location)`, remembered by the script's content: every cache
// check searches the same tracked scripts for the same few locations.
const scriptSearches = new Map();
function scriptNames(text, location) {
  let found = scriptSearches.get(text);
  if (!found) scriptSearches.set(text, (found = new Map()));
  if (!found.has(location)) found.set(location, text.includes(location));
  return found.get(location);
}

function cacheUsers(entries, restore, signature, context, scripts) {
  // pnpm install and the service compiler access their caches implicitly.
  const usesPnpmStore = signature.path.startsWith("pnpm store path ");
  const locations = cachePathTokens(signature.path).map((location) =>
    location.replace(/^\$\{\{\s*runner\.temp\s*\}\}\//u, ""),
  );
  // Which scripts name each location does not depend on the entry, so it is
  // found once per call instead of once per entry.
  const naming = new Map(
    locations.map((location) => [
      location,
      Object.entries(scripts)
        .filter(([, text]) => scriptNames(text, location))
        .map(([file]) => file),
    ]),
  );
  return entries.filter((entry) => {
    const { step, call, localCall } = entry;
    if (localCall || cacheRestore(step) || cacheSave(step)) return false;
    const run = (step.run ?? "").replaceAll(
      /^\s*timeout [^\n]*? (?=bash )/gmu,
      "",
    );
    if (usesPnpmStore || signature.path.split("\n").includes("node_modules")) {
      return call === restore.call && pnpmInstall.test(run);
    }
    if (signature.name.startsWith("services-build-")) {
      const task = actionContext(entry, context)["inputs.task"];
      const saveBuild =
        actionContext(restore, context)["inputs.task"] === "save-build";
      return (
        (call === restore.call || saveBuild) &&
        task === "build" &&
        /\bpnpm run build:services\b/u.test(run)
      );
    }
    if (call !== restore.call && restore.call) return false;
    if (signature.name.startsWith("infra-tools-"))
      return /\bscripts\/validate-infra\.sh\b/u.test(run);
    const values = actionContext(entry, context);
    const payload = [
      run,
      ...Object.values(stepEnvironment(entry)),
      ...Object.values(step.with ?? {}),
    ]
      .map((value) =>
        String(value ?? "").replace(
          /\$\{\{\s*((?:inputs|matrix)\.[\w.-]+)\s*\}\}/gu,
          (match, token) => values[token] ?? match,
        ),
      )
      .join("\n");
    const accessed = (location) =>
      payload.includes(location) ||
      naming.get(location).some((file) => runsFile(run, file));
    return locations.some(accessed);
  });
}

function installRoot(leg, entry) {
  const root = workingRoot(leg, entry);
  const beforeInstall = entry.step.run.split(pnpmInstall)[0];
  const changes = [
    ...beforeInstall.matchAll(/(?:^|[;&(])\s*cd\s+([^\s;&]+)/gmu),
  ];
  if (!changes.length) return root;
  assert(
    changes.length === 1 && /^[\w.-]+(?:\/[\w.-]+)*$/u.test(changes[0][1]),
    `${leg.label} cannot resolve the pnpm store path after a directory change`,
  );
  return posix.join(root, changes[0][1]);
}

function verifyCacheAccess(leg, signature, entry, scripts) {
  const { context, entries, label } = leg;
  const run = entry.step.run ?? "";
  if (signature.store) {
    const root = installRoot(leg, entry);
    const directory = workingRoot(leg, entry);
    const checkout = entries
      .slice(0, entries.indexOf(entry))
      .findLast((item) => checkoutAt(item, context, directory));
    assert(
      checkout &&
        runsWith(checkout, entry, context) &&
        (!entry.call || root === (signature.store.root || ".")),
      `${label} needs a checkout for its pnpm store path at ${root}`,
    );
    assert.deepEqual(
      storePathContext(leg, entry, root),
      signature.store.settings,
      `${label} must use the restored pnpm store path in ${stepLabel(entry)}`,
    );
  }
  if (signature.name.startsWith("infra-tools-")) {
    const message = `${label} must use the restored infrastructure tool path in ${stepLabel(entry)}`;
    const script = scripts["scripts/validate-infra.sh"];
    const fallback = script.match(
      /CACHE_DIR="\$\{WASALX_INFRA_TOOL_CACHE:-\$\{workspace_root\}\/([^}]+)\}"/u,
    )?.[1];
    const override =
      stepEnvironment(entry).WASALX_INFRA_TOOL_CACHE ??
      context["env.WASALX_INFRA_TOOL_CACHE"];
    const dynamic = entries
      .slice(0, entries.indexOf(entry))
      .some(
        (item) =>
          reachable(item, context) &&
          /WASALX_INFRA_TOOL_CACHE.*GITHUB_ENV/u.test(item.step.run ?? ""),
      );
    assert(
      fallback &&
        !dynamic &&
        !/WASALX_INFRA_TOOL_CACHE=/u.test(run) &&
        workingRoot(leg, entry) === ".",
      message,
    );
    const relative = (value) =>
      posix.normalize(
        value.replace(/^\$\{\{\s*github\.workspace\s*\}\}\//u, ""),
      );
    const path = expressionValue(
      override ? relative(override) : "",
      actionContext(entry, context),
    );
    assert.equal(typeof path, "string", message);
    assert.equal(relative(path || fallback), relative(signature.path), message);
  }
}

// These actions have explicit modes that build new outputs or check an existing key without consuming a cache.
function expectsCacheReaders(restore, context) {
  const values = actionContext(restore, context);
  if (restore.call?.step.uses === "./.github/actions/ci-pnpm") {
    if (values["inputs.task"] === "install")
      return (
        restore.step.id === "modules" ||
        (restore.step.id === "store" &&
          values["steps.modules.outputs.cache-hit"] !== "true")
      );
    return (
      restore.step.id === "services" &&
      values["inputs.task"] === "build" &&
      values["inputs.force-build"] !== "true" &&
      ["pull_request", "merge_group"].includes(context["github.event_name"])
    );
  }
  return (
    restore.call?.step.uses !== "./.github/actions/zammad-compat-image" ||
    values["inputs.seed"] !== "true"
  );
}

function verifyCacheDependencies(signature, context, label) {
  for (const { producer, consumer } of signature.dependencies) {
    assert(
      runsWith(producer, consumer, context),
      `${label} needs ${stepLabel(producer)} whenever ${stepLabel(consumer)} uses its cache input`,
    );
  }
}

const workspaceInstall = (entry, context) =>
  entry.call?.step.uses === "./.github/actions/ci-pnpm" &&
  actionContext(entry, context)["inputs.task"] === "install" &&
  pnpmInstall.test(entry.step.run ?? "");

const addonStep = ({ step }) =>
  /\.zammad-addon|zammad:(?:fetch|package)|zammad-(?:sidebar-component-harness|image-browser-compat)\.test|scripts\/(?:test-unit\.mjs|hosted-ci\.mjs unit|compare-typescript\.mjs)|pnpm exec tsc/u.test(
    [step.run, step["working-directory"]].join("\n"),
  ) || step.uses === "./.github/actions/zammad-compat-image";

// A nonempty output can prove that a conditional producer ran. For example,
// the comparison publishes "different" before the TypeScript 7 unit step.
function suppliedFor(producer, consumer, context) {
  if (runsWith(producer, consumer, context)) return true;
  if (!producer.step.id || producer.call !== consumer.call) return false;
  const skipped = { ...actionContext(consumer, context) };
  for (const [key, id] of outputReferences(consumer.step.if)) {
    if (id === producer.step.id) skipped[key] = "";
  }
  return conditionResult(consumer.step.if, skipped) === false;
}

function verifyAddonOutputs(leg, scripts) {
  const { entries, context, label } = leg;
  const outputs = new Map();
  const sidebar = ".zammad-addon/tests/zammad-sidebar-component/node_modules";
  const produce = (path, entry) => {
    if (!outputs.has(path)) outputs.set(path, []);
    outputs.get(path).push(entry);
  };
  const requireOutput = (path, entry, name) => {
    assert(
      outputs
        .get(path)
        ?.some((producer) => suppliedFor(producer, entry, context)),
      `${label} needs ${name} at ${path} after the last clean before ${stepLabel(entry) ?? entry.step.run}`,
    );
  };
  const clean = (matches) => {
    for (const path of outputs.keys()) if (matches(path)) outputs.delete(path);
  };
  const checkDirectory = (directory, entry) => {
    const addon = /^(.*?\.zammad-addon)(?:\/|$)/u.exec(directory);
    if (addon) requireOutput(addon[1], entry, "the pinned add-on");
  };
  for (const entry of entries) {
    if (!reachable(entry, context)) continue;
    if (checkoutStep(entry))
      clean((path) => cleansCache(entry, { path }, context));
    const run = entry.step.run;
    if (
      !run ||
      !(
        addonStep(entry) ||
        pnpmInstall.test(run) ||
        /\b(?:clean|rm)\b|docker', \['buildx'/u.test(run)
      )
    )
      continue;
    const root = workingRoot(leg, entry);
    if (workspaceInstall(entry, context)) {
      produce(posix.join(root, "node_modules"), entry);
      continue;
    }
    let directory = root;
    checkDirectory(directory, entry);
    const file = (name) => posix.join(directory, name);
    const remove = (target) => {
      const path =
        /^[\w./-]+$/u.test(target) && !posix.isAbsolute(target)
          ? file(target)
          : ".";
      clean((output) => pathsOverlap(path, output));
    };
    for (const line of commands(run)) {
      if (line === ")") directory = root;
      if (/^cd\s/u.test(line)) {
        const [target] = words(line.slice(3));
        assert(
          target && /^[\w./-]+$/u.test(target),
          `${label} needs a literal checkout directory`,
        );
        directory = posix.join(directory, target);
        checkDirectory(directory, entry);
      }
      const cleanup = /\bgit\s+(?:-C\s+(\S+)\s+)?clean\b/u.exec(line);
      if (cleanup) remove(words(cleanup[1] ?? ".")[0]);
      if (/^rm\s/u.test(line)) {
        for (const target of words(line).slice(1))
          if (!target.startsWith("-")) remove(target);
      }
      if (
        pnpmInstall.test(line) &&
        (supportedStoreInstall(line) ||
          /^(?:COREPACK_ENABLE_NETWORK=0 )?pnpm install --frozen-lockfile$/u.test(
            line,
          ))
      ) {
        checkDirectory(directory, entry);
        produce(file("node_modules"), entry);
      }
      const task = /^pnpm run zammad:(fetch|package)$/u.exec(line)?.[1];
      if (task) {
        requireOutput(file("node_modules"), entry, "workspace dependencies");
        assert.equal(
          scripts["zammad:fetch"],
          "node scripts/fetch-zammad-addon.mjs",
        );
        if (task === "package") {
          assert.equal(
            scripts["zammad:package"],
            "pnpm run zammad:fetch && node scripts/build-zammad-package.mjs",
          );
          produce(file("build/zammad"), entry);
        }
        produce(file(".zammad-addon"), entry);
        produce(file("zammad-package"), entry);
        for (const source of unitAddonSources) produce(file(source), entry);
      }
      if (line.includes("zammad-sidebar-component-harness.test.mjs")) {
        requireOutput(file(".zammad-addon"), entry, "the pinned add-on");
        requireOutput(file(sidebar), entry, "sidebar dependencies");
      }
      const unit = /scripts\/(?:test-unit\.mjs|hosted-ci\.mjs unit)\b/u.test(
        line,
      );
      const image =
        entry.call?.step.uses === "./.github/actions/zammad-compat-image" &&
        line.includes("'docker', ['buildx'");
      if (
        unit ||
        image ||
        /zammad-image-browser-compat\.test\.mjs|scripts\/compare-typescript\.mjs|pnpm exec tsc/u.test(
          line,
        )
      ) {
        requireOutput(file("node_modules"), entry, "workspace dependencies");
        requireOutput(file("zammad-package"), entry, "the pinned add-on");
      }
      if (unit) {
        for (const source of unitAddonSources)
          requireOutput(file(source), entry, "the pinned add-on");
        requireOutput(file("build/zammad"), entry, "the built package");
        if (line.includes("scripts/test-unit.mjs")) {
          requireOutput(
            file(".zammad-addon/node_modules"),
            entry,
            "installed add-on dependencies",
          );
        }
      }
    }
  }
}

function verifyWorkspaceOutputs(leg, scripts) {
  const { entries, context, label } = leg;
  if (entries.some(addonStep)) verifyAddonOutputs(leg, scripts);
  const modules = entries.find(
    (entry) => entry.step.id === "modules" && cacheRestore(entry.step),
  );
  if (!modules) return;
  let installs = [];
  let started = false;
  for (const entry of entries) {
    if (!reachable(entry, context)) continue;
    if (cleansCache(entry, modules.step.with, context)) installs = [];
    if (workspaceInstall(entry, context)) {
      started = true;
      installs.push(entry);
      continue;
    }
    const run = entry.step.run ?? "";
    const image =
      entry.call?.step.uses === "./.github/actions/zammad-compat-image";
    const usesModules =
      /\bpnpm\s+(?:run|exec)\b/u.test(run) ||
      image ||
      (started && /\b(?:node|npm|npx)\s+(?!--version)/u.test(run));
    if (usesModules) {
      assert(
        installs.some((install) => runsWith(install, entry, context)),
        `${label} needs workspace dependencies after the last clean before ${stepLabel(entry)}`,
      );
    }
  }
}

function verifySeedPrerequisites(
  leg,
  signature,
  restore,
  save,
  population,
  context,
) {
  const { entries, label } = leg;
  const cacheLabel = `${label} ${signature.name}`;
  if (signature.name.startsWith("infra-tools-")) {
    const index = entries.indexOf(restore);
    assert(
      population.length === 1 &&
        entries[index + 1] === population[0] &&
        entries[index + 2] === save,
      `${cacheLabel} requires consecutive restore, preparation and save steps`,
    );
  }
  for (const entry of population) {
    const end = save === restore ? entries.length : entries.indexOf(save);
    assert(
      !entries
        .slice(entries.indexOf(entry) + 1, end)
        .some(
          (item) =>
            (checkoutStep(item) && reachable(item, context)) ||
            cleansCache(item, signature, context),
        ),
      `${cacheLabel} cannot clean or check out again between population and save`,
    );
  }
  const requireBefore = (consumer, matches, name) => {
    const prerequisite = entries
      .slice(0, entries.indexOf(consumer))
      .findLast(matches);
    assert(
      prerequisite && runsWith(prerequisite, consumer, context),
      `${cacheLabel} needs ${name} before and whenever ${stepLabel(consumer)} runs on main pushes`,
    );
    return prerequisite;
  };
  const requireCheckout = (consumer) => {
    const checkout = requireBefore(
      consumer,
      (item) => checkoutAt(item, context, "."),
      "checkout of the current tree",
    );
    assert(
      cacheCheckout(checkout, context, "."),
      `${cacheLabel} must check out the current tree before ${stepLabel(consumer)}`,
    );
  };
  const required = new Set([
    restore,
    save,
    ...population,
    ...signature.dependencies.map(({ producer }) => producer),
  ]);
  for (const entry of required) {
    if (checkoutStep(entry)) continue;
    requireCheckout(entry);
    const run = entry.step.run ?? "";
    if (/\b(?:node|pnpm)\s/u.test(run))
      requireBefore(entry, (item) => nodeSetup(item.step), "setup-node");
    const action = entry.call?.step.uses;
    const usesWorkspace =
      /\bpnpm run\b/u.test(run) ||
      action === "./.github/actions/zammad-compat-image" ||
      (action === "./.github/actions/ci-chromium" && /\bnode\s/u.test(run));
    if (usesWorkspace) {
      const install = requireBefore(
        entry,
        (item) => workspaceInstall(item, context),
        "workspace dependency installation",
      );
      requireCheckout(install);
    }
    if (
      action === "./.github/actions/zammad-compat-image" &&
      run.includes("'docker', ['buildx'")
    ) {
      const fetch = requireBefore(
        entry,
        (item) => /\bpnpm run zammad:fetch\b/u.test(item.step.run ?? ""),
        "pinned add-on fetch",
      );
      requireBefore(fetch, (item) => nodeSetup(item.step), "setup-node");
      const builder = requireBefore(
        entry,
        (item) =>
          item.call === entry.call &&
          item.step.uses?.startsWith("docker/setup-buildx-action@"),
        "BuildKit setup",
      );
      const installer = requireBefore(
        builder,
        (item) =>
          item.call === entry.call &&
          item.step.uses === "./.github/actions/ci-buildx",
        "Buildx installation",
      );
      const prepare = entries.find(
        (item) =>
          item.call === installer &&
          item.step.run?.includes("scripts/release/prepare-buildx-cache.sh"),
      );
      assert(
        prepare && runsWith(prepare, installer, context),
        `${cacheLabel} needs Buildx archive preparation before BuildKit setup`,
      );
    }
  }
}

function selectionContext(workflow, event) {
  const values = {
    ...eventContext(event),
    "github.ref": mainRef,
    "github.repository": mainRepository,
  };
  const selection = workflow.jobs["seed-selection"];
  const select = selection.steps.find((step) => step.id === "select");
  assert.equal(
    conditionResult(selection.if, values),
    true,
    `seed-selection must run on ${event}`,
  );
  assert(
    select && conditionResult(select.if, values) === true,
    `seed-selection must run select on ${event}`,
  );
  const leg = {
    workflow,
    job: selection,
    context: values,
    label: "seed-selection",
  };
  assert.equal(
    workingRoot(leg, { step: select }),
    ".",
    "seed-selection must run select from the checkout root",
  );
  const checkout = { step: selection.steps[0] };
  assert(
    cacheCheckout(checkout, values, ".") &&
      runsWith(checkout, { step: select }, values) &&
      selection.steps.indexOf(select) > 0,
    `seed-selection needs the current tree before select on ${event}`,
  );
  return values;
}

function assertWorkflowCacheContracts(workflows, actions, scripts, configs) {
  const seed = workflows["cache-seed.yml"];
  for (const event of Object.keys(seed.on)) selectionContext(seed, event);
  const legs = cacheLegs(workflows, actions, checkedInStoreSettings(configs));
  const packageScripts = JSON.parse(configs["package.json"]).scripts;
  const writers = [];
  const verifiedProducers = new Map();
  for (const leg of legs) {
    const { entries, label } = leg;
    if (
      leg.context["github.event_name"] !== "push" ||
      leg.context["github.ref"] !== mainRef
    )
      continue;
    const { context } = leg;
    for (const restore of entries.filter(({ step }) => cacheRestore(step))) {
      const values = actionContext(restore, context);
      const pnpm = restore.call?.step.uses === "./.github/actions/ci-pnpm";
      const saves = entries.filter(
        (entry) =>
          cacheSave(entry.step) &&
          entry.call === restore.call &&
          (entry === restore ||
            entry.step.with.key === restore.step.with.key ||
            expression(entry.step.with.key) ===
              `steps.${restore.step.id}.outputs.cache-primary-key`),
      );
      const seedWriter = pnpm
        ? (values["inputs.task"] === "install" &&
            values["inputs.seed-dependencies"] === "true" &&
            ["modules", "store"].includes(restore.step.id)) ||
          (values["inputs.task"] === "save-build" &&
            restore.step.id === "existing-build")
        : restore.call
          ? values["inputs.seed"] === "true"
          : leg.workflow === seed;
      if (
        values[hitKey(restore)] === "true" ||
        (pnpm &&
          restore.step.id === "store" &&
          values["steps.modules.outputs.cache-hit"] === "true")
      ) {
        assert(
          !saves.some(
            (entry) => entry !== restore && reachable(entry, context),
          ),
          `${label} saves only on a miss`,
        );
        continue;
      }
      if (
        !seedWriter &&
        !(
          reachable(restore, context) &&
          saves.some((entry) => reachable(entry, context))
        )
      )
        continue;
      const signature = cacheSignature(leg, restore, verifiedProducers);
      const cacheLabel = `${label} ${signature.name}`;
      const save = saves.find((entry) => runsWith(entry, restore, context));
      assert(save, `${cacheLabel} needs a main writer on a cache miss`);
      const lookup = lookupOnly(restore, context);
      assert.notEqual(
        lookup,
        undefined,
        `${cacheLabel} cannot resolve lookup-only on a main-push miss`,
      );
      assert(
        runsWith(restore, save, context) &&
          (save === restore ||
            entries.indexOf(restore) < entries.indexOf(save)),
        `${cacheLabel} needs a restore before saving on main pushes`,
      );
      if (save !== restore) {
        const hit = cacheOutcome(context, restore, "true");
        assert(!reachable(save, hit), `${cacheLabel} saves only on a miss`);
      }
      const saved = cacheSignature(leg, save, verifiedProducers);
      assert.deepEqual(
        [saved.path, saved.key, saved.template],
        [signature.path, signature.key, signature.template],
        `${cacheLabel} saves its restored path and key`,
      );
      verifyCacheDependencies(signature, context, cacheLabel);
      verifyCacheDependencies(saved, context, cacheLabel);
      const population = cacheUsers(
        entries,
        restore,
        signature,
        context,
        scripts,
      ).filter(
        (entry) =>
          entries.indexOf(entry) <
            (save === restore ? entries.length : entries.indexOf(save)) &&
          (lookup || entries.indexOf(entry) > entries.indexOf(restore)),
      );
      assert(
        population.length,
        `${cacheLabel} needs cache population before saving`,
      );
      for (const entry of population) {
        assert(
          runsWith(entry, save, context),
          `${cacheLabel} needs ${stepLabel(entry)} for cache population on main pushes`,
        );
        verifyCacheAccess(leg, signature, entry, scripts);
      }
      verifySeedPrerequisites(
        leg,
        signature,
        restore,
        save,
        population,
        context,
      );
      writers.push(saved);
    }
  }

  // Report broken PR consumers before maintenance runs that read the same cache.
  const prReader = (leg) => leg.context["github.event_name"] === "pull_request";
  for (const leg of legs.toSorted(
    (a, b) => Number(prReader(b)) - Number(prReader(a)),
  )) {
    const { entries, label, context } = leg;
    const downloads = [];
    const expected = [];
    for (const restore of entries.filter(({ step }) => cacheRestore(step))) {
      const download =
        lookupOnly(restore, context) === false && reachable(restore, context);
      const reads = expectsCacheReaders(restore, context);
      if (!download && !reads) continue;
      const signature = cacheSignature(leg, restore, verifiedProducers);
      if (download) downloads.push({ restore, signature });
      if (!reads) continue;
      const readers = cacheUsers(
        entries,
        restore,
        signature,
        context,
        scripts,
      ).filter((reader) => reachable(reader, context));
      if (signature.store && download) {
        assert(
          readers.some(
            (reader) =>
              installRoot(leg, reader) === (signature.store.root || "."),
          ),
          `${label} needs an install using its bootstrap store path in the checked-out tree`,
        );
      }
      for (const reader of readers)
        expected.push({ reader, signature, scope: restore.call });
    }
    for (const { signature } of downloads) {
      verifyCacheDependencies(signature, context, `${label} ${signature.name}`);
      assert(
        writers.some(
          (writer) =>
            writer.path === signature.path &&
            writer.runner === signature.runner &&
            (!signature.store || writer.key === signature.unchangedKey) &&
            writer.template === signature.template &&
            (writer.key === signature.key || signature.prefixes.length > 0) &&
            signature.prefixes.every(
              (prefix) =>
                writer.key.startsWith(prefix) &&
                signature.key.startsWith(prefix) &&
                writer.key.length > prefix.length &&
                signature.key.length > prefix.length,
            ),
        ),
        `${label} ${signature.name} needs a compatible main writer for its key inputs, runtime and cache path`,
      );
    }
    for (const { reader, signature, scope } of expected) {
      verifyCacheAccess(leg, signature, reader, scripts);
      const before = entries.slice(0, entries.indexOf(reader));
      const lastClean = before.findLastIndex((entry) =>
        cleansCache(entry, signature, context),
      );
      assert(
        downloads.some(
          ({ restore, signature: downloaded }) =>
            downloaded.key === signature.key &&
            downloaded.path === signature.path &&
            restore.call === scope &&
            before.indexOf(restore) > lastClean &&
            runsWith(restore, reader, context),
        ),
        `${label} needs ${stepLabel(reader)} to have a preceding downloading restore for ${signature.name}`,
      );
    }
    verifyWorkspaceOutputs(leg, packageScripts);
  }
}

async function readCacheContractInputs() {
  const configs = new Set([".npmrc", "package.json", "pnpm-workspace.yaml"]);
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--", "*.sh", ...configs],
    {
      cwd: repository,
      encoding: "utf8",
    },
  )
    .split("\0")
    .filter(Boolean);
  const [workflows, actions, sources] = await Promise.all([
    readWorkflows(),
    readLocalActions(),
    Promise.all(files.map(read)),
  ]);
  const scriptFiles = {};
  const configFiles = {};
  for (const [index, file] of files.entries()) {
    (configs.has(file) ? configFiles : scriptFiles)[file] = sources[index];
  }
  return [workflows, actions, scriptFiles, configFiles];
}

function runsFile(text, file, option) {
  return commands(text).some((command) => {
    let w = words(command);
    if (w[0] === "sudo" || w[0] === "exec") w = w.slice(1);
    const [exe, ...args] = w;
    if (
      !["node", "python", "python3", "ruby", "bash"].includes(exe) ||
      (option && !args.includes(option))
    )
      return false;
    const paths = args.map((arg) => arg.replace(/^\.\//u, ""));
    if (exe === "python3" && paths[2] === ".github/ci-evidence/record.py")
      return paths.length === 4 && paths[3] === file;
    if (args.includes("unittest") && args.includes("discover")) {
      return (
        paths[args.indexOf("-s") + 1] === posix.dirname(file) &&
        paths[args.indexOf("-p") + 1] === posix.basename(file)
      );
    }
    return exe === "node" && args.includes("--test")
      ? paths.includes(file)
      : paths.find((arg) => !arg.startsWith("-")) === file;
  });
}

function referencesFile(source, file) {
  return source.includes(`"${file}"`) || source.includes(`'${file}'`);
}

function isEnglishApplicationSpec(file) {
  return /^tests\/e2e\/application(?:-[a-z0-9-]+)?\.spec\.ts$/u.test(file);
}

function isArabicApplicationSpec(file) {
  return /^tests\/e2e\/arabic(?:-[a-z0-9-]+)?\.spec\.ts$/u.test(file);
}

function hostedApplicationOwns(file, fixtureSpecs) {
  if (file.endsWith("-operator.spec.ts")) return false;
  return (
    (isArabicApplicationSpec(file) || fixtureSpecs.get("en").has(file)) &&
    (isEnglishApplicationSpec(file) || fixtureSpecs.get("ar").has(file))
  );
}

function runWorkflowScript(script, env, cwd) {
  const bash =
    process.platform === "win32"
      ? ["C:", "Program Files", "Git", "bin", "bash.exe"].join("/")
      : "bash";
  return spawnSync(
    bash,
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
    {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    },
  );
}

const positiveSafeInteger = (value) => Number.isSafeInteger(value) && value > 0;
const hasIndependentWindow = ({ window_start, window_end }) =>
  window_start !== undefined || window_end !== undefined;

function validateJobSamples(
  samples,
  id,
  { jobIdsRequired = true, jobsById = new Map() } = {},
) {
  const runs = new Set();
  for (const sample of samples) {
    assert(
      sample && typeof sample === "object",
      id + " requires job observations",
    );
    const { run, job, seconds } = sample;
    assert(
      positiveSafeInteger(seconds),
      id + " requires positive integer job durations",
    );
    assert(
      positiveSafeInteger(run) && !runs.has(run),
      id + " requires distinct positive run IDs",
    );
    if (jobIdsRequired || Object.hasOwn(sample, "job")) {
      assert(
        positiveSafeInteger(job) && !jobsById.has(job),
        id + " requires distinct positive job IDs",
      );
      jobsById.set(job, { run, job, seconds });
    }
    runs.add(run);
  }
  return runs;
}

function validateObservedRunRange(
  runs,
  { first_run: first, last_run: last },
  id,
) {
  if (first === undefined && last === undefined) return;
  const ids = [...runs];
  assert(
    ids.every((run) => run >= first && run <= last),
    id + " has a run outside the recorded range",
  );
  assert.equal(Math.min(...ids), first, id + " did not observe its first run");
  assert.equal(Math.max(...ids), last, id + " did not observe its last run");
}

function sampleRunKeys(samples, id) {
  return Object.keys(samples).map((key) => {
    const run = Number(key);
    assert(
      positiveSafeInteger(run) && String(run) === key,
      id + " requires positive run IDs",
    );
    return run;
  });
}

// Keep the workflow's actual bootstrap and the first execution in each suite.
// Reuse its base-bound source for subsequent pull request cases. Each
// execution gets fresh globals (including the Git caches), fixtures and
// captured output.
const reviewWorker = String.raw`
import contextlib, io, json, os, subprocess, sys
from pathlib import Path
from unittest.mock import patch

path = Path("critical-review.py")
source = path.read_text()
code = compile(source, str(path), "exec")

def evaluate(env):
    responses = json.loads(Path(env["REVIEW_FIXTURE"]).read_text())
    repo = env["GITHUB_REPOSITORY"]
    base = env["REVIEW_BASE"]
    assert source == responses[f"repos/{repo}/contents/.github/critical-review.py?ref={base}"] + "\n"

    def api(args, *, check, stdout, timeout):
        assert args[:2] == ["gh", "api"] and check and stdout == subprocess.PIPE and timeout == 20
        response = responses.get(args[-1])
        if response is None or response is False:
            raise subprocess.CalledProcessError(1, args)
        return subprocess.CompletedProcess(args, 0, json.dumps(response).encode())

    out, err = io.StringIO(), io.StringIO()
    status = 0
    with patch.dict(os.environ, env), patch.object(subprocess, "run", api), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            exec(code, {"__name__": "__main__", "__file__": str(path)})
        except SystemExit as exc:
            if isinstance(exc.code, str):
                print(exc.code, file=sys.stderr)
                status = 1
            else:
                status = exc.code or 0
    return {"status": status, "stdout": out.getvalue(), "stderr": err.getvalue()}

for line in sys.stdin:
    print(json.dumps(evaluate(json.loads(line))))
`;

// The step runner for createCriticalReviewHarness that runs the workflow step
// for the first execution, merge queue events and API retries, then reuses one
// worker for the remaining pull request executions.
function reusedReviewStep(t) {
  let bootstrapped = false;
  let worker;
  let replies;
  return async (step, env, cwd) => {
    if (
      !bootstrapped ||
      env.GITHUB_EVENT_NAME !== "pull_request" ||
      env.REVIEW_RETRY_ENDPOINT
    ) {
      const result = runWorkflowScript(step, env, cwd);
      bootstrapped = true;
      return result;
    }
    if (!worker) {
      worker = spawn("python3", ["-IBu", "-c", reviewWorker], {
        cwd,
        stdio: ["pipe", "pipe", "inherit"],
      });
      const closed = once(worker, "close");
      replies = createInterface({ input: worker.stdout })[
        Symbol.asyncIterator
      ]();
      t.after(async () => {
        worker.stdin.end();
        const [status] = await closed;
        assert.equal(status, 0);
      });
    }
    const timeout = setTimeout(() => worker.kill("SIGKILL"), 10_000);
    try {
      worker.stdin.write(JSON.stringify(env) + "\n");
      const reply = await replies.next();
      assert.ok(!reply.done, "critical review worker stopped before replying");
      return JSON.parse(reply.value);
    } finally {
      clearTimeout(timeout);
    }
  };
}

// Writes each response the fake gh can serve without jq: one file per
// endpoint, named as the fake gh names it, holding what `jq -r '.[$key]'`
// prints. A string is kept raw in a `.raw` file, which only a plain read
// serves; any other value is indented JSON, which a `--jq` filter can also
// read. A null or false response, which makes `jq -e` fail, and endpoints
// whose file names would collide stay with the full-fixture jq lookup.
async function renderResponses(directory, responses) {
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory);
  const names = new Map();
  for (const endpoint of Object.keys(responses)) {
    const name = endpoint.replaceAll(/[^A-Za-z0-9]/gu, "_");
    names.set(name, names.has(name) ? null : endpoint);
  }
  await Promise.all(
    [...names].map(([name, endpoint]) => {
      const value = endpoint === null ? null : responses[endpoint];
      if (value === null || value === false || value === undefined) return;
      if (typeof value === "string")
        return writeFile(join(directory, name + ".raw"), value + "\n");
      return writeFile(
        join(directory, name),
        JSON.stringify(value, null, 2) + "\n",
      );
    }),
  );
}

async function createCriticalReviewHarness(t, runStep = runWorkflowScript) {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const gate = jobs["ci-gate"];
  const step = gate.steps.find(
    (row) => row.name === "Require the critical-path review verdict",
  );
  // actions: read lets the base-bound plan verifier read this run's job legs.
  assert.deepEqual(gate.permissions, {
    actions: "read",
    contents: "read",
    "pull-requests": "read",
  });
  assert.equal(step.if, "github.event_name == 'pull_request'");
  assert.equal(step.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(
    step.env.REVIEW_BASE,
    "${{ github.event.pull_request.base.sha }}",
  );
  assert.equal(step["continue-on-error"], undefined);
  assert.equal(
    step.run.match(/timeout --kill-after=1s 20s gh api/gu)?.length,
    2,
  );

  const directory = await mkdtemp(join(tmpdir(), "wasalx-critical-review-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = join(directory, "responses.json");
  const eventPath = join(directory, "event.json");
  await writeFile(
    join(directory, "gh"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'test "$1" = api',
      "shift",
      'if [[ -n "$REVIEW_RETRY_ENDPOINT" && ( "${!#}" == "$REVIEW_RETRY_ENDPOINT" || "$1" == "$REVIEW_RETRY_ENDPOINT" ) ]]; then',
      '  printf "attempt\\n" >> "$REVIEW_FIXTURE.attempts"',
      '  if [[ "$REVIEW_RETRY_MODE" == always || $(wc -l < "$REVIEW_FIXTURE.attempts") == 1 ]]; then',
      '    printf "partial response\\n"',
      "    exit 124",
      "  fi",
      "fi",
      // A present response is pre-rendered as `jq -r` prints it, so a read
      // costs no JSON parse; any other read keeps the full-fixture jq lookup.
      'if [[ "$1" == graphql ]]; then',
      '  endpoint="graphql:${!#}"',
      'elif [[ "${2:-}" == --jq ]]; then',
      '  rendered="$REVIEW_FIXTURE.d/${1//[^A-Za-z0-9]/_}"',
      '  if [[ -f "$rendered" ]]; then jq -r "$3" "$rendered"; exit; fi',
      '  jq -e --arg key "$1" \'.[$key]\' "$REVIEW_FIXTURE" | jq -r "$3"',
      "  exit",
      "else",
      '  endpoint="${!#}"',
      "fi",
      'rendered="$REVIEW_FIXTURE.d/${endpoint//[^A-Za-z0-9]/_}"',
      'if [[ -f "$rendered" ]]; then exec cat "$rendered"; fi',
      'if [[ -f "$rendered.raw" ]]; then exec cat "$rendered.raw"; fi',
      'jq -er --arg key "$endpoint" \'.[$key]\' "$REVIEW_FIXTURE"',
    ].join("\n"),
    { mode: 0o755 },
  );

  await writeFile(
    join(directory, "sleep"),
    '#!/usr/bin/env bash\n[[ "$*" == 1 ]]\n',
    { mode: 0o755 },
  );

  const [
    base,
    head,
    reviewed,
    candidate,
    headTree,
    reviewedTree,
    blob,
    otherBlob,
    queuedCandidate,
  ] = Array.from("abcdef012", (char) => char.repeat(40));
  const repo = "example/fixture";
  const origin = "repos/" + repo;
  const policyPath = ".github/critical-paths.json";
  const installed = ["critical-paths.json", "critical-review.py"].map(
    (name) => ({ type: "file", name }),
  );
  const baseDirectory = origin + "/contents/.github?ref=" + base;
  const candidateDirectory = origin + "/contents/.github?ref=" + candidate;
  const policy = JSON.parse(await read(policyPath));
  const script = await read(".github/critical-review.py");
  const [reviewer] = policy.reviewerAccountIds;
  assert.equal(reviewer, 357558349);

  const filename = "services/control-api/src/webhook-ingress.controller.ts";
  const changed = { filename, status: "modified" };
  const docs = { filename: "README.md", status: "modified" };
  const verdict = (body, id = reviewer) => ({ id: 1, user: { id }, body });
  const go = verdict("VERDICT: GO " + head);
  const priorGo = verdict("VERDICT: GO " + reviewed);
  const noGo = verdict("VERDICT: NO_GO " + reviewed);
  const file = (sha, mode = "100644") => ({
    path: filename,
    type: "blob",
    mode,
    sha,
  });
  const tree = (sha, entries) => ({ sha, tree: entries, truncated: false });
  const blobEndpoint = (sha) => origin + "/git/blobs/" + sha;
  const gitBlob = (source) => {
    const bytes = Buffer.from(source);
    const sha = createHash("sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    return { sha, encoding: "base64", content: bytes.toString("base64") };
  };
  const queuedCommit = (sha, treeSha, parent = base) => ({
    sha,
    tree: { sha: treeSha },
    parents: [{ sha: parent }],
  });
  const candidateEndpoint = origin + "/git/commits/" + candidate;

  const run = async ({
    files = [changed],
    comments = [[go]],
    current = [file(blob)],
    earlier = current,
    queue = false,
    badRef = false,
    staleEntry = false,
    failure,
    override = {},
    expected,
    liveBase = base,
    liveBranch = "main",
    liveHead = head,
    body = "",
    retryEndpoint = "",
    retryMode = "once",
  }) => {
    const number = queue ? 205 : 104;
    const ref = queue
      ? "refs/heads/gh-readonly-queue/main/" +
        (badRef ? "group-" : "pr-") +
        number +
        "-" +
        head
      : "refs/pull/" + number + "/merge";
    const pr = {
      number,
      state: "open",
      head: { sha: head },
      base: { sha: base, ref: "main" },
      changed_files: files.length,
      body,
    };
    const group = {
      base_ref: "refs/heads/main",
      base_sha: base,
      head_sha: candidate,
      head_ref: ref,
    };
    const pull = origin + "/pulls/" + number;
    const commentsEndpoint =
      origin + "/issues/" + number + "/comments?per_page=100";
    const responses = {
      [baseDirectory]: installed,
      [origin + "/contents/" + policyPath + "?ref=" + base]: policy,
      [origin + "/contents/.github/critical-review.py?ref=" + base]: script,
      [pull]: {
        ...pr,
        head: { sha: liveHead },
        base: { sha: liveBase, ref: liveBranch },
      },
      [pull + "/files?per_page=100"]: [files],
      [commentsEndpoint]: comments,
      [origin + "/git/commits/" + head]: { sha: head, tree: { sha: headTree } },
      [origin + "/git/commits/" + reviewed]: {
        sha: reviewed,
        tree: { sha: reviewedTree },
      },
      [candidateEndpoint]: queuedCommit(candidate, reviewedTree),
      [origin + "/git/commits/" + queuedCandidate]: queuedCommit(
        queuedCandidate,
        headTree,
      ),
      [origin + "/git/trees/" + headTree + "?recursive=1"]: tree(
        headTree,
        current,
      ),
      [origin + "/git/trees/" + reviewedTree + "?recursive=1"]: tree(
        reviewedTree,
        earlier,
      ),
      "graphql:number=205": {
        data: {
          repository: {
            pullRequest: {
              headRefOid: head,
              mergeQueueEntry: {
                baseCommit: { oid: base },
                headCommit: { oid: staleEntry ? queuedCandidate : candidate },
              },
            },
          },
        },
      },
      ...override,
    };
    if (failure === "files") delete responses[pull + "/files?per_page=100"];
    if (failure === "comments") delete responses[commentsEndpoint];
    if (failure === "commit")
      delete responses[origin + "/git/commits/" + reviewed];
    if (failure === "snapshot") responses[pull].changed_files += 1;
    await writeFile(fixture, JSON.stringify(responses));
    await renderResponses(fixture + ".d", responses);
    await writeFile(fixture + ".attempts", "");
    await writeFile(
      eventPath,
      JSON.stringify(queue ? { merge_group: group } : { pull_request: pr }),
    );
    const result = await runStep(
      step.run,
      {
        PATH: directory + ":" + process.env.PATH,
        REVIEW_FIXTURE: fixture,
        RUNNER_TEMP: directory,
        REVIEW_BASE: base,
        GITHUB_REPOSITORY: repo,
        GITHUB_REF: ref,
        GITHUB_SHA: candidate,
        REVIEW_RETRY_ENDPOINT: retryEndpoint,
        REVIEW_RETRY_MODE: retryMode,
        GITHUB_EVENT_NAME: queue ? "merge_group" : "pull_request",
        GITHUB_EVENT_PATH: eventPath,
      },
      directory,
    );
    assert.ifError(result.error);
    assert.equal(
      result.status,
      expected instanceof RegExp ? 1 : (expected ?? 0),
      result.stdout + result.stderr,
    );
    if (expected instanceof RegExp) assert.match(result.stderr, expected);
    if (retryEndpoint) {
      assert.equal(
        await readFile(fixture + ".attempts", "utf8"),
        "attempt\nattempt\n",
      );
      assert.match(result.stderr, /Review API read failed \(exit 124/u);
    }
    return result.stdout;
  };

  const missing = /needs a VERDICT: GO/u;
  const stale = /changed critical paths/u;
  const malformed = /malformed verdict/u;
  const apiError = /Critical review gate failed/u;
  const moved = /no longer matches the event's head or target branch/u;
  const testFile = "tests/fixture.test.mjs";
  const testHunk = (lines, filename = testFile) => ({
    filename,
    status: "modified",
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
    patch: ["@@ -1 +1 @@", ...lines].join("\n"),
  });
  const testPatch = (before, after, filename) =>
    testHunk(
      [...before.map((line) => "-" + line), ...after.map((line) => "+" + line)],
      filename,
    );
  const deletion = { filename: testFile, status: "removed" };
  const renameToSupport = {
    filename: "tests/support/renamed.mjs",
    previous_filename: testFile,
    status: "renamed",
  };
  const withoutPatch = {
    filename: testFile,
    status: "modified",
    additions: 1,
    deletions: 1,
  };
  const partialPatch = {
    ...testPatch([], ["assert.ok(result);"]),
    additions: 2,
  };
  const pythonTest = "tests/test_fixture.py";
  const skipTest = "self.skipTest('Native Node required')";
  const pythonChange = (
    changes,
    tail = [],
    { source: blobSource, ...blobResponse } = {},
  ) => {
    const lines = ["     pass", ...changes];
    const hunk = testHunk(lines, pythonTest);
    const oldCount = lines.length - hunk.additions;
    const newCount = lines.length - hunk.deletions;
    const source = [
      "def test_fixture(self):",
      ...lines
        .filter((line) => !line.startsWith("-"))
        .map((line) => line.slice(1)),
      ...tail,
      "",
    ].join("\n");
    const headBlob = gitBlob(blobSource ?? source);
    return {
      files: [
        {
          ...hunk,
          sha: headBlob.sha,
          patch: [
            "@@ -2," + oldCount + " +2," + newCount + " @@",
            ...lines,
          ].join("\n"),
        },
      ],
      override: {
        [blobEndpoint(headBlob.sha)]: { ...headBlob, ...blobResponse },
      },
    };
  };
  const retryConfig = "playwright.application.config.ts";
  // Include the whole head blob to check code outside the patch.
  const sourceChange = (
    before,
    after,
    { lead = [], tail = [], filename = retryConfig } = {},
  ) => {
    const lines = [
      ...before.map((line) => "-" + line),
      ...after.map((line) => "+" + line),
    ];
    const hunk = testHunk(lines, filename);
    const headBlob = gitBlob([...lead, ...after, ...tail, ""].join("\n"));
    const start = lead.length + 1;
    return {
      files: [
        {
          ...hunk,
          sha: headBlob.sha,
          patch: [
            `@@ -${before.length ? start : start - 1},${before.length} +${after.length ? start : start - 1},${after.length} @@`,
            ...lines,
          ].join("\n"),
        },
      ],
      override: { [blobEndpoint(headBlob.sha)]: headBlob },
    };
  };
  return {
    run,
    missing,
    stale,
    malformed,
    apiError,
    moved,
    testFile,
    testHunk,
    testPatch,
    deletion,
    renameToSupport,
    withoutPatch,
    partialPatch,
    pythonTest,
    skipTest,
    pythonChange,
    retryConfig,
    configChange: sourceChange,
    sourceChange,
    base,
    head,
    reviewed,
    candidate,
    headTree,
    reviewedTree,
    blob,
    otherBlob,
    queuedCandidate,
    origin,
    policyPath,
    installed,
    baseDirectory,
    candidateDirectory,
    policy,
    docs,
    filename,
    changed,
    reviewer,
    verdict,
    go,
    priorGo,
    noGo,
    file,
    tree,
    blobEndpoint,
    gitBlob,
    queuedCommit,
    candidateEndpoint,
  };
}

export {
  actionContext,
  applicationCapturePart,
  assertSeedStep,
  assertWorkflowCacheContracts,
  branchFilter,
  cacheKeySources,
  cacheLegs,
  cacheRestore,
  cacheSave,
  cacheScenarios,
  cacheSignature,
  cacheUsers,
  checkedInStoreSettings,
  ciDiffEvents,
  cleansCache,
  commands,
  conditionResult,
  cosignAction,
  createCriticalReviewHarness,
  effectiveConditions,
  entryConditions,
  evaluateExpression,
  eventContext,
  expandedSteps,
  expression,
  expressionValue,
  fullDispatch,
  fullSuiteCondition,
  fullSuiteEvents,
  fullSuiteJobs,
  gateJobs,
  hasIndependentWindow,
  hostedApplicationOwns,
  isArabicApplicationSpec,
  isEnglishApplicationSpec,
  mainRef,
  mainRepository,
  matrixRows,
  nodeSetup,
  positiveSafeInteger,
  prOnlySelectedJobs,
  qualificationJobs,
  reachable,
  read,
  readCacheContractInputs,
  readLocalActions,
  readWorkflows,
  referencesFile,
  repository,
  reusedReviewStep,
  requiredPrJobs,
  runsFile,
  runsWith,
  runWorkflowScript,
  sampleRunKeys,
  selectedPrJobs,
  selectionContext,
  serviceBuildOperations,
  serviceBuildPins,
  supportedStoreInstall,
  tier3Events,
  validateJobSamples,
  validateObservedRunRange,
  verifyWorkspaceOutputs,
  words,
  workflowContexts,
  workflowDirectory,
  workflowEvents,
  workflowTriggers,
  zammadBrowserSpec,
};
