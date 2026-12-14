import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, posix } from "node:path";
import { performance } from "node:perf_hooks";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { collectFile, collectionFiles, inventory, isTestFile, shardFiles, validateTimings } from "../scripts/hosted-ci.mjs";
import { redactDiagnosticLog } from "../scripts/release/installer-stages.mjs";
import { selectUnitFiles } from "../scripts/affected-unit-tests.mjs";
import { isSelectionTest, planSelection } from "../scripts/ci-selection.mjs";
import { unitAddonSources, validateUnitAddonInputs } from "../scripts/fetch-zammad-addon.mjs";
import { unitAllowlist, unitFiles } from "../scripts/test-unit.mjs";
import { MAILBOX_FIXTURE_NODE_IMAGE } from "../scripts/contracts/prepare-mailbox-tls-fixture.mjs";
import { zammadBuildConfig, zammadBuildFingerprint } from "../scripts/zammad-compat-image.mjs";
import reportTimings from "../scripts/hosted-ci-timing-reporter.mjs";
import { parsePostgresShardArgs, postgresScenarioGroups, verifyPostgresReports } from "../scripts/postgres-scenario-registry.mjs";
import { browserReportPath, discoverBrowserCases } from "../scripts/release/browser-shards.mjs";
import { adminCaptureTitle, journeyCapturePaths, journeyCaptureProducers } from "./e2e/journey-captures.mjs";
import { operatorAssertionMessage, operatorCaseProgress } from "./support/operator-case-progress.mjs";
import { cleanupKeycloakIdentity } from "./support/hosted-keycloak-cleanup.mjs";
import { pollFor } from "./support/poll-for.mjs";
import { fixtureImage } from "./support/ci-fixture-image.mjs";
import { playwrightFixtureImage } from "../scripts/release/ci-browser-runtime.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const read = file => readFile(join(repository, file), "utf8");
const cosignAction = "./.github/actions/cosign";
const zammadBrowserSpec = "tests/zammad-image-browser-compat.test.mjs";
const fullDispatch = "(github.event_name == 'workflow_dispatch' && !inputs.maintenance_only)";
const ciDiffEvents = "github.event_name == 'pull_request' || github.event_name == 'merge_group'";
const tier3Events = "github.event_name == 'schedule' || " + fullDispatch;
const fullSuiteEvents = "(github.event_name == 'merge_group' || " + tier3Events + ")";
const fullSuiteCondition = "${{ !cancelled() && " + fullSuiteEvents + " }}";
const requiredPrJobs = ["changes", "workflow-lint", "privacy", "dependency-review"];
const selectedPrJobs = ["checks", "infra-validate", "dev-install-dryrun"];
const prOnlySelectedJobs = ["portal-http"];
const fullSuiteJobs = [
  "storybook", "integration", "portal-browser-build", "portal-integration",
  "application-e2e", "platform-operator-e2e", "keycloak-identity", "integration-coverage",
  "images", "installer-portal", "zammad-compatibility",
];
const qualificationJobs = ["clamav-runtime", "codeql", "code-scanning-gate"];
const gateJobs = [...requiredPrJobs, ...selectedPrJobs, ...prOnlySelectedJobs, ...fullSuiteJobs, ...qualificationJobs, "publish"];
const applicationCapturePart = "${{ format('{0}-{1}', matrix.suite.roles == 'tenant_owner' && 'tenant-owner' || 'tenant-admin', matrix.suite.shard) }}";
const commands = text => text.split(/\n|&&|;/u).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
const words = text => Array.from(text.matchAll(/"([^"]*)"|'([^']*)'|([^\s"'()]+)/gu),
  ([, doubleQuoted, singleQuoted, bare]) => doubleQuoted ?? singleQuoted ?? bare);

const workflowTriggers = on => typeof on === "string" || Array.isArray(on)
  ? Object.fromEntries([on].flat().map(event => [event, null]))
  : on;
const workflowDirectory = ".github/workflows";
async function readWorkflows() {
  const files = (await readdir(join(repository, workflowDirectory))).filter(file => /\.ya?ml$/u.test(file));
  return Object.fromEntries(await Promise.all(files.map(async file => {
    const workflow = parse(await read(join(workflowDirectory, file)));
    return [file, { ...workflow, on: workflowTriggers(workflow.on) }];
  })));
}

const expression = value => String(value ?? "true").trim().replace(/^\$\{\{\s*|\s*\}\}$/gu, "");
const eventContext = event => ({ "github.event_name": event, ...(event !== "schedule" && { "github.event.schedule": "" }) });

function expressionAtom(text, values) {
  if (Object.hasOwn(values, text)) return values[text];
  if (text === "null") return null;
  if (text === "true" || text === "false") return text === "true";
  if (/^'(?:[^']|'')*'$/u.test(text)) return text.slice(1, -1).replaceAll("''", "'");
  if (/^-?\d+$/u.test(text)) return Number(text);
  return undefined;
}

// Actions folds case for two strings. Different scalar types compare numerically,
// so a missing output equals false but the string "false" becomes NaN.
function actionsEqual(left, right) {
  if (typeof left === "string" && typeof right === "string") return left.toLowerCase() === right.toLowerCase();
  if (typeof left === typeof right) return left === right;
  const numeric = value => {
    if (typeof value !== "string" || !value.trim()) return Number(value);
    return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(value.trim()) ? Number(value) : NaN;
  };
  return numeric(left) === numeric(right);
}

// Prove conditions only from known event, matrix and input values. Leave runtime expressions unknown.
function evaluateExpression(condition, context) {
  const values = { ...context };
  let index = 0;
  const bind = value => {
    const key = `operand${index++}`;
    values[key] = value;
    return key;
  };
  const operand = text => {
    const match = /^((?:!\s*)*)([\w.-]+)$/u.exec(text);
    if (!match) return undefined;
    const value = expressionAtom(match[2], values);
    if (!match[1] || value === undefined) return value;
    return match[1].replaceAll(/\s/gu, "").length % 2 ? !value : Boolean(value);
  };
  const atom = text => {
    const parts = text.trim().split(/\s*(==|!=)\s*/u);
    if (parts.length === 1) return operand(parts[0]);
    if (parts.length !== 3) return undefined;
    const [left, operator, right] = parts;
    const actual = operand(left);
    const expected = operand(right);
    if (actual === undefined || expected === undefined) {
      const ref = actual === undefined ? left : right;
      const literal = actual === undefined ? expected : actual;
      const baseRef = ["github.base_ref", "github.event.pull_request.base.ref"].includes(ref);
      return baseRef && typeof literal === "string" && values.baseFilters &&
        !possibleBaseRef(literal, values.baseFilters) ? operator === "!=" : undefined;
    }
    return actionsEqual(actual, expected) === (operator === "==");
  };
  // Actions returns the selected operand. An unknown left operand cannot select a known string.
  const combine = (left, right, stop) => {
    if (left === undefined) return right === stop ? stop : undefined;
    return Boolean(left) === stop ? left : right;
  };
  const evaluate = text => text.split("||").map(group =>
    group.split("&&").map(atom).reduce((a, b) => combine(a, b, false)))
    .reduce((a, b) => combine(a, b, true));
  let text = expression(condition).replace(/'(?:[^']|'')*'/gu, literal => bind(expressionAtom(literal, values)))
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
    if (part === undefined || (typeof part === "object" && part !== null)) return undefined;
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
const literalRef = pattern => !["!", "*", "+", "?", "[", "]", "\\"].some(char => pattern.includes(char));

function branchFilter(branches, ignored) {
  const rules = (ignored ?? branches ?? []).map(pattern => ({
    match: actionsBranchPattern(ignored ? pattern : pattern.replace(/^!/u, "")),
    include: !ignored && !pattern.startsWith("!"),
  }));
  return branch => {
    return rules.reduce((included, rule) => rule.match.test(branch) ? rule.include : included, !branches);
  };
}

// Branch patterns are case-sensitive, Actions equality is not. Keep the route
// possible if spelling enumeration would require Unicode folding or >1024 cases.
function possibleBaseRef(literal, filters) {
  const matches = branchFilter(...filters);
  if (matches(literal)) return true;
  if (/[^\x20-\x7e]/u.test(literal) || literal.replaceAll(/[^a-z]/giu, "").length > 10) return true;
  let spellings = [""];
  for (const char of literal) {
    const variants = new Set([char.toLowerCase(), char.toUpperCase()]);
    spellings = spellings.flatMap(prefix => [...variants].map(value => prefix + value));
  }
  return spellings.some(matches);
}

function actionsBranchPattern(pattern) {
  // Actions branch globs use + and ? to repeat the preceding match, and * excludes slash.
  const parts = pattern.match(/\\.|\*\*\/?|\[[^\]]+\]|./gu) ?? [];
  return new RegExp("^" + parts.map(part => {
    if (part === "**/") return "(?:.*/)?";
    if (part === "**") return ".*";
    if (part === "*") return "[^/]*";
    if (part === "+" || part === "?") return part;
    if (part.startsWith("[") && part.endsWith("]")) return part;
    return (part.startsWith("\\") ? part.slice(1) : part).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  }).join("") + "$", "u");
}

function triggerContexts(event, filters) {
  const context = { ...eventContext(event), "github.repository": mainRepository };
  if (event === "schedule" && Array.isArray(filters)) {
    return filters.map(({ cron }) => ({ ...context, "github.ref": mainRef, "github.event.schedule": cron }));
  }
  const activities = filters?.types ?? defaultActivities[event];
  const { branches, "branches-ignore": ignored, tags, "tags-ignore": ignoredTags } = filters ?? {};
  if (event === "pull_request" || event === "pull_request_target") {
    const base = branches?.every(literalRef) ? branches.map(ref => ({
      "github.base_ref": ref, "github.event.pull_request.base.ref": ref,
    })) : [{}];
    return activities.flatMap(action => base.map(values => ({
      ...context, ...values, "github.event.action": action, baseFilters: [branches, ignored],
    })));
  }
  if (activities) return activities.map(action => ({ ...context, "github.event.action": action }));
  if (event !== "push") return [context];
  const main = (branches || ignored || !(tags || ignoredTags)) && branchFilter(branches, ignored)("main");
  if (!ignored && !ignoredTags && (branches || tags) && [...(branches ?? []), ...(tags ?? [])].every(literalRef)) {
    return [
      ...(branches ?? []).map(branch => ({ ...context, "github.ref": `refs/heads/${branch}` })),
      ...(tags ?? []).map(tag => ({ ...context, "github.ref": `refs/tags/${tag}` })),
    ];
  }
  return main ? [{ ...context, "github.ref": mainRef }, context] : [context];
}

function workflowContexts(workflows) {
  const contexts = Object.fromEntries(Object.keys(workflows).map(file => [file, new Map()]));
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
      for (const context of triggerContexts(event, filters)) add(file, { ...context, "github.workflow": name ?? file });
    }
  }
  for (const { file, context } of queue) {
    for (const job of Object.values(workflows[file].jobs)) {
      const called = job.uses?.match(/^\.\/\.github\/workflows\/([^/]+)$/u)?.[1];
      if (!called || conditionResult(job.if, context) === false) continue;
      assert(workflows[called] && Object.hasOwn(workflows[called].on, "workflow_call"), `${file} calls ${called}`);
      const event = Object.fromEntries(Object.entries(context).filter(([key]) => !key.startsWith("inputs.")));
      for (const row of matrixRows(job.strategy?.matrix, context)) {
        const caller = { ...context, ...matrixContext(row) };
        const inputs = Object.entries(workflows[called].on.workflow_call?.inputs ?? {}).map(([id, input]) => [
          `inputs.${id}`,
          expressionValue(job.with?.[id] ?? input.default ?? { boolean: false, number: 0, string: "" }[input.type], caller),
        ]);
        add(called, { ...event, ...Object.fromEntries(inputs.filter(([, value]) => value !== undefined)) });
      }
    }
  }
  return contexts;
}

function workflowEvents(workflows) {
  return Object.fromEntries(Object.entries(workflowContexts(workflows)).map(([file, contexts]) =>
    [file, new Set([...contexts.values()].map(context => context["github.event_name"]))]));
}

const localActionDirectory = "./.github/actions/";
const cacheRestore = step => /^actions\/cache(?:\/restore)?@/u.test(step.uses ?? "");
const cacheSave = step => /^actions\/cache(?:\/save)?@/u.test(step.uses ?? "");
const nodeSetup = step => step.uses?.startsWith("actions/setup-node@");
const outputReferences = text => [...String(text ?? "").matchAll(/\bsteps\.([\w-]+)\.outputs\.([\w-]+)/gu)];

async function readLocalActions() {
  const directories = await readdir(join(repository, localActionDirectory), { withFileTypes: true });
  return Object.fromEntries(await Promise.all(directories.filter(entry => entry.isDirectory()).map(async ({ name }) => {
    const path = localActionDirectory + name;
    return [path, parse(await read(`${path}/action.yml`))];
  })));
}

// Keep caller and action scopes separate: step IDs and inputs inside an action are local to that call.
function expandedSteps(steps, actions, call) {
  return (steps ?? []).flatMap(step => {
    const action = actions[step.uses];
    const entry = { step, call, action: actions[call?.step.uses], localCall: Boolean(action) };
    if (!action) return [entry];
    for (let parent = call; parent; parent = parent.call) {
      assert.notEqual(parent.step.uses, step.uses, "Recursive composite action " + step.uses);
    }
    return [entry, ...expandedSteps(action.runs.steps, actions, entry)];
  });
}

function matrixContext(row, prefix = "matrix") {
  return Object.fromEntries(Object.entries(row).flatMap(([key, value]) => {
    const path = `${prefix}.${key}`;
    return value && typeof value === "object" ? Object.entries(matrixContext(value, path)) : [[path, value]];
  }));
}

function matrixRows(matrix = {}, context = {}) {
  if (typeof matrix === "string") return [{}];
  const { exclude: filter = [], ...dimensions } = matrix;
  const resolve = value => {
    if (Array.isArray(value)) return value.map(resolve);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item)]));
    }
    return expressionValue(value, context);
  };
  const { include = [], ...axes } = resolve(dimensions);
  if (!Array.isArray(matrix.include ?? []) || Object.values(axes).some(axis => !Array.isArray(axis))) return [{}];
  // A reusable workflow can select its exclusions from a caller input.
  // Only remove a leg when the exclusion is known for this call.
  const dynamic = typeof filter === "string" && /^fromJSON\((.*)\)$/u.exec(expression(filter));
  const json = dynamic && evaluateExpression(dynamic[1], context);
  const exclude = Array.isArray(filter) ? resolve(filter) : typeof json === "string" ? JSON.parse(json) : [];
  assert(Array.isArray(exclude), "Matrix exclusions must be a list");
  const matches = (row, values) => Object.entries(values).every(([name, value]) =>
    value !== undefined && isDeepStrictEqual(row[name], value));
  const combinations = Object.entries(axes).reduce((rows, [name, values]) =>
    rows.flatMap(row => values.map(value => ({ ...row, [name]: value }))), [{}]);
  const base = Object.keys(axes).length ? combinations.filter(row => !exclude.some(values => matches(row, values))) : [];
  const fits = (row, values) => Object.keys(axes).every(name => !Object.hasOwn(values, name) || isDeepStrictEqual(row[name], values[name]));
  return [
    ...base.map(row => Object.assign({}, row, ...include.filter(values => fits(row, values)))),
    ...include.filter(values => !base.some(row => fits(row, values))),
    ...(!Object.keys(matrix).length ? [{}] : []),
  ];
}

function actionContext(entry, context) {
  if (!entry.call) return context;
  const values = actionContext(entry.call, context);
  const inputs = Object.entries(entry.action?.inputs ?? {}).map(([id, input]) => {
    const value = entry.call.step.with?.[id] ?? input.default ?? "";
    const result = expressionValue(value, values);
    return [`inputs.${id}`, result === undefined ? undefined : String(result)];
  }).filter(([, value]) => value !== undefined);
  const caller = Object.fromEntries(Object.entries(values).filter(([key]) => !key.startsWith("inputs.") && !key.startsWith("steps.")));
  return { ...caller, ...Object.fromEntries(inputs), ...context.outcomes?.get(entry.call) };
}

function outputBinding(entries, scope, id, output) {
  const entry = entries.find(item => item.call === scope && item.step.id === id);
  if (!entry?.localCall) return { producer: entry, output };
  const action = entries.find(item => item.call === entry)?.action;
  const binding = expression(action?.outputs?.[output]?.value);
  const match = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/u.exec(binding);
  assert(match, `Unresolved ${id} output ${output}`);
  return outputBinding(entries, entry, match[1], match[2]);
}

function entryConditions(entry, context) {
  return [
    ...(entry.call ? entryConditions(entry.call, context) : []),
    { condition: entry.step.if, context: actionContext(entry, context), scope: entry.call },
  ];
}

function runsWith(required, reference, context) {
  const referenceConditions = entryConditions(reference, context);
  return entryConditions(required, context).every(({ condition, context: values, scope }) => {
    const result = conditionResult(condition, values);
    return result === true || (result === undefined && referenceConditions.some(other =>
      other.scope === scope && expression(other.condition) === expression(condition)));
  });
}

function inputValue(entry, text) {
  const input = String(text ?? "").match(/^\$\{\{\s*inputs\.([\w-]+)\s*\}\}$/u)?.[1];
  return input ? entry.call?.step.with?.[input] ?? entry.action?.inputs?.[input]?.default : text;
}

function cacheKeySources(entries, entry, text) {
  const local = outputReferences(text).map(([, id, output]) => outputBinding(entries, entry.call, id, output).producer);
  const passed = entry.call ? [...String(text ?? "").matchAll(/\binputs\.([\w-]+)/gu)].flatMap(([, input]) =>
    cacheKeySources(entries, entry.call, entry.call.step.with?.[input])) : [];
  return [...local, ...passed];
}

function serviceBuildOperations(entries) {
  return entries.flatMap(entry => {
    const { step } = entry;
    if (!cacheRestore(step) && !cacheSave(step)) return [];
    const keys = [step.with.key, step.with["restore-keys"]];
    const sources = [...new Set(keys.flatMap(key => cacheKeySources(entries, entry, key)))];
    const prefix = /\bservices-build-/u;
    if (!keys.some(key => prefix.test(inputValue(entry, key) ?? "")) &&
        !sources.some(source => prefix.test(source?.step.run ?? ""))) return [];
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
        const reachable = entryConditions(entry, context).every(({ condition, context: values }) =>
          conditionResult(condition, values) !== false);
        const lookup = conditionResult(entry.step.with["lookup-only"] ?? false, actionContext(entry, context));
        if (!reachable || (!cacheSave(entry.step) && lookup === true)) continue;
        const setups = entries.slice(0, entries.indexOf(entry)).filter(item => nodeSetup(item.step) &&
          entryConditions(item, context).every(({ condition, context: values }) => conditionResult(condition, values) !== false));
        const leg = `${label} (${event}, ${JSON.stringify(row)})`;
        assert.equal(setups.length, 1, `${leg} needs one setup-node before the service-build cache`);
        const [setup] = setups;
        const verifyOrder = (producer, consumer) => {
          assert(producer && entries.indexOf(producer) < entries.indexOf(consumer) && runsWith(producer, consumer, context),
            `${leg} needs ${producer?.step.id ?? "a producer"} before its cache key is used`);
          assert(entries.indexOf(setup) < entries.indexOf(producer) && runsWith(setup, producer, context),
            `${leg} needs setup-node before and whenever ${producer.step.id} computes the cache key`);
        };
        assert(runsWith(setup, entry, context), `${leg} needs setup-node whenever it uses the cache`);
        for (const source of sources) {
          verifyOrder(source, entry);
          for (const value of Object.values(source.step.env ?? {})) {
            for (const dependency of cacheKeySources(entries, source, value)) verifyOrder(dependency, source);
          }
        }
        const version = inputValue(setup, setup.step.with?.["node-version"]);
        const matrixPin = String(version).match(/^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/u)?.[1];
        const pin = matrixPin ? row[matrixPin] : version;
        assert.match(String(pin), /^\d+\.\d+\.\d+$/u, `${leg} needs one explicit Node version`);
        pins.add(String(pin));
      }
    }
  }
  return [...pins];
}

const cachePathTokens = path => path.trim().split(/\n\s*/u).flatMap(location => [
  location,
  location.replace(/^\$\{\{\s*runner\.temp\s*\}\}/u, "$RUNNER_TEMP")
    .replace(/^\$\{\{\s*github\.workspace\s*\}\}\//u, "").replace(/^~\//u, "$HOME/"),
]);

const effectiveConditions = entry => [...new Set(entryConditions(entry, {}).map(({ condition }) => condition)
  .map(expression).filter(condition => condition !== "true"))].sort();

function assertSeedStep(entry, label, miss) {
  assert(entry, label);
  assert.deepEqual(effectiveConditions(entry), miss ? [miss] : [], label);
}

const hitKey = entry => `steps.${entry.step.id}.outputs.cache-hit`;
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
  for (const restore of entries.filter(({ step }) => cacheRestore(step) && step.id)) {
    const references = entries.slice(entries.indexOf(restore) + 1).filter(({ step, call }) =>
      call === restore.call && [step.if, ...Object.values(step.with ?? {})].some(value => String(value).includes(hitKey(restore))));
    const affectsOthers = references.some(({ step }) => !cacheSave(step) || step.with.path !== restore.step.with.path);
    scenarios = scenarios.flatMap(values => {
      const results = [""];
      if (references.length && reachable(restore, values)) {
        if (affectsOthers) results.push("true");
        if (restore.step.with["restore-keys"]) results.push("false");
      }
      return results.map(result => cacheOutcome(values, restore, result));
    });
  }
  return scenarios;
}

function lookupOnly(entry, context) {
  const input = entry.step.with["lookup-only"];
  if (input === undefined) return false;
  const value = String(expressionValue(input, actionContext(entry, context))).toLowerCase();
  if (value === "true" || value === "false") return value === "true";
  return undefined;
}
const stepLabel = ({ step }) => step.name ?? step.id ?? step.uses;
const stepEnvironment = entry => ({ ...(entry.call && stepEnvironment(entry.call)), ...entry.step.env });
const reachable = (entry, context) => entryConditions(entry, context).every(({ condition, context: values }) =>
  conditionResult(condition, values) !== false);

function cacheLegs(workflows, actions, storeSettings) {
  const contexts = workflowContexts(workflows);
  return Object.entries(workflows).flatMap(([file, workflow]) => Object.entries(workflow.jobs).flatMap(([id, job]) => {
    const entries = expandedSteps(job.steps, actions);
    if (!entries.some(({ step }) => cacheRestore(step) || cacheSave(step)) && !entries.some(addonStep)) return [];
    const env = Object.fromEntries(Object.entries({ ...workflow.env, ...job.env }).map(([key, value]) => [`env.${key}`, value]));
    return [...contexts[file].values()].flatMap(event => {
      if (conditionResult(job.if, event) === false) return [];
      return matrixRows(job.strategy?.matrix, event).flatMap(row => {
        const values = { ...env, ...event, ...matrixContext(row) };
        return cacheScenarios(entries, values).map(context => ({
          file, workflow, job, entries, storeSettings, context,
          label: `${file}:${id} (${event["github.event_name"]}, ${JSON.stringify(row)})`,
        }));
      });
    });
  }));
}

const checkoutStep = ({ step }) => step.uses?.startsWith("actions/checkout@");
const containsPath = (parent, child) => parent === "." || child === parent || child.startsWith(parent + "/");
const pathsOverlap = (a, b) => containsPath(a, b) || containsPath(b, a);

function cleansCache(entry, signature, context) {
  // Treat an explicit git clean as workspace-wide when its pathspec is unknown.
  const clean = /\bgit\s+(?:-C\s+\S+\s+)?clean\b/u.test(entry.step.run ?? "");
  if (!(checkoutStep(entry) || clean) || !reachable(entry, context)) return false;
  const values = actionContext(entry, context);
  const inputs = entry.step.with ?? {};
  if (String(expressionValue(inputs.clean, values)).toLowerCase() === "false") return false;
  const target = expressionValue(inputs.path ?? ".", values);
  if (typeof target !== "string") return true;
  const root = posix.normalize(target).replace(/\/$/u, "");
  // The default store and runner-owned archives live outside the checkout.
  if (signature.store) return signature.store.settings.length > 0;
  return signature.path.trim().split(/\n\s*/u).some(path => {
    const location = path.replace(/^\$\{\{\s*github\.workspace\s*\}\}\//u, "");
    if (/^(?:~\/|\$\{\{\s*runner\.temp\s*\}\}\/)/u.test(location)) return false;
    // A glob can match anywhere under its last literal parent.
    const literal = [];
    for (const part of location.split("/")) {
      if (["*", "?", "["].some(token => part.includes(token))) break;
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
  return typeof path === "string" && posix.normalize(path).replace(/\/$/u, "") === posix.normalize(root || ".");
}

function cacheCheckout(entry, context, root) {
  if (!checkoutAt(entry, context, root)) return false;
  const { with: inputs = {} } = entry.step;
  const defaultRef = !inputs.ref || expression(inputs.ref) === "github.sha";
  const actualRepo = expressionValue(inputs.repository, actionContext(entry, context));
  const sameRepo = !inputs.repository || actualRepo === context["github.repository"];
  return defaultRef && sameRepo && !inputs["sparse-checkout"] && !inputs.filter;
}

const storeConfigKeys = /^(?:store-?dir|userconfig|globalconfig|global-?dir|prefix|workspace-?dir|dir|global)$/iu;
const storePathSetting = key => /^(?:HOME|USERPROFILE|LOCALAPPDATA|APPDATA|PNPM_HOME|PNPM_STORE_DIR|XDG_(?:DATA|CONFIG|CACHE)_HOME)$/iu.test(key) ||
  (/^(?:NPM|PNPM)_CONFIG_/iu.test(key) && storeConfigKeys.test(key.replace(/^(?:NPM|PNPM)_CONFIG_/iu, "").replaceAll("_", "-")));

function checkedInStoreSettings(configs) {
  const workspace = parse(configs["pnpm-workspace.yaml"] ?? "") ?? {};
  const manifest = JSON.parse(configs["package.json"] ?? "{}").pnpm ?? {};
  const npmrc = (configs[".npmrc"] ?? "").split(/\r?\n/u).flatMap(line => {
    const match = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/u.exec(line);
    return match ? [[match[1], match[2]]] : [];
  });
  return Object.entries({ ...manifest, ...Object.fromEntries(npmrc), ...workspace })
    .filter(([key]) => storeConfigKeys.test(key));
}

const pnpmInstall = /\bpnpm\b[^\n]*?\binstall(?=[\s'"]|$)/u;
function supportedStoreInstall(line) {
  // Only the literal install flags used in CI are proven to leave the store unchanged.
  // Remove quotes around whole flags only. Dynamic arguments and split words fail closed.
  const command = line.trim().replace(/(['"])(--[\w=-]+)\1/gu, "$2");
  return /^(?:time |COREPACK_ENABLE_NETWORK=0 )?pnpm install --frozen-lockfile (?:--offline|--fetch-retries=\d+)(?: --cache-dir "\$PNPM_CACHE_DIR")?$/u.test(command);
}

function storePathContext(leg, producer, root) {
  const { context, entries, label, storeSettings } = leg;
  const values = actionContext(producer, context);
  const command = producer.step.run ?? "";
  const changesStore = /(?:^|\s)(?:--(?:config\.)?(?:store-?dir|dir|workspace-dir|global-dir|userconfig|globalconfig|prefix)|-C)(?:=|\s|$)|\bpnpm\s+config\s+set\b/imu;
  const assignments = [...command.matchAll(/\b([\w-]+)=/gu)].map(match => match[1]);
  const installs = command.split("\n").filter(line => pnpmInstall.test(line));
  assert(installs.every(supportedStoreInstall) && !changesStore.test(command) && !assignments.some(storePathSetting),
    `${label} must use the bootstrap store path in ${stepLabel(producer)}`);
  const overrides = Object.fromEntries(Object.entries(values).flatMap(([key, value]) => {
    const name = key.slice("env.".length);
    return key.startsWith("env.") && storePathSetting(name) ? [[name.toUpperCase(), value]] : [];
  }));
  for (const [key, value] of Object.entries(stepEnvironment(producer))) {
    if (storePathSetting(key)) overrides[key.toUpperCase()] = value;
  }
  const dynamic = entries.slice(0, entries.indexOf(producer)).filter(entry => reachable(entry, context)).flatMap(({ step }) =>
    (step.run ?? "").split("\n").filter(line => line.includes("GITHUB_ENV") &&
      (line.match(/[A-Z_][A-Z0-9_-]*/giu) ?? []).some(storePathSetting)));
  // Relative overrides are interpreted in the directory that runs pnpm. The default store is runner-wide.
  const settings = [...storeSettings, ...Object.entries(overrides)].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => {
    const resolved = expressionValue(value, values) ?? value;
    return [key, resolved, typeof resolved === "string" && posix.isAbsolute(resolved) ? "" : root];
  });
  assert(!dynamic.length, `${label} has a dynamic pnpm cache path setting before ${stepLabel(producer)}`);
  return settings;
}

function workingRoot({ context, job, workflow, label }, entry) {
  const directory = entry.step["working-directory"] ??
    (entry.call ? undefined : job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"]);
  const root = expressionValue(directory ?? ".", actionContext(entry, context));
  assert(typeof root === "string" && !posix.isAbsolute(root) && !/^\.\.(?:\/|$)/u.test(posix.normalize(root)),
    `${label} must resolve the cache path inside the workspace`);
  return posix.normalize(root).replace(/\/$/u, "");
}

function verifyStoreOutput(step, outputVariable) {
  const directory = mkdtempSync(join(tmpdir(), "pnpm-cache-path-"));
  try {
    const actionDir = join(directory, ".github", "actions", "ci-pnpm");
    mkdirSync(actionDir, { recursive: true });
    writeFileSync(join(actionDir, "bootstrap.sh"), 'printf "%s\\n" "$FIXTURE_STORE_PATH"\n');
    const output = join(directory, "output").replaceAll("\\", "/");
    const path = "/fixture/cache/store with spaces";
    const emit = hash => {
      writeFileSync(output, "");
      const result = runWorkflowScript(step.run, {
        GITHUB_ENV: output, GITHUB_OUTPUT: output, FIXTURE_STORE_PATH: path, MODULES_HASH: hash, RUNNER_PLATFORM: "Linux-X64",
      }, directory);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const lines = readFileSync(output, "utf8").trimEnd().split(/\r?\n/u);
      assert.deepEqual(lines.filter(line => line.startsWith(outputVariable + "=")), [`${outputVariable}=${path}`],
        "The pnpm cache path must be the absolute path returned by bootstrap");
      return Object.fromEntries(lines.map(line => line.split("=")));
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
  if (variable && Object.hasOwn(stepEnvironment(entry), variable)) return undefined;
  const preceding = entries.slice(0, entries.indexOf(entry));
  const bootstrap = /\bstore=\$\(bash \.github\/actions\/ci-pnpm\/bootstrap\.sh\)/u;
  const producer = output ? outputBinding(preceding, entry.call, output[1], "store").producer :
    variable && preceding.find(item => item.call === entry.call && bootstrap.test(item.step.run ?? "") &&
      item.step.run.includes(`printf '${variable}=%s\\n' "$store" >> "$GITHUB_ENV"`));
  if (!bootstrap.test(producer?.step.run ?? "")) return undefined;
  if (output && !/printf ['"]store=%s\\n/u.test(producer.step.run)) return undefined;
  if (variable) {
    // GITHUB_ENV updates take effect at the next step. Only accept intervening
    // writes that name a different variable explicitly.
    for (const item of preceding.slice(preceding.indexOf(producer) + 1)) {
      const run = item.step.run ?? "";
      if (!run.includes("GITHUB_ENV") || !reachable(item, context)) continue;
      for (const line of run.split("\n").filter(line => line.includes("GITHUB_ENV"))) {
        const name = /^\s*echo\s+["']?([A-Za-z_]\w*)=[\w./-]+["']?\s*>>\s*"?\$GITHUB_ENV"?\s*$/u.exec(line)?.[1];
        assert(name && name.toUpperCase() !== variable.toUpperCase(),
          `${label} cannot prove ${variable} still holds the bootstrap store path at restore`);
      }
    }
  }
  const root = workingRoot(leg, producer);
  const checkout = preceding.findLast(item => checkoutAt(item, context, root) && reachable(item, context));
  assert(checkout && preceding.indexOf(checkout) < preceding.indexOf(producer) && cacheCheckout(checkout, context, root),
    `${label} needs a checkout of the current tree at ${root} before resolving its pnpm cache path`);
  const settings = storePathContext(leg, producer, root);
  if (!verifiedProducers.has(producer.step)) {
    verifiedProducers.set(producer.step, verifyStoreOutput(producer.step, output ? "store" : variable));
  }
  return { producer, root: root === "." ? "" : root, checkout, settings };
}

function serviceDependencies(leg, producer, verifiedProducers) {
  const { entries, context, label } = leg;
  const message = `${label} must bind the service dependency key from the install output`;
  const input = /^inputs\.([\w-]+)$/u.exec(expression(producer.step.env.DEPENDENCY_KEY));
  assert(input, message);
  const binding = expression(producer.call.step.with?.[input[1]]);
  const reference = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/u.exec(binding);
  assert(reference, message);
  const { producer: install, output } = outputBinding(entries, producer.call.call, reference[1], reference[2]);
  assert(install && actionContext(install, context)["inputs.task"] === "install" &&
    entries.indexOf(install) < entries.indexOf(producer) && runsWith(install, producer, context), message);
  if (!verifiedProducers.has(install.step)) verifiedProducers.set(install.step, verifyStoreOutput(install.step, "store"));
  const keys = verifiedProducers.get(install.step).map(outputs => outputs[output]);
  assert(keys.length === 2 && keys.every(Boolean) && keys[0] !== keys[1], message);
  assert.match(producer.step.env.BUILD_CONFIG, /hashFiles\([^)]*'tsconfig\.json'/u);
  return keys;
}

function verifyServiceFallback(producer, [initial, changed]) {
  const directory = mkdtempSync(join(tmpdir(), "service-cache-keys-"));
  try {
    const file = "fixture.ts";
    const output = join(directory, "outputs");
    const git = args => execFileSync("git", args, { cwd: directory, windowsHide: true });
    git(["init", "--quiet", "--template="]);
    const emit = (name, source, { dependency = initial, config = "build-config", event = "pull_request" } = {}) => {
      writeFileSync(join(directory, name), source);
      git(["add", "--", name]);
      writeFileSync(output, "");
      const result = runWorkflowScript(producer.step.run, {
        GITHUB_OUTPUT: output.replaceAll("\\", "/"), DEPENDENCY_KEY: dependency, BUILD_CONFIG: config,
        GITHUB_EVENT_NAME: event, GITHUB_REF: event === "push" ? mainRef : "refs/pull/1/merge",
      }, directory);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return Object.fromEntries(readFileSync(output, "utf8").trimEnd().split(/\r?\n/u).map(line => line.split("=")));
    };
    const main = emit(file, "export const value = 1;\n", { event: "push" });
    const pr = emit(file, "export const value = 2;\n");
    assert([main, pr].every(({ key, prefix }) => prefix && key?.startsWith(prefix) && key.length > prefix.length),
      "The service fallback prefix must be emitted as a proper prefix of both cache keys");
    assert.equal(pr.prefix, main.prefix, "The service fallback prefix stays compatible after a content-only change");
    assert.notEqual(pr.key, main.key, "The service exact key changes with source content");
    const layout = emit("another.ts", "export const added = true;\n");
    assert.notEqual(layout.prefix, pr.prefix, "The service fallback prefix changes with the source layout");
    const dependencies = emit("another.ts", "export const added = true;\n", { dependency: changed });
    assert.notEqual(dependencies.prefix, layout.prefix, "The service fallback prefix changes with dependencies");
    const configuration = emit("another.ts", "export const added = true;\n", { dependency: changed, config: "other-config" });
    assert.notEqual(configuration.prefix, dependencies.prefix, "The service fallback prefix changes with build configuration");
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
  const main = context["github.event_name"] === "push" && context["github.ref"] === mainRef;
  const rendered = new Map([["${{ github.sha }}", (main ? "a" : "b").repeat(40)]]);
  const render = template => {
    for (const [token, value] of rendered) template = template.replaceAll(token, value);
    return template;
  };
  const resolve = (text, consumer) => String(text ?? "").replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/gu, (_, source) => {
    const env = Object.fromEntries(Object.entries(stepEnvironment(consumer)).map(([key, value]) => [`env.${key}`, value]));
    const values = { ...actionContext(consumer, context), ...env };
    const fallback = /^(.+?)\s*&&\s*(steps\.[\w-]+\.outputs\.[\w-]+)\s*\|\|\s*''$/u.exec(source);
    if (fallback && conditionResult(fallback[1], values) === false) return "";
    const direct = fallback && conditionResult(fallback[1], values) === true ? fallback[2] : source;
    const known = expressionAtom(direct, values);
    if (known !== undefined) return String(known);
    const resolved = direct.replace(/\b(?:inputs|env|matrix)\.[\w-]+\b/gu, key => {
      if (Object.hasOwn(values, key)) return JSON.stringify(values[key]);
      if (key.startsWith("env.")) assert.fail(`${label} cannot resolve ${key} in its cache key or path`);
      const input = key.slice("inputs.".length);
      const fromCaller = consumer.call?.step.with?.[input];
      return key.startsWith("inputs.") && fromCaller !== undefined ? resolve(fromCaller, consumer.call) : key;
    }).replace(/\bsteps\.([\w-]+)\.outputs\.([\w-]+)/gu, (_, id, name) => {
      const { producer, output } = outputBinding(entries, consumer.call, id, name);
      assert(producer && entries.indexOf(producer) < entries.indexOf(consumer), `${label} needs ${id} before ${stepLabel(consumer)}`);
      dependencies.push({ producer, consumer });
      if (output === "cache-primary-key" && cacheRestore(producer.step)) return resolve(producer.step.with.key, producer);
      const environment = Object.entries(producer.step.env ?? {}).map(([key, value]) => [key, resolve(value, producer)]);
      const run = producer.step.run ?? producer.step.uses;
      let node;
      if (/\bnode --version\b/u.test(run)) {
        const setup = entries.slice(0, entries.indexOf(producer)).findLast(item => nodeSetup(item.step) && reachable(item, context));
        assert(setup, `${label} needs setup-node before ${id}`);
        node = resolve(setup.step.with["node-version"], setup);
        assert.match(node, /^\d+\.\d+\.\d+$/u, `${label} needs an explicit Node version before ${id}`);
        dependencies.push({ producer: setup, consumer: producer });
      }
      const digest = createHash("sha256").update(JSON.stringify({ run, environment, node })).digest("hex");
      if (run?.includes("services-build-")) {
        const keys = serviceDependencies(leg, producer, verifiedProducers);
        if (!verifiedProducers.has(producer.step)) verifiedProducers.set(producer.step, verifyServiceFallback(producer, keys));
        const { pr, main } = verifiedProducers.get(producer.step);
        const emitted = context["github.event_name"] === "pull_request" ? pr : main;
        assert(["key", "prefix"].includes(output), `${label} needs the emitted service key or prefix`);
        rendered.set(`<${digest}:${output}>`, emitted[output]);
      }
      return `<${digest}:${output}>`;
    });
    return resolved === direct || /^hashFiles\(/u.test(direct) ? `\${{ ${resolved} }}` : resolved;
  });
  const { key, path, "restore-keys": restoreKeys } = entry.step.with;
  let template = resolve(key, entry);
  let unchangedKey;
  if (store) {
    dependencies.push({ producer: store.producer, consumer: entry });
    dependencies.push({ producer: store.checkout, consumer: store.producer });
    // hashFiles starts at github.workspace, independently of working-directory.
    const prefix = store.root ? store.root + "/" : "";
    const inputs = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "patches/**"];
    const hashes = [...template.matchAll(/\$\{\{ hashFiles\(([^)]*)\) \}\}/gu)];
    const message = `${label} needs hashFiles inputs under the bootstrap checkout at ${prefix || "."}`;
    assert.equal(hashes.length, 1, message);
    const [[token, args]] = hashes;
    assert.deepEqual(args.split(",").map(arg => arg.trim()), inputs.map(input => `'${prefix}${input}'`), message);
    const hash = token.replaceAll(`'${prefix}`, "'");
    template = template.replace(token, hash);
    const digest = revision => createHash("sha256").update(hash + revision).digest("hex");
    rendered.set(hash, digest("main"));
    unchangedKey = render(template);
    if (context["github.event_name"] === "pull_request") rendered.set(hash, digest("changed"));
  }
  const prefixes = render(resolve(restoreKeys, entry)).trim().split(/\n\s*/u).filter(Boolean);
  return {
    template, key: render(template), unchangedKey, store,
    path: store ? `pnpm store path ${JSON.stringify(store.settings)}` : render(resolve(path, entry)).trim(),
    prefixes,
    dependencies,
    name: key.match(/^[\w-]+/u)?.[0] ?? dependencies.map(({ producer }) =>
      producer.step.run?.match(/\b[a-z][\w-]*-v\d+-/u)?.[0]).find(Boolean) ?? path,
    runner: resolve(leg.job["runs-on"], entry),
  };
}

function cacheUsers(entries, restore, signature, context, scripts) {
  // pnpm install and the service compiler access their caches implicitly.
  const usesPnpmStore = signature.path.startsWith("pnpm store path ");
  const locations = cachePathTokens(signature.path).map(location =>
    location.replace(/^\$\{\{\s*runner\.temp\s*\}\}\//u, ""));
  return entries.filter(entry => {
    const { step, call, localCall } = entry;
    if (localCall || cacheRestore(step) || cacheSave(step)) return false;
    const run = (step.run ?? "").replaceAll(/^\s*timeout [^\n]*? (?=bash )/gmu, "");
    if (usesPnpmStore || signature.path.split("\n").includes("node_modules")) {
      return call === restore.call && pnpmInstall.test(run);
    }
    if (signature.name.startsWith("services-build-")) {
      const task = actionContext(entry, context)["inputs.task"];
      const saveBuild = actionContext(restore, context)["inputs.task"] === "save-build";
      return (call === restore.call || saveBuild) && task === "build" && /\bpnpm run build:services\b/u.test(run);
    }
    if (call !== restore.call && restore.call) return false;
    if (signature.name.startsWith("infra-tools-")) return /\bscripts\/validate-infra\.sh\b/u.test(run);
    const values = actionContext(entry, context);
    const payload = [run, ...Object.values(stepEnvironment(entry)), ...Object.values(step.with ?? {})].map(value =>
      String(value ?? "").replace(/\$\{\{\s*((?:inputs|matrix)\.[\w.-]+)\s*\}\}/gu, (match, token) =>
        values[token] ?? match)).join("\n");
    const accessed = location => payload.includes(location) || Object.entries(scripts).some(([file, text]) =>
      text.includes(location) && runsFile(run, file));
    return locations.some(accessed);
  });
}

function installRoot(leg, entry) {
  const root = workingRoot(leg, entry);
  const beforeInstall = entry.step.run.split(pnpmInstall)[0];
  const changes = [...beforeInstall.matchAll(/(?:^|[;&(])\s*cd\s+([^\s;&]+)/gmu)];
  if (!changes.length) return root;
  assert(changes.length === 1 && /^[\w.-]+(?:\/[\w.-]+)*$/u.test(changes[0][1]),
    `${leg.label} cannot resolve the pnpm store path after a directory change`);
  return posix.join(root, changes[0][1]);
}

function verifyCacheAccess(leg, signature, entry, scripts) {
  const { context, entries, label } = leg;
  const run = entry.step.run ?? "";
  if (signature.store) {
    const root = installRoot(leg, entry);
    const directory = workingRoot(leg, entry);
    const checkout = entries.slice(0, entries.indexOf(entry)).findLast(item => checkoutAt(item, context, directory));
    assert(checkout && runsWith(checkout, entry, context) &&
      (!entry.call || root === (signature.store.root || ".")), `${label} needs a checkout for its pnpm store path at ${root}`);
    assert.deepEqual(storePathContext(leg, entry, root), signature.store.settings,
      `${label} must use the restored pnpm store path in ${stepLabel(entry)}`);
  }
  if (signature.name.startsWith("infra-tools-")) {
    const message = `${label} must use the restored infrastructure tool path in ${stepLabel(entry)}`;
    const script = scripts["scripts/validate-infra.sh"];
    const fallback = script.match(/CACHE_DIR="\$\{WASALX_INFRA_TOOL_CACHE:-\$\{workspace_root\}\/([^}]+)\}"/u)?.[1];
    const override = stepEnvironment(entry).WASALX_INFRA_TOOL_CACHE ?? context["env.WASALX_INFRA_TOOL_CACHE"];
    const dynamic = entries.slice(0, entries.indexOf(entry)).some(item =>
      reachable(item, context) && /WASALX_INFRA_TOOL_CACHE.*GITHUB_ENV/u.test(item.step.run ?? ""));
    assert(fallback && !dynamic && !/WASALX_INFRA_TOOL_CACHE=/u.test(run) && workingRoot(leg, entry) === ".", message);
    const relative = value => posix.normalize(value.replace(/^\$\{\{\s*github\.workspace\s*\}\}\//u, ""));
    const path = expressionValue(override ? relative(override) : "", actionContext(entry, context));
    assert.equal(typeof path, "string", message);
    assert.equal(relative(path || fallback), relative(signature.path), message);
  }
}

// These actions have explicit modes that build new outputs or check an existing key without consuming a cache.
function expectsCacheReaders(restore, context) {
  const values = actionContext(restore, context);
  if (restore.call?.step.uses === "./.github/actions/ci-pnpm") {
    if (values["inputs.task"] === "install") return restore.step.id === "modules" ||
      (restore.step.id === "store" && values["steps.modules.outputs.cache-hit"] !== "true");
    return restore.step.id === "services" && values["inputs.task"] === "build" &&
      values["inputs.force-build"] !== "true" && ["pull_request", "merge_group"].includes(context["github.event_name"]);
  }
  return restore.call?.step.uses !== "./.github/actions/zammad-compat-image" || values["inputs.seed"] !== "true";
}

function verifyCacheDependencies(signature, context, label) {
  for (const { producer, consumer } of signature.dependencies) {
    assert(runsWith(producer, consumer, context),
      `${label} needs ${stepLabel(producer)} whenever ${stepLabel(consumer)} uses its cache input`);
  }
}

const workspaceInstall = (entry, context) => entry.call?.step.uses === "./.github/actions/ci-pnpm" &&
  actionContext(entry, context)["inputs.task"] === "install" && pnpmInstall.test(entry.step.run ?? "");

const addonStep = ({ step }) => /\.zammad-addon|zammad:(?:fetch|package)|zammad-(?:sidebar-component-harness|image-browser-compat)\.test|scripts\/(?:test-unit\.mjs|hosted-ci\.mjs unit|compare-typescript\.mjs)|pnpm exec tsc/u
  .test([step.run, step["working-directory"]].join("\n")) || step.uses === "./.github/actions/zammad-compat-image";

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
    assert(outputs.get(path)?.some(producer => suppliedFor(producer, entry, context)),
      `${label} needs ${name} at ${path} after the last clean before ${stepLabel(entry) ?? entry.step.run}`);
  };
  const clean = matches => {
    for (const path of outputs.keys()) if (matches(path)) outputs.delete(path);
  };
  const checkDirectory = (directory, entry) => {
    const addon = /^(.*?\.zammad-addon)(?:\/|$)/u.exec(directory);
    if (addon) requireOutput(addon[1], entry, "the pinned add-on");
  };
  for (const entry of entries) {
    if (!reachable(entry, context)) continue;
    if (checkoutStep(entry)) clean(path => cleansCache(entry, { path }, context));
    const run = entry.step.run;
    if (!run || !(addonStep(entry) || pnpmInstall.test(run) || /\b(?:clean|rm)\b|docker', \['buildx'/u.test(run))) continue;
    const root = workingRoot(leg, entry);
    if (workspaceInstall(entry, context)) {
      produce(posix.join(root, "node_modules"), entry);
      continue;
    }
    let directory = root;
    checkDirectory(directory, entry);
    const file = name => posix.join(directory, name);
    const remove = target => {
      const path = /^[\w./-]+$/u.test(target) && !posix.isAbsolute(target) ? file(target) : ".";
      clean(output => pathsOverlap(path, output));
    };
    for (const line of commands(run)) {
      if (line === ")") directory = root;
      if (/^cd\s/u.test(line)) {
        const [target] = words(line.slice(3));
        assert(target && /^[\w./-]+$/u.test(target), `${label} needs a literal checkout directory`);
        directory = posix.join(directory, target);
        checkDirectory(directory, entry);
      }
      const cleanup = /\bgit\s+(?:-C\s+(\S+)\s+)?clean\b/u.exec(line);
      if (cleanup) remove(words(cleanup[1] ?? ".")[0]);
      if (/^rm\s/u.test(line)) {
        for (const target of words(line).slice(1)) if (!target.startsWith("-")) remove(target);
      }
      if (pnpmInstall.test(line) && (supportedStoreInstall(line) ||
          /^(?:COREPACK_ENABLE_NETWORK=0 )?pnpm install --frozen-lockfile$/u.test(line))) {
        checkDirectory(directory, entry);
        produce(file("node_modules"), entry);
      }
      const task = /^pnpm run zammad:(fetch|package)$/u.exec(line)?.[1];
      if (task) {
        requireOutput(file("node_modules"), entry, "workspace dependencies");
        assert.equal(scripts["zammad:fetch"], "node scripts/fetch-zammad-addon.mjs");
        if (task === "package") {
          assert.equal(scripts["zammad:package"], "pnpm run zammad:fetch && node scripts/build-zammad-package.mjs");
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
      const unit = /scripts\/(?:test-unit\.mjs|hosted-ci\.mjs unit)\b/u.test(line);
      const image = entry.call?.step.uses === "./.github/actions/zammad-compat-image" && line.includes("'docker', ['buildx'");
      if (unit || image || /zammad-image-browser-compat\.test\.mjs|scripts\/compare-typescript\.mjs|pnpm exec tsc/u.test(line)) {
        requireOutput(file("node_modules"), entry, "workspace dependencies");
        requireOutput(file("zammad-package"), entry, "the pinned add-on");
      }
      if (unit) {
        for (const source of unitAddonSources) requireOutput(file(source), entry, "the pinned add-on");
        requireOutput(file("build/zammad"), entry, "the built package");
        if (line.includes("scripts/test-unit.mjs")) {
          requireOutput(file(".zammad-addon/node_modules"), entry, "installed add-on dependencies");
        }
      }
    }
  }
}

function verifyWorkspaceOutputs(leg, scripts) {
  const { entries, context, label } = leg;
  if (entries.some(addonStep)) verifyAddonOutputs(leg, scripts);
  const modules = entries.find(entry => entry.step.id === "modules" && cacheRestore(entry.step));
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
    const image = entry.call?.step.uses === "./.github/actions/zammad-compat-image";
    const usesModules = /\bpnpm\s+(?:run|exec)\b/u.test(run) || image ||
      (started && /\b(?:node|npm|npx)\s+(?!--version)/u.test(run));
    if (usesModules) {
      assert(installs.some(install => runsWith(install, entry, context)),
        `${label} needs workspace dependencies after the last clean before ${stepLabel(entry)}`);
    }
  }
}

function verifySeedPrerequisites(leg, signature, restore, save, population, context) {
  const { entries, label } = leg;
  const cacheLabel = `${label} ${signature.name}`;
  if (signature.name.startsWith("infra-tools-")) {
    const index = entries.indexOf(restore);
    assert(population.length === 1 && entries[index + 1] === population[0] && entries[index + 2] === save,
      `${cacheLabel} requires consecutive restore, preparation and save steps`);
  }
  for (const entry of population) {
    const end = save === restore ? entries.length : entries.indexOf(save);
    assert(!entries.slice(entries.indexOf(entry) + 1, end).some(item =>
      (checkoutStep(item) && reachable(item, context)) || cleansCache(item, signature, context)),
    `${cacheLabel} cannot clean or check out again between population and save`);
  }
  const requireBefore = (consumer, matches, name) => {
    const prerequisite = entries.slice(0, entries.indexOf(consumer)).findLast(matches);
    assert(prerequisite && runsWith(prerequisite, consumer, context),
      `${cacheLabel} needs ${name} before and whenever ${stepLabel(consumer)} runs on main pushes`);
    return prerequisite;
  };
  const requireCheckout = consumer => {
    const checkout = requireBefore(consumer, item => checkoutAt(item, context, "."), "checkout of the current tree");
    assert(cacheCheckout(checkout, context, "."), `${cacheLabel} must check out the current tree before ${stepLabel(consumer)}`);
  };
  const required = new Set([restore, save, ...population, ...signature.dependencies.map(({ producer }) => producer)]);
  for (const entry of required) {
    if (checkoutStep(entry)) continue;
    requireCheckout(entry);
    const run = entry.step.run ?? "";
    if (/\b(?:node|pnpm)\s/u.test(run)) requireBefore(entry, item => nodeSetup(item.step), "setup-node");
    const action = entry.call?.step.uses;
    const usesWorkspace = /\bpnpm run\b/u.test(run) || action === "./.github/actions/zammad-compat-image" ||
      (action === "./.github/actions/ci-chromium" && /\bnode\s/u.test(run));
    if (usesWorkspace) {
      const install = requireBefore(entry, item => workspaceInstall(item, context), "workspace dependency installation");
      requireCheckout(install);
    }
    if (action === "./.github/actions/zammad-compat-image" && run.includes("'docker', ['buildx'")) {
      const fetch = requireBefore(entry, item => /\bpnpm run zammad:fetch\b/u.test(item.step.run ?? ""), "pinned add-on fetch");
      requireBefore(fetch, item => nodeSetup(item.step), "setup-node");
      const builder = requireBefore(entry, item => item.call === entry.call &&
        item.step.uses?.startsWith("docker/setup-buildx-action@"), "BuildKit setup");
      const installer = requireBefore(builder, item => item.call === entry.call &&
        item.step.uses === "./.github/actions/ci-buildx", "Buildx installation");
      const prepare = entries.find(item => item.call === installer && item.step.run?.includes("scripts/release/prepare-buildx-cache.sh"));
      assert(prepare && runsWith(prepare, installer, context),
        `${cacheLabel} needs Buildx archive preparation before BuildKit setup`);
    }
  }
}

function selectionContext(workflow, event) {
  const values = { ...eventContext(event), "github.ref": mainRef, "github.repository": mainRepository };
  const selection = workflow.jobs["seed-selection"];
  const select = selection.steps.find(step => step.id === "select");
  assert.equal(conditionResult(selection.if, values), true, `seed-selection must run on ${event}`);
  assert(select && conditionResult(select.if, values) === true, `seed-selection must run select on ${event}`);
  const leg = { workflow, job: selection, context: values, label: "seed-selection" };
  assert.equal(workingRoot(leg, { step: select }), ".", "seed-selection must run select from the checkout root");
  const checkout = { step: selection.steps[0] };
  assert(cacheCheckout(checkout, values, ".") && runsWith(checkout, { step: select }, values) &&
    selection.steps.indexOf(select) > 0, `seed-selection needs the current tree before select on ${event}`);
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
    if (leg.context["github.event_name"] !== "push" || leg.context["github.ref"] !== mainRef) continue;
    const { context } = leg;
    for (const restore of entries.filter(({ step }) => cacheRestore(step))) {
      const values = actionContext(restore, context);
      const pnpm = restore.call?.step.uses === "./.github/actions/ci-pnpm";
      const saves = entries.filter(entry => cacheSave(entry.step) && entry.call === restore.call &&
        (entry === restore || entry.step.with.key === restore.step.with.key ||
          expression(entry.step.with.key) === `steps.${restore.step.id}.outputs.cache-primary-key`));
      const seedWriter = pnpm ? (values["inputs.task"] === "install" && values["inputs.seed-dependencies"] === "true" &&
        ["modules", "store"].includes(restore.step.id)) ||
        (values["inputs.task"] === "save-build" && restore.step.id === "existing-build")
        : restore.call ? values["inputs.seed"] === "true" : leg.workflow === seed;
      if (values[hitKey(restore)] === "true" ||
          (pnpm && restore.step.id === "store" && values["steps.modules.outputs.cache-hit"] === "true")) {
        assert(!saves.some(entry => entry !== restore && reachable(entry, context)), `${label} saves only on a miss`);
        continue;
      }
      if (!seedWriter && !(reachable(restore, context) && saves.some(entry => reachable(entry, context)))) continue;
      const signature = cacheSignature(leg, restore, verifiedProducers);
      const cacheLabel = `${label} ${signature.name}`;
      const save = saves.find(entry => runsWith(entry, restore, context));
      assert(save, `${cacheLabel} needs a main writer on a cache miss`);
      const lookup = lookupOnly(restore, context);
      assert.notEqual(lookup, undefined, `${cacheLabel} cannot resolve lookup-only on a main-push miss`);
      assert(runsWith(restore, save, context) && (save === restore || entries.indexOf(restore) < entries.indexOf(save)),
        `${cacheLabel} needs a restore before saving on main pushes`);
      if (save !== restore) {
        const hit = cacheOutcome(context, restore, "true");
        assert(!reachable(save, hit), `${cacheLabel} saves only on a miss`);
      }
      const saved = cacheSignature(leg, save, verifiedProducers);
      assert.deepEqual([saved.path, saved.key, saved.template], [signature.path, signature.key, signature.template],
        `${cacheLabel} saves its restored path and key`);
      verifyCacheDependencies(signature, context, cacheLabel);
      verifyCacheDependencies(saved, context, cacheLabel);
      const population = cacheUsers(entries, restore, signature, context, scripts).filter(entry =>
        entries.indexOf(entry) < (save === restore ? entries.length : entries.indexOf(save)) &&
        (lookup || entries.indexOf(entry) > entries.indexOf(restore)));
      assert(population.length, `${cacheLabel} needs cache population before saving`);
      for (const entry of population) {
        assert(runsWith(entry, save, context), `${cacheLabel} needs ${stepLabel(entry)} for cache population on main pushes`);
        verifyCacheAccess(leg, signature, entry, scripts);
      }
      verifySeedPrerequisites(leg, signature, restore, save, population, context);
      writers.push(saved);
    }
  }

  // Report broken PR consumers before maintenance runs that read the same cache.
  const prReader = leg => leg.context["github.event_name"] === "pull_request";
  for (const leg of legs.toSorted((a, b) => Number(prReader(b)) - Number(prReader(a)))) {
    const { entries, label, context } = leg;
    const downloads = [];
    const expected = [];
    for (const restore of entries.filter(({ step }) => cacheRestore(step))) {
      const download = lookupOnly(restore, context) === false && reachable(restore, context);
      const reads = expectsCacheReaders(restore, context);
      if (!download && !reads) continue;
      const signature = cacheSignature(leg, restore, verifiedProducers);
      if (download) downloads.push({ restore, signature });
      if (!reads) continue;
      const readers = cacheUsers(entries, restore, signature, context, scripts).filter(reader => reachable(reader, context));
      if (signature.store && download) {
        assert(readers.some(reader => installRoot(leg, reader) === (signature.store.root || ".")),
          `${label} needs an install using its bootstrap store path in the checked-out tree`);
      }
      for (const reader of readers) expected.push({ reader, signature, scope: restore.call });
    }
    for (const { signature } of downloads) {
      verifyCacheDependencies(signature, context, `${label} ${signature.name}`);
      assert(writers.some(writer => writer.path === signature.path && writer.runner === signature.runner &&
        (!signature.store || writer.key === signature.unchangedKey) &&
        writer.template === signature.template && (writer.key === signature.key || signature.prefixes.length > 0) &&
        signature.prefixes.every(prefix => writer.key.startsWith(prefix) && signature.key.startsWith(prefix) &&
          writer.key.length > prefix.length && signature.key.length > prefix.length)),
      `${label} ${signature.name} needs a compatible main writer for its key inputs, runtime and cache path`);
    }
    for (const { reader, signature, scope } of expected) {
      verifyCacheAccess(leg, signature, reader, scripts);
      const before = entries.slice(0, entries.indexOf(reader));
      const lastClean = before.findLastIndex(entry => cleansCache(entry, signature, context));
      assert(downloads.some(({ restore, signature: downloaded }) =>
        downloaded.key === signature.key && downloaded.path === signature.path &&
        restore.call === scope && before.indexOf(restore) > lastClean && runsWith(restore, reader, context)),
      `${label} needs ${stepLabel(reader)} to have a preceding downloading restore for ${signature.name}`);
    }
    verifyWorkspaceOutputs(leg, packageScripts);
  }
}

const cacheContractRegressions = [
  ["a clean checkout after dependency seeding but before lint", /seed-caches.*workspace dependencies/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
    steps.splice(steps.findIndex(step => step.id === "pnpm") + 1, 0, structuredClone(steps[0]));
  }],
  ["a PR cleanup before the last workspace consumer", /checks.*workspace dependencies/u, workflows => {
    const { steps } = workflows["ci.yml"].jobs.checks;
    const index = steps.findIndex(step => step.run === "pnpm exec tsc --noEmit");
    assert(index > 0);
    steps.splice(index, 0, { if: "github.event_name == 'pull_request' && matrix.mode == 'typecheck'", run: "git clean -ffdx" });
  }],
  ["a clean after fetching the pinned add-on", /seed-zammad-cache.*pinned add-on/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
    steps.splice(-1, 0, structuredClone(steps[0]), { uses: "./.github/actions/ci-pnpm" });
  }],
  ["unary negation of the cache output before equality", /seed-caches.*eslint.*restore/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
    steps.find(step => step.id === "eslint-cache").if = "${{ !steps.workflow-tool-cache.outputs.cache-hit == true }}";
  }],
  ...["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "patches/**"].map(input => [
    "an unqualified comparison hash input " + input, /typescript-comparison.*hashFiles.*checkout/u, workflows => {
      const restore = workflows["typescript-comparison.yml"].jobs["typescript-comparison"].steps.find(cacheRestore);
      restore.with.key = restore.with.key.replace("'candidate/" + input + "'", "'" + input + "'");
    },
  ]),
  ["an intervening assignment to the exported store path", /typescript-comparison.*PNPM_STORE_PATH/u, workflows => {
    const { steps } = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    steps.splice(steps.findIndex(cacheRestore), 0, { run: 'echo "PNPM_STORE_PATH=$RUNNER_TEMP/other-store" >> "$GITHUB_ENV"' });
  }],
  ["a PR checkout cleaning restored infrastructure tools", /infra-validate.*pull_request.*restore.*infra-tools/u, workflows => {
    const { steps } = workflows["ci.yml"].jobs["infra-validate"];
    const checkout = { ...steps[0], if: "github.event_name == 'pull_request'" };
    steps.splice(steps.findIndex(cacheRestore) + 1, 0, checkout);
  }],
  ...["step", "job", "workflow"].map(scope => [
    `a selector running below the checkout via ${scope} settings`, /seed-selection.*checkout root/u, workflows => {
      const workflow = workflows["cache-seed.yml"];
      const job = workflow.jobs["seed-selection"];
      if (scope === "step") job.steps.find(step => step.id === "select")["working-directory"] = "scripts";
      else if (scope === "job") job.defaults = { run: { "working-directory": "scripts" } };
      else {
        workflow.defaults.run["working-directory"] = "scripts";
        for (const seed of ["seed-caches", "seed-zammad-cache"]) {
          workflow.jobs[seed].defaults = { run: { "working-directory": "." } };
        }
      }
    },
  ]),
  ["a miss compared to boolean false in the ESLint restore guard", /seed-caches.*eslint.*restore/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
    steps.find(step => step.id === "eslint-cache").if = "steps.workflow-tool-cache.outputs.cache-hit != false";
  }],
  ["a quoted store override during dependency population", /seed-caches.*store path/u, (_workflows, actions) => {
    const { steps } = actions["./.github/actions/ci-pnpm"].runs;
    const install = steps.find(step => step.run?.includes("pnpm install"));
    install.run = install.run.replace("--fetch-retries=2", "'--store-dir' .elsewhere --fetch-retries=2");
  }],
  ["a quoted store option on the candidate reader", /typescript-comparison.*store path/u, workflows => {
    const { steps } = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    const candidate = steps.find(step => step.id === "compare");
    candidate.run = candidate.run.replace("pnpm install", 'pnpm install "--store-dir=.elsewhere"');
  }],
  ["a missing store fallback after a lockfile change", /pnpm-.*main writer/u, (_workflows, actions) => {
    const { steps } = actions["./.github/actions/ci-pnpm"].runs;
    delete steps.find(step => step.id === "store").with["restore-keys"];
  }],
  ["a missing comparison store fallback after a lockfile change", /typescript-comparison.*pnpm-.*main writer/u, workflows => {
    const { steps } = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    delete steps.find(cacheRestore).with["restore-keys"];
  }],
  ["a clean checkout between infrastructure preparation and save", /infra-tools.*consecutive/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
    const index = steps.findIndex(step => step.id === "infra-tool-cache");
    steps.splice(index + 2, 0, structuredClone(steps[0]));
  }],
  ["a skipped seed selector on main pushes", /seed-selection.*select.*push/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-selection"];
    steps.find(step => step.id === "select").if = "github.event_name == 'schedule'";
  }],
  ["an ESLint miss after a workflow tool hit", /seed-caches.*eslint.*restore/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
    steps.find(step => step.id === "eslint-cache").if = "steps.workflow-tool-cache.outputs.cache-hit != 'true'";
  }],
  ["a service dependency exported from the wrong output of pnpm", /service.*dependency/iu, (_workflows, actions) => {
    actions["./.github/actions/ci-pnpm"].outputs["dependency-key"].value = "${{ steps.pnpm.outputs.store }}";
  }],
  ["a service build environment bound to the wrong input", /service.*dependency/iu, (_workflows, actions) => {
    const key = actions["./.github/actions/ci-pnpm"].runs.steps.find(step => step.id === "build-key");
    key.env.DEPENDENCY_KEY = "${{ inputs.seed-dependencies }}";
  }],
  ["identical SHA templates without an ESLint fallback", /checks.*eslint.*main writer/u, workflows => {
    for (const job of [workflows["ci.yml"].jobs.checks, workflows["cache-seed.yml"].jobs["seed-caches"]]) {
      delete job.steps.find(step => step.id === "eslint-cache").with["restore-keys"];
    }
  }],
  ["a candidate install using a different store option", /typescript-comparison.*store path/u, workflows => {
    const { steps } = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    const candidate = steps.find(step => step.id === "compare");
    candidate.run = candidate.run.replace("pnpm install", "pnpm install --store-dir .other-store");
  }],
  ["a candidate install in the baseline checkout", /typescript-comparison.*store path/u, workflows => {
    const { steps } = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    steps.find(step => step.id === "compare")["working-directory"] = "baseline";
  }],
  ["an install-only store environment override", /store path/u, (_workflows, actions) => {
    const install = actions["./.github/actions/ci-pnpm"].runs.steps.find(step => step.run?.includes("pnpm install"));
    install.env.npm_config_store_dir = ".other-store";
  }],
  ["an infrastructure population path override", /seed-zammad-cache.*infrastructure.*path/u, workflows => {
    const { steps } = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
    steps.find(step => step.run?.includes("validate-infra.sh")).env = { WASALX_INFRA_TOOL_CACHE: "elsewhere" };
  }],
  ["a nested nightly Buildx reader without a download", /zammad-compatibility.*preceding.*restore.*buildx/u, (_workflows, actions) => {
    const restore = actions["./.github/actions/ci-buildx"].runs.steps.find(cacheRestore);
    restore.if = "github.workflow != 'nightly-install'";
  }],
  ["an orphaned store prefix in another workflow", /typescript-comparison.*main writer/u, workflows => {
    const job = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    const restore = job.steps.find(cacheRestore);
    restore.with.key = restore.with.key.replace(/^pnpm-/u, "pnpm-v2-");
    restore.with["restore-keys"] = restore.with["restore-keys"].replace(/^pnpm-/u, "pnpm-v2-");
  }],
  ["a mismatched runtime in the module seed", /(?:compatibility|rehearse).*pnpm-modules.*main writer/u, workflows => {
    const seed = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
    seed.steps.find(nodeSetup).with["node-version"] = "24.99.0";
  }],
  ["a later infrastructure reader missing its PR restore", /infra-validate.*Validate infrastructure.*restore/u, workflows => {
    const job = workflows["ci.yml"].jobs["infra-validate"];
    const scheduleOnly = "github.event_name == 'schedule'";
    job.steps.find(cacheRestore).if = scheduleOnly;
    job.steps.find(step => step.name === "Prepare pinned infrastructure tools").if = scheduleOnly;
  }],
  ["a Buildx writer without archive preparation on pushes", /seed-zammad-cache.*buildx.*population/u, (_workflows, actions) => {
    const prepare = actions["./.github/actions/ci-buildx"].runs.steps.find(step => step.run?.includes("prepare-buildx-cache.sh"));
    prepare.if = "github.event_name == 'schedule'";
  }],
  ["a service cache writer without its build on pushes", /(?:seed-caches|typecheck).*services-build.*population/u, (_workflows, actions) => {
    const build = actions["./.github/actions/ci-pnpm"].runs.steps.find(step => step.name === "Build services");
    build.if += " && github.event_name == 'schedule'";
  }],
  ["a service fallback output that differs from the key prefix", /service.*fallback.*prefix/iu, (_workflows, actions) => {
    const key = actions["./.github/actions/ci-pnpm"].runs.steps.find(step => step.id === "build-key");
    key.run = key.run.replace("prefix=%s", "prefix=legacy-%s");
  }],
  ["a different configured store path in the comparison job", /typescript-comparison.*main writer.*cache path/u, workflows => {
    const job = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    job.env.npm_config_store_dir = "/tmp/isolated-pnpm-store";
  }],
  ["a Zammad restore restricted to the seed", /zammad-compatibility.*preceding.*restore/u, (_workflows, actions) => {
    actions["./.github/actions/zammad-compat-image"].runs.steps.find(step => step.id === "layers").if = "inputs.seed == 'true'";
  }],
  ["a lookup-only service restore on PRs", /checks.*preceding.*restore.*services-build/u, (_workflows, actions) => {
    actions["./.github/actions/ci-pnpm"].runs.steps.find(step => step.id === "services").with["lookup-only"] = true;
  }],
  ["a seed checkout skipped on main pushes", /seed-zammad-cache.*checkout/u, workflows => {
    const seed = workflows["cache-seed.yml"].jobs["seed-zammad-cache"];
    seed.steps.find(step => step.uses?.startsWith("actions/checkout@")).if = "github.event_name == 'schedule'";
  }],
];

async function readCacheContractInputs() {
  const configs = new Set([".npmrc", "package.json", "pnpm-workspace.yaml"]);
  const files = execFileSync("git", ["ls-files", "-z", "--", "*.sh", ...configs], {
    cwd: repository, encoding: "utf8",
  }).split("\0").filter(Boolean);
  const [workflows, actions, sources] = await Promise.all([readWorkflows(), readLocalActions(), Promise.all(files.map(read))]);
  const scriptFiles = {};
  const configFiles = {};
  for (const [index, file] of files.entries()) {
    (configs.has(file) ? configFiles : scriptFiles)[file] = sources[index];
  }
  return [workflows, actions, scriptFiles, configFiles];
}

test("active CI cache restores and their readers have complete main writers", async () => {
  assertWorkflowCacheContracts(...await readCacheContractInputs());
});

for (const [name, diagnostic, mutate] of cacheContractRegressions) {
  test("cache contracts reject " + name, async () => {
    const [workflows, actions, scripts, configs] = await readCacheContractInputs();
    mutate(workflows, actions);
    assert.throws(() => assertWorkflowCacheContracts(workflows, actions, scripts, configs), diagnostic);
  });
}

test("Actions compares cache-hit outputs as strings or coerces mixed operands to numbers", () => {
  const literals = ["false", "true", "'false'", "'true'", "0", "1"];
  for (const [hit, expected] of [
    ["", [true, false, false, false, true, false]],
    ["false", [false, false, true, false, false, false]],
    ["true", [false, false, false, true, false, false]],
    ["1", [false, true, false, false, false, true]],
  ]) {
    const values = { "steps.cache.outputs.cache-hit": hit };
    for (const [index, literal] of literals.entries()) {
      assert.equal(conditionResult("steps.cache.outputs.cache-hit == " + literal, values), expected[index], hit + " == " + literal);
      assert.equal(conditionResult(literal + " != steps.cache.outputs.cache-hit", values), !expected[index], literal + " != " + hit);
    }
  }
});

async function addonFixture(file, job) {
  const [workflows, actions, , configs] = await readCacheContractInputs();
  const { steps } = workflows[file].jobs[job];
  const check = () => {
    const leg = cacheLegs(workflows, actions, []).find(item => item.job === workflows[file].jobs[job]);
    assert(leg, job);
    verifyWorkspaceOutputs(leg, JSON.parse(configs["package.json"]).scripts);
  };
  return { steps, check };
}

test("a workspace reinstall cannot replace the sidebar add-on checkout", async () => {
  const { steps, check } = await addonFixture("zammad-compatibility.yml", "source-checks");
  const fetch = steps.find(step => step.run === "pnpm run zammad:fetch");
  const index = steps.indexOf(fetch) + 1;
  steps.splice(index, 0, structuredClone(steps[0]), { uses: "./.github/actions/ci-pnpm" });
  assert.throws(check, /source-checks.*pinned add-on/u);
  steps.splice(index + 2, 0, structuredClone(fetch));
  check();
});

test("the sidebar harness needs its own install even after a successful refetch", async () => {
  const { steps, check } = await addonFixture("zammad-compatibility.yml", "source-checks");
  const install = steps.find(step => step["working-directory"]?.startsWith(".zammad-addon/"));
  steps.splice(steps.indexOf(install) + 1, 0, { run: "git clean -ffdx" },
    { uses: "./.github/actions/ci-pnpm" }, { run: "pnpm run zammad:fetch" });
  assert.throws(check, /source-checks.*sidebar dependencies/u);
  steps.splice(-1, 0, structuredClone(install));
  check();
});

test("a comparison cleanup cannot borrow the other checkout's add-on", async () => {
  const { steps, check } = await addonFixture("typescript-comparison.yml", "typescript-comparison");
  const at = steps.findIndex(step => step.id === "compare") + 1;
  const clean = { "working-directory": "baseline", run: "git clean -ffdx" };
  steps.splice(at, 0, clean);
  check();
  clean["working-directory"] = "candidate";
  assert.throws(check, /typescript-comparison.*pinned add-on/u);
  const restore = { "working-directory": "candidate", run: "pnpm install --frozen-lockfile --fetch-retries=2\npnpm run zammad:package" };
  steps.splice(at + 1, 0, restore);
  check();
  restore.run = restore.run.replace("zammad:package", "zammad:fetch");
  assert.throws(check, /typescript-comparison.*built package/u);
  restore.run = restore.run.replace("zammad:fetch", "zammad:package");
  const unit = steps.at(-1);
  unit.run = unit.run.replace("node scripts/test-unit.mjs", "rm -rf .zammad-addon/node_modules\nnode scripts/test-unit.mjs");
  assert.throws(check, /typescript-comparison.*installed add-on dependencies/u);
});

test("direct add-on installs remain checked in a job without a cache action", () => {
  const steps = [
    { uses: "actions/checkout@v7", with: { path: "work" } },
    { run: "pnpm install --frozen-lockfile\npnpm run zammad:package" },
    { run: "git clean -ffdx", if: "github.event_name == 'push'" },
    { run: "cd .zammad-addon\npnpm install --frozen-lockfile" },
  ];
  const job = { steps, defaults: { run: { "working-directory": "work" } } };
  const workflows = { "fixture.yml": { on: { pull_request: null }, jobs: { direct: job } } };
  const check = () => {
    const [leg] = cacheLegs(workflows, {}, []);
    assert(leg, "direct add-on consumer must be inspected");
    verifyWorkspaceOutputs(leg, { "zammad:package": "pnpm run zammad:fetch && node scripts/build-zammad-package.mjs",
      "zammad:fetch": "node scripts/fetch-zammad-addon.mjs" });
  };
  check();
  delete steps[2].if;
  assert.throws(check, /direct.*pinned add-on/u);
  steps.splice(3, 0, structuredClone(steps[1]));
  check();
});

test("a workspace reinstall after checkout supplies subsequent seed readers", async () => {
  const [workflows, actions, scripts, configs] = await readCacheContractInputs();
  const { steps } = workflows["cache-seed.yml"].jobs["seed-caches"];
  const install = steps.findIndex(step => step.id === "pnpm");
  steps.splice(install + 1, 0, structuredClone(steps[0]), { uses: steps[install].uses, id: "reinstall" });
  const comparison = workflows["typescript-comparison.yml"].jobs["typescript-comparison"].steps;
  comparison.splice(comparison.findIndex(cacheRestore), 0,
    { if: "github.event_name == 'push'", run: 'echo "PNPM_STORE_PATH=elsewhere" >> "$GITHUB_ENV"' },
    { run: 'echo "UNRELATED=ok" >> "$GITHUB_ENV"' });
  assertWorkflowCacheContracts(workflows, actions, scripts, configs);
});

test("Actions negates an operand before equality unless parentheses group the comparison", () => {
  const key = "steps.cache.outputs.cache-hit";
  for (const hit of ["", "false", "true"]) {
    const context = { [key]: hit };
    assert.equal(conditionResult("!" + key + " == true", context), hit === "");
    assert.equal(conditionResult("(!" + key + ") == true", context), hit === "");
    assert.equal(conditionResult("!(" + key + " == true)", context), true);
    assert.equal(conditionResult("true == !" + key, context), hit === "");
    assert.equal(conditionResult("!!" + key + " != false", context), hit !== "");
  }
  assert.equal(conditionResult("!" + key + " == true", {}), undefined);
});

test("the comparison store matches main exactly before a lockfile change and by prefix afterwards", async () => {
  const [workflows, actions, , configs] = await readCacheContractInputs();
  const legs = cacheLegs(workflows, actions, checkedInStoreSettings(configs));
  const main = legs.find(leg => leg.file === "cache-seed.yml" && leg.label.includes(":seed-caches (push,"));
  const pr = legs.find(leg => leg.file === "typescript-comparison.yml");
  const writer = main.entries.find(entry => entry.step.id === "store");
  const reader = pr.entries.find(entry => cacheRestore(entry.step));
  const producers = new Map();
  const saved = cacheSignature(main, writer, producers);
  const download = cacheSignature(pr, reader, producers);
  assert.equal(download.unchangedKey, saved.key);
  assert.notEqual(download.key, saved.key);
  assert(download.prefixes.some(prefix => saved.key.startsWith(prefix) && download.key.startsWith(prefix)));
});

test("only a reachable clean overlapping the cache invalidates a reader download", async () => {
  const [workflows, actions, scripts, configs] = await readCacheContractInputs();
  const { steps } = workflows["ci.yml"].jobs["infra-validate"];
  const restore = steps.find(cacheRestore);
  const checkout = steps[0];
  const signature = { path: restore.with.path };
  const pr = eventContext("pull_request");
  const cleans = step => cleansCache({ step }, signature, pr);
  assert(cleans(checkout));
  assert(cleans({ run: "git clean -ffdx" }));
  assert(!cleans({ ...checkout, if: "github.event_name == 'push'" }));
  assert(!cleans({ ...checkout, with: { clean: false } }));
  assert(!cleans({ ...checkout, with: { path: "unrelated" } }));
  assert(!cleansCache({ step: checkout }, { path: "${{ runner.temp }}/tools" }, pr));
  steps.splice(steps.indexOf(restore) + 1, 0, structuredClone(checkout), structuredClone(restore));
  assertWorkflowCacheContracts(workflows, actions, scripts, configs);
});

test("selector directory precedence allows an explicit checkout root", async () => {
  const workflow = parse(await read(".github/workflows/cache-seed.yml"));
  const job = workflow.jobs["seed-selection"];
  workflow.defaults.run["working-directory"] = "scripts";
  job.defaults = { run: { "working-directory": "./" } };
  selectionContext(workflow, "push");
  job.defaults.run["working-directory"] = "scripts";
  job.steps.find(step => step.id === "select")["working-directory"] = ".";
  selectionContext(workflow, "push");
});

test("pnpm installs allow literal cache flags and reject unproven arguments", () => {
  const install = 'pnpm install "--frozen-lockfile" --fetch-retries=2';
  assert(supportedStoreInstall(install));
  assert(supportedStoreInstall(install + ' --cache-dir "$PNPM_CACHE_DIR"'));
  for (const extra of ['"--store-dir=.elsewhere"', "'--store-dir' .elsewhere", '--store-"dir"=elsewhere', '"$EXTRA"']) {
    assert(!supportedStoreInstall(install + " " + extra), extra);
  }
});

test("a repository-relative pnpm store differs across checkout locations", async () => {
  const [workflows, actions, scripts, configs] = await readCacheContractInputs();
  configs["pnpm-workspace.yaml"] += "\nstoreDir: .pnpm-store\n";
  assert.throws(() => assertWorkflowCacheContracts(workflows, actions, scripts, configs),
    /typescript-comparison.*main writer.*cache path/u);
});

test("a conditional cache lookup does not supply files on a reader miss", async () => {
  const [workflows, actions, scripts, configs] = await readCacheContractInputs();
  const restore = actions["./.github/actions/ci-pnpm"].runs.steps.find(step => step.id === "services");
  restore.with["lookup-only"] = "${{ steps.modules.outputs.cache-hit != 'true' }}";
  assert.throws(() => assertWorkflowCacheContracts(workflows, actions, scripts, configs),
    /checks.*preceding.*restore.*services-build/u);
});

test("nested calls keep independent cache results and inherit only explicitly passed inputs", () => {
  const outer = "./.github/actions/outer";
  const inner = "./.github/actions/inner";
  const actions = {
    [outer]: { inputs: { mode: {} }, runs: { steps: [{ uses: inner, with: { mode: "${{ inputs.mode }}" } }] } },
    [inner]: { inputs: { mode: {} }, runs: { steps: [
      { uses: "actions/cache/restore@v6", id: "cache", with: { path: "files", "restore-keys": "files-" } },
      { if: "steps.cache.outputs.cache-hit != 'true'", run: "prepare" },
    ] } },
  };
  const entries = expandedSteps(["first", "second"].map(mode => ({ uses: outer, with: { mode } })), actions);
  const readers = entries.filter(({ step }) => step.run);
  const results = cacheScenarios(entries, {}).map(context => readers.map(entry => {
    const values = actionContext(entry, context);
    return [values["inputs.mode"], values["steps.cache.outputs.cache-hit"]];
  }));
  const outcomes = ["", "true", "false"];
  assert.deepEqual(results, outcomes.flatMap(left => outcomes.map(right => [["first", left], ["second", right]])));
});

test("service-build cache pins follow active composite steps and matrix rows", () => {
  const action = "./.github/actions/fixture";
  const actions = { [action]: parse(`
inputs:
  task: {default: install}
  force-build: {default: 'false'}
  dependency-key: {}
outputs:
  dependency-key:
    value: \${{ steps.key.outputs.key }}
runs:
  using: composite
  steps:
    - id: key
      if: inputs.task == 'install'
      run: node --version
    - uses: actions/cache/restore@v6
      if: inputs.task == 'build' && inputs.force-build != 'true' && github.event_name == 'pull_request'
      with:
        key: services-build-v1-\${{ inputs.dependency-key }}
`) };
  const job = parse(`
if: github.event_name == 'schedule' || (github.event_name == 'pull_request' && needs.changes.outputs.checks != 'false')
strategy:
  matrix:
    include:
      - {reads: yes, node: &node '24.13.1'}
      - {reads: no, node: '24.22.3'}
      - {reads: yes, node: *node}
steps:
  - uses: actions/setup-node@v7
    with: {node-version: "\${{ matrix.node }}"}
  - uses: ${action}
    id: install
  - uses: ${action}
    with:
      task: build
      force-build: \${{ matrix.reads == 'no' }}
      dependency-key: \${{ steps.install.outputs.dependency-key }}
`);
  const contexts = ["schedule", "pull_request"].map(eventContext);
  const pins = () => serviceBuildPins(job, contexts, actions, "fixture");
  assert.deepEqual(pins(), ["24.13.1"]);
  const direct = structuredClone(job);
  for (const row of direct.strategy.matrix.include) row.forced = String(row.reads === "no");
  direct.steps.at(-1).with["force-build"] = "${{ matrix.forced }}";
  assert.deepEqual(serviceBuildPins(direct, contexts, actions, "direct matrix input"), ["24.13.1"]);
  const [setup, install, build] = job.steps;
  job.if = "github.event_name == 'schedule'";
  assert.deepEqual(pins(), []);
  delete job.if;
  job.steps = [install, setup, build];
  assert.throws(pins, /needs setup-node before and whenever key/u);
  job.steps = [setup, install, build];
  setup.if = "matrix.reads == 'no'";
  assert.throws(pins, /needs one setup-node/u);
  setup.if = "needs.changes.outputs.extra == 'true'";
  assert.throws(pins, /needs setup-node whenever/u);
});

test("cache checks use the reader's guard and the inner seed step's guard", () => {
  const action = "./.github/actions/fixture";
  const actions = { [action]: { inputs: { path: {} }, runs: { steps: [
    { run: 'grep needle "$CACHE_FILE"', env: { CACHE_FILE: "${{ inputs.path }}" }, if: "matrix.mode == 'lint'" },
    { id: "runtime", run: "node --version" },
  ] } } };
  const restore = { id: "cache", uses: "actions/cache/restore@v6", with: { path: ".git/hosted-eslint-cache" }, if: "matrix.mode == 'lint'" };
  const log = { run: "echo 'starting lint'" };
  const call = { uses: action, with: { path: restore.with.path } };
  const entries = expandedSteps([restore, log, call], actions);
  const signature = { path: restore.with.path, name: "eslint-" };
  const readers = cacheUsers(entries, entries[0], signature, {}, {});
  assert.deepEqual(readers.map(entry => entry.step), [actions[action].runs.steps[0]]);
  assert.deepEqual(effectiveConditions(entries[0]), effectiveConditions(readers[0]));
  for (const step of actions[action].runs.steps) {
    delete step.if;
    const entry = entries.find(item => item.step === step);
    assertSeedStep(entry, "runs on main pushes");
    step.if = "github.event_name == 'schedule'";
    assert.throws(() => assertSeedStep(entry, "runs on main pushes"), /runs on main pushes/u);
  }
});

test("PR runner slots bound each group's queue and isolate non-PR runs", async () => {
  const directory = ".github/workflows";
  const files = (await readdir(join(repository, directory))).filter(file => /\.ya?ml$/u.test(file));
  const ci = parse(await read(directory + "/ci.yml")).jobs;
  const locks = new Set(["ci.yml:publish", "main-image-aliases.yml:aliases", "nightly-install.yml:nightly-guard"]);
  const coreOrder = [0, 4, 2, 5, 1];
  assert.equal(coreOrder.length, ci.checks.strategy.matrix.include.length);
  const appSlots = order => order.map(slot => "app-" + slot);
  const index = "format('wasalx-pr-app-{0}', fromJSON('" + JSON.stringify(coreOrder) + "')[strategy.job-index])";
  const queues = new Map(Object.entries({
    "ci.yml:checks": [appSlots(coreOrder), "core-checks", index],
    "ci.yml:changes": [["control"], "changes"],
    "ci.yml:workflow-lint": [["app-3"], "workflow-lint"],
    "ci.yml:portal-http": [["app-6"]],
    "ci.yml:infra-validate": [["app-8"], "infra-validate"],
    "ci.yml:dev-install-dryrun": [["app-8"], "dev-install-dryrun"],
    "ci.yml:dependency-review": [["control"]],
    "ci.yml:ci-gate": [["control"], "ci-gate"],
    "typescript-comparison.yml:typescript-comparison": [["typescript-comparison"]],
    "clamav-runtime.yml:clamav-runtime": [["clamav"], "clamav"],
    "privacy.yml:privacy-scan": [["app-9"]],
  }));
  const fullSuiteQueues = new Map(Object.entries({
    "ci.yml:integration": "postgres",
    "ci.yml:integration-coverage": "integration-coverage",
    "ci.yml:portal-browser-build": "portal-browser-build",
    "ci.yml:portal-integration": "portal-integration",
    "ci.yml:platform-operator-e2e": "platform-operator-e2e",
    "ci.yml:storybook": "storybook",
    "ci.yml:keycloak-identity": "keycloak-identity",
    "zammad-compatibility.yml:source-checks": "zammad-source-checks",
    "zammad-compatibility.yml:database-upgrade": "zammad-upgrade",
  }));
  const slotUsers = new Map();
  const jobDependencies = new Map();
  for (const file of files) {
    const { jobs, on } = parse(await read(join(directory, file)));
    for (const [id, job] of Object.entries(jobs)) {
      const name = file + ":" + id;
      jobDependencies.set(name, [job.needs ?? []].flat().map(need => file + ":" + need));
      if (job.uses) assert.equal(job["runs-on"], undefined, name);
      else assert(job["runs-on"], name + " must run on a runner or call a reusable workflow");
      if (locks.has(name)) continue;
      if (name === "zammad-compatibility.yml:compatibility") {
        assert.deepEqual(job.concurrency, {
          group: "${{ github.event_name == 'pull_request' && 'wasalx-pr-zammad-browser' || format('non-pr-zammad-compatibility-{0}-{1}', github.run_id, strategy.job-index) }}",
          queue: "max",
        });
        slotUsers.set("zammad-browser", [{ job: name, pending: 1 }]);
        continue;
      }
      if (fullSuiteQueues.has(name)) {
        const suffix = job.strategy ? "{0}-{1}', github.run_id, strategy.job-index" : "{0}', github.run_id";
        const group = "${{ format('non-pr-" + fullSuiteQueues.get(name) + "-" + suffix + ") }}";
        assert.deepEqual(job.concurrency, { group, queue: "max" }, name);
        fullSuiteQueues.delete(name);
        continue;
      }
      if (!queues.has(name)) {
        assert.equal(job.concurrency, undefined, name);
        continue;
      }
      const [slots, nonPr, route] = queues.get(name);
      const slot = "wasalx-pr-" + slots[0];
      let group = route ?? slot;
      if (name === "privacy.yml:privacy-scan") {
        assert.equal(ci.privacy.uses, "./.github/workflows/privacy.yml");
        group = "${{ github.event_name == 'pull_request' && github.workflow == 'ci' && 'wasalx-pr-app-9' || format('privacy-scan-{0}', github.run_id) }}";
      } else if (nonPr) {
        const fallback = job.strategy ? "{0}-{1}', github.run_id, strategy.job-index" : "{0}', github.run_id";
        group = "${{ github.event_name == 'pull_request' && " + (route ?? "'" + slot + "'")
          + " || format('non-pr-" + nonPr + "-" + fallback + ") }}";
      } else {
        assert(job.if?.includes("github.event_name == 'pull_request'") ||
          Object.keys(workflowTriggers(on)).every(event => event === "pull_request"), name);
      }
      assert.deepEqual(job.concurrency, { group, queue: "max" }, name);
      const strategy = job.strategy;
      const parallel = strategy?.["max-parallel"] ?? 1;
      const prParallel = Number.isInteger(parallel) ? parallel
        : Number(parallel.match(/github\.event_name == 'pull_request' && (\d+) \|\|/u)?.[1]);
      assert(Number.isInteger(prParallel) && prParallel > 0, name);
      for (const key of new Set(slots)) {
        const legs = slots.length === 1 && strategy ? prParallel : slots.filter(value => value === key).length;
        if (!slotUsers.has(key)) slotUsers.set(key, []);
        slotUsers.get(key).push({
          job: name === "privacy.yml:privacy-scan" ? "ci.yml:privacy" : name,
          pending: Math.min(legs, prParallel),
        });
      }
      queues.delete(name);
    }
  }
  assert.deepEqual([...queues.keys()], []);
  assert.deepEqual([...fullSuiteQueues.keys()], []);
  assert.equal(slotUsers.size, 13);
  const dependsOn = (job, upstream) => (jobDependencies.get(job) ?? [])
    .some(need => need === upstream || dependsOn(need, upstream));
  const overlap = (first, second) => !dependsOn(first.job, second.job) && !dependsOn(second.job, first.job);
  const maximumPending = ([first, ...rest]) => first
    ? Math.max(maximumPending(rest), first.pending + maximumPending(rest.filter(next => overlap(first, next))))
    : 0;
  const openPullRequestCeiling = 80;
  for (const [slot, users] of slotUsers) {
    const pending = maximumPending(users) * openPullRequestCeiling;
    assert(pending < 100, slot + " can queue " + pending + " jobs");
  }
});

function simultaneousMatrixLegs(strategy, job) {
  if (!strategy) return 1;
  const limit = strategy["max-parallel"];
  let maxParallel = limit;
  if (typeof limit === "string") {
    assert.match(limit, /^\$\{\{ (?:github\.event_name == '[a-z_]+' && [1-9]\d* \|\| )+[1-9]\d* \}\}$/u, job);
    maxParallel = Math.max(...limit.match(/\d+/gu).map(Number));
  }
  assert(limit === undefined || (Number.isSafeInteger(maxParallel) && maxParallel > 0), job + " needs a positive matrix cap");
  const { matrix } = strategy;
  // An expression can expand to any number of rows, regardless of its source length.
  if (typeof matrix === "string" || typeof matrix?.include === "string") {
    assert(maxParallel, job + " needs a max-parallel cap for a dynamic matrix");
    return maxParallel;
  }
  assert(matrix && typeof matrix === "object" && !Array.isArray(matrix), job + " must declare a matrix");
  assert(matrix.include === undefined || Array.isArray(matrix.include), job + " must declare an include list");
  const axes = Object.entries(matrix).filter(([key]) => key !== "include" && key !== "exclude");
  assert(axes.every(([, values]) => Array.isArray(values)), job + " needs an inspectable matrix");
  // Include rows can add legs. Exclusions can only reduce the bound.
  const legs = (axes.length ? axes.reduce((count, [, values]) => count * values.length, 1) : 0) + (matrix.include?.length ?? 0);
  return maxParallel ? Math.min(legs, maxParallel) : legs;
}

function runnerBound(workflows, file, callers = []) {
  assert(!callers.includes(file), "Recursive reusable workflow call: " + file);
  const workflow = workflows.get(file);
  assert(workflow, "Workflow cannot be inspected: " + file);
  return Object.entries(workflow.jobs).reduce((total, [id, job]) => {
    const name = file + ":" + id;
    const legs = simultaneousMatrixLegs(job.strategy, name);
    if (job["runs-on"]) return total + legs;
    const called = job.uses?.match(/^\.\/\.github\/workflows\/([\w-]+\.ya?ml)$/u)?.[1];
    assert(called, name + " needs a local, inspectable reusable workflow");
    return total + legs * runnerBound(workflows, called, [...callers, file]);
  }, 0);
}

function assertRunnerPool(workflows, file, pool) {
  const bound = runnerBound(workflows, file);
  assert(bound < pool, file + " can run " + bound + " jobs against a runner pool of " + pool);
}

test("Each hosted workflow run fits below the runner pool", async t => {
  const directory = ".github/workflows";
  const files = (await readdir(join(repository, directory))).filter(file => /\.ya?ml$/u.test(file));
  const workflows = new Map(await Promise.all(files.map(async file => [file, parse(await read(directory + "/" + file))])));
  const { runnerPoolSize: pool } = JSON.parse(await read("scripts/hosted-ci-config.json"));
  assert(Number.isSafeInteger(pool) && pool > 0);
  for (const file of files) assertRunnerPool(workflows, file, pool);

  const runner = { "runs-on": "ubuntu-24.04", strategy: { matrix: { platform: ["first", "second"] } } };
  const fixed = new Map([
    ["caller.yml", { jobs: { call: { uses: "./.github/workflows/called.yml", strategy: { matrix: { suite: [1, 2] } } } } }],
    ["called.yml", { jobs: { runner } }],
  ]);
  assertRunnerPool(fixed, "caller.yml", 5);
  assert.throws(() => assertRunnerPool(fixed, "caller.yml", 4), failure => {
    t.diagnostic(failure.message);
    return /caller\.yml can run 4 jobs against a runner pool of 4/u.test(failure.message);
  });
  runner.strategy.matrix = "${{ fromJSON(needs.changes.outputs.matrix) }}";
  assert.throws(() => runnerBound(fixed, "caller.yml"), /needs a max-parallel cap for a dynamic matrix/u);
  runner.strategy["max-parallel"] = 1;
  assert.equal(runnerBound(fixed, "caller.yml"), 2);
});

for (const target of ["runner", "caller"]) {
  test("Dynamic matrix includes require a parallel bound on a reusable " + target, () => {
    const runner = { "runs-on": "ubuntu-24.04", strategy: { matrix: { shard: [1, 2] } } };
    const caller = { uses: "./.github/workflows/called.yml", strategy: { matrix: { suite: [1, 2] } } };
    const workflows = new Map([
      ["caller.yml", { jobs: { caller } }],
      ["called.yml", { jobs: { runner } }],
    ]);
    const job = target === "runner" ? runner : caller;
    job.strategy.matrix = { include: "${{ fromJSON(needs.changes.outputs.rows) }}" };
    assert.throws(() => runnerBound(workflows, "caller.yml"), /needs a max-parallel cap for a dynamic matrix/u,
      target + " must reject a dynamic include without max-parallel");
    job.strategy["max-parallel"] = 90;
    assert.equal(runnerBound(workflows, "caller.yml"), 180);
    assert.throws(() => assertRunnerPool(workflows, "caller.yml", 180), /can run 180 jobs/u);
    job.strategy["max-parallel"] = 89;
    assertRunnerPool(workflows, "caller.yml", 180);
  });
}

test("CI dispatch uses a single entry point without a ref probe", async () => {
  const files = await readdir(join(repository, ".github/workflows"));
  assert(!files.includes("ci-branch-dispatch.yml"), "Remove the separate branch dispatcher");
  const { on } = parse(await read(".github/workflows/ci.yml"));
  assert(Object.hasOwn(on, "workflow_dispatch"));
  assert(!Object.hasOwn(on, "workflow_call"));
});

test("A third dispatch preserves the active run and pending full qualification", async () => {
  const { concurrency } = parse(await read(".github/workflows/ci.yml"));
  const format = concurrency.group.match(/workflow_dispatch' && format\('([^']+)', github\.ref\)/u)?.[1];
  assert.equal(format, "ci-dispatch-{0}");
  assert.equal(concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
  // GitHub folds group names and replaces the pending run in a single-slot queue.
  const group = request => format.replace("{0}", "refs/heads/" + request.ref).toLowerCase();
  const queue = concurrency.queue ?? "single";
  const mode = queue.match(/workflow_dispatch' && '(max|single)'/u)?.[1] ?? queue;
  const pendingSlots = mode === "max" ? 100 : 1;
  const retained = [];
  const expected = [];
  for (const [ref, arrivingRef, maintenance] of [
    ["main", "main", true], ["main", "main", false], ["main", "Main", true],
    ["main", "Main", false], ["Main", "main", true], ["Main", "main", false],
    ["topic/QA", "topic/qa", false], ["topic/qa", "topic/QA", true],
  ]) {
    const active = { ref, revision: 1, maintenance_only: false };
    const full = { ref, revision: 2, maintenance_only: false };
    const third = { ref: arrivingRef, revision: 3, maintenance_only: maintenance };
    const waiting = [full, third].filter(request => group(request) === group(active));
    retained.push([active, ...waiting.slice(-pendingSlots)]);
    expected.push([active, full, third]);
  }
  assert.deepEqual(retained, expected, "A later dispatch must not evict a pending full qualification");
});

test("GitHub Actions workflow display names are unique", async () => {
  const directory = ".github/workflows";
  const names = new Map();
  for (const file of await readdir(join(repository, directory))) {
    if (!/\.ya?ml$/u.test(file)) continue;
    const { name } = parse(await read(join(directory, file)));
    assert(typeof name === "string" && name.trim(), file + " must have a display name");
    assert(!names.has(name), file + " and " + names.get(name) + " share the display name " + JSON.stringify(name));
    names.set(name, file);
  }
});

test("CodeQL covers main pushes and Tier 3 with the configured languages", async () => {
  const { on, jobs: { analyze } } = parse(await read(".github/workflows/codeql.yml"));
  assert.deepEqual(on, { push: { branches: ["main"] }, workflow_call: null });
  assert.equal(analyze.strategy["max-parallel"], "${{ github.event_name == 'schedule' && 1 || 5 }}");
  assert.deepEqual(analyze.strategy.matrix.language, [
    "actions", "java-kotlin", "javascript-typescript", "python", "ruby",
  ]);
  const init = analyze.steps.find(step => step.uses?.startsWith("github/codeql-action/init@"));
  assert.deepEqual(init?.with, { languages: "${{ matrix.language }}", "build-mode": "none" });
});

test("reusable workflows inherit only the events that can reach their callers", () => {
  const workflows = parse(`
scalar.yml:
  on: pull_request
  jobs:
    publish: {uses: ./.github/workflows/leaf.yml, if: "github.event_name == 'push'"}
list.yml:
  on: [push, pull_request]
  jobs:
    publish: {uses: ./.github/workflows/middle.yml, if: "github.event_name != 'pull_request'"}
middle.yml:
  on: workflow_call
  jobs:
    publish: {uses: ./.github/workflows/leaf.yml}
leaf.yml:
  on: {workflow_call: null, schedule: null}
  jobs: {}
`);
  for (const workflow of Object.values(workflows)) workflow.on = workflowTriggers(workflow.on);
  const events = workflowEvents(workflows);
  assert.deepEqual([...events["scalar.yml"]], ["pull_request"]);
  assert.deepEqual([...events["list.yml"]], ["push", "pull_request"]);
  assert.deepEqual([...events["middle.yml"]], ["push"]);
  assert.deepEqual([...events["leaf.yml"]], ["schedule", "push"]);
});

test("reusable workflow calls respect excluded PR activity types", () => {
  const workflows = {
    "caller.yml": {
      on: { pull_request: { types: ["opened"] } },
      jobs: { call: { uses: "./.github/workflows/leaf.yml", if: "github.event.action == 'closed'" } },
    },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  workflows["caller.yml"].on.pull_request.types.push("closed");
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("reusable workflow calls propagate fixed inputs and defaults", () => {
  const workflows = {
    "caller.yml": {
      on: { pull_request: null },
      jobs: { call: { uses: "./.github/workflows/middle.yml", with: { enabled: false } } },
    },
    "middle.yml": {
      on: { workflow_call: { inputs: { enabled: { type: "boolean", default: false } } } },
      jobs: { call: { uses: "./.github/workflows/leaf.yml", if: "inputs.enabled" } },
    },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  workflows["caller.yml"].jobs.call.with = {};
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  workflows["caller.yml"].jobs.call.with.enabled = true;
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("reusable workflow calls respect PR base branch filters", () => {
  const caller = { on: { pull_request: { branches: ["main"] } }, jobs: {
    call: { uses: "./.github/workflows/leaf.yml", if: "github.base_ref == 'release'" },
  } };
  const workflows = { "caller.yml": caller, "leaf.yml": { on: { workflow_call: null }, jobs: {} } };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  caller.on.pull_request.branches.push("release");
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  // The trigger is case-sensitive, but the guard accepts every spelling of release.
  assert(!branchFilter(["**", "!release*"])("release"));
  const release = "[rR][eE][lL][eE][aA][sS][eE]";
  caller.on.pull_request = { branches: ["**", "!" + release + "*"] };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  assert(!branchFilter(undefined, ["release"])("release"));
  caller.on.pull_request = { "branches-ignore": [release] };
  caller.jobs.call.if = "github.event.pull_request.base.ref == 'release'";
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  caller.jobs.call.if = "github.event.pull_request.base.ref == 'main'";
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("PR routes survive case-insensitive equality under ordered branch globs", () => {
  const call = { uses: "./.github/workflows/leaf.yml" };
  const caller = { on: { pull_request: {} }, jobs: { call } };
  const workflows = { "caller.yml": caller, "leaf.yml": { on: { workflow_call: null }, jobs: {} } };
  for (const key of ["github.base_ref", "github.event.pull_request.base.ref"]) {
    for (const [filters, possible] of [
      [{ branches: ["main*"] }, true],
      [{ branches: ["**", "!MAIN*"] }, true],
      [{ branches: ["main*", "!main", "main"] }, true],
      [{ branches: ["main*", "!main"] }, false],
      [{ branches: ["**", "![mM][aA][iI][nN]"] }, false],
      [{ "branches-ignore": ["MAIN"] }, true],
      [{ "branches-ignore": ["[mM][aA][iI][nN]"] }, false],
    ]) {
      caller.on.pull_request = filters;
      call.if = key + " == 'MAIN'";
      assert.equal(workflowEvents(workflows)["leaf.yml"].has("pull_request"), possible, JSON.stringify(filters));
    }
  }
});

test("reusable workflow calls resolve inputs on each matrix row", () => {
  const caller = { on: { pull_request: null }, jobs: {
    call: {
      uses: "./.github/workflows/middle.yml",
      strategy: { matrix: { mode: ["check", "build"] } },
      with: { enabled: "${{ matrix.mode == 'release' }}" },
    },
  } };
  const middle = {
    on: { workflow_call: { inputs: { enabled: { type: "boolean" } } } },
    jobs: { call: { uses: "./.github/workflows/leaf.yml", if: "inputs.enabled" } },
  };
  const workflows = { "caller.yml": caller, "middle.yml": middle, "leaf.yml": { on: { workflow_call: null }, jobs: {} } };
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  caller.jobs.call.strategy.matrix.mode.push("release");
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("reusable workflows forward the selected string operand on each PR matrix row", () => {
  const call = {
    uses: "./.github/workflows/middle.yml",
    strategy: { matrix: { mode: ["check", "release"] } },
    with: { mode: "${{ matrix.mode == 'release' && 'release' || 'check' }}" },
  };
  const leaf = { uses: "./.github/workflows/leaf.yml" };
  const workflows = {
    "caller.yml": { on: { pull_request: null }, jobs: { call } },
    "middle.yml": { on: { workflow_call: { inputs: { mode: { type: "string" } } } }, jobs: { leaf } },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  for (const value of [call.with.mode, "${{ matrix.mode }}"]) {
    call.with.mode = value;
    for (const mode of ["check", "release", "other"]) {
      leaf.if = `inputs.mode == '${mode}'`;
      assert.equal(workflowEvents(workflows)["leaf.yml"].has("pull_request"), mode !== "other", value + " -> " + mode);
    }
  }
});

test("embedded matrix inputs reach only matching PR routes across nested workflow calls", () => {
  const dispatch = { uses: "./.github/workflows/middle.yml", strategy: { matrix: { mode: ["check", "release"] } },
    with: { mode: "ci-${{ matrix.mode }}" } };
  const forward = { uses: "./.github/workflows/leaf.yml", with: { mode: "${{ inputs.mode }}-pr" } };
  const final = { uses: "./.github/workflows/end.yml" };
  const accepts = { workflow_call: { inputs: { mode: { type: "string" } } } };
  const workflows = {
    "caller.yml": { on: { pull_request: null }, jobs: { dispatch } },
    "middle.yml": { on: accepts, jobs: { forward } },
    "leaf.yml": { on: accepts, jobs: { final } },
    "end.yml": { on: { workflow_call: null }, jobs: {} },
  };
  const reaches = mode => {
    final.if = "inputs.mode == '" + mode + "'";
    return workflowEvents(workflows)["end.yml"].has("pull_request");
  };
  forward.if = "inputs.mode == 'ci-check'";
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  forward.if = "inputs.mode == 'ci-other'";
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  delete forward.if;
  assert(reaches("ci-check-pr"));
  assert(reaches("ci-release-pr"));
  assert(!reaches("ci-other-pr"));
  dispatch.strategy.matrix.exclude = [{ mode: "release" }];
  assert(!reaches("ci-release-pr"));
  dispatch.with.mode = "ci-${{ matrix.mode }}-${{ github.event_name }}";
  assert(reaches("ci-check-pull_request-pr"));
  assert(!reaches("ci-check-push-pr"));
  dispatch.with.mode = "ci-${{ needs.select.outputs.mode }}";
  assert(reaches("ci-check-pr"), "unknown outputs cannot exclude a route");
});

test("interpolation inside matrix rows preserves PR calls and literal exclusions", () => {
  const call = { uses: "./.github/workflows/leaf.yml" };
  const workflows = {
    "caller.yml": { on: { pull_request: null }, jobs: { call: {
      uses: "./.github/workflows/middle.yml",
      strategy: { matrix: { include: [{ mode: "ci-${{ github.event_name }}" }] } },
      with: { mode: "${{ matrix.mode }}" },
    } } },
    "middle.yml": { on: { workflow_call: { inputs: { mode: { type: "string" } } } }, jobs: { call } },
    "leaf.yml": { on: { workflow_call: null }, jobs: {} },
  };
  call.if = "inputs.mode == 'ci-pull_request'";
  assert(workflowEvents(workflows)["leaf.yml"].has("pull_request"));
  call.if = "inputs.mode == 'ci-push'";
  assert(!workflowEvents(workflows)["leaf.yml"].has("pull_request"));
});

test("workflow concurrency supersedes prior PR and Tier 2 runs", async () => {
  const workflows = await readWorkflows();
  const events = workflowEvents(workflows);
  const pullRequestWorkflows = [];
  for (const [file, { on, concurrency, jobs }] of Object.entries(workflows)) {
    if (Object.hasOwn(on, "pull_request")) {
      pullRequestWorkflows.push(file);
      if (file !== "ci.yml") {
        for (const [id, job] of Object.entries(jobs)) {
          assert.equal(job["continue-on-error"], undefined, file + ":" + id);
        }
      }
      if (file !== "ci.yml" && file !== "privacy.yml") {
        assert(
          !on.pull_request?.types?.includes("edited"),
          file + " does not check PR metadata",
        );
      }
    }
    if (file === "ci.yml") {
      assert.deepEqual(concurrency, {
        group: "${{ github.event_name == 'workflow_dispatch' && format('ci-dispatch-{0}', github.ref) || "
          + "github.event_name == 'pull_request' && format('wasalx-run-ci-pr-{0}', github.event.pull_request.number) || "
          + "format('wasalx-run-ci-run-{0}', github.run_id) }}",
        "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
        queue: "${{ github.event_name == 'workflow_dispatch' && 'max' || 'single' }}",
      }, "Dispatches must queue by ref with cancellation limited to PR runs");
      continue;
    }
    if (file === "main-fast.yml") {
      assert.deepEqual(concurrency, { group: "wasalx-tier-2-main", "cancel-in-progress": true });
      continue;
    }
    if (file === "privacy.yml") {
      assert.deepEqual(on.pull_request.types, ["edited"]);
      assert(Object.hasOwn(on, "push"));
      assert.deepEqual(concurrency, { group: "privacy-${{ github.run_id }}", "cancel-in-progress": false });
      continue;
    }
    if (file === "deploy.yml" || file === "release.yml") {
      const group = file === "deploy.yml" ? "deploy-${{ inputs.dev_receipt_id || inputs.environment }}" : "release-${{ github.ref }}";
      assert.deepEqual(concurrency, { group, "cancel-in-progress": false, queue: "max" }, file);
      continue;
    }
    if (file === "mirror-images.yml") {
      assert.deepEqual(concurrency, { group: "wasalx-mirror-images", queue: "max" }, file);
      continue;
    }
    const workflow = file.replace(/\.ya?ml$/u, "");
    if (!events[file].has("pull_request")) {
      assert.deepEqual(concurrency, {
        group: "wasalx-run-" + workflow + "-run-${{ github.run_id }}", "cancel-in-progress": false,
      }, file);
      continue;
    }
    assert.deepEqual(concurrency, {
      group: "wasalx-run-" + workflow + "-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    }, file);
  }
  assert.deepEqual(pullRequestWorkflows.sort(), [
    "ci.yml", "clamav-runtime.yml", "control-plane-restore.yml", "privacy.yml", "typescript-comparison.yml", "zammad-browser-evidence.yml",
  ]);
});

test("control-plane recovery rehearses on quarterly schedules and affected PRs", async () => {
  const path = ".github/workflows/control-plane-restore.yml";
  const workflow = parse(await read(path));
  assert.equal(workflow.on.schedule.length, 1);
  assert.deepEqual(workflow.on.schedule[0].cron.split(" ").slice(2), ["1", "1,4,7,10", "*"]);
  assert.deepEqual(workflow.on.pull_request.paths, [
    path, "scripts/dr/**", "services/control-api/migrations/**",
    "services/control-api/src/migrate.ts", "services/control-api/package.json", "pnpm-lock.yaml",
    ".github/actions/ci-pnpm/**",
  ]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const job = workflow.jobs.rehearse;
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job.environment, undefined);
  assert.equal(job.if, undefined);
  const dependencies = job.steps.findIndex(step => step.uses === "./.github/actions/ci-pnpm");
  const rehearsal = job.steps.findIndex(step => step.run === "node scripts/dr/rehearse-postgres-restore-ci.mjs");
  assert(dependencies >= 0 && rehearsal > dependencies, "Install the migration runner dependencies before rehearsal");
});

function runsFile(text, file, option) {
  return commands(text).some(command => {
    let w = words(command);
    if (w[0] === "sudo" || w[0] === "exec") w = w.slice(1);
    const [exe, ...args] = w;
    if (!["node", "python", "python3", "ruby", "bash"].includes(exe) || (option && !args.includes(option))) return false;
    const paths = args.map(arg => arg.replace(/^\.\//u, ""));
    if (args.includes("unittest") && args.includes("discover")) {
      return paths[args.indexOf("-s") + 1] === posix.dirname(file) && paths[args.indexOf("-p") + 1] === posix.basename(file);
    }
    return exe === "node" && args.includes("--test") ? paths.includes(file) : paths.find(arg => !arg.startsWith("-")) === file;
  });
}

test("timing reporter emits unit timings only and no test quarantine file exists", async () => {
  await assert.rejects(stat(join(repository, "scripts/test-quarantine.json")), { code: "ENOENT" });
  const unitFile = join(process.cwd(), "tests/hosted-ci.test.mjs");
  const outsideFile = join(process.cwd(), "scripts/hosted-ci.mjs");
  const reports = await Array.fromAsync(reportTimings([
    { type: "test:pass", data: { file: unitFile, name: "passing case" } },
    { type: "test:fail", data: { file: unitFile, name: "failing case" } },
    { type: "test:summary", data: { file: outsideFile, duration_ms: 42 } },
    { type: "test:summary", data: { duration_ms: 15 } },
    { type: "test:summary", data: { file: unitFile, duration_ms: 123.6 } },
  ]));
  assert.deepEqual(reports, ['UNIT_TIMING ["tests/hosted-ci.test.mjs",124]\n']);
});

test("hosted CLI reporters preserve a test failure without quarantine annotations", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { error, status, stdout, stderr } = spawnSync(process.execPath, [
    "--test", "--test-reporter=spec", "--test-reporter=./scripts/hosted-ci-timing-reporter.mjs",
    "--test-reporter-destination=stdout", "--test-reporter-destination=stdout",
    "tests/fixtures/hosted-ci-reporter-failure.mjs",
  ], { cwd: repository, env, encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (error) throw error;
  assert.equal(status, 1, stderr);
  assert.match(stdout, /Error: intentional reporter fixture failure/u);
  assert.match(stdout, /^UNIT_TIMING /mu);
  assert.doesNotMatch(stdout, /KNOWN TEST FAILURE/u);
});

test("runner ownership recognizes a bare sudo interpreter", () => {
  const file = "scripts/example.sh";
  assert(runsFile(`sudo bash ${file}`, file));
  assert(!runsFile(`sudo apt-get ${file}`, file));
  assert(!runsFile(`sudo -u x bash ${file}`, file));
});

function referencesFile(source, file) {
  return source.includes(`"${file}"`) || source.includes(`'${file}'`);
}

function hostedApplicationOwns(file, fixtureSpecs) {
  if (file.endsWith("-operator.spec.ts")) return false;
  return (file === "tests/e2e/arabic.spec.ts" || fixtureSpecs.get("en").has(file))
    && (file === "tests/e2e/application.spec.ts" || fixtureSpecs.get("ar").has(file));
}

test("application ownership rejects a shared spec moved out of hosted fixture mode", () => {
  const shared = "tests/e2e/meta-cost-statements.spec.ts";
  const english = "tests/e2e/application.spec.ts";
  const arabic = "tests/e2e/arabic.spec.ts";
  const fixtureSpecs = new Map([["en", new Set([english, shared])], ["ar", new Set([arabic, shared])]]);
  assert(hostedApplicationOwns(english, fixtureSpecs));
  assert(hostedApplicationOwns(arabic, fixtureSpecs));
  assert(hostedApplicationOwns(shared, fixtureSpecs));
  fixtureSpecs.get("ar").delete(shared);
  assert(!hostedApplicationOwns(shared, fixtureSpecs), "a shared spec must be selected in Arabic too");
  fixtureSpecs.get("en").delete(shared);
  assert(!hostedApplicationOwns(shared, fixtureSpecs), "a platform-only spec has no hosted fixture owner");
});

const tofuFile = file => /^infra\/terraform\/tests\/[^/]+\.tftest\.(?:hcl|json)$/u.test(file);

function runWorkflowScript(script, env, cwd) {
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  return spawnSync(bash, ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
    cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: 10_000, windowsHide: true,
  });
}

test("tracked tests belong to a named CI runner or the test allowlist", async (t) => {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "tests", "infra/terraform/tests", "scripts", ".github/workflows",
    ":(glob)**/*.test.*", ":(glob)**/*.spec.*", ":(glob)**/*Test.java", ":(glob)**/*.rb", ":(glob)**/*.py", ":(glob)**/*.bats",
    ":(glob)**/test_*.sh", ":(glob)**/test-*.sh", ":(glob)**/*_test.sh", ":(glob)**/*-test.sh"], {
    cwd: repository, encoding: "utf8", windowsHide: true,
  }).split("\0").filter(Boolean);
  const trackedSet = new Set(tracked);
  const testFiles = new Set(tracked.filter(file => isSelectionTest(file)));
  // Some executable test files predate the naming conventions.
  for (const file of tracked.filter(file => /\.(?:py|rb)$/u.test(file) && !testFiles.has(file))) {
    if (isSelectionTest(file, await read(file))) {
      testFiles.add(file);
    }
  }

  const units = new Set(unitFiles);
  const { scripts } = JSON.parse(await read("package.json"));
  const workflows = tracked.filter(file => file.startsWith(".github/workflows/") && /\.ya?ml$/u.test(file));
  const workflowJobs = new Map(await Promise.all(workflows.map(async file =>
    [file, parse(await read(file)).jobs])));
  const jobs = {
    ...workflowJobs.get(".github/workflows/ci.yml"),
    ...workflowJobs.get(".github/workflows/nightly-install.yml"),
    ...workflowJobs.get(".github/workflows/privacy.yml"),
  };
  const runText = job => (job.steps ?? []).map(step => step.run ?? "").join("\n");
  const ciCommands = [...workflowJobs.values()].flatMap(workflow => Object.values(workflow).map(runText)).join("\n");
  const ciScripts = new Set(commands(ciCommands).map(command => {
    const [exe, action, script] = words(command);
    return exe === "pnpm" && (action === "run" ? script : action);
  }).filter(script => script && Object.hasOwn(scripts, script)));
  const runnerNames = [...Object.keys(jobs), ...ciScripts];
  const runnerText = runner => {
    const job = jobs[runner];
    if (!job) return scripts[runner] ?? "";
    const calledJobs = workflowJobs.get(job.uses?.replace(/^\.\//u, ""));
    return calledJobs ? Object.values(calledJobs).map(runText).join("\n") : runText(job);
  };
  assert(runsFile(runnerText("checks"), "scripts/hosted-ci.mjs", "unit"), "The unit inventory must run in CI");

  const unitWrappers = await Promise.all(["tests/application-e2e-harness.test.mjs", "tests/ci-phase-admission.test.mjs",
    "tests/simulation-native-isolation.test.mjs"].filter(file => units.has(file)).map(read));
  const postgresHarness = "scripts/test-postgres-integration.mjs";
  const postgresSource = await read(postgresHarness);
  const postgresImports = new Set();
  if (runsFile(runnerText("integration"), postgresHarness, "--shard")) {
    postgresImports.add(postgresHarness);
    for (const entry of postgresImports) {
      for (const [, relative] of (await read(entry)).matchAll(/^import\s+(?:[^;]*?\sfrom\s+)?["'](\.{1,2}\/[^"']+)["']/gmu)) {
        const dependency = posix.join(posix.dirname(entry), relative);
        if (dependency.startsWith("tests/") && trackedSet.has(dependency)) postgresImports.add(dependency);
      }
    }
  }
  const [validation, zammadImage, zammadBrowser, application, identity, storybook, visualHarness, storybookRunner, applicationRunner] =
    await Promise.all(["scripts/validate-infra.sh", "infra/docker/Dockerfile.zammad", "tests/zammad-image-browser-compat.test.mjs",
      "playwright.application.config.ts", "playwright.identity.config.ts", "playwright.storybook.config.ts",
      "tests/visual/inbox-synthetic.spec.ts", "scripts/storybook-visual-regression.mjs", "scripts/run-application-e2e.mjs"].map(read));
  const operatorRunner = await read("tests/hosted-platform-operator.mjs");
  const identityRunner = await read("tests/hosted-keycloak-identity.mjs");
  const applicationMatrix = jobs["application-e2e"].strategy.matrix;
  const transitionOperatorSpec = "meta-transition-operator.spec.ts";
  const publicSiteSpec = "public-site.spec.ts";
  const ownerSuites = applicationMatrix.suite.filter(suite => suite.roles === "tenant_owner");
  const adminSuites = applicationMatrix.suite.filter(suite => suite.roles === "tenant_admin,supervisor");
  const ownerPlans = [];
  const assertCaptureProducers = (locale, shard, cases) => {
    const active = cases.filter(row => row.expectedStatus === "passed");
    const missing = journeyCaptureProducers(locale, shard).filter(producer =>
      !active.some(row => row.file === producer.file &&
        row.project === producer.project && row.title === producer.title));
    assert.deepEqual(missing, [], `Captures without active Playwright producers for ${locale} / ${shard}`);
  };
  const fixtureSpecs = new Map(applicationMatrix.locale.map(locale => {
    const argv = ["pnpm", "test:e2e"];
    const env = { WASALX_E2E_LOCALES: locale, WASALX_E2E_ROLES: "tenant_owner",
      WASALX_E2E_PLATFORM_URL: "" };
    const cases = discoverBrowserCases({ argv, env });
    assert(cases.every(row => row.file !== transitionOperatorSpec),
      `Transition operator cases appeared in the ${locale} owner lane`);
    const publicCases = cases.filter(row => row.file === publicSiteSpec);
    assert.deepEqual(new Set(publicCases.map(row => row.project)),
      new Set(["desktop", "mobile-390", "tablet-820"]));
    assert(publicCases.every(row => row.expectedStatus === "passed"));
    const splitCases = ownerSuites.flatMap(suite => {
      const cases = discoverBrowserCases({
        argv, env: { ...env, PWTEST_SHARD_WEIGHTS: suite.shard_weights },
      }, suite.shard);
      ownerPlans.push({ locale, suite, cases });
      return cases;
    });
    assert.deepEqual(splitCases.sort((a, b) => a.id.localeCompare(b.id, "en")), cases,
      `Owner shards must run every ${locale} case exactly once`);
    const ownerCaptures = ownerPlans.filter(plan => plan.locale === locale)
      .flatMap(plan => journeyCapturePaths(locale, "tenant-owner", plan.cases));
    assert.deepEqual(ownerCaptures.sort(), journeyCapturePaths(locale).sort(),
      `Owner shards must verify every ${locale} capture exactly once`);
    const admins = { argv, env: { ...env, WASALX_E2E_ROLES: "tenant_admin,supervisor" } };
    const byId = (a, b) => a.id.localeCompare(b.id, "en");
    const adminParts = adminSuites.flatMap(({ shard }) => discoverBrowserCases(admins, shard)).sort(byId);
    assert.deepEqual(adminParts, discoverBrowserCases(admins).sort(byId),
      `Administrator and supervisor shards must run every ${locale} case exactly once`);
    const agentAndAuditor = discoverBrowserCases({ argv, env: { ...env, WASALX_E2E_ROLES: "agent,auditor" } });
    assert([...adminParts, ...agentAndAuditor].every(row =>
      row.file !== publicSiteSpec && row.file !== transitionOperatorSpec),
      `Owner and signed-operator specs appeared in a non-owner ${locale} tenant lane`);
    const adminCaptures = journeyCapturePaths(locale, "tenant-admin",
      adminParts.filter(row => row.id.startsWith(`${locale}/tenant_admin/`)));
    assert.equal(new Set(adminCaptures).size, 50, `Missing ${locale} administrator captures`);
    assert(adminCaptures.includes(`output/playwright/journey-captures/tenant-quick-jump-desktop-light-${locale}.png`));
    assert(adminCaptures.includes(`output/playwright/journey-captures/tenant-quick-jump-desktop-dark-${locale}.png`));
    assert(!adminCaptures.some(path => path.includes("tenant-quick-jump-mobile-390-")));
    assert.deepEqual(journeyCapturePaths(locale, "tenant-admin",
      adminParts.filter(row => row.id.startsWith(`${locale}/supervisor/`))), []);
    assertCaptureProducers(locale, "tenant-owner", splitCases);
    assertCaptureProducers(locale, "tenant-admin",
      adminParts.filter(row => row.id.startsWith(`${locale}/tenant_admin/`)));
    return [locale, new Set(cases.filter(row => row.expectedStatus !== "skipped").map(row => posix.join("tests/e2e", row.file)))];
  }));
  await t.test("platform captures and operator tablet cases are discoverable without fixture files", () => {
    for (const locale of jobs["platform-operator-e2e"].strategy.matrix.locale) {
      const cases = discoverBrowserCases({
        argv: ["pnpm", "test:e2e"],
        env: {
          WASALX_E2E_LOCALES: locale,
          WASALX_E2E_ROLES: "tenant_owner",
          WASALX_E2E_PLATFORM_URL: "http://127.0.0.1/platform",
          WASALX_E2E_PLATFORM_STORAGE_STATE: "",
          WASALX_E2E_PLATFORM_TENANT_ID: "",
          WASALX_E2E_PLATFORM_TENANT_NAME: "",
          WASALX_E2E_PLATFORM_WORKER_KEY: "",
          WASALX_E2E_REUSE_SERVER: "",
        },
      });
      assertCaptureProducers(locale, "platform", cases);
      assert(cases.every(row => row.file !== publicSiteSpec && row.expectedStatus === "passed"));
      const tabletCases = cases.filter(row => row.project === "tablet-820");
      assert(tabletCases.some(row => row.file === transitionOperatorSpec &&
        row.title.startsWith("operator lost-response recovery keeps exact intent")));
      const costTablet = cases.filter(row => row.title === "tablet operator reassesses the final simulated cost effect");
      assert.deepEqual(costTablet.map(row => [row.file, row.project]), [["meta-cost-operator.spec.ts", "tablet-820"]]);
    }
  });
  await t.test("owner fixture shards reserve two minutes of planned job time", async () => {
    const { application_owner_planning: timing, jobs: measurements } = JSON.parse(await read(".github/ci-timings.json"));
    const plans = ownerPlans.map(({ locale, suite, cases }) => {
      assert(Number.isSafeInteger(suite.timeout_minutes) && suite.timeout_minutes > 0, "Missing owner shard timeout");
      const limitMs = suite.timeout_minutes * 60_000;
      const { samples, groups } = timing[locale];
      assert(samples.length >= 5, "Missing owner timing samples for " + locale);
      const shardIndex = suite.shard - 1;
      const leg = `${locale}, tenant_owner, shard ${suite.shard}/3`;
      const wallTimes = measurements["application-e2e"].legs[leg].samples;
      assert.deepEqual(samples.map(([run, jobs]) => [run, jobs[shardIndex]]),
        wallTimes.map(({ run, job }) => [run, job]), "Planning and wall-time samples differ for " + leg);
      const counts = Map.groupBy(cases, ({ project, file }) => project + "/" + file);
      const plannedMs = samples.map(([, , overhead], index) => {
        const overheadMs = overhead[shardIndex];
        assert(Number.isSafeInteger(overheadMs) && overheadMs >= 0 && overheadMs <= wallTimes[index].seconds * 1_000,
          "Invalid job overhead for " + leg);
        return overheadMs + [...counts].reduce((total, [key, group]) => {
          const observations = groups[key];
          const [measuredCount, durationMs] = observations?.[index] ?? [0, 0];
          assert(observations === undefined || (observations.length === samples.length && observations[index]),
            "Missing timing for " + key);
          assert([measuredCount, durationMs].every(value => Number.isSafeInteger(value) && value >= 0),
            "Invalid timing for " + key);
          return total + durationMs + Math.max(0, group.length - measuredCount) * timing.unmeasured_case_ms;
        }, 0);
      });
      return {
        locale, shard: suite.shard, cases: cases.length,
        plannedSeconds: plannedMs.map(ms => Math.ceil(ms / 1_000)),
        spareSeconds: Math.floor((limitMs - Math.max(...plannedMs)) / 1_000),
      };
    });
    console.log("Owner fixture shard plans", JSON.stringify(plans));
    const overBudget = plans.filter(({ spareSeconds }) => spareSeconds < 120);
    assert.deepEqual(overBudget, [], "Owner fixture shards must leave at least 120 seconds under the job cap");
  });
  const runsTofu = /^\s+"\$\{TOFU\[@\]\}" -chdir=infra\/terraform test -no-color$/mu.test(validation)
    && /^run_terraform_tests$/mu.test(validation);
  const dockerSmoke = "scripts/test-docker-stack.sh";
  const smokeSource = await read(dockerSmoke);
  const keycloakImage = await read("Dockerfile.foundation-keycloak");

  function runnerRuns(runner, file) {
    const command = runnerText(runner);
    if (runsFile(command, file)) return true;
    switch (runner) {
      case "checks":
        return (file === "tests/installer-dev-recreatability.test.mjs"
          && runsFile(command, dockerSmoke, "--smoke-model") && runsFile(smokeSource, file))
          || (file.endsWith(".py") && unitWrappers.some(source =>
            referencesFile(source, file) || referencesFile(source, file.replace(/^tests\//u, "./"))));
      case "dev-install-dryrun":
        return file === "scripts/dev-install/startup-preflight.test.mjs"
          && runsFile(command, dockerSmoke, "--preflight") && runsFile(smokeSource, file);
      case "infra-validate":
        return commands(command).includes("bash scripts/validate-infra.sh")
          && (runsFile(validation, file) || (runsTofu && tofuFile(file)));
      case "integration":
        return postgresImports.has(file) || (postgresImports.has(postgresHarness)
          && file === "tests/postgres-load-recovery.test.mjs"
          && postgresSource.includes('process.execPath,["--test","tests/postgres-load-recovery.test.mjs"]'));
      case "images": {
        if (file.endsWith("Test.java")) {
          const type = posix.basename(file, ".java");
          return runsFile(command, "scripts/release/images-by-digest.py", "build")
            && keycloakImage.includes(`COPY ${posix.dirname(file)}/ /build/src/`)
            && keycloakImage.includes(`/build/src/${type}.java`)
            && keycloakImage.includes(`.${type} \\`);
        }
        const copiedPath = `/tmp/${posix.basename(file)}`;
        return runsFile(command, "scripts/release/images-by-digest.py", "build")
          && zammadImage.split(/\r?\n/u).some(line => line.startsWith("COPY ") && line.endsWith(` ${file} ${copiedPath}`))
          && zammadImage.includes(`RUN bundle exec ruby ${copiedPath} `);
      }
      case "test:unit":
        return isTestFile(file) && runsFile(command, "scripts/test-unit.mjs");
      case "zammad-compatibility":
        return runsFile(command, zammadBrowserSpec)
          && (referencesFile(zammadBrowser, file)
            || (posix.dirname(file) === "tests" && referencesFile(zammadBrowser, posix.basename(file))));
      case "application-e2e":
        return runsFile(command, "scripts/run-application-e2e.mjs")
          && referencesFile(applicationRunner, "playwright.application.config.ts")
          && referencesFile(application, "./tests/e2e") && hostedApplicationOwns(file, fixtureSpecs);
      case "platform-operator-e2e":
        return runsFile(command, "tests/hosted-platform-operator.mjs")
          && referencesFile(operatorRunner, "playwright.application.config.ts")
          && referencesFile(application, "./tests/e2e") && posix.dirname(file) === "tests/e2e"
          && referencesFile(operatorRunner, posix.basename(file)) && referencesFile(application, posix.basename(file));
      case "test:e2e":
        return runsFile(command, "scripts/run-application-e2e.mjs")
          && referencesFile(applicationRunner, "playwright.application.config.ts")
          && referencesFile(application, "./tests/e2e")
          && posix.dirname(file) === "tests/e2e" && referencesFile(application, posix.basename(file));
      case "keycloak-identity":
        return runsFile(command, "tests/hosted-keycloak-identity.mjs")
          && referencesFile(identityRunner, "playwright.identity.config.ts") && referencesFile(identity, "./tests/e2e")
          && posix.dirname(file) === "tests/e2e" && referencesFile(identity, posix.basename(file));
      case "storybook":
        return referencesFile(storybookRunner, "playwright.storybook.config.ts")
          && referencesFile(storybook, "./tests/visual")
          && commands(command).some(line =>
            runsFile(line, "scripts/storybook-visual-regression.mjs", "--require-browser")
            && (words(line).includes(file) || (words(line).includes("tests/visual/inbox-synthetic.spec.ts")
              && referencesFile(visualHarness, file))));
      case "test:visual":
        return runsFile(command, "scripts/storybook-visual-regression.mjs")
          && referencesFile(storybookRunner, "playwright.storybook.config.ts")
          && referencesFile(storybook, "./tests/visual")
          && ((posix.dirname(file) === "tests/visual" && /\.spec\.[cm]?[jt]sx?$/u.test(file)) || referencesFile(visualHarness, file));
      default:
        return false;
    }
  }

  const ciRuns = file => units.has(file) || runnerNames.some(runner => runnerRuns(runner, file));
  const missing = [...testFiles].filter(file => !ciRuns(file) && !Object.hasOwn(unitAllowlist, file));
  const stale = Object.entries(unitAllowlist).filter(([file, { reason }]) =>
    !testFiles.has(file) || units.has(file) || (/^not run in CI:/u.test(reason) && ciRuns(file))).map(([file]) => file);
  const invalid = Object.entries(unitAllowlist).filter(([file, { runner, reason }]) => {
    if (typeof runner !== "string" || typeof reason !== "string" || !reason.trim() || /[\r\n]/u.test(reason)) return true;
    if (runnerNames.includes(runner)) return /^not run in CI:/u.test(reason.trimStart()) || !runnerRuns(runner, file);
    return !/^not run in CI: \S/u.test(reason) || !(runnerRuns(runner, file) || runsFile(runner, file));
  }).map(([file]) => file);
  assert.deepEqual({ missing, stale, invalid }, { missing: [], stale: [], invalid: [] });
});

const positiveSafeInteger = value => Number.isSafeInteger(value) && value > 0;
const hasIndependentWindow = ({ window_start, window_end }) => window_start !== undefined || window_end !== undefined;

function validateJobSamples(samples, id, { jobIdsRequired = true, jobsById = new Map() } = {}) {
  const runs = new Set();
  for (const sample of samples) {
    assert(sample && typeof sample === "object", id + " requires job observations");
    const { run, job, seconds } = sample;
    assert(positiveSafeInteger(seconds), id + " requires positive integer job durations");
    assert(positiveSafeInteger(run) && !runs.has(run), id + " requires distinct positive run IDs");
    if (jobIdsRequired || Object.hasOwn(sample, "job")) {
      assert(positiveSafeInteger(job) && !jobsById.has(job), id + " requires distinct positive job IDs");
      jobsById.set(job, { run, job, seconds });
    }
    runs.add(run);
  }
  return runs;
}

function validateObservedRunRange(runs, { first_run: first, last_run: last }, id, required = false) {
  if (!required && first === undefined && last === undefined) return;
  assert(positiveSafeInteger(first) && positiveSafeInteger(last) && first <= last, id + " requires both run boundaries");
  const ids = [...runs];
  assert(ids.every(run => run >= first && run <= last), id + " has a run outside the recorded range");
  assert.equal(Math.min(...ids), first, id + " did not observe its first run");
  assert.equal(Math.max(...ids), last, id + " did not observe its last run");
}

function sampleRunKeys(samples, id) {
  return Object.keys(samples).map(key => {
    const run = Number(key);
    assert(positiveSafeInteger(run) && String(run) === key, id + " requires positive run IDs");
    return run;
  });
}

// Engineering standard "Job limits": a limit is at most the nearest-rank p95 x 1.25, rounded up to a whole minute.
function nearestRankP95(values) {
  assert(values.length > 0, "A p95 needs at least one sample");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

function jobLimitMinutes(p95Seconds) {
  return Math.ceil(p95Seconds * 1.25 / 60);
}

function measuredP95(record, id, options) {
  const { p95_minutes: p95, runs, samples } = record;
  assert(Number.isFinite(p95) && p95 > 0, id);
  assert(Number.isInteger(runs) && runs >= 5, id);
  if (samples !== undefined) {
    assert(Array.isArray(samples), id + " requires job observations");
    assert.equal(samples.length, runs, id);
    validateObservedRunRange(validateJobSamples(samples, id, options), record, id);
    assert.equal(p95, Number((nearestRankP95(samples.map(sample => sample.seconds)) / 60).toFixed(4)), id);
  }
  return p95;
}

function utcTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?Z$/u.test(value)) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value.replace(/(?<!\.000)Z$/u, ".000Z")
    ? timestamp : NaN;
}

function wholeJobWindow(record, id) {
  const start = utcTimestamp(record.window_start);
  const end = utcTimestamp(record.window_end);
  assert(isoCalendarDate(record.measured_at) && start < end, id + " requires a UTC observation window");
  return { start, end };
}

function wholeJobLegTiming(record, id, workload, window, jobsById, formerWorkflow) {
  assert(Array.isArray(record?.samples), id + " requires job observations");
  assert(positiveSafeInteger(record.first_run) && positiveSafeInteger(record.last_run), id + " requires both run boundaries");
  const p95 = measuredP95(record, id, { jobsById });
  for (const { workflow, job_key, matrix_leg, conclusion, attempt, started_at, completed_at, seconds } of record.samples) {
    const start = utcTimestamp(started_at);
    const end = utcTimestamp(completed_at);
    assert(start >= window.start && end <= window.end && start < end, id + " requires job timestamps inside the observation window");
    assert.equal((end - start) / 1000, seconds, id + " whole-job duration must match its job timestamps");
    const expectedWorkflow = formerWorkflow && workflow === formerWorkflow ? formerWorkflow : workload.workflow;
    assert.deepEqual({ workflow, job_key, matrix_leg }, { ...workload, workflow: expectedWorkflow },
      id + " has an observation from another workload");
    assert(conclusion === "success" && attempt === 1, id + " requires successful first-attempt jobs");
  }
  const currentSamples = record.samples.filter(({ workflow }) => workflow === workload.workflow);
  return {
    p95Seconds: Math.round(p95 * 60),
    slowestSeconds: Math.max(...record.samples.map(({ seconds }) => seconds)),
    wholeJobObservations: currentSamples.length > 0 ? [currentSamples] : [],
  };
}

function wholeJobMatrixTimings(record, label, workflow, jobKey, legs, jobsById) {
  const window = wholeJobWindow(record, label);
  assert(!Object.hasOwn(record, "samples"), label + " requires samples per matrix leg");
  assert.deepEqual(Object.keys(record.legs ?? {}).sort(), [...legs].sort(), label + " requires every matrix leg");
  const timings = legs.map(matrix_leg => wholeJobLegTiming(record.legs[matrix_leg], label + " " + matrix_leg,
    { workflow, job_key: jobKey, matrix_leg }, window, jobsById));
  if (Object.hasOwn(record, "p95_minutes")) {
    const slowest = Math.max(...timings.map(({ p95Seconds }) => p95Seconds));
    assert.equal(record.p95_minutes, Number((slowest / 60).toFixed(4)), label + " matrix p95");
  }
  const runs = new Set(Object.values(record.legs).flatMap(({ samples }) => samples.map(({ run }) => run)));
  validateObservedRunRange(runs, record, label, true);
  assert.equal(record.runs, runs.size, label + " run count must match its matrix observations");
  return new Map(legs.map((leg, index) => [leg, timings[index]]));
}

// The highest p95 a timing record holds and its slowest recorded success, in seconds.
function recordedTiming(record, id) {
  const p95s = [Math.round(record.p95_minutes * 60)];
  assert(positiveSafeInteger(p95s[0]), id + " requires a positive p95");
  const slowest = (record.samples ?? []).map(sample => sample.seconds);
  for (const { p95_seconds: p95, max_success: max, runs } of [record.timeout_evidence].filter(Boolean)) {
    assert([runs, p95, max.run, max.job, max.seconds].every(positiveSafeInteger), id + " timeout evidence");
    assert(p95 <= max.seconds, id + " timeout evidence p95 exceeds its slowest success");
    p95s.push(p95);
    slowest.push(max.seconds);
  }
  if (record.max_success) {
    assert([record.max_success.run, record.max_success.job, record.max_success.seconds].every(positiveSafeInteger), id);
    slowest.push(record.max_success.seconds);
  }
  return { p95Seconds: Math.max(...p95s), slowestSeconds: Math.max(0, ...slowest) };
}

function combinedTiming(timings) {
  if (timings.length === 0) return {};
  return {
    p95Seconds: Math.max(...timings.map(({ p95Seconds }) => p95Seconds)),
    slowestSeconds: Math.max(0, ...timings.map(({ slowestSeconds = 0 }) => slowestSeconds)),
    wholeJobObservations: timings.flatMap(({ wholeJobObservations = [] }) => wholeJobObservations),
  };
}

// Reads `${{ matrix.<key> == '<name>' && <minutes> || ... || <default> }}` in the order given.
function matrixLimits(expression, key, names, label) {
  const pattern = new RegExp("^\\$\\{\\{ " + names.map(name => `matrix\\.${key} == '${name}' && (\\d+) \\|\\| `).join("")
    + "(\\d+) \\}\\}$", "u");
  const match = String(expression).match(pattern);
  assert(match, label + " must select its limits by matrix." + key + " for " + names.join(", ") + " and a default");
  return match.slice(1).map(Number);
}

const jobLimitRule = "CI/CD: Job limits at most p95 x 1.25";
const pendingJobLimit = "Pending whole-job evidence";
const jobLimitHoldHeading = "## CI job limit holds";
const jobLimitHoldColumns = "| Basis | Held limits and reason | Issue | Owner | Due |";
const jobLimitHoldTable = jobLimitHoldHeading + "\n\n" + jobLimitHoldColumns + "\n| --- | --- | --- | --- | --- |\n";

// A strict ISO calendar date, YYYY-MM-DD, that names a real day.
function isoCalendarDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// Dated DELIVERY.md job-limit holds. Each row names every backticked
// job limit with the minutes it holds, as "`ci.yml/job` (8 min)".
function jobLimitDeviations(markdown, { allowMissing = false } = {}) {
  const sections = markdown.split(/^## CI job limit holds$/mu);
  const deviations = new Map();
  if (allowMissing && sections.length === 1) return deviations;
  assert.equal(sections.length, 2, "DELIVERY.md needs a CI job limit holds section exactly once");
  const section = sections[1].split(/^## /mu)[0];
  const generalDeviations = markdown.split(/^## Deviations$/mu)[1]?.split(/^## /mu)[0] ?? "";
  assert.doesNotMatch(generalDeviations, /^\| (?:CI\/CD(?: and Project definition files)?: (?:Measure job durations and cap timeouts from p95|Job limits at most p95 x 1\.25)|Pending whole-job evidence) \|/mu,
    "CI job limits belong in the CI job limit holds section");
  const [header, separator, ...rows] = section.trim().split("\n");
  assert.equal(header, jobLimitHoldColumns, "Job-limit holds need an Issue, Owner and Due column");
  assert.equal(separator, "| --- | --- | --- | --- | --- |", "Job-limit holds need a table");
  for (const line of rows) {
    const [rule, reason, issue, owner, due, ...extra] = line.replace(/^\| | \|$/gu, "").split(" | ");
    assert.deepEqual(extra, [], "A job-limit hold has five cells: " + line);
    assert(rule === jobLimitRule || rule === pendingJobLimit, "A job-limit hold needs a valid basis: " + line);
    assert(isoCalendarDate(due), "A job-limit hold needs a due date: " + line);
    assert.match(issue, /^\[#([1-9]\d*)\]\(https:\/\/github\.com\/WasalX\/wasalx-platform\/issues\/\1\)$/u,
      "A job-limit deviation links its follow-up: " + line);
    assert.match(owner, /^[A-Za-z][A-Za-z0-9 -]*$/u, "A job-limit hold needs an Owner: " + line);
    const labels = [...reason.matchAll(/`([^`]+)`/gu)].map(([, label]) => label);
    assert(labels.length > 0, "A job-limit deviation names its job limits: " + line);
    const held = [...reason.matchAll(/`([^`]+)` \(([1-9]\d*) min[;)]/gu)];
    assert.deepEqual(held.map(([, label]) => label), labels, "A job-limit deviation holds minutes for each job limit: " + line);
    for (const [, label, minutes] of held) {
      assert(!deviations.has(label), label + " has more than one job-limit deviation");
      const pending = rule === pendingJobLimit;
      deviations.set(label, { review: due, minutes: Number(minutes), line, ...(pending && { pending }) });
    }
  }
  return deviations;
}

// A label can start with one window. Later measurements append whole windows at that same label.
function measurementWindows(record) {
  if (record === undefined) return [];
  return Array.isArray(record) ? record : [record];
}

// A historical run can be known before its job ID is recorded. Use both the run range and
// the UTC boundary of this workload, including summaries and older run-only samples.
function baseObservationBoundary(timing, label, leg) {
  let lastRun = 0;
  let end = 0;
  if (!timing) return { lastRun, end };
  const [file, id] = label.split(" ")[0].split("/");
  const include = record => {
    if (!record) return;
    lastRun = Math.max(lastRun, record.last_run ?? 0, record.run ?? 0, record.max_success?.run ?? 0);
    if (record.window_end) end = Math.max(end, utcTimestamp(record.window_end));
    if (record.timeout_evidence) {
      include(record.timeout_evidence);
      if (timing.timeout_window) end = Math.max(end, utcTimestamp(timing.timeout_window.end));
    }
    for (const sample of record.samples ?? []) include(sample);
    for (const sample of record.base_upgrade?.image_jobs ?? []) include(sample);
    include(record.pinned_jdk_evidence);
    if (record.cold_archive_build) {
      const cold = record.cold_archive_build;
      lastRun = Math.max(lastRun, cold.timeout_run ?? 0, ...sampleRunKeys(cold.vinext_to_finish_seconds, label));
    }
    include(record.recent_main_pushes);
    include(record.legs?.[leg]);
    include(record.image_legs?.[leg]);
    include(record.ci_only_legs?.[leg]);
  };
  const historical = timing.jobs["zammad-compatibility"];
  const aliases = {
    "privacy.yml/privacy-scan": timing.jobs.privacy,
    "zammad-compatibility.yml/source-checks": historical?.source_checks,
    "zammad-compatibility.yml/compatibility": historical,
    "zammad-compatibility.yml/database-upgrade": historical,
  };
  const record = file === "main-fast.yml" ? timing.main_fast.jobs[id] : aliases[label] ?? timing.jobs[id];
  if (record) {
    const scope = file === "main-fast.yml" ? timing.main_fast : timing;
    if (record.last_run === undefined) lastRun = scope.last_run;
    if (!record.window_end && scope.window_end) end = utcTimestamp(scope.window_end);
    include(record);
    include(record.recent);
    if (label === "ci.yml/checks Unit") {
      include(record.unit_recent);
      include(record.unit_cold_install);
    }
    if (label === "ci.yml/checks Lint") include(record.lint_cold_install);
  }
  const work = timing.artifact_downloads?.job_work[label.split(" ")[0]];
  include(work);
  include(work?.recent);
  for (const window of measurementWindows(timing.whole_jobs?.[label])) include(window);
  return { lastRun, end };
}

// An unmeasured budget stays pinned until its own whole-job observations support a cut. An over-cap measured
// budget needs a dated hold. A raise needs new whole-job observations and a dedicated measurement change.
function jobLimitFindings(limits, deviations, today, base) {
  const findings = [];
  for (const [label, { review }] of deviations) {
    if (review < today) findings.push(`${label}: deviation expired on ${review}`);
    if (!limits.has(label)) findings.push(`${label}: deviation names no job limit`);
  }
  for (const [label, { minutes, p95Seconds, slowestSeconds = 0, wholeJobObservations = [] }] of limits) {
    const cap = p95Seconds === undefined ? undefined : jobLimitMinutes(p95Seconds);
    const row = deviations.get(label);
    if (slowestSeconds > minutes * 60) {
      findings.push(`${label}: the slowest recorded success took ${slowestSeconds} s, above the ${minutes} min limit`);
    }
    const baseMinutes = base?.limits.get(label);
    const baseRow = base?.deviations.get(label);
    const pinnedMinutes = Math.max(
      row && (row.pending || cap === undefined) ? row.minutes : 0,
      baseRow?.pending || cap === undefined ? baseMinutes ?? 0 : 0,
    );
    if (minutes < pinnedMinutes) {
      const wholeJobCap = Math.max(0, ...wholeJobObservations.map(samples =>
        jobLimitMinutes(nearestRankP95(samples.map(({ seconds }) => seconds)))));
      if (minutes > wholeJobCap) {
        findings.push(`${label}: must stay at its held limit of ${pinnedMinutes} min until whole-job evidence supports the cut`);
      }
    }
    if (baseRow?.pending && !row?.pending && wholeJobObservations.length === 0) {
      findings.push(`${label}: removing its pending hold requires whole-job evidence`);
    }
    if (baseMinutes !== undefined && minutes > baseMinutes) {
      const raise = `${label}: rises from ${baseMinutes} to ${minutes} min`;
      if (!isDeepStrictEqual(baseRow, row)) {
        findings.push(raise + " in the change that adds or changes its deviation; raise it in its own measurement change");
      } else if (!base.measurementOnly) {
        findings.push(raise + " and requires a dedicated measurement PR");
      } else {
        const freshSampleSupportsRaise = wholeJobObservations.some(samples => {
          const { lastRun, end } = baseObservationBoundary(base.timing, label, samples[0].matrix_leg);
          const fresh = samples.filter(({ job, run, started_at }) =>
            !base.observedJobs.has(job) && run > lastRun && (end === 0 || utcTimestamp(started_at) > end));
          return new Set(fresh.map(({ run }) => run)).size >= 5
            && jobLimitMinutes(nearestRankP95(fresh.map(({ seconds }) => seconds))) >= minutes;
        });
        if (!freshSampleSupportsRaise) {
          findings.push(raise + " and requires fresh whole-job observations from at least five runs of a workload that supports it");
        }
      }
    }
    if (cap !== undefined && minutes <= cap) continue;
    if (row === undefined) {
      findings.push(cap === undefined ? `${label}: ${minutes} min has no recorded sample and no deviation`
        : `${label}: ${minutes} min is above its ${cap} min cap (p95 ${p95Seconds} s) and no deviation holds it`);
    } else if (minutes > row.minutes) {
      findings.push(`${label}: ${minutes} min is above the ${row.minutes} min its deviation holds`);
    }
  }
  return findings;
}

// Job limits by label, read from workflow YAML alone so the base branch can be compared with this change. Matrix
// selectors name their legs; Application E2E reads each suite's limit.
const matrixLimitLabels = {
  "ci.yml/checks": ["mode", ["unit", "lint"], ["Unit", "Lint", "Collection and Typecheck"]],
  "ci.yml/images": ["image", ["zammad"], ["zammad", "other images"]],
  "branch-image.yml/publish": ["image", ["connector-worker", "zammad"], ["connector-worker", "zammad", "other images"]],
};
function workflowJobLimits(workflows) {
  const limits = new Map();
  for (const [file, { jobs = {} }] of workflows) {
    for (const [id, job] of Object.entries(jobs)) {
      const label = file + "/" + id;
      const value = job["timeout-minutes"];
      if (value === undefined) continue;
      if (typeof value === "number") {
        limits.set(label, value);
      } else if (Object.hasOwn(matrixLimitLabels, label)) {
        const [key, names, legs] = matrixLimitLabels[label];
        matrixLimits(value, key, names, label).forEach((minutes, index) => limits.set(label + " " + legs[index], minutes));
      } else if (label === "ci.yml/application-e2e" && value === "${{ matrix.suite.timeout_minutes }}") {
        const suites = job.strategy.matrix.suite;
        for (const [name, owner] of [["owner shards", true], ["other suites", false]]) {
          limits.set(label + " " + name, Math.max(...suites.filter(({ roles }) => (roles === "tenant_owner") === owner)
            .map(({ timeout_minutes }) => timeout_minutes)));
        }
      } else {
        assert.fail(label + " has a job limit expression the comparison cannot read: " + value);
      }
    }
  }
  return limits;
}

// New caps require validated observations. Preserve the previous evidence so removing a recent
// sample cannot make a cut pass on an older measurement.
function validateJobTimingEvidence(timing, base) {
  const fields = ["p95_minutes", "samples", "max_success", "timeout_evidence", "image_jobs"];
  const keys = record => Object.keys(record ?? {});
  const evidence = record => Object.fromEntries(fields.filter(key => Object.hasOwn(record, key)).map(key => {
    const value = record[key];
    if (key !== "timeout_evidence") return [key, value];
    const { runs, p95_seconds, max_success } = value;
    return [key, { runs, p95_seconds, max_success }];
  }));
  const compare = (record, previous, path) => {
    assert.deepEqual(evidence(record), evidence(previous ?? {}), path + " must refresh timing through validated whole-job evidence");
    for (const key of new Set([...keys(record), ...keys(previous)])) {
      if (fields.includes(key)) continue;
      const current = record[key];
      const original = previous?.[key];
      if ((current && typeof current === "object" && !Array.isArray(current))
        || (original && typeof original === "object" && !Array.isArray(original))) {
        compare(current ?? {}, original, path + "/" + key);
      }
    }
  };
  const refreshed = new Set(["recent", "unit_recent", "ci_only_legs"]);
  const historical = record => Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !refreshed.has(key)));
  for (const [job, record] of Object.entries(timing.jobs)) {
    if (job === "select-comparison") continue;
    compare(historical(record), historical(base.jobs[job]), "jobs/" + job);
  }
  compare(timing.main_fast, base.main_fast, "main_fast");

  // Old policy fields duplicated workflow limits or described their retired cutoff calculation.
  const retiredPolicyFields = new Set(["old_limit_minutes", "cutoff", "timeout_minutes"]);
  const retain = (current, previous, path) => {
    const message = path + " must retain base timing evidence";
    if (previous === null || typeof previous !== "object" || Array.isArray(previous)) {
      assert.deepEqual(current, previous, message);
      return;
    }
    assert(current && typeof current === "object" && !Array.isArray(current), message);
    for (const [key, value] of Object.entries(previous)) {
      if (retiredPolicyFields.has(key) || (path === "timing/timeout_window" && key === "basis")) continue;
      retain(current[key], value, path + "/" + key);
    }
  };
  // The feedback, signing and installer-stage metrics have independent observation windows.
  for (const field of ["jobs", "main_fast", "timeout_window", "window_end"]) {
    if (Object.hasOwn(base, field)) retain(timing[field], base[field], "timing/" + field);
  }
  for (const field of ["job_work", "steps"]) {
    retain(timing.artifact_downloads[field], base.artifact_downloads[field], "artifact_downloads/" + field);
  }
  for (const [label, record] of Object.entries(base.whole_jobs ?? {})) {
    const current = measurementWindows(timing.whole_jobs?.[label]);
    const previous = measurementWindows(record);
    assert.deepEqual(current.slice(0, previous.length), previous, "whole_jobs/" + label + " must retain base timing evidence");
  }
}

function observedJobIds(timing) {
  const observedJobs = new Set();
  const collectJobIds = value => {
    if (!value || typeof value !== "object") return;
    if (positiveSafeInteger(value.job)) observedJobs.add(value.job);
    Object.values(value).forEach(collectJobIds);
  };
  collectJobIds(timing);
  return observedJobs;
}

// The PR gate's Unit job checks out the merge commit with its first parent, the base branch. Other jobs that run this
// suite, such as the advisory TypeScript comparison, have no base commit and skip the comparison.
function baseBranchJobLimits({ GITHUB_EVENT_NAME: event, GITHUB_JOB: job } = process.env) {
  if (event !== "pull_request" || job !== "checks") return undefined;
  const git = (...args) => execFileSync("git", args, { cwd: repository, encoding: "utf8", windowsHide: true });
  const files = git("ls-tree", "--name-only", "HEAD^1", ".github/workflows/").split("\n").filter(path => /\.ya?ml$/u.test(path));
  const workflows = new Map(files.map(path => [posix.basename(path), parse(git("show", "HEAD^1:" + path))]));
  const timing = JSON.parse(git("show", "HEAD^1:.github/ci-timings.json"));
  return {
    limits: workflowJobLimits(workflows),
    deviations: jobLimitDeviations(git("show", "HEAD^1:DELIVERY.md"), { allowMissing: true }),
    changedFiles: git("diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD").split("\0").filter(Boolean),
    workflows,
    observedJobs: observedJobIds(timing),
    timing,
  };
}

function workflowWithoutJobLimits(workflow) {
  const definition = structuredClone(workflow);
  for (const job of Object.values(definition.jobs)) {
    // Evidence delivery uses a YAML alias for the same limit, including shared Zammad steps.
    const plan = job.steps?.find(step => step.id === "browser-evidence");
    if (plan) {
      const env = Object.hasOwn(plan.env, "JOB_MINUTES") ? plan.env : job.env;
      if (env && env.JOB_MINUTES === job["timeout-minutes"]) delete env.JOB_MINUTES;
    }
    delete job["timeout-minutes"];
  }
  for (const suite of definition.jobs["application-e2e"]?.strategy.matrix.suite ?? []) delete suite.timeout_minutes;
  return definition;
}

function isJobLimitMeasurementChange(base, workflows, limits) {
  const raised = new Set([...limits].filter(([label, minutes]) => base.limits.has(label) && minutes > base.limits.get(label))
    .map(([label]) => label.split("/")[0]));
  return base.changedFiles.includes(".github/ci-timings.json") && base.changedFiles.every(path => {
    if (path === ".github/ci-timings.json") return true;
    const file = posix.basename(path);
    return path === ".github/workflows/" + file && raised.has(file)
      && isDeepStrictEqual(workflowWithoutJobLimits(base.workflows.get(file)), workflowWithoutJobLimits(workflows.get(file)));
  });
}

const fixtureHoldIssue = "[#1](https://github.com/WasalX/wasalx-platform/issues/1)";

test("job limits fail above their cap without an unexpired dated deviation", async t => {
  const label = "ci.yml/example";
  const overCap = new Map([[label, { minutes: 4, p95Seconds: 120 }]]);
  const holds = minutes => new Map([[label, { review: "2026-12-22", minutes }]]);
  const deviation = holds(4);
  const limit = (minutes, measured = { p95Seconds: 120 }) => new Map([[label, { minutes, ...measured }]]);
  await t.test("a limit above its cap needs an unexpired deviation that holds it", () => {
    assert.deepEqual(jobLimitFindings(overCap, new Map(), "2026-12-08"),
      [label + ": 4 min is above its 3 min cap (p95 120 s) and no deviation holds it"]);
    assert.deepEqual(jobLimitFindings(overCap, deviation, "2026-12-22"), []);
    assert.deepEqual(jobLimitFindings(overCap, deviation, "2026-12-23"), [label + ": deviation expired on 2026-12-22"]);
    assert.deepEqual(jobLimitFindings(limit(2, {}), new Map(), "2026-12-08"),
      [label + ": 2 min has no recorded sample and no deviation"]);
    assert.deepEqual(jobLimitFindings(limit(2, {}), holds(2), "2026-12-08"), []);
    assert.deepEqual(jobLimitFindings(new Map(), deviation, "2026-12-08"), [label + ": deviation names no job limit"]);
  });
  await t.test("a limit at or below its cap passes, so a fresh sample never forces a raise", () => {
    assert.deepEqual(jobLimitFindings(limit(2), new Map(), "2026-12-08"), []);
    assert.deepEqual(jobLimitFindings(limit(3), new Map(), "2026-12-08"), []);
    assert.deepEqual(jobLimitFindings(limit(3), holds(3), "2026-12-08"), []);
  });
  await t.test("recorded successes must fit every limit, whatever its cap", () => {
    assert.deepEqual(jobLimitFindings(limit(3, { p95Seconds: 120, slowestSeconds: 200 }), new Map(), "2026-12-08"),
      [label + ": the slowest recorded success took 200 s, above the 3 min limit"]);
    assert.deepEqual(jobLimitFindings(limit(4, { p95Seconds: 120, slowestSeconds: 260 }), deviation, "2026-12-08"),
      [label + ": the slowest recorded success took 260 s, above the 4 min limit"]);
  });
  await t.test("a held limit never rises above its row, and may fall below it", () => {
    assert.deepEqual(jobLimitFindings(limit(30), deviation, "2026-12-08"),
      [label + ": 30 min is above the 4 min its deviation holds"]);
    assert.deepEqual(jobLimitFindings(limit(20, {}), holds(5), "2026-12-08"),
      [label + ": 20 min is above the 5 min its deviation holds"]);
    assert.deepEqual(jobLimitFindings(overCap, holds(5), "2026-12-08"), []);
  });
  await t.test("only the PR gate's Unit job reads the base branch", () => {
    for (const env of [{ GITHUB_EVENT_NAME: "pull_request", GITHUB_JOB: "typescript-comparison" },
      { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_JOB: "checks" }, { GITHUB_EVENT_NAME: "merge_group", GITHUB_JOB: "checks" }]) {
      assert.equal(baseBranchJobLimits(env), undefined, JSON.stringify(env));
    }
  });
  await t.test("a limit raised with its row against the base branch fails, and one lowered with it passes", () => {
    const base = { limits: new Map([[label, 4]]), deviations: holds(4) };
    assert.deepEqual(jobLimitFindings(limit(6), holds(6), "2026-12-08", base),
      [label + ": rises from 4 to 6 min in the change that adds or changes its deviation; raise it in its own measurement change"]);
    assert.deepEqual(jobLimitFindings(limit(6, {}), holds(6), "2026-12-08", { limits: base.limits, deviations: new Map() }),
      [label + ": rises from 4 to 6 min in the change that adds or changes its deviation; raise it in its own measurement change"]);
    assert.deepEqual(jobLimitFindings(limit(3, { p95Seconds: 60 }), holds(3), "2026-12-08", base), []);
    assert.deepEqual(jobLimitFindings(limit(4), holds(4), "2026-12-08", base), []);
  });
  const row = (reason, due = "2026-12-22", issue = fixtureHoldIssue, owner = "WasalX Delivery") =>
    jobLimitHoldTable + `| ${jobLimitRule} | ${reason} | ${issue} | ${owner} | ${due} |\n`;
  const holdsTwo = row("`ci.yml/a` (3 min) and `ci.yml/b` (4 min; its budget needs 2 min)");
  const rowLine = markdown => markdown.split("\n").find(line => line.startsWith("| " + jobLimitRule));
  assert.deepEqual(jobLimitDeviations(holdsTwo), new Map([
    ["ci.yml/a", { review: "2026-12-22", minutes: 3, line: rowLine(holdsTwo) }],
    ["ci.yml/b", { review: "2026-12-22", minutes: 4, line: rowLine(holdsTwo) }],
  ]));
  assert.throws(() => jobLimitDeviations(row("`ci.yml/a` (3 min) and `ci.yml/a` (3 min)")), /more than one job-limit deviation/u);
  assert.throws(() => jobLimitDeviations(row("`ci.yml/a` (3 min)", undefined, "")), /links its follow-up/u);
  assert.throws(() => jobLimitDeviations(row("`ci.yml/a` (3 min)", undefined, undefined, "")), /needs an Owner/u);
  assert.throws(() => jobLimitDeviations("## Deviations\n"), /needs a CI job limit holds section/u);
  assert.throws(() => jobLimitDeviations("## Deviations\n\n| CI/CD and Project definition files: Measure job durations and cap timeouts from p95 | sample | 2026-12-22 |\n\n"
    + holdsTwo), /CI job limits belong in the CI job limit holds section/u);
  assert.throws(() => jobLimitDeviations(row("These limits stay")), /names its job limits/u);
  assert.throws(() => jobLimitDeviations(row("`ci.yml/a` (3 min)", "2026-12-2")), /needs a due date/u);
  assert.throws(() => jobLimitDeviations(row("`ci.yml/a` (3 min)", "22 December 2026")), /needs a due date/u);
  // A review date must name a real calendar day, so a row cannot dodge expiry with an impossible date.
  for (const review of ["2026-02-30", "2026-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-12-00", "2026-12-32"]) {
    assert.throws(() => jobLimitDeviations(row("`ci.yml/a` (3 min)", review)), /needs a due date/u, review);
  }
  const leapDay = row("`ci.yml/a` (3 min)", "2028-02-29");
  assert.deepEqual(jobLimitDeviations(leapDay), new Map([["ci.yml/a", { review: "2028-02-29", minutes: 3, line: rowLine(leapDay) }]]));
  assert.throws(() => jobLimitDeviations(row("`ci.yml/a` and `ci.yml/b` (4 min)")), /holds minutes for each job limit/u);
  assert.throws(() => jobLimitDeviations(row("`ci.yml/a` (0 min)")), /holds minutes for each job limit/u);
});

test("each raised limit requires fresh observations in a dedicated measurement PR", async t => {
  const label = "ci.yml/example";
  const today = "2026-12-08";
  const workflow = minutes => new Map([[label, minutes]]);
  const observations = Array.from({ length: 5 }, (_, index) => ({ run: 20 + index, job: 200 + index, seconds: 140 }));
  const limit = (samples = observations) => new Map([[label, { minutes: 3, p95Seconds: 140, wholeJobObservations: [samples] }]]);
  const noDeviations = new Map();
  const deviation = reason => jobLimitDeviations(jobLimitHoldTable
    + `| ${jobLimitRule} | \`${label}\` (3 min) ${reason} | ${fixtureHoldIssue} | WasalX Delivery | 2026-12-22 |\n`);
  const base = { limits: workflow(2), deviations: noDeviations, measurementOnly: true,
    observedJobs: new Set(observations.map(({ job }) => job)) };
  await t.test("unchanged samples cannot authorize a raise", () => {
    assert.match(jobLimitFindings(limit(), noDeviations, today, base).join("\n"), /requires fresh whole-job observations/u);
  });
  const fresh = observations.map(({ run, job, seconds }) => ({ run: run + 10, job: job + 10, seconds }));
  await t.test("changing only the deviation reason cannot authorize a raise", () => {
    assert.match(jobLimitFindings(limit(fresh), deviation("New reason"), today, { ...base, deviations: deviation("Old reason") })
      .join("\n"), /adds or changes its deviation/u);
  });
  await t.test("a fix PR cannot raise a limit even with fresh observations", () => {
    assert.match(jobLimitFindings(limit(fresh), noDeviations, today, { ...base, measurementOnly: false }).join("\n"),
      /requires a dedicated measurement PR/u);
  });
  await t.test("a dedicated PR with fresh observations may raise a limit", () => {
    assert.deepEqual(jobLimitFindings(limit(fresh), noDeviations, today, base), []);
  });
});

test("a shared matrix raise needs fresh runs from a leg that supports the raised limit", async t => {
  for (const label of ["ci.yml/application-e2e owner shards", "ci.yml/images other images", "branch-image.yml/publish other images"]) {
    await t.test(label, () => {
      const observations = (offset, seconds) => Array.from({ length: 5 }, (_, index) => ({
        run: offset + index, job: offset * 10 + index, seconds,
      }));
      const oldSlow = observations(10, 230);
      const freshFast = observations(20, 150);
      const freshSlow = observations(30, 230);
      const timing = samples => ({ wholeJobObservations: [samples],
        p95Seconds: nearestRankP95(samples.map(({ seconds }) => seconds)) });
      const findings = slow => jobLimitFindings(new Map([[label, { minutes: 5,
        ...combinedTiming([timing(slow), timing(freshFast)]),
      }]]), new Map(), "2026-12-08", {
        limits: new Map([[label, 4]]), deviations: new Map(), measurementOnly: true,
        observedJobs: new Set(oldSlow.map(({ job }) => job)),
      });
      assert.match(findings(oldSlow).join("\n"), /fresh whole-job observations from at least five runs/u);
      assert.deepEqual(findings(freshSlow), []);
    });
  }
});

// #1049 removed Chromium from the browser build at 2026-12-04T07:22:35Z. Those
// single builds predate #1431. A queued job from an older revision can start later,
// so also check the successful build step recorded by Actions.
const portalDoubleBuild = {
  since: "2026-12-08T11:43:02Z",
  buildStep: "Build the portal twice and require identical client output",
};
// #1556 replaced browser setup, removed Chromium from the Zammad seed and added fixture admission.
const pinnedZammadRuntime = { since: "2026-12-12T06:07:07Z" };
const reviewedWorkloadChanges = new Map([
  ["ci.yml/portal-http", portalDoubleBuild],
  ["ci.yml/portal-browser-build", portalDoubleBuild],
  ["main-fast.yml/build-integration", portalDoubleBuild],
  ["ci.yml/changes", pinnedZammadRuntime],
  ["zammad-browser-evidence.yml/select-zammad-browser", pinnedZammadRuntime],
  ["cache-seed.yml/seed-zammad-cache", pinnedZammadRuntime],
  ["zammad-compatibility.yml/compatibility", pinnedZammadRuntime],
  ["zammad-compatibility.yml/database-upgrade", pinnedZammadRuntime],
]);

function currentWorkloadTiming(timings, change, legs = [null]) {
  const combined = combinedTiming(timings);
  if (change === undefined) return combined;
  const changedAt = utcTimestamp(change.since);
  assert(Number.isFinite(changedAt), "A reviewed workload change needs a UTC boundary");
  const observations = combined.wholeJobObservations ?? [];
  const current = sample => utcTimestamp(sample.started_at) >= changedAt;
  // A window straddling the change can still contain a slow success on the new workload.
  const successes = observations.flat().filter(current);
  for (const sample of successes) {
    if (change.buildStep) {
      assert.equal(sample.build_step, change.buildStep, "Portal measurements require the successful double-build step");
    }
    if (sample.job_key === "compatibility" && sample.matrix_leg === "browser") {
      assert.equal(sample.runtime_step, "Prepare pinned Zammad Chromium runtime", "Measure the pinned browser runtime");
    }
    if (sample.job_key === "seed-zammad-cache") {
      assert.equal(sample.chromium_seed, false, "Measure the Zammad seed without Chromium");
    }
    if (sample.job_key === "changes") {
      // Zammad-only changes also verify the fixture, but skip the full selection test.
      assert(sample.selection_step === "Check fail-safe test selection" && sample.selection_conclusion === "success",
        "Measure successful full selection on every changes job");
      assert(sample.fixture_step === "Verify the staged Playwright fixture mirror" && sample.fixture_conclusion === "success",
        "Measure full fixture admission on every changes job");
    }
  }
  const complete = observations.filter(samples => samples.length >= 5 && samples.every(current));
  const covered = new Set(complete.map(samples => samples[0].matrix_leg));
  if (!legs.every(leg => covered.has(leg))) {
    // Keep the old safety floor, but never let obsolete jobs supply a cap or release a hold.
    return { slowestSeconds: combined.slowestSeconds, wholeJobObservations: [] };
  }
  return {
    p95Seconds: Math.max(...complete.map(samples => nearestRankP95(samples.map(sample => sample.seconds)))),
    slowestSeconds: Math.max(...successes.map(sample => sample.seconds)),
    wholeJobObservations: complete,
  };
}

async function checkCiJobTimeouts(t, { read = readCiInput, files, today = new Date().toISOString().slice(0, 10),
  base = baseBranchJobLimits(), workloadChanges = reviewedWorkloadChanges } = {}) {
  const workflowDir = ".github/workflows";
  const workflow = workflowDir + "/ci.yml";
  const timingsPath = ".github/ci-timings.json";
  const comparisonWorkflow = workflowDir + "/typescript-comparison.yml";
  const workflowFiles = files ?? (await readdir(join(repository, workflowDir))).filter(file => /\.ya?ml$/u.test(file));
  const headWorkflows = new Map(await Promise.all(workflowFiles.map(async file => [file, parse(await read(workflowDir + "/" + file))])));
  const { jobs } = headWorkflows.get("ci.yml");
  const { jobs: comparison } = headWorkflows.get("typescript-comparison.yml");
  const seedWorkflow = workflowDir + "/cache-seed.yml";
  const { jobs: seeds } = headWorkflows.get("cache-seed.yml");
  assert.deepEqual(Object.keys(seeds).filter(id => Object.hasOwn(jobs, id)), [], "Seed job IDs must stay distinct from ci.yml jobs");
  // Seed selection has no recorded sample yet, so the workflow-wide check below holds it to its deviation.
  const measuredJobs = { ...jobs, "seed-caches": seeds["seed-caches"], "seed-zammad-cache": seeds["seed-zammad-cache"],
    "select-comparison": comparison["select-comparison"], "typescript-comparison": comparison["typescript-comparison"] };
  const timing = JSON.parse(await read(timingsPath));
  if (base?.timing) validateJobTimingEvidence(timing, base.timing);
  const { jobs: zammadEvidence } = headWorkflows.get("zammad-browser-evidence.yml");
  assert.deepEqual(Object.keys(zammadEvidence), ["select-zammad-browser", "zammad-browser"]);
  assert.equal(zammadEvidence["select-zammad-browser"]["timeout-minutes"], jobs.changes["timeout-minutes"],
    "Zammad selection shares the changes budget");
  assert.equal(zammadEvidence["zammad-browser"].uses, jobs["zammad-compatibility"].uses,
    "Zammad evidence must call the CI compatibility workflow");
  assert.equal(timing.workflow, workflow);
  assert.equal(
    timing.jobs["typescript-comparison"].workflow,
    comparisonWorkflow,
  );
  for (const id of ["seed-caches", "seed-zammad-cache"]) assert.equal(timing.jobs[id].workflow, seedWorkflow, id);
  const limits = new Map();
  const addLimit = (label, minutes, measured, legs) => {
    assert(!limits.has(label), label + " is checked twice");
    assert(positiveSafeInteger(minutes), label + " needs a whole-minute limit");
    const windows = takeWholeJobTimings(label, legs);
    const evidence = currentWorkloadTiming([measured, ...windows].filter(Boolean), workloadChanges.get(label), legs);
    limits.set(label, { minutes, ...evidence });
  };
  const scheduledCalls = {
    "clamav-runtime": ["clamav-runtime.yml", "clamav-runtime"],
    codeql: ["codeql.yml", "analyze"],
  };
  // No hosted sample is recorded for these jobs yet, so each needs a dated deviation.
  const unsampled = new Set(["code-scanning-gate", "portal-http"]);
  const requiredTimings = Object.keys(measuredJobs).filter(id =>
    !Object.hasOwn(scheduledCalls, id) && !unsampled.has(id));
  const retiredTimings = new Set(["pr-images", "pr-image-results"]);
  assert.deepEqual(Object.keys(timing.jobs).filter(id => !retiredTimings.has(id)).sort(), requiredTimings.sort());
  // The recorded sample covers the published image legs. The CI-only sidecar uses their shared default cap.
  const measuredImages = JSON.parse(await read("scripts/release/product-images.json")).map(({ image }) => image);
  const { locale, suite } = jobs["application-e2e"].strategy.matrix;
  const ownerTimeouts = suite.filter(({ roles }) => roles === "tenant_owner").map(({ timeout_minutes }) => timeout_minutes);
  const nonOwnerTimeouts = suite.filter(({ roles }) => roles !== "tenant_owner").map(({ timeout_minutes }) => timeout_minutes);
  const matrixLegs = {
    checks: jobs.checks.strategy.matrix.include.map(({ name }) => name),
    integration: jobs.integration.strategy.matrix.shard.map(String),
    "portal-integration": jobs["portal-integration"].strategy.matrix.suite,
    "application-e2e": suite.flatMap(({ roles, shard }) =>
      locale.map(language => [language, roles, shard && "shard " + shard + "/3"]
        .filter(Boolean).join(", "))),
    "platform-operator-e2e": jobs["platform-operator-e2e"].strategy.matrix.locale,
    images: measuredImages,
  };
  for (const [id, job] of Object.entries(measuredJobs)) {
    const record = timing.jobs[id];
    if (!record || !Object.hasOwn(record, "recent")) continue;
    if (id === "application-e2e" || id === "publish") {
      assert(record.recent?.legs && !Object.hasOwn(record.recent, "samples"), id + " requires a refresh per matrix leg");
    } else {
      assert(!job.strategy?.matrix && !job.uses, id + " must refresh each matrix leg through whole_jobs");
      assert(record.recent && !record.recent.legs, id + " requires a single-job refresh");
    }
  }
  const wholeJobRecords = new Map(Object.entries(timing.whole_jobs ?? {}));
  const wholeJobsById = new Map();
  const takeWholeJobTimings = (label, knownLegs) => {
    if (!wholeJobRecords.has(label)) return [];
    const records = measurementWindows(wholeJobRecords.get(label));
    assert(records.length > 0, label + " requires whole-job observations");
    wholeJobRecords.delete(label);
    const [file, jobKey] = label.split(" ")[0].split("/");
    const job = headWorkflows.get(file).jobs[jobKey];
    const matrix = job.strategy?.matrix;
    return records.map(record => {
      if (!matrix) {
        const workload = { workflow: file, job_key: jobKey, matrix_leg: null };
        return wholeJobLegTiming(record, label, workload, wholeJobWindow(record, label), wholeJobsById);
      }
      // CodeQL default-setup runs use a different build mode.
      if (label === "codeql.yml/analyze") {
        const init = job.steps.find(step => step.uses?.startsWith("github/codeql-action/init@"));
        assert(init?.with?.["build-mode"], label + " needs an explicit build mode");
        assert.equal(record.build_mode, init.with["build-mode"], label + " must measure its configured build mode");
      }
      const [axis, ...otherAxes] = Object.values(matrix);
      assert(knownLegs || (otherAxes.length === 0 && Array.isArray(axis)
        && axis.every(value => typeof value === "string" || typeof value === "number")),
      label + " needs a mapping from observations to its matrix");
      const legs = wholeJobMatrixTimings(record, label, file, jobKey, knownLegs ?? axis.map(String), wholeJobsById);
      return combinedTiming([...legs.values()]);
    });
  };
  // The recent Unit sample keeps each job's observations, with one job ID per job across both legs.
  const unitLegs = ["Unit 1/2", "Unit 2/2"];
  const recentUnitTiming = ({ unit_recent: recent }) => combinedTiming(
    [...wholeJobMatrixTimings(recent, "checks recent", "ci.yml", "checks", unitLegs, new Map()).values()]);
  const checkRunRange = (record, id) => {
    const { first_run: first, last_run: last, runs, window_start, window_end } = record;
    assert(positiveSafeInteger(first) && positiveSafeInteger(last) && first < last, id);
    if (hasIndependentWindow(record)) {
      assert(Date.parse(window_start) < Date.parse(window_end), id);
      const legs = matrixLegs[id];
      assert(Array.isArray(record.samples)
        || (legs?.length && legs.every(leg => Array.isArray(record.legs?.[leg]?.samples))),
        id + " requires job observations for its independent window");
    } else {
      assert(first >= timing.first_run && last <= timing.last_run, id);
      assert(runs <= timing.runs, id);
    }
  };
  const matrixP95 = (record, legs, id) => {
    assert.deepEqual(Object.keys(record.legs ?? {}).sort(), [...legs].sort(), id + " requires all measured matrix legs");
    const needsLegSamples = id === "portal-integration" || (hasIndependentWindow(record) && record.samples === undefined);
    const jobsById = new Map();
    const p95 = Math.max(...legs.map(leg => {
      const measurement = record.legs[leg];
      const label = id + "/" + leg;
      if (needsLegSamples) assert(Array.isArray(measurement.samples), label + " requires job observations");
      return measuredP95(measurement, label, { jobsById });
    }));
    if (needsLegSamples) {
      const samples = [...jobsById.values()];
      const runs = new Set(samples.map(sample => sample.run));
      validateObservedRunRange(runs, record, id);
      assert.equal(record.runs, runs.size, id);
      if (id === "portal-integration") {
        const { runs: evidenceRuns, p95_seconds: evidenceP95, max_success: max } = record.timeout_evidence;
        assert.equal(evidenceRuns, runs.size, id);
        assert.equal(evidenceP95, Math.round(record.p95_minutes * 60), id);
        assert.equal(max.seconds, Math.max(...samples.map(sample => sample.seconds)), id);
        assert.deepEqual(jobsById.get(max.job), max, id);
      }
    }
    assert.equal(record.p95_minutes, p95, id);
    return p95;
  };
  await t?.test("the portal timeout sample rejects later aggregate-only and incomplete matrix measurements", () => {
    const id = "portal-integration";
    const legs = matrixLegs[id];
    const { legs: observations, ...aggregate } = timing.jobs[id];
    assert.throws(() => matrixP95(aggregate, legs, id), /requires all measured matrix legs/u);
    assert.throws(() => matrixP95({ ...aggregate, legs: { tenant: observations.tenant } }, legs, id),
      /requires all measured matrix legs/u);
    assert.throws(() => matrixP95({ ...aggregate, legs: { tenant: {}, platform: observations.platform } }, legs, id),
      /requires job observations/u);
  });
  const invalidCoverageSamples = [
    ["non-positive duration", ({ samples }) => { samples[1].seconds = 0; }],
    ["fractional duration", ({ samples }) => { samples[1].seconds = 199.5; }],
    ["invalid run ID", ({ samples }) => { samples[1].run = -1; }],
    ["duplicate run ID", ({ samples }) => { samples[1].run = samples[0].run; }],
    ["missing job ID", ({ samples }) => { delete samples[1].job; }],
    ["invalid job ID", ({ samples }) => { samples[1].job = 0; }],
    ["duplicate job ID", ({ samples }) => { samples[1].job = samples[0].job; }],
    ["run outside the window", (record) => { record.samples[1].run = record.first_run - 1; }],
    ["first run not observed", (record) => { record.first_run--; }],
    ["last run not observed", (record) => { record.last_run++; }],
  ];
  for (const [description, corrupt] of invalidCoverageSamples) {
    await t?.test("coverage timing rejects " + description, () => {
      const record = structuredClone(timing.jobs["test-coverage"]);
      corrupt(record);
      assert.throws(() => measuredP95(record, "test-coverage"), { code: "ERR_ASSERTION" });
    });
  }
  await t?.test("the portal timing window matches the combined matrix observations", () => {
    const id = "portal-integration";
    const record = { ...timing.jobs[id], first_run: timing.jobs[id].first_run - 1 };
    assert.throws(() => matrixP95(record, matrixLegs[id], id), { code: "ERR_ASSERTION" });
  });
  const downloads = timing.artifact_downloads;
  const downloadLimits = new Map();
  for (const [id, sample] of Object.entries(downloads.steps)) {
    const runs = sampleRunKeys(sample.samples_seconds, id);
    validateObservedRunRange(runs, sample, id);
    const durations = Object.values(sample.samples_seconds);
    assert(durations.every(rows => Array.isArray(rows) && rows.length > 0
      && rows.every(value => Number.isSafeInteger(value) && value >= 0)), id);
    const seconds = durations.flat();
    assert(seconds.length >= 20, id);
    assert.equal(runs.length, sample.runs, id);
    const p95 = nearestRankP95(seconds);
    assert.equal(sample.p95_minutes, Number((p95 / 60).toFixed(4)), id);
    downloadLimits.set(id, Math.max(1, jobLimitMinutes(p95)));
  }
  const observedDownloads = new Set();
  const measuredRetryFloors = new Set();
  const isDownloadAction = step => /^actions\/download-artifact@/iu.test(step.uses);
  for (const [file, { jobs: workflowJobs }] of headWorkflows) {
    for (const [id, job] of Object.entries(workflowJobs)) {
      const label = file + "/" + id;
      const steps = job.steps ?? [];
      const downloadsInJob = steps.filter(step => isDownloadAction(step) || Object.hasOwn(downloads.steps, step.id));
      let downloadMinutes = 0;
      for (let index = 0; index < downloadsInJob.length;) {
        const [first, retry] = downloadsInJob.slice(index, index + 2);
        assert(Object.hasOwn(downloads.steps, first.id), label + " has an unbounded artifact download");
        const { attempts = 2 } = downloads.steps[first.id];
        const timeout = downloadLimits.get(first.id);
        observedDownloads.add(first.id);
        assert.equal(first["timeout-minutes"], timeout, label);
        assert.equal(first.if, undefined, label);
        if (attempts === 1) {
          assert.equal(first.uses, undefined, label);
          assert.equal(first["continue-on-error"], undefined, label);
          assert(first.run, label + " must download directly");
        } else {
          assert.equal(attempts, 2, label);
          assert(isDownloadAction(first), label);
          assert.equal(first["continue-on-error"], true, label);
          assert(retry && steps[steps.indexOf(first) + 1] === retry, label + " must retry immediately");
          assert.equal(retry.if, "steps." + first.id + ".outcome == 'failure'", label);
          assert.equal(retry.uses, first.uses, label);
          assert.deepEqual(retry.with, first.with, label);
          assert.equal(retry["timeout-minutes"], timeout, label);
          assert.equal(retry["continue-on-error"], undefined, label);
        }
        downloadMinutes += attempts * timeout;
        index += attempts;
      }
      const workRecord = downloads.job_work[label];
      const work = label === "ci.yml/application-e2e" ? workRecord?.recent : workRecord;
      assert.equal(Boolean(work), downloadMinutes > 0, label);
      if (work) {
        const retryBudget = Math.ceil(measuredP95(work, label) + downloadMinutes);
        if (label === "ci.yml/application-e2e") {
          // Each suite's limit covers the slowest work of its own legs plus the download retries.
          const { locale, suite } = job.strategy.matrix;
          const { recent } = timing.jobs[id];
          assert.equal(work.window_start, recent.window_start, label + " work sample window");
          assert.equal(work.window_end, recent.window_end, label + " work sample window");
          assert.deepEqual(Object.keys(work.legs).sort(), Object.keys(recent.legs).sort(), label + " work sample legs");
          const jobsById = new Map();
          const legWork = new Map(Object.entries(work.legs ?? {}).map(([leg, sample]) => {
            const description = "Application E2E work and full-job observations differ for " + leg;
            assert(Array.isArray(sample.samples), label + " " + leg + " requires job observations");
            const fullJobs = new Map(recent.legs[leg].samples.map(({ job, ...observation }) => [job, observation]));
            assert.equal(sample.samples.length, fullJobs.size, description);
            for (const { job, run, seconds } of sample.samples) {
              const full = fullJobs.get(job);
              assert(full?.run === run && seconds <= full.seconds && full.seconds - seconds <= downloadMinutes * 60, description);
            }
            return [leg, measuredP95(sample, label + " " + leg, { jobsById })];
          }));
          assert.equal(work.p95_minutes, Math.max(...legWork.values()), label);
          assert.equal(legWork.get(work.slowest_leg), work.p95_minutes, label);
          for (const { roles, shard, timeout_minutes } of suite) {
            const suiteLegs = locale.map(language => [language, roles, shard && "shard " + shard + "/3"].filter(Boolean).join(", "));
            assert(suiteLegs.every(leg => legWork.has(leg)), label + " needs work for " + suiteLegs.join(" and "));
            const suiteBudget = Math.ceil(Math.max(...suiteLegs.map(leg => legWork.get(leg))) + downloadMinutes);
            assert(timeout_minutes >= suiteBudget, `${label} ${roles} must cover its ${suiteBudget} min download budget`);
          }
        } else {
          assert(job["timeout-minutes"] >= retryBudget, label + " job timeout must cover the download budget");
        }
        measuredRetryFloors.add(label);
      }
    }
  }
  assert.deepEqual([...observedDownloads].sort(), Object.keys(downloads.steps).sort());
  assert.deepEqual([...measuredRetryFloors].sort(), Object.keys(downloads.job_work).sort());
  const zammadUpgradeJobs = timing.jobs.images.legs.zammad.base_upgrade.image_jobs;
  assert(zammadUpgradeJobs.some(({ conclusion }) => conclusion === "success"));
  assert(zammadUpgradeJobs.some(({ conclusion }) => conclusion === "cancelled"));
  validateJobSamples(zammadUpgradeJobs, "images/zammad base upgrade");
  // The base-upgrade sample preserves the cold-build allowance. Its cancelled builds stay as evidence of a tight time
  // budget, but only successful builds measure it.
  assert(zammadUpgradeJobs.every(({ conclusion }) => ["success", "cancelled"].includes(conclusion)));
  const zammadSuccesses = zammadUpgradeJobs.filter(({ conclusion }) => conclusion === "success");
  const zammadSuccessSeconds = zammadSuccesses.map(({ seconds }) => seconds);
  const zammadUpgradeTiming = {
    p95Seconds: nearestRankP95(zammadSuccessSeconds), slowestSeconds: Math.max(...zammadSuccessSeconds),
  };
  await t?.test("the TypeScript selector is measured from its own job", () => {
    const record = timing.jobs["select-comparison"];
    assert.equal(record?.workflow, comparisonWorkflow);
    assert(Array.isArray(record.samples), "select-comparison requires job observations");
  });
  await t?.test("Application E2E work is measured per current matrix leg", () => {
    const work = downloads.job_work["ci.yml/application-e2e"].recent;
    assert.deepEqual(Object.keys(work.legs ?? {}).sort(), [...matrixLegs["application-e2e"]].sort());
  });
  for (const [id, job] of Object.entries(measuredJobs)) {
    if (unsampled.has(id)) {
      const label = "ci.yml/" + id;
      if (id === "code-scanning-gate") {
        assert(job["timeout-minutes"] >= 2, "The code-scanning gate must cover its two-minute API budget");
      }
      addLimit(label, job["timeout-minutes"]);
      if (id === "portal-http" && !limits.get(label).wholeJobObservations?.length) {
        assert.equal(job["timeout-minutes"], jobs["portal-browser-build"]["timeout-minutes"],
          "Portal HTTP must share the browser build limit pending current whole-job evidence");
      }
      continue;
    }
    if (Object.hasOwn(scheduledCalls, id)) {
      const [file, calledJob] = scheduledCalls[id];
      assert.equal(job.uses, "./" + workflowDir + "/" + file, id);
      const called = headWorkflows.get(file);
      assert(Object.hasOwn(called.on, "workflow_call"), id);
      assert(Object.hasOwn(called.jobs, calledJob), id);
      continue;
    }
    const record = timing.jobs[id];
    checkRunRange(record, id);
    measuredP95(record, id);
    if (job.uses) {
      assert.equal(job.uses, "./" + record.workflow, id);
      const file = posix.basename(record.workflow);
      const { jobs: called } = headWorkflows.get(file);
      if (id === "privacy") {
        addLimit(file + "/privacy-scan", called["privacy-scan"]["timeout-minutes"], recordedTiming(record, id));
      } else if (id === "zammad-compatibility") {
        const compatibility = called.compatibility;
        matrixP95(record, [...compatibility.strategy.matrix.part, ...called["database-upgrade"].strategy.matrix.part], id);
        const parts = compatibility.strategy.matrix.part;
        addLimit(file + "/compatibility", compatibility["timeout-minutes"],
          combinedTiming(parts.map(part => recordedTiming(record.legs[part], id + "/" + part))), parts);
        const upgrade = called["database-upgrade"];
        addLimit(file + "/database-upgrade", upgrade["timeout-minutes"], undefined, upgrade.strategy.matrix.part);
        checkRunRange(record.source_checks, id + "/source-checks");
        measuredP95(record.source_checks, id + "/source-checks");
        addLimit(file + "/source-checks", called["source-checks"]["timeout-minutes"],
          recordedTiming(record.source_checks, id + "/source-checks"));
      } else {
        assert.equal(id, "publish", "Bind each reusable CI job to its called timeout");
      }
      continue;
    }
    const path = record.workflow ?? timing.workflow;
    const file = posix.basename(path);
    assert.equal(path, workflowDir + "/" + file, id + " requires a workflow file path");
    const boundJobs = headWorkflows.get(file).jobs;
    assert.deepEqual(
      boundJobs[record.job ?? id],
      job,
      id + " must bind to its job in " + path,
    );
    const label = file + "/" + (record.job ?? id);
    const legs = matrixLegs[id];
    assert.equal(Boolean(job.strategy?.matrix), Boolean(legs), id);
    if (legs) matrixP95(record, legs, id);
    const legTiming = leg => recordedTiming(record.legs[leg], id + "/" + leg);
    if (id === "checks") {
      const [unitLimit, lintLimit, defaultLimit] = matrixLimits(job["timeout-minutes"], "mode", ["unit", "lint"], label);
      addLimit(label + " Unit", unitLimit, combinedTiming([...unitLegs.map(legTiming), recentUnitTiming(record)]), unitLegs);
      const { setup_seconds, estimated_shard_seconds } = record.unit_cold_install;
      assert([setup_seconds, estimated_shard_seconds].every(seconds => Number.isSafeInteger(seconds) && seconds > 0), id);
      const coldUnitSeconds = setup_seconds + estimated_shard_seconds;
      assert(unitLimit >= jobLimitMinutes(coldUnitSeconds), `The Unit limit must cover the ${coldUnitSeconds}s cold-install estimate`);
      const coldLint = record.lint_cold_install;
      measuredP95(coldLint, "checks/Lint cold install");
      assert(coldLint.samples.every(({ pnpm_setup_seconds }) => Number.isSafeInteger(pnpm_setup_seconds)
        && pnpm_setup_seconds >= 0), "Lint setup must be timed");
      const lintTails = coldLint.samples.map(sample => sample.seconds - sample.pnpm_setup_seconds);
      assert(lintTails.every(seconds => Number.isSafeInteger(seconds) && seconds > 0), "Lint setup and tail must be timed");
      const coldLintSeconds = nearestRankP95(lintTails) + record.unit_cold_install.pnpm_setup_seconds;
      assert(lintLimit >= jobLimitMinutes(coldLintSeconds), `The Lint limit must cover the ${coldLintSeconds}s cold-install estimate`);
      addLimit(label + " Lint", lintLimit, combinedTiming([legTiming("Lint"), recordedTiming(coldLint, "checks/Lint cold install")]),
        ["Lint"]);
      const defaultLegs = ["Collection", "Typecheck"];
      addLimit(label + " Collection and Typecheck", defaultLimit, combinedTiming(defaultLegs.map(legTiming)), defaultLegs);
      continue;
    }
    if (id === "application-e2e") {
      const ownerLegs = legs.filter(leg => leg.split(", ")[1] === "tenant_owner");
      const otherLegs = legs.filter(leg => !ownerLegs.includes(leg));
      // Each limit group is measured from its own legs, in the recorded matrix sample and the recent re-measurement.
      const recent = wholeJobMatrixTimings(record.recent, label + " recent sample", file, id, legs, new Map());
      const groupTiming = group => combinedTiming(group.flatMap(leg => [legTiming(leg), recent.get(leg)]));
      const [ownerLimit] = ownerTimeouts;
      assert.deepEqual(ownerTimeouts, [ownerLimit, ownerLimit, ownerLimit], id + " owner caps");
      addLimit(label + " owner shards", ownerLimit, groupTiming(ownerLegs), ownerLegs);
      const [nonOwnerLimit] = nonOwnerTimeouts;
      assert.deepEqual(nonOwnerTimeouts, [nonOwnerLimit, nonOwnerLimit, nonOwnerLimit, nonOwnerLimit], id + " non-owner caps");
      addLimit(label + " other suites", nonOwnerLimit, groupTiming(otherLegs), otherLegs);
      assert.equal(job["timeout-minutes"], "${{ matrix.suite.timeout_minutes }}", id);
      continue;
    }
    if (id === "images") {
      const [zammadLimit, defaultLimit] = matrixLimits(job["timeout-minutes"], "image", ["zammad"], label);
      addLimit(label + " zammad", zammadLimit, combinedTiming([legTiming("zammad"), zammadUpgradeTiming]), ["zammad"]);
      // CI-only builds, such as the production secret sidecar, are measured from their own jobs.
      const ciOnlyJobsById = new Map();
      const ciOnlyTimings = Object.entries(record.ci_only_legs).map(([image, sample]) => {
        const sampleLabel = id + "/" + image + " CI-only build";
        assert(!legs.includes(image), sampleLabel + " is a published image");
        return wholeJobLegTiming(sample, sampleLabel, { workflow: file, job_key: id, matrix_leg: image },
          wholeJobWindow(sample, sampleLabel), ciOnlyJobsById);
      });
      const otherImages = legs.filter(leg => leg !== "zammad");
      addLimit(label + " other images", defaultLimit, combinedTiming([...otherImages.map(legTiming), ...ciOnlyTimings]),
        [...otherImages, ...Object.keys(record.ci_only_legs)]);
      continue;
    }
    if (id === "installer-portal") {
      const { before_vinext_seconds: before, vinext_to_finish_seconds: samples } = record.cold_archive_build;
      sampleRunKeys(samples, id + " cold archive");
      const seconds = Object.values(samples);
      assert(seconds.length >= 5 && [before, ...seconds].every(value => Number.isSafeInteger(value) && value > 0), id);
      const coldSeconds = before + nearestRankP95(seconds);
      assert(job["timeout-minutes"] >= jobLimitMinutes(coldSeconds),
        "Installer portal limit must cover the " + coldSeconds + "s cold-archive estimate");
    }
    if (id === "ci-gate") {
      // The review step can make two shell API calls and twelve bounded Python calls.
      assert(job["timeout-minutes"] >= 5, "ci-gate must cover its review-step budget");
    }
    const measured = [...(legs ?? []).map(legTiming)];
    if (id === "select-comparison") {
      measured.push(wholeJobLegTiming(record, label, { workflow: file, job_key: id, matrix_leg: null },
        wholeJobWindow(record, label)));
    } else {
      measured.push(recordedTiming(record, id));
    }
    if (record.recent) {
      // Cache seeding moved from ci.yml to cache-seed.yml with the same workload.
      const formerWorkflow = file === "cache-seed.yml" ? "ci.yml" : undefined;
      measured.push(wholeJobLegTiming(record.recent, label + " recent sample", { workflow: file, job_key: id, matrix_leg: null },
        wholeJobWindow(record.recent, label), undefined, formerWorkflow));
    }
    addLimit(label, job["timeout-minutes"], combinedTiming(measured), legs);
  }

  const { publish } = timing.jobs;
  assert.equal(publish.workflow, ".github/workflows/branch-image.yml");
  const release = headWorkflows.get("branch-image.yml").jobs.publish;
  assert.deepEqual(Object.keys(publish.image_legs).sort(), [...release.strategy.matrix.image].sort());
  const recentPublish = wholeJobMatrixTimings(publish.recent, "publish recent sample", "branch-image.yml", "publish",
    release.strategy.matrix.image, new Map());
  const defaultPublishP95 = Math.max(...Object.entries(publish.image_legs)
    .filter(([image]) => image !== "zammad")
    .map(([image, sample]) => measuredP95(sample, "publish/" + image)));
  const zammadP95 = measuredP95(publish.image_legs.zammad, "publish/zammad");
  measuredP95(publish.image_legs.zammad.recent_main_pushes, "publish/zammad previous sample", { jobIdsRequired: false });
  assert.equal(publish.p95_minutes, Math.max(defaultPublishP95, zammadP95));
  const publishTiming = image => combinedTiming([recordedTiming(publish.image_legs[image], "publish/" + image),
    recentPublish.get(image)]);
  const image = "connector-worker";
  const [connectorLimit, zammadPublishLimit, publishLimit] =
    matrixLimits(release["timeout-minutes"], "image", [image, "zammad"], "branch-image.yml/publish");
  addLimit("branch-image.yml/publish " + image, connectorLimit, publishTiming(image), [image]);
  addLimit("branch-image.yml/publish zammad", zammadPublishLimit, combinedTiming([publishTiming("zammad"),
    recordedTiming(publish.image_legs.zammad.recent_main_pushes, "publish/zammad previous sample")]), ["zammad"]);
  const otherPublishedImages = release.strategy.matrix.image.filter(leg => leg !== image && leg !== "zammad");
  addLimit("branch-image.yml/publish other images", publishLimit, combinedTiming(otherPublishedImages.map(publishTiming)),
    otherPublishedImages);

  const mainFast = timing.main_fast;
  assert.equal(mainFast.workflow, ".github/workflows/main-fast.yml");
  const { jobs: mainFastJobs } = headWorkflows.get("main-fast.yml");
  assert.deepEqual(Object.keys(mainFast.jobs).sort(), Object.keys(mainFastJobs).sort());
  for (const [id, record] of Object.entries(mainFast.jobs)) {
    measuredP95(record, "main-fast/" + id);
    addLimit(posix.basename(mainFast.workflow) + "/" + id, mainFastJobs[id]["timeout-minutes"],
      recordedTiming(record, "main-fast/" + id));
  }

  // A job missing whole-job evidence needs a dated deviation even when it has a download retry floor.
  const checkedJobs = new Set([...limits.keys()].map(label => label.split(" ")[0]));
  for (const [file, { jobs: workflowJobs }] of headWorkflows) {
    for (const [id, job] of Object.entries(workflowJobs)) {
      const label = file + "/" + id;
      if (checkedJobs.has(label)) continue;
      // A job without a limit runs for the runner's six-hour default, so only reusable-workflow calls omit it.
      if (job.uses) {
        assert.equal(job["timeout-minutes"], undefined, label + " sets its limit in the called workflow");
        continue;
      }
      addLimit(label, job["timeout-minutes"]);
    }
  }
  // The YAML-only reader must name exactly the limits checked above, so it can read the base branch the same way.
  assert.deepEqual([...wholeJobRecords.keys()], [], "Unused whole-job measurements");
  const headLimits = workflowJobLimits(headWorkflows);
  assert.deepEqual(headLimits, new Map([...limits].map(([label, { minutes }]) => [label, minutes])));
  const deviations = jobLimitDeviations(await read("DELIVERY.md"));
  if (base) base.measurementOnly = isJobLimitMeasurementChange(base, headWorkflows, headLimits);
  assert.deepEqual(jobLimitFindings(limits, deviations, today, base), []);
  const selection = ["ci.yml/changes", "zammad-browser-evidence.yml/select-zammad-browser"];
  if (!selection.every(label => limits.get(label).wholeJobObservations?.length)) {
    assert(selection.every(label => deviations.get(label)?.pending),
      "Keep both selection holds until each job has its own current window");
  }
}

const readCiInput = read;
test("CI job timeouts are covered by the measured limits", checkCiJobTimeouts);

const fixtureWindow = {
  measured_at: "2026-12-08", window_start: "2026-12-08T00:00:00Z", window_end: "2026-12-08T01:00:00Z",
};

function fixtureTiming(samples) {
  return {
    runs: samples.length, first_run: samples[0].run, last_run: samples.at(-1).run,
    p95_minutes: Number((nearestRankP95(samples.map(({ seconds }) => seconds)) / 60).toFixed(4)), samples,
  };
}

function fixtureWholeJob({ workflow, job_key, matrix_leg = null }, samples) {
  const started_at = "2026-12-08T00:10:00Z";
  return fixtureTiming(samples.map(sample => ({
    ...sample, workflow, job_key, matrix_leg, conclusion: "success", attempt: 1, started_at,
    completed_at: new Date(Date.parse(started_at) + sample.seconds * 1000).toISOString(),
  })));
}

function fixtureMatrix(legs) {
  return {
    ...fixtureWindow, runs: 5, first_run: 100, last_run: 104,
    p95_minutes: Math.max(...Object.values(legs).map(({ p95_minutes }) => p95_minutes)), legs,
  };
}

function jobLimitFixture(change = () => {}) {
  let jobId = 200;
  const samples = (seconds, tail = seconds) => Array.from({ length: 5 }, (_, index) => ({
    run: 100 + index, job: jobId++, seconds: index === 4 ? tail : seconds,
  }));
  const job = (minutes, properties) => ({ "timeout-minutes": minutes, ...properties });
  const matrix = (minutes, axes) => job(minutes, { strategy: { matrix: axes } });
  const workflow = jobs => ({ jobs });
  const legacy = seconds => ({ runs: 5, first_run: 100, last_run: 104, p95_minutes: Number((seconds / 60).toFixed(4)) });
  const downloadSteps = id => [
    { id, uses: "actions/download-artifact@fixture", "timeout-minutes": 1, "continue-on-error": true },
    { if: "steps." + id + ".outcome == 'failure'", uses: "actions/download-artifact@fixture", "timeout-minutes": 1 },
  ];
  const namedLegs = ["Unit 1/2", "Unit 2/2", "Lint", "Collection", "Typecheck"];
  const appSuites = [
    ...[1, 2, 3].map(shard => ({ roles: "tenant_owner", shard, timeout_minutes: 11 })),
    ...["admin", "agent", "supervisor", "readonly"].map(roles => ({ roles, timeout_minutes: 9 })),
  ];
  const appLegs = appSuites.map(({ roles, shard }) => ["en", roles, shard && "shard " + shard + "/3"].filter(Boolean).join(", "));
  const images = ["connector-worker", "control-api", "portal", "zammad"];
  const ciOnlyImage = "sidecar";
  const comparisonFile = ".github/workflows/typescript-comparison.yml";
  const seedFile = ".github/workflows/cache-seed.yml";
  const publishFile = ".github/workflows/branch-image.yml";
  const zammadFile = ".github/workflows/zammad-compatibility.yml";
  const manifest = "branch-image.yml/manifest";
  const aliases = "main-image-aliases.yml/aliases";
  const codeql = "codeql.yml/analyze";
  const ci = {
    changes: job(2),
    "zammad-compatibility": { uses: "./" + zammadFile },
    checks: matrix("${{ matrix.mode == 'unit' && 3 || matrix.mode == 'lint' && 2 || 2 }}",
      { include: namedLegs.map(name => ({ name })) }),
    integration: matrix(2, { shard: [1] }),
    "portal-http": job(4),
    "portal-browser-build": job(4),
    "portal-integration": { ...matrix(6, { suite: ["tenant", "platform"] }), steps: downloadSteps("portal-download") },
    "application-e2e": { ...matrix("${{ matrix.suite.timeout_minutes }}", { locale: ["en"], suite: appSuites }),
      steps: downloadSteps("app-download") },
    "platform-operator-e2e": matrix(2, { locale: ["en"] }),
    images: matrix("${{ matrix.image == 'zammad' && 7 || 5 }}", { image: [...images, ciOnlyImage] }),
    publish: { uses: "./" + publishFile },
    "ci-gate": job(5),
    "code-scanning-gate": job(2),
  };
  const workflows = {
    "ci.yml": workflow(ci),
    "typescript-comparison.yml": workflow({ "select-comparison": job(1), "typescript-comparison": job(2) }),
    "cache-seed.yml": workflow({ "seed-caches": job(2), "seed-zammad-cache": job(2) }),
    "zammad-browser-evidence.yml": workflow({
      "select-zammad-browser": job(2), "zammad-browser": { uses: "./" + zammadFile },
    }),
    "zammad-compatibility.yml": workflow({
      compatibility: matrix(4, { part: ["browser", "native"] }),
      "database-upgrade": matrix(4, { part: ["upgrade"] }),
      "source-checks": job(2),
    }),
    "branch-image.yml": workflow({
      publish: matrix("${{ matrix.image == 'connector-worker' && 8 || matrix.image == 'zammad' && 15 || 10 }}", { image: images }),
      manifest: job(5, { steps: downloadSteps("manifest-download") }),
    }),
    "main-image-aliases.yml": workflow({ aliases: job(10, { steps: downloadSteps("aliases-download") }) }),
    "codeql.yml": workflow({ analyze: { ...matrix(6, { language: ["python", "ruby"] }),
      steps: [{ uses: "github/codeql-action/init@fixture", with: { "build-mode": "none" } }] } }),
    "main-fast.yml": workflow({ lint: job(2) }),
  };
  const holds = { [manifest]: 5, [aliases]: 10, [codeql]: 6, "ci.yml/portal-http": 4, "ci.yml/portal-browser-build": 4,
    "ci.yml/changes": 2, "zammad-browser-evidence.yml/select-zammad-browser": 2,
    "cache-seed.yml/seed-zammad-cache": 2, "zammad-compatibility.yml/compatibility": 4,
    "zammad-compatibility.yml/database-upgrade": 4,
    "ci.yml/code-scanning-gate": 2, "ci.yml/ci-gate": 5 };
  const portalTenant = samples(260);
  const portal = fixtureMatrix({ tenant: fixtureTiming(portalTenant), platform: fixtureTiming(samples(200)) });
  const app = fixtureMatrix(Object.fromEntries(appLegs.map((matrix_leg, index) => [matrix_leg,
    fixtureWholeJob({ workflow: "ci.yml", job_key: "application-e2e", matrix_leg }, samples(index === 1 ? 500 : 410))])));
  const applicationWork = Object.fromEntries(Object.entries(app.legs).map(([leg, record]) => [leg,
    fixtureTiming(record.samples.map(({ run, job, seconds }) => ({ run, job, seconds: seconds - 40 })))]));
  const publishLegs = { "connector-worker": legacy(340), "control-api": legacy(400), portal: legacy(460), zammad: legacy(700) };
  const timing = {
    workflow: ".github/workflows/ci.yml", runs: 5, first_run: 100, last_run: 104,
    jobs: {
      changes: legacy(60),
      "zammad-compatibility": { ...legacy(160), workflow: zammadFile, source_checks: legacy(60),
        legs: { browser: legacy(160), native: legacy(110), upgrade: legacy(100) } },
      checks: { ...legacy(60), legs: Object.fromEntries(namedLegs.map(leg => [leg, legacy(60)])),
        unit_recent: fixtureMatrix(Object.fromEntries(namedLegs.slice(0, 2).map(matrix_leg => [matrix_leg,
          fixtureWholeJob({ workflow: "ci.yml", job_key: "checks", matrix_leg }, samples(100))]))),
        unit_cold_install: { setup_seconds: 30, estimated_shard_seconds: 60, pnpm_setup_seconds: 5 },
        lint_cold_install: fixtureTiming(samples(60).map(sample => ({ ...sample, pnpm_setup_seconds: 5 }))),
      },
      integration: { ...legacy(60), legs: { 1: legacy(60) } },
      "portal-browser-build": legacy(180),
      "portal-integration": { ...portal, timeout_evidence: { runs: 5, p95_seconds: 260, max_success: portalTenant[0] } },
      "application-e2e": { ...legacy(60), legs: Object.fromEntries(appLegs.map(leg => [leg, legacy(60)])), recent: app },
      "platform-operator-e2e": { ...legacy(60), legs: { en: legacy(60) } },
      images: { ...legacy(302), legs: { "connector-worker": legacy(210), "control-api": legacy(190), portal: legacy(230), zammad: {
        ...legacy(302), base_upgrade: { image_jobs: [
          { run: 300, job: jobId++, seconds: 276, conclusion: "success" },
          { run: 301, job: jobId++, seconds: 600, conclusion: "cancelled" },
        ] },
      } }, ci_only_legs: { [ciOnlyImage]: { ...fixtureWindow,
        ...fixtureWholeJob({ workflow: "ci.yml", job_key: "images", matrix_leg: ciOnlyImage }, samples(40)) } } },
      publish: { ...publishLegs.zammad, workflow: publishFile, image_legs: { ...publishLegs,
        zammad: { ...publishLegs.zammad, recent_main_pushes: legacy(600) } },
        recent: fixtureMatrix(Object.fromEntries(Object.entries(publishLegs).map(([matrix_leg, { p95_minutes }]) =>
          [matrix_leg, fixtureWholeJob({ workflow: "branch-image.yml", job_key: "publish", matrix_leg },
            samples(Math.round(p95_minutes * 60)))]))) },
      "ci-gate": legacy(120),
      "seed-caches": { ...legacy(60), workflow: seedFile },
      "seed-zammad-cache": { ...legacy(60), workflow: seedFile },
      "select-comparison": { ...fixtureWindow, workflow: comparisonFile,
        ...fixtureWholeJob({ workflow: "typescript-comparison.yml", job_key: "select-comparison" }, samples(20)) },
      "typescript-comparison": { ...legacy(60), workflow: comparisonFile },
    },
    main_fast: { workflow: ".github/workflows/main-fast.yml", jobs: { lint: legacy(60) } },
    artifact_downloads: {
      steps: Object.fromEntries(["portal", "app", "manifest", "aliases"].map(id => [id + "-download", {
        runs: 5, first_run: 100, last_run: 104, p95_minutes: 0.1667,
        samples_seconds: Object.fromEntries([100, 101, 102, 103, 104].map(run => [run, [10, 10, 10, 10]])),
      }])),
      job_work: {
        "ci.yml/portal-integration": legacy(180), [manifest]: legacy(120), [aliases]: legacy(180),
        "ci.yml/application-e2e": { recent: { ...fixtureMatrix(applicationWork), slowest_leg: appLegs[1] } },
      },
    },
    whole_jobs: {},
  };
  change({ ci, workflows, timing, holds, samples });
  const read = file => {
    if (file === ".github/ci-timings.json") return JSON.stringify(timing);
    if (file === "scripts/release/product-images.json") return JSON.stringify(images.map(image => ({ image })));
    if (file === "DELIVERY.md") {
      return jobLimitHoldTable + Object.entries(holds).map(([label, minutes]) => {
        const measured = ["ci.yml/ci-gate", "ci.yml/portal-browser-build", "ci.yml/keycloak-identity",
          "ci.yml/integration-coverage", "ci.yml/installer-portal", "ci.yml/checks Lint", "ci.yml/checks Collection and Typecheck"];
        const rule = measured.includes(label) ? jobLimitRule : pendingJobLimit;
        return `| ${rule} | \`${label}\` (${minutes} min) | ${fixtureHoldIssue} | WasalX Delivery | 2026-12-22 |`;
      }).join("\n");
    }
    const workflowFile = posix.basename(file);
    assert(Object.hasOwn(workflows, workflowFile), file + " is missing from the job-limit fixture");
    return JSON.stringify(workflows[workflowFile]);
  };
  return { read, files: Object.keys(workflows), today: "2026-12-08", base: null };
}

const checkJobLimitFixture = change => checkCiJobTimeouts(undefined, jobLimitFixture(change));

function checkMeasurementChange(setup, change, options = {}) {
  const previous = jobLimitFixture(setup);
  const workflows = new Map(previous.files.map(file => [file, parse(previous.read(".github/workflows/" + file))]));
  const current = jobLimitFixture(data => {
    setup(data);
    change(data);
  });
  const changedFiles = [".github/ci-timings.json", ...current.files.map(file => ".github/workflows/" + file)
    .filter(path => previous.read(path) !== current.read(path))];
  const timing = JSON.parse(previous.read(".github/ci-timings.json"));
  const base = {
    workflows, changedFiles, limits: workflowJobLimits(workflows), observedJobs: observedJobIds(timing),
    deviations: jobLimitDeviations(previous.read("DELIVERY.md")),
    timing,
  };
  return checkCiJobTimeouts(undefined, { ...current, base, ...options });
}

function fixtureObservationWindow(label, durations, firstRun = 110, hour = 2, day = 8) {
  const [workflow, job_key] = label.split(" ")[0].split("/");
  const time = minutes => new Date(Date.UTC(2026, 11, day, hour, minutes)).toISOString();
  const window = { measured_at: time(0).slice(0, 10), window_start: time(0), window_end: time(60) };
  let job = 10_000 + firstRun * 100;
  const measure = (seconds, matrix_leg) => fixtureTiming(Array.from({ length: 5 }, (_, index) => ({
    workflow, job_key, matrix_leg, run: firstRun + index, job: job++, attempt: 1, conclusion: "success",
    seconds, started_at: time(10), completed_at: new Date(Date.parse(time(10)) + seconds * 1000).toISOString(),
  })));
  if (typeof durations === "number") return { ...window, ...measure(durations, null) };
  const legs = Object.fromEntries(Object.entries(durations).map(([leg, seconds]) => [leg, measure(seconds, leg)]));
  return { ...fixtureMatrix(legs), ...window, first_run: firstRun, last_run: firstRun + 4 };
}

function fullSelectionWindow(seconds, firstRun, day = 12) {
  const window = fixtureObservationWindow("ci.yml/changes", seconds, firstRun, 8, day);
  for (const sample of window.samples) {
    sample.selection_step = "Check fail-safe test selection";
    sample.selection_conclusion = "success";
    sample.fixture_step = "Verify the staged Playwright fixture mirror";
    sample.fixture_conclusion = "success";
  }
  return window;
}

test("Zammad selector and pinned runtime limits require their own current measurements", async t => {
  const selector = "zammad-browser-evidence.yml/select-zammad-browser";
  const changes = "ci.yml/changes";
  const seed = "cache-seed.yml/seed-zammad-cache";
  const compatibility = "zammad-compatibility.yml/compatibility";
  const upgrade = "zammad-compatibility.yml/database-upgrade";
  const check = (day, corrupt = () => {}) => checkMeasurementChange(() => {}, ({ workflows, timing, holds }) => {
    const records = timing.whole_jobs;
    for (const [label, minutes, seconds, first] of [
      [selector, 1, 20, 110], [changes, 1, 45, 120], [seed, 1, 40, 130],
      [compatibility, 3, { browser: 140, native: 110 }, 140], [upgrade, 3, { upgrade: 135 }, 150],
    ]) {
      const [file, job] = label.split("/");
      workflows[file].jobs[job]["timeout-minutes"] = minutes;
      delete holds[label];
      records[label] = label === changes ? fullSelectionWindow(seconds, first, day)
        : fixtureObservationWindow(label, seconds, first, 8, day);
    }
    for (const sample of records[seed].samples) sample.chromium_seed = false;
    for (const sample of records[compatibility].legs.browser.samples) sample.runtime_step = "Prepare pinned Zammad Chromium runtime";
    corrupt(records);
  });
  await t.test("independent TypeScript timing and the two-minute Zammad hold coexist", () => checkJobLimitFixture());
  await t.test("the selector shares the changes limit", () => assert.rejects(() => checkJobLimitFixture(({ workflows }) => {
    workflows["zammad-browser-evidence.yml"].jobs["select-zammad-browser"]["timeout-minutes"] = 1;
  }), /Zammad selection shares/u));
  await t.test("the evidence job calls the same workflow", () => assert.rejects(() => checkJobLimitFixture(({ workflows }) => {
    workflows["zammad-browser-evidence.yml"].jobs["zammad-browser"].uses = "./other.yml";
  }), /must call the CI compatibility workflow/u));
  await t.test("pre-change windows cannot release any of the holds", () => assert.rejects(() => check(11),
    error => [selector, changes, seed, compatibility, upgrade].every(label =>
      error.actual?.some?.(finding => finding.startsWith(label + ": must stay at its held limit")))));
  await t.test("current windows cover the selector, admission, seed and every leg", () => check(12));
  await t.test("a legacy Chromium seed is ineligible", () => assert.rejects(() => check(12, records => {
    records[seed].samples[0].chromium_seed = true;
  }), /seed without Chromium/u));
  await t.test("the browser leg must prepare the pinned runtime", () => assert.rejects(() => check(12, records => {
    delete records[compatibility].legs.browser.samples[0].runtime_step;
  }), /pinned browser runtime/u));
  await t.test("selection alone cannot justify a full admission cut", () => assert.rejects(() => check(12, records => {
    delete records[changes].samples[0].fixture_step;
  }), /full fixture admission/u));
  await t.test("five Zammad-only admissions cannot replace full selection", () => assert.rejects(() => check(12, records => {
    for (const sample of records[changes].samples) {
      delete sample.selection_step;
      delete sample.selection_conclusion;
    }
  }), /full selection/u));
  for (const [field, value] of [
    ["selection_step", "Run node scripts/ci-selection.mjs"],
    ["selection_conclusion", "skipped"], ["selection_conclusion", "failure"], ["selection_conclusion", undefined],
    ["fixture_step", "Log in to the CI fixture registry for admission"],
    ["fixture_conclusion", "skipped"], ["fixture_conclusion", "failure"], ["fixture_conclusion", undefined],
  ]) {
    await t.test(`one ${field} of ${value} invalidates a mixed window`, () => assert.rejects(() => check(12, records => {
      records[changes].samples.at(-1)[field] = value;
    }), field.startsWith("selection") ? /full selection/u : /full fixture admission/u));
  }
  await t.test("a second faster window cannot discard a current full selection success", () =>
    assert.rejects(() => check(12, records => {
      records[changes] = [fullSelectionWindow(92, 105), records[changes]];
    }), /slowest recorded success took 92 s/u));
  for (const label of [changes, selector]) {
    await t.test(label + " cannot release its hold alone at two minutes", () => assert.rejects(() =>
      checkMeasurementChange(() => {}, ({ timing, holds }) => {
        timing.whole_jobs[label] = label === changes ? fullSelectionWindow(92, 120)
          : fixtureObservationWindow(selector, 60, 110, 8, 12);
        delete holds[label];
      }), /both selection holds/u));
  }
  const release = window => checkMeasurementChange(() => {}, ({ timing, holds }) => {
    timing.whole_jobs[changes] = window;
    timing.whole_jobs[selector] = fixtureObservationWindow(selector, 60, 110, 8, 12);
    delete holds[changes];
    delete holds[selector];
  });
  await t.test("fixture-only evidence cannot release the changes hold at two minutes", () => {
    const window = fullSelectionWindow(92, 120);
    for (const sample of window.samples) sample.selection_conclusion = "skipped";
    return assert.rejects(() => release(window), /full selection/u);
  });
  await t.test("both complete windows can release the two-minute holds", () => release(fullSelectionWindow(92, 120)));
});

function portalBuildWindow(label, seconds, firstRun = 110, hour = 13) {
  const window = fixtureObservationWindow(label, seconds, firstRun, hour);
  for (const sample of window.samples) sample.build_step = "Build the portal twice and require identical client output";
  return window;
}

test("only complete double-build measurements can release Portal limits", async t => {
  const http = "ci.yml/portal-http";
  const browser = "ci.yml/portal-browser-build";
  const fast = "main-fast.yml/build-integration";
  const setup = ({ timing, workflows, holds }) => {
    workflows["main-fast.yml"].jobs["build-integration"] = { "timeout-minutes": 4 };
    timing.main_fast.jobs["build-integration"] = { runs: 6, p95_minutes: 0.7333 };
    timing.jobs["portal-browser-build"].max_success = { run: 104, job: 5000, seconds: 146 };
    holds[fast] = 4;
  };
  for (const label of [http, browser, fast]) {
    const check = (record, minutes = 2, keepHold = false) => checkMeasurementChange(setup, ({ timing, workflows, holds }) => {
      const [file, id] = label.split("/");
      workflows[file].jobs[id]["timeout-minutes"] = minutes;
      if (!keepHold) delete holds[label];
      if (label === browser) timing.whole_jobs[http] = portalBuildWindow(http, 170, 160);
      if (record) timing.whole_jobs[label] = record;
    });
    const rejection = /Portal HTTP must share|must stay at its held limit|has no recorded sample|removing its pending hold/u;
    await t.test(label + " rejects a single build between #1049 and #1431", () =>
      assert.rejects(() => check(fixtureObservationWindow(label, 51, 110, 9), label === http ? 1 : 2), rejection));
    await t.test(label + " cannot release a hold using an older window at the same limit", () =>
      assert.rejects(() => check(portalBuildWindow(label, 170, 110, 9), 4), rejection));
    await t.test(label + " cannot cut under an unchanged hold with stale measurements", () =>
      assert.rejects(() => check(portalBuildWindow(label, 100, 110, 9), 3, true), rejection));
    await t.test(label + " rejects a mixed window across the workload change", () => {
      const mixed = portalBuildWindow(label, 68);
      mixed.window_start = "2026-12-08T11:00:00Z";
      mixed.samples[0].started_at = "2026-12-08T11:42:00Z";
      mixed.samples[0].completed_at = "2026-12-08T11:43:08Z";
      return assert.rejects(() => check(mixed), rejection);
    });
    await t.test(label + " requires the double-build step even on a later job", () => {
      const mixed = portalBuildWindow(label, 68);
      mixed.samples[0].build_step = "Build the portal";
      return assert.rejects(() => check(mixed), /double-build step/u);
    });
    await t.test(label + " rejects missing build identity", () =>
      assert.rejects(() => check(fixtureObservationWindow(label, 68, 110, 13)), /double-build step/u));
    await t.test(label + " validates every current job before releasing a hold", () => {
      const invalid = portalBuildWindow(label, 68);
      invalid.samples[0].attempt = 2;
      return assert.rejects(() => check(invalid), /successful first-attempt jobs/u);
    });
    await t.test(label + " accepts a complete double-build window", () => check(portalBuildWindow(label, 68)));
    await t.test(label + " keeps history without carrying over its old maximum", () =>
      check([fixtureObservationWindow(label, 146, 110, 9), portalBuildWindow(label, 68, 120)]));
    await t.test(label + " derives the cap only from current builds", () =>
      assert.rejects(() => check([fixtureObservationWindow(label, 170, 110, 9), portalBuildWindow(label, 68, 120)], 3),
        /above its 2 min cap|must stay at its held limit/u));
    await t.test(label + " preserves current slow successes", () =>
      assert.rejects(() => check(portalBuildWindow(label, 68), 1), /slowest recorded success took 68 s/u));
  }
  await t.test("stale Portal HTTP evidence cannot end the shared browser budget", () =>
    assert.rejects(() => checkMeasurementChange(setup, ({ ci, timing, holds }) => {
      ci["portal-browser-build"]["timeout-minutes"] = 2;
      delete holds[browser];
      timing.whole_jobs[browser] = portalBuildWindow(browser, 68);
      timing.whole_jobs[http] = fixtureObservationWindow(http, 51, 130, 9);
    }), /Portal HTTP must share the browser build limit/u));
});

test("a raise requires five distinct runs after the base workload window", async t => {
  for (const matrix of [false, true]) {
    const label = matrix ? "branch-image.yml/publish zammad" : "cache-seed.yml/seed-caches";
    const setup = ({ timing }) => {
      if (matrix) {
        const historical = timing.jobs.publish.image_legs.zammad;
        historical.recent_main_pushes = fixtureTiming(Array.from({ length: 5 }, (_, index) => ({
          run: 105 + index, seconds: 600,
        })));
      } else {
        timing.jobs["seed-caches"].recent = fixtureObservationWindow(label, 60, 105, 0);
        for (const sample of timing.jobs["seed-caches"].recent.samples) sample.job += 100_000;
      }
    };
    const check = (firstRun, hour) => checkMeasurementChange(setup, ({ timing, workflows }) => {
      if (matrix) {
        const publish = workflows["branch-image.yml"].jobs.publish;
        publish["timeout-minutes"] = publish["timeout-minutes"].replace("15", "16");
      } else {
        workflows["cache-seed.yml"].jobs["seed-caches"]["timeout-minutes"] = 3;
      }
      timing.whole_jobs[label] = fixtureObservationWindow(label, matrix ? { zammad: 730 } : 130, firstRun, hour);
    });
    for (const [reason, run, hour] of [
      ["replayed run IDs", 105, 2], ["unlisted earlier runs", 80, 2],
      ["one previously measured run", 109, 2], ["jobs inside the previous UTC window", 110, 0],
    ]) {
      await t.test(label + " rejects " + reason, () => assert.rejects(() => check(run, hour),
        /requires fresh whole-job observations/u));
    }
    await t.test(label + " accepts a later measurement", () => check(110, 2));
  }
});

test("independent metrics can refresh while whole-job windows retain their observations", async t => {
  const label = "ci.yml/integration";
  const setup = ({ timing }) => {
    timing.whole_jobs[label] = fixtureObservationWindow(label, { 1: 65 });
    timing.delivery_metrics = { ci_gate_feedback: { runs: 145 } };
    timing.nightly_install_stages = { stages: { admission: { p95_seconds: 159, samples: {
      100: { job: 5000, seconds: 159 },
    } } } };
  };
  await t.test("refresh stage and feedback statistics", () => checkMeasurementChange(setup, ({ timing }) => {
    const stage = timing.nightly_install_stages.stages.admission;
    stage.samples[101] = { job: 5001, seconds: 170 };
    stage.p95_seconds = 170;
    timing.delivery_metrics.ci_gate_feedback.runs++;
  }));
  const append = ({ timing }, corrupt = () => {}) => {
    const first = timing.whole_jobs[label];
    const next = fixtureObservationWindow(label, { 1: 80 }, 120, 4);
    corrupt(first, next);
    timing.whole_jobs[label] = [first, next];
  };
  await t.test("record a second window at the same key", () => checkMeasurementChange(setup, append));
  await t.test("validate the next window's derived p95", () => assert.rejects(
    () => checkMeasurementChange(setup, data => append(data, (_, next) => { next.legs[1].p95_minutes = 2; })),
    /integration 1/u));
  await t.test("replacement of an earlier window loses evidence", () => assert.rejects(
    () => checkMeasurementChange(setup, data => append(data, first => { first.legs[1].samples[0].seconds--; })),
    /must retain base timing evidence/u));
});

test("only post-change whole jobs supersede the historical cap and slowest success", async t => {
  for (const [label, durations] of [
    ["ci.yml/portal-browser-build", 52],
    ["ci.yml/keycloak-identity", 60],
    ["ci.yml/integration-coverage", 60],
    ["ci.yml/installer-portal", 60],
    ["ci.yml/checks Lint", { Lint: 60 }],
    ["ci.yml/checks Collection and Typecheck", { Collection: 60, Typecheck: 55 }],
  ]) {
    const id = label.split(" ")[0].split("/")[1];
    const setup = ({ ci, timing, holds }) => {
      const legacy = { runs: 5, first_run: 100, last_run: 104, p95_minutes: 2.4,
        max_success: { run: 104, job: 5000, seconds: 146 } };
      if (id === "checks") {
        const checks = timing.jobs.checks;
        checks.p95_minutes = legacy.p95_minutes;
        for (const leg of Object.keys(durations)) checks.legs[leg] = legacy;
        ci.checks["timeout-minutes"] = label.endsWith("Lint")
          ? "${{ matrix.mode == 'unit' && 3 || matrix.mode == 'lint' && 4 || 2 }}"
          : "${{ matrix.mode == 'unit' && 3 || matrix.mode == 'lint' && 2 || 4 }}";
      } else {
        ci[id] = { "timeout-minutes": 4 };
        timing.jobs[id] = legacy;
        if (id === "installer-portal") legacy.cold_archive_build = {
          before_vinext_seconds: 10, vinext_to_finish_seconds: { 101: 50, 102: 50, 103: 50, 104: 50, 105: 50 },
        };
      }
      holds[label] = 4;
    };
    const changed = { workloadChanges: new Map([[label, { since: "2026-12-08T01:00:00Z" }]]) };
    const check = (hour, minutes = 2, options = changed) => checkMeasurementChange(setup, ({ ci, timing, holds }) => {
      delete holds[label];
      if (id === "checks") ci.checks["timeout-minutes"] = ci.checks["timeout-minutes"].replace("4", String(minutes));
      else ci[id]["timeout-minutes"] = minutes;
      if (id === "portal-browser-build") {
        delete holds["ci.yml/portal-http"];
        timing.whole_jobs["ci.yml/portal-http"] = portalBuildWindow("ci.yml/portal-http", 170, 140);
      }
      if (hour !== undefined) timing.whole_jobs[label] = id === "portal-browser-build"
        ? portalBuildWindow(label, durations, 110, hour) : fixtureObservationWindow(label, durations, 110, hour);
    }, options);
    await t.test(label + " retains the old maximum before replacement", () => assert.rejects(
      () => check(undefined), /slowest recorded success took 146 s/u));
    await t.test(label + " rejects pre-change samples", () => assert.rejects(
      () => check(0), /slowest recorded success took 146 s/u));
    await t.test(label + " accepts the measured cut after the change", () => check(2));
    await t.test(label + " uses the new p95 for the cap", () => assert.rejects(
      () => check(2, 3), /above its 2 min cap/u));
    if (id === "portal-browser-build") {
      await t.test("the Portal build recognizes the reviewed Chromium removal and double build", () => check(13, 2, {}));
    } else {
      await t.test(label + " still needs a reviewed workload change", () => assert.rejects(
        () => check(2, 2, { workloadChanges: new Map() }), /slowest recorded success took 146 s/u));
    }
  }
});

test("scalar refreshes cannot pool matrix jobs", async t => {
  for (const id of ["integration", "platform-operator-e2e", "checks", "images", "publish", "application-e2e"]) {
    await t.test(id, () => assert.rejects(() => checkJobLimitFixture(({ timing }) => {
      const file = id === "publish" ? "branch-image.yml" : "ci.yml";
      timing.jobs[id].recent = fixtureObservationWindow(file + "/" + id, 90);
    }), /matrix.*leg/u));
  }
});

test("workflow matrix raises check the fresh evidence for their own legs", async t => {
  const scenarios = [
    {
      workflow: "ci.yml", job_key: "application-e2e", group: "owner shards",
      legs: { "en, tenant_owner, shard 1/3": 410, "en, tenant_owner, shard 2/3": 500, "en, tenant_owner, shard 3/3": 410 },
      slow: "en, tenant_owner, shard 2/3",
      lower: job => job.strategy.matrix.suite.filter(suite => suite.roles === "tenant_owner")
        .forEach(suite => { suite.timeout_minutes = 10; }),
    },
    {
      workflow: "ci.yml", job_key: "images", group: "other images",
      legs: { "connector-worker": 180, "control-api": 190, portal: 230, sidecar: 40 }, slow: "portal",
      lower: job => { job["timeout-minutes"] = "${{ matrix.image == 'zammad' && 7 || 4 }}"; },
    },
    {
      workflow: "branch-image.yml", job_key: "publish", group: "other images",
      legs: { "control-api": 400, portal: 460 }, slow: "portal",
      lower: job => { job["timeout-minutes"] = "${{ matrix.image == 'connector-worker' && 8 || matrix.image == 'zammad' && 15 || 9 }}"; },
    },
  ];
  for (const { workflow, job_key, group, legs, slow, lower } of scenarios) {
    const label = workflow + "/" + job_key + " " + group;
    await t.test(label, async () => {
      const observedJobs = new Set();
      const oldSlowJobs = [];
      const current = jobLimitFixture(({ timing, samples }) => {
        for (const leg of Object.values(timing.jobs[job_key].recent?.legs ?? {})) {
          leg.samples.forEach(({ job }) => observedJobs.add(job));
        }
        const measurements = Object.fromEntries(Object.entries(legs).map(([matrix_leg, seconds]) => [matrix_leg,
          fixtureWholeJob({ workflow, job_key, matrix_leg }, samples(seconds))]));
        measurements[slow].samples.forEach(({ job }) => { oldSlowJobs.push(job); observedJobs.add(job); });
        timing.whole_jobs[label] = fixtureMatrix(measurements);
      });
      const previous = jobLimitFixture(({ workflows }) => lower(workflows[workflow].jobs[job_key]));
      const workflows = new Map(previous.files.map(file => [file, parse(previous.read(".github/workflows/" + file))]));
      current.base = {
        workflows, limits: workflowJobLimits(workflows), deviations: jobLimitDeviations(previous.read("DELIVERY.md")),
        changedFiles: [".github/ci-timings.json", ".github/workflows/" + workflow], observedJobs,
      };
      await assert.rejects(() => checkCiJobTimeouts(undefined, current), /requires fresh whole-job observations/u);
      oldSlowJobs.forEach(job => observedJobs.delete(job));
      await checkCiJobTimeouts(undefined, current);
    });
  }
});

test("the job timeout guard rejects a recent Unit leg without observations", () => assert.rejects(
  () => checkJobLimitFixture(({ timing }) => { delete timing.jobs.checks.unit_recent.legs["Unit 2/2"].samples; }),
  /checks recent Unit 2\/2 requires job observations/u,
));

test("the Unit guard rejects aggregate-only timings presented as individual jobs", () => assert.rejects(
  () => checkJobLimitFixture(({ timing }) => {
    const leg = timing.jobs.checks.unit_recent.legs["Unit 2/2"];
    leg.samples = leg.samples.map(({ run, job }) => ({ run, job, seconds: Math.round(leg.p95_minutes * 60) }));
  }), /checks recent Unit 2\/2.*job timestamps/u,
));

test("Portal HTTP shares the browser build limit until it has whole-job evidence", async () => {
  await checkJobLimitFixture();
  const lower = ({ ci }) => { ci["portal-http"]["timeout-minutes"] = 3; };
  await assert.rejects(() => checkJobLimitFixture(lower), /Portal HTTP.*browser build.*limit/u);
  await checkJobLimitFixture(fixture => {
    lower(fixture);
    const { timing, holds } = fixture;
    const label = "ci.yml/portal-http";
    delete holds[label];
    timing.whole_jobs[label] = portalBuildWindow(label, 130);
  });
});

test("the job timeout guard checks that Application E2E work and full timings use the same jobs", () => assert.rejects(
  () => checkJobLimitFixture(({ timing }) => {
    const [leg] = Object.values(timing.artifact_downloads.job_work["ci.yml/application-e2e"].recent.legs);
    leg.samples[0].job = 900_000_000_001;
  }), /Application E2E work and full-job observations differ/u,
));

test("Application E2E work cannot replace an observation used to set the whole-job cap", () => assert.rejects(
  () => checkJobLimitFixture(({ timing }) => {
    const [leg, recent] = Object.entries(timing.jobs["application-e2e"].recent.legs)[0];
    const work = timing.artifact_downloads.job_work["ci.yml/application-e2e"].recent.legs[leg];
    const samples = recent.samples.map((sample, index) => index === 0 ? { ...sample, seconds: work.samples[0].seconds } : sample);
    Object.assign(recent, fixtureTiming(samples));
  }), /application-e2e.*whole-job duration must match its job timestamps/u,
));

test("the Zammad image limit checks each successful upgrade and excludes cancellations", async t => {
  const fixture = (tail, conclusion) => ({ timing }) => {
    const successes = Array.from({ length: 20 }, (_, index) => ({
      run: 900_000_000_000 + index, job: 900_100_000_000 + index, conclusion: "success", seconds: 302,
    }));
    timing.jobs.images.legs.zammad.base_upgrade.image_jobs = [
      ...successes,
      { run: 900_000_000_020, job: 900_100_000_020, conclusion, seconds: tail },
      { run: 900_000_000_021, job: 900_100_000_021, conclusion: "cancelled", seconds: 600 },
    ];
  };
  await t.test("a successful tail can exceed the limit with an unchanged p95", () => assert.rejects(
    () => checkJobLimitFixture(fixture(430, "success")),
    /ci\.yml\/images zammad: the slowest recorded success took 430 s, above the 7 min limit/u,
  ));
  await t.test("cancelled tails affect neither p95 nor maximum", () => checkJobLimitFixture(fixture(900, "cancelled")));
});

test("job budget floors still apply while their limits are held", async t => {
  for (const [file, id, minutes, message] of [
    ["ci.yml", "code-scanning-gate", 1, /two-minute API budget/u],
    ["ci.yml", "ci-gate", 4, /review-step budget/u],
    ["branch-image.yml", "manifest", 3, /manifest job timeout must cover the download budget/u],
    ["main-image-aliases.yml", "aliases", 4, /aliases job timeout must cover the download budget/u],
  ]) {
    await t.test(file + "/" + id, () => assert.rejects(
      () => checkJobLimitFixture(({ workflows }) => { workflows[file].jobs[id]["timeout-minutes"] = minutes; }), message,
    ));
  }
});

test("CodeQL and download jobs without whole-job observations require deviations", async t => {
  for (const label of ["codeql.yml/analyze", "branch-image.yml/manifest", "main-image-aliases.yml/aliases"]) {
    await t.test(label, () => assert.rejects(
      () => checkJobLimitFixture(({ holds }) => { delete holds[label]; }),
      error => error.code === "ERR_ASSERTION" && error.actual?.some?.(finding =>
        finding.startsWith(label + ":") && finding.includes("has no recorded sample and no deviation")),
    ));
  }
});

test("held jobs require whole-job evidence before their limits can be cut", async t => {
  const scenarios = [
    ["codeql.yml", "analyze", 3, 135],
    ["branch-image.yml", "manifest", 4, 145],
    ["main-image-aliases.yml", "aliases", 5, 240],
  ];
  for (const [workflow, job_key, minutes, seconds] of scenarios) {
    const label = workflow + "/" + job_key;
    await t.test(label, async () => {
      const lower = ({ workflows }) => { workflows[workflow].jobs[job_key]["timeout-minutes"] = minutes; };
      await assert.rejects(() => checkJobLimitFixture(lower), /must stay at its held limit.*whole-job evidence/u);
      await checkJobLimitFixture(fixture => {
        lower(fixture);
        const { timing, samples } = fixture;
        const measure = matrix_leg => fixtureWholeJob({ workflow, job_key, matrix_leg }, samples(seconds));
        timing.whole_jobs[label] = job_key === "analyze"
          ? { ...fixtureMatrix({ python: measure("python"), ruby: measure("ruby") }), build_mode: "none" }
          : { ...fixtureWindow, ...measure(null) };
      });
    });
  }
});

test("a pending hold cannot be removed or jointly lowered before whole-job measurement", async () => {
  const workflow = "branch-image.yml";
  const label = workflow + "/manifest";
  const previous = jobLimitFixture();
  const workflows = new Map(previous.files.map(file => [file, parse(previous.read(".github/workflows/" + file))]));
  const base = {
    workflows, limits: workflowJobLimits(workflows), deviations: jobLimitDeviations(previous.read("DELIVERY.md")),
    changedFiles: ["DELIVERY.md", ".github/workflows/" + workflow], observedJobs: new Set(),
  };
  for (const remove of [false, true]) {
    const current = jobLimitFixture(({ workflows: head, holds }) => {
      head[workflow].jobs.manifest["timeout-minutes"] = 4;
      if (remove) delete holds[label];
      else holds[label] = 4;
    });
    await assert.rejects(() => checkCiJobTimeouts(undefined, { ...current, base }),
      /manifest: must stay at its held limit of 5 min/u);
  }
});

test("legacy timing summaries cannot supply changed whole-job evidence", () => {
  const previous = jobLimitFixture();
  const base = { timing: JSON.parse(previous.read(".github/ci-timings.json")) };
  const current = jobLimitFixture(({ timing }) => { timing.jobs["portal-browser-build"].p95_minutes = 2; });
  return assert.rejects(() => checkCiJobTimeouts(undefined, { ...current, base }),
    /portal-browser-build must refresh timing through validated whole-job evidence/u);
});

test("pull requests retain base timing evidence before a limit can use a fallback", async t => {
  const fixture = change => jobLimitFixture(data => {
    const { ci, workflows, timing, samples } = data;
    const comparison = workflows["typescript-comparison.yml"].jobs["typescript-comparison"];
    const comparisonTiming = timing.jobs["typescript-comparison"];
    ci.changes = { "timeout-minutes": 2 };
    timing.jobs.changes = {
      runs: 5, first_run: 100, last_run: 104, p95_minutes: 0.2167,
      max_success: { run: 104, job: 1000, seconds: 54 },
      recent: { ...fixtureWindow,
        ...fixtureWholeJob({ workflow: "ci.yml", job_key: "changes" }, samples(74)) },
    };
    comparison["timeout-minutes"] = 9;
    comparisonTiming.p95_minutes = 5.2;
    comparisonTiming.recent = { ...fixtureWindow,
      ...fixtureWholeJob({ workflow: "typescript-comparison.yml", job_key: "typescript-comparison" }, samples(430)) };
    const integrationLeg = fixtureWholeJob({ workflow: "ci.yml", job_key: "integration", matrix_leg: "1" }, samples(90));
    timing.whole_jobs["ci.yml/integration"] = fixtureMatrix({ 1: integrationLeg });
    change?.(data);
  });
  const previous = fixture();
  const workflows = new Map(previous.files.map(file => [file, parse(previous.read(".github/workflows/" + file))]));
  const base = {
    workflows, limits: workflowJobLimits(workflows), deviations: jobLimitDeviations(previous.read("DELIVERY.md")),
    changedFiles: [".github/ci-timings.json"], observedJobs: new Set(),
    timing: JSON.parse(previous.read(".github/ci-timings.json")),
  };
  const check = change => checkCiJobTimeouts(undefined, { ...fixture(change), base });
  await t.test("changes cannot drop its refreshed sample and cut to one minute", () => assert.rejects(
    () => check(({ ci, timing }) => {
      delete timing.jobs.changes.recent;
      ci.changes["timeout-minutes"] = 1;
    }), /jobs\/changes\/recent.*must retain base timing evidence/u,
  ));
  await t.test("TypeScript comparison cannot drop its refreshed sample and fall back to seven minutes", () => assert.rejects(
    () => check(({ workflows, timing }) => {
      delete timing.jobs["typescript-comparison"].recent;
      workflows["typescript-comparison.yml"].jobs["typescript-comparison"]["timeout-minutes"] = 7;
    }), /jobs\/typescript-comparison\/recent.*must retain base timing evidence/u,
  ));
  await t.test("a whole-job sample cannot be dropped to cut a limit using an older sample", () => assert.rejects(
    () => check(({ ci, timing }) => {
      delete timing.whole_jobs["ci.yml/integration"];
      ci.integration["timeout-minutes"] = 1;
    }), /whole_jobs\/ci\.yml\/integration.*must retain base timing evidence/u,
  ));
  await t.test("a refreshed record keeps its original job durations", () => assert.rejects(
    () => check(({ timing }) => {
      const sample = timing.jobs.changes.recent.samples[0];
      sample.seconds = 70;
      sample.completed_at = "2026-12-08T00:11:10.000Z";
    }), /jobs\/changes\/recent\/samples.*must retain base timing evidence/u,
  ));
  await t.test("a valid whole-job record may be added while retaining the base samples", () => check(({ timing }) => {
    timing.whole_jobs["ci.yml/portal-browser-build"] = portalBuildWindow("ci.yml/portal-browser-build", 185);
  }));
});

test("whole-job evidence determines the limit cap and longest success", async t => {
  const fixture = (tail, corrupt = () => {}, seconds = 225) => ({ timing, holds, samples }) => {
    const label = "branch-image.yml/manifest";
    delete holds[label];
    const record = { ...fixtureWindow,
      ...fixtureWholeJob({ workflow: "branch-image.yml", job_key: "manifest" }, samples(seconds, tail)) };
    corrupt(record);
    timing.whole_jobs[label] = record;
  };
  await t.test("whole manifest jobs supply the cap and the longest success", async () => {
    await checkJobLimitFixture(fixture(225));
    await assert.rejects(() => checkJobLimitFixture(fixture(301)),
      /branch-image\.yml\/manifest: the slowest recorded success took 301 s, above the 5 min limit/u);
  });
  await t.test("work-only measurements cannot supply the manifest cap", () => assert.rejects(
    () => checkJobLimitFixture(fixture(225, ({ samples }) => {
      samples[0].completed_at = "2026-12-08T00:14:15Z";
    })), /manifest.*whole-job duration/u,
  ));
  await t.test("measurements from a different workload cannot supply the manifest cap", () => assert.rejects(
    () => checkJobLimitFixture(fixture(225, ({ samples }) => { samples[0].job_key = "publish"; })), /manifest.*workload/u,
  ));
  await t.test("measurements without run boundaries cannot supply the manifest cap", () => assert.rejects(
    () => checkJobLimitFixture(fixture(225, record => { delete record.first_run; delete record.last_run; })), /manifest.*run boundaries/u,
  ));
  await t.test("only the validated observations supply the manifest cap", () => assert.rejects(
    () => checkJobLimitFixture(fixture(90, record => {
      record.timeout_evidence = { runs: 5, p95_seconds: 225, max_success: { run: 1, job: 2, seconds: 225 } };
    }, 90)), /manifest: 5 min is above its 2 min cap/u,
  ));
  await t.test("matrix observations measure their own leg and successful attempt", async () => {
    const check = (corrupt = () => {}) => checkJobLimitFixture(({ timing, holds, samples }) => {
      const label = "codeql.yml/analyze";
      delete holds[label];
      const legs = Object.fromEntries(["python", "ruby"].map(matrix_leg => [matrix_leg,
        fixtureWholeJob({ workflow: "codeql.yml", job_key: "analyze", matrix_leg }, samples(260))]));
      corrupt(legs);
      timing.whole_jobs[label] = { ...fixtureMatrix(legs), build_mode: "none" };
    });
    await check();
    await assert.rejects(() => check(({ ruby }) => { ruby.samples[0].matrix_leg = "python"; }), /analyze ruby.*workload/u);
    await assert.rejects(() => check(({ ruby }) => { ruby.samples[0].conclusion = "cancelled"; }), /analyze ruby.*successful/u);
  });
});

test("Storybook runs the static and visual browser coverage in the full suite", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  assert.equal(jobs.storybook.needs, "changes");
  assert.equal(jobs.storybook.if, fullSuiteCondition);
  assert(jobs.storybook.steps.some(({ run }) =>
    run && runsFile(run, "scripts/storybook-visual-regression.mjs", "--update-snapshots=none")
    && words(run).includes("tests/visual/storybook-ci.spec.ts")
    && words(run).includes("tests/visual/design-system.spec.ts")));
  assert(jobs["ci-gate"].needs.includes("storybook"));
});

test("the queue, both schedules and full dispatch select the full image matrix", async t => {
  const { on, jobs: { changes } } = parse(await read(".github/workflows/ci.yml"));
  const baseStep = changes.steps.find(step => step.id === "selector-base");
  const matrixStep = changes.steps.find(step => step.id === "matrix");
  assert.equal(baseStep.env.BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || github.event.merge_group.base_sha }}");
  assert.equal(matrixStep.if, "github.event_name != 'pull_request'");
  assert.equal(changes.outputs.matrix, "${{ steps.matrix.outputs.matrix }}");
  const directory = await mkdtemp(join(tmpdir(), "queue-installer-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output").replaceAll("\\", "/");
  const base = "a".repeat(40);
  const check = async (run, env) => {
    await writeFile(output, "");
    const result = runWorkflowScript(run, { BASE: base, GITHUB_OUTPUT: output, ...env }, repository);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return await readFile(output, "utf8");
  };
  const selector = 'git() { [[ "$*" == "merge-base --is-ancestor $BASE HEAD" ]] || exit 99; return "$ANCESTOR_STATUS"; }\n';
  assert.equal(await check(selector + baseStep.run, { ANCESTOR_STATUS: "0" }), "sha=" + base + "\n");
  assert.equal(await check(selector + baseStep.run, { ANCESTOR_STATUS: "1" }), "");

  const catalog = JSON.parse(await read("scripts/release/product-images.json")).map(({ image }) => image);
  // Each CI-only image build has its own recorded timing leg, so its job limit is measured too.
  const { ci_only_legs: ciOnlyLegs } = JSON.parse(await read(".github/ci-timings.json")).jobs.images;
  const expected = [...catalog, ...Object.keys(ciOnlyLegs)].sort();
  assert.equal(expected.length, 22);
  for (const [event, cron] of [
    ["merge_group", ""], ...on.schedule.map(({ cron }) => ["schedule", cron]), ["workflow_dispatch", ""],
  ]) {
    const result = await check(matrixStep.run, { GITHUB_EVENT_NAME: event, SCHEDULE: cron });
    assert.match(result, /^matrix=[^\n]+\n$/u);
    assert.deepEqual(JSON.parse(result.slice("matrix=".length)).include.map(({ image }) => image).sort(), expected);
  }
});

test("TypeScript comparison runs as an advisory job on affected PRs", async t => {
  const ciSource = await read(".github/workflows/ci.yml");
  assert(!/typescript[- ]comparison/iu.test(ciSource), "The comparison must have its own workflow run");
  const ci = parse(ciSource);
  const { on, permissions, concurrency, jobs } = parse(await read(".github/workflows/typescript-comparison.yml"));
  assert.deepEqual(on, {
    pull_request: { types: ["opened", "synchronize", "reopened", "closed"] },
  });
  assert.deepEqual(permissions, { contents: "read" });
  assert.notEqual(concurrency.group, ci.concurrency.group);
  // A merged or closed PR cancels its queued comparison through the per-PR run group.
  assert.match(concurrency.group, /format\('pr-\{0\}', github\.event\.pull_request\.number\)/u);
  assert.equal(concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
  assert.deepEqual(Object.keys(jobs), ["select-comparison", "typescript-comparison"]);
  const { "select-comparison": changes, "typescript-comparison": job } = jobs;
  for (const lane of [changes, job]) {
    assert.equal(lane.permissions, undefined);
    for (const step of lane.steps.filter(step => step.uses)) {
      assert.match(step.uses, /^actions\/[\w/-]+@[a-f0-9]{40}$/u);
      if (step.uses.startsWith("actions/checkout@")) assert.equal(step.with["persist-credentials"], false);
    }
  }
  // Closed events only cancel: no job may run, including those that override success() with !cancelled().
  const closedGate = "github.event.action != 'closed'";
  assert.equal(changes.if, "${{ " + closedGate + " }}");
  for (const [name, lane] of Object.entries(jobs)) assert(lane.if?.includes(closedGate), name);
  assert.equal(changes.steps[0].with["fetch-depth"], 2);
  assert.equal(changes.env.BASE, "HEAD^1");
  assert.equal(changes.outputs.needed, "${{ steps.paths.outputs.needed == 'false' && steps.selection.outputs.full == 'false' && 'false' || 'true' }}");
  const paths = changes.steps.find(step => step.id === "paths");
  const selection = changes.steps.find(step => step.id === "selection");
  assert.equal(selection.if, "steps.paths.outputs.needed == 'false'");
  assert.equal(selection.run, ci.jobs.changes.steps.find(step => step.id === "selection").run);
  assert.equal(job.needs, "select-comparison");
  assert.equal(job.if, "${{ !cancelled() && " + closedGate + " && needs.select-comparison.outputs.needed != 'false' }}");
  assert.equal(job.strategy, undefined);
  assert.equal(job["continue-on-error"], undefined);
  const checkouts = job.steps.filter(step => step.uses?.startsWith("actions/checkout@"));
  assert.deepEqual(checkouts.map(step => step.with.path), ["candidate", "baseline"]);
  assert.equal(checkouts[1].with.ref, "${{ github.event.pull_request.base.sha }}");
  const unit = job.steps.find(step => step.name === "Run the unit suite on TypeScript 7 output");
  assert.equal(unit.if, "${{ !cancelled() && steps.compare.outputs.emit == 'different' }}");
  assert.equal(unit["working-directory"], "candidate");
  const baseline = job.steps.find(step => step.name === "Compare the main baseline");
  assert.equal(baseline["working-directory"], "baseline");
  assert.match(baseline.run, /^bash "\$GITHUB_WORKSPACE\/candidate\/\.github\/actions\/ci-pnpm\/bootstrap\.sh" >\/dev\/null\nexport COREPACK_ENABLE_NETWORK=0\npnpm install --frozen-lockfile --fetch-retries=2$/mu);
  assert.match(unit.run, /^\(\n {2}cd \.zammad-addon\n {2}bash \.\.\/\.github\/actions\/ci-pnpm\/bootstrap\.sh >\/dev\/null\n {2}COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile --fetch-retries=2\n\)$/mu);
  assert(unit.run.includes("node scripts/test-unit.mjs"));

  const directory = await mkdtemp(join(tmpdir(), "typescript-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", windowsHide: true }).trim();
  git("init", "--quiet", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const output = join(directory, "selection").replaceAll("\\", "/");
  const cases = [
    { file: null, pathNeeded: true },
    { file: "docs/example.md", pathNeeded: false, full: false, checks: false },
    { file: "DELIVERY.md", pathNeeded: false, full: false, checks: true },
    { file: "unmapped.md", pathNeeded: false, full: true, checks: true },
    { file: ".github/workflows/typescript-comparison.yml", pathNeeded: false, full: true, checks: true },
    { file: "compiler.ts", pathNeeded: true },
    { file: "pnpm-lock.yaml", pathNeeded: true },
    { file: ".github/actions/ci-pnpm/bootstrap.sh", pathNeeded: true },
    { file: ".github/workflows/ci.yml", pathNeeded: true },
  ];
  for (const file of ["scripts/ci-selection.mjs", ...cases.flatMap(entry => entry.file ?? [])]) {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(join(directory, file), file === "scripts/ci-selection.mjs" ? await read(file) : "base fixture\n");
    git("add", "--", file);
  }
  await mkdir(join(directory, "tests"));
  await writeFile(join(directory, "tests/delivery.test.mjs"), 'read("DELIVERY.md");\n');
  git("add", "--", "tests/delivery.test.mjs");
  git("commit", "--quiet", "-m", "Base");
  for (const { file, pathNeeded, full, checks } of cases) {
    if (file) {
      await writeFile(join(directory, file), "fixture\n");
      git("add", "--", file);
      const base = git("rev-parse", "HEAD");
      const tree = git("write-tree");
      const feature = git("commit-tree", tree, "-p", base, "-m", "Change one input");
      git("update-ref", "HEAD", git("commit-tree", tree, "-p", base, "-p", feature, "-m", "PR test merge"));
    }
    await writeFile(output, "");
    const env = { ...changes.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: output + ".md" };
    const result = runWorkflowScript(paths.run, env, directory);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await readFile(output, "utf8")).trim(), `needed=${pathNeeded}`, file ?? "unavailable base");
    if (!pathNeeded) {
      const result = runWorkflowScript(selection.run, env, directory);
      assert.equal(result.status, 0, result.stderr);
      const outputs = (await readFile(output, "utf8")).trimEnd().split("\n");
      assert(outputs.includes(`full=${full}`), file);
      assert(outputs.includes(`checks=${checks}`), file);
    }
  }
});

test("nightly install is report-only, read-only and runs on schedule, dispatch and RC tags", async () => {
  const path = ".github/workflows/nightly-install.yml";
  const { on, permissions, jobs } = parse(await read(path));
  const job = jobs["nightly-install"];
  assert.equal(job["continue-on-error"], undefined);
  assert.deepEqual(on, {
    schedule: [2, 8, 14, 20].map(hour => ({ cron: `17 ${hour} * * *` })),
    workflow_dispatch: {
      inputs: {
        commit: { description: "Exact published main commit SHA (optional)", type: "string", required: false },
        full_nightly: { description: "Run the full nightly suite, including Zammad compatibility", type: "boolean", default: false },
      },
    },
    push: { tags: ["v*-rc.*"] },
  });
  assert.deepEqual(jobs["nightly-guard"].permissions, { actions: "read" });
  assert.deepEqual(jobs["nightly-guard"].concurrency, { group: "nightly-install-admission", queue: "max" });
  assert.equal(jobs["frozen-disk-qemu"], undefined);
  for (const name of ["nightly-install", "zammad-compatibility", "docker-smoke"]) {
    assert.equal(jobs[name].needs, "nightly-guard", name);
    assert.match(jobs[name].if, /!cancelled\(\) && needs\.nightly-guard\.outputs\.skip != 'true'/u, name);
  }
  assert.match(jobs["zammad-compatibility"].if,
    /github\.event_name == 'schedule' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.full_nightly\)/u);
  const smokeRuntime = jobs["docker-smoke"];
  assert.equal(smokeRuntime.if, jobs["zammad-compatibility"].if);
  const runtimeStep = smokeRuntime.steps.find(step => runsFile(step.run ?? "", "scripts/test-docker-stack.sh"));
  assert.ok(runtimeStep);
  assert.equal(runtimeStep.if, undefined);
  assert.equal(runtimeStep["continue-on-error"], undefined);
  assert.match(job.if, /\(github\.event_name == 'push' && github\.ref_type == 'tag'\)/u);
  assert.match(job.if, /github\.event_name == 'workflow_dispatch'/u);
  assert.deepEqual(permissions, { contents: "read" });
  assert.deepEqual(job.permissions, { contents: "read", actions: "read", packages: "read" });
  assert.equal(job["runs-on"], "ubuntu-24.04");
  const actions = job.steps.filter(step => step.uses);
  const { runs } = parse(await read(cosignAction + "/action.yml"));
  const remoteActions = actions.flatMap(step => step.uses === cosignAction
    ? runs.steps.filter(nested => nested.uses) : [step]);
  assert(remoteActions.every(step => /@[0-9a-f]{40}$/u.test(step.uses)));
  assert.equal(actions.find(step => step.uses.startsWith("actions/checkout@")).with["persist-credentials"], false);
  assert(!JSON.stringify(job).includes("secrets."));
  assert(job.steps.some(step => step.if?.startsWith("always()")));
  assert(!parse(await read(".github/workflows/ci.yml")).jobs["ci-gate"].needs.includes("nightly-install"));
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  const probe = await read("scripts/dev-install/probe.mjs");
  assert.match(rehearsal, /phase native-preflight [^]*phase probe-scan 5m sudo -H env "PATH=\$PATH" node scripts\/dev-install\/probe\.mjs [^]*--held-services ''[^]*\.services == \.expected_services[^]*\.rerendered_hashes == \.expected_services[^]*phase configured-reinstall/u);
  assert.match(probe, /const active = activeServiceNames\(model, composeProfiles\);[^]*expected_services: active\.length/u);
  for (const source of [probe, rehearsal, await read(path)]) {
    assert.doesNotMatch(source, /\b37\b/u);
  }
});

test("the latest ended installer decides whether to skip the nightly", async t => {
  const { jobs } = parse(await read(".github/workflows/nightly-install.yml"));
  const { run: script, env: { NIGHTLY_WINDOW_HOURS } } = jobs["nightly-guard"].steps.find(step => step.id === "recent");
  const directory = await mkdtemp(join(tmpdir(), "nightly-guard-"));
  const output = join(directory, "output").replaceAll("\\", "/");
  const calls = join(directory, "calls").replaceAll("\\", "/");
  const summary = join(directory, "summary").replaceAll("\\", "/");
  const schedule = { id: 1, event: "schedule", run_started_at: "2026-01-02T04:00:00Z",
    updated_at: "2026-01-02T05:00:00Z", status: "completed", conclusion: "success" };
  const dispatch = { ...schedule, id: 3, event: "workflow_dispatch", run_started_at: "2026-01-02T20:00:00Z",
    updated_at: "2026-01-02T22:00:00Z" };
  const failed = { ...dispatch, conclusion: "failure" };
  const inProgress = { ...dispatch, status: "in_progress", conclusion: null };
  const cancelled = { ...dispatch, conclusion: "cancelled" };
  const admitted = { id: 302, name: "nightly-guard", conclusion: "success", run_attempt: 1,
    steps: [{ name: "Admit full nightly", conclusion: "success" }] };
  const installer = (conclusion, completed_at = "2026-01-02T21:00:00Z", id = 303) =>
    ({ id, name: "nightly-install", status: "completed", conclusion, completed_at, run_attempt: 1 });
  const older = installer("success", "2026-01-02T05:00:00Z", 101);
  const running = { ...installer(null, null, 304), status: "in_progress" };
  const rerun = { ...inProgress, run_attempt: 2 };
  const api = "repos/example/repo/actions/";
  const runsPath = api + "workflows/nightly-install.yml/runs?branch=main&per_page=100";
  const boundedRunsPath = api + "workflows/nightly-install.yml/runs?branch=main&created=%3E%3D2025-12-03T04:00:00Z&per_page=100";
  const pages = (field, entries) => entries.length
    ? entries.map(entry => ({ total_count: entries.length, [field]: [entry] }))
    : [{ total_count: 0, [field]: [] }];
  const fixture = String.raw`
date() {
  if [[ "$*" == '-u +%s' ]]; then printf '%s\n' "$NOW"; else command date "$@"; fi
}
timeout() {
  [[ "$1 $2 $3 $4 $5 $6" == '--kill-after=1s 5s gh api --paginate --slurp' ]] || return 2
  printf '%s\n' "$7" >> "$CALLS"
  local response
  response=$(jq -c --arg path "$7" '.[$path]' <<< "$RESPONSES") || return
  [[ "$response" != null ]] && printf '%s\n' "$response"
}
`;
  try {
    for (const [name, runs, runJobs, skip, requests, warn = false, options = {}] of [
      ["old and current runs outside the decision", [
        { ...schedule, run_started_at: "2026-01-02T03:59:59Z", updated_at: "2026-01-02T03:59:59Z" },
        { ...schedule, id: 2 },
      ], {}, null, 1],
      ["ended installer from a run started before the window", [
        { ...schedule, run_started_at: "2026-01-02T03:59:59Z" },
      ], { 1: [older] }, 1, 2],
      ["expired installer with a recently finished sibling", [schedule],
        { 1: [installer("success", "2026-01-02T03:59:59Z")] }, null, 2],
      ["history request covers the installer window and 30-day rerun limit",
        [schedule], { 1: [older] }, 1, 2, false, { bounded: true }],
      ["a scheduled rerun always runs the full suite", [schedule, { ...rerun, id: 2, event: "schedule" }],
        { 1: [older], 2: [installer("failure"), { ...running, run_attempt: 2 }] }, null, 0, false, { attempt: 2 }],
      ["successful full dispatch", [dispatch], { 3: [admitted, installer("success")] }, 3, 2],
      ["no ended installer", [inProgress], { 3: [running] }, null, 2],
      ["in-progress run with a failed installer supersedes an older success", [inProgress, schedule],
        { 1: [older], 3: [admitted, installer("failure")] }, null, 3],
      ["in-progress installer is considered and leaves an older success eligible", [inProgress, schedule],
        { 1: [older], 3: [admitted, running] }, 1, 3],
      ["earlier attempt failure is visible while a re-run is in progress", [rerun, schedule],
        { 1: [older], 3: [{ ...running, run_attempt: 2 }, admitted, installer("failure")] }, null, 3],
      ["newer successful installer supersedes a failed earlier attempt",
        [{ ...rerun, status: "completed", conclusion: "success" }, schedule],
        { 1: [older], 3: [admitted, installer("failure"),
          { ...installer("success", "2026-01-02T21:30:00Z", 305), run_attempt: 2 }] }, 3, 3],
      ["a successful installer in an in-progress full nightly still requires the suite", [inProgress, schedule],
        { 1: [older], 3: [admitted, installer("success")] }, null, 3],
      ["failed full dispatch supersedes a success", [failed, schedule],
        { 1: [older], 3: [admitted, installer("failure")] }, null, 3],
      ["failed ordinary dispatch supersedes a success", [failed, schedule],
        { 1: [older], 3: [installer("failure")] }, null, 3],
      ["cancelled workflow with a failed installer supersedes a success", [cancelled, schedule],
        { 1: [older], 3: [admitted, installer("failure")] }, null, 3],
      ["cancelled installer at its time limit supersedes a success", [cancelled, schedule],
        { 1: [older], 3: [admitted, installer("cancelled")] }, null, 3],
      ["timed-out installer supersedes a success", [cancelled, schedule],
        { 1: [older], 3: [installer("timed_out")] }, null, 3],
      ["other completed installer conclusion forces a run", [{ ...dispatch, conclusion: "neutral" }, schedule],
        { 1: [older], 3: [installer("neutral")] }, null, 3],
      ["a failed full nightly sibling job prevents a deferral", [failed],
        { 3: [admitted, installer("success")] }, null, 2],
      ["a cancelled full nightly sibling job prevents a deferral", [cancelled],
        { 3: [admitted, installer("success")] }, null, 2],
      ["an ordinary success still requires the full suite", [dispatch, schedule],
        { 1: [older], 3: [installer("success")] }, null, 3],
      ["a skipped installer as the newest result forces the suite", [cancelled, schedule],
        { 1: [older], 3: [installer("skipped")] }, null, 3],
      ["an absent installer leaves an older success eligible", [cancelled, schedule],
        { 1: [older], 3: [admitted] }, 1, 3],
      ["absence of any installer result requires a run", [cancelled], { 3: [] }, null, 2],
      ["completion order overrides run start order", [schedule, dispatch],
        { 1: [installer("failure", "2026-01-02T21:30:00Z", 101)], 3: [admitted, installer("success")] }, null, 3],
      ["a failure tied for latest completion forces the suite", [schedule, dispatch],
        { 1: [installer("success", "2026-01-02T21:00:00Z", 501)], 3: [installer("failure")] }, null, 3],
      ["a completed failure ahead of the runner clock supersedes an older success",
        [schedule, { ...failed, updated_at: "2026-01-02T23:00:02Z" }],
        { 1: [older], 3: [installer("failure", "2026-01-02T23:00:01Z")] }, null, 3],
      ["bounded history with fewer runs than reported requires the suite", [schedule], {}, null, 1, true,
        { bounded: true, runPages: [{ total_count: 2, workflow_runs: [schedule] }] }],
      ["incomplete history reported by a later page requires the suite", [schedule], { 1: [older] }, null, 1, true,
        { runPages: [{ total_count: 2, workflow_runs: [schedule] },
          { total_count: 3, workflow_runs: [{ ...schedule, id: 2 }] }] }],
      ["a duplicate run on two bounded pages keeps the decision", [schedule], { 1: [older] }, 1, 2, false,
        { bounded: true, runPages: [{ total_count: 1, workflow_runs: [schedule] },
          { total_count: 1, workflow_runs: [schedule] }] }],
      ["run list API error", null, {}, null, 1, true],
      ["job list API error after a qualifying result", [schedule, dispatch], { 1: [older], 3: null }, null, 3, true],
    ]) {
      await t.test(name, async () => {
        await writeFile(output, "");
        await writeFile(calls, "");
        await writeFile(summary, "");
        const runPages = options.runPages ?? (runs && pages("workflow_runs", runs));
        const responses = { [runsPath]: runPages, [boundedRunsPath]: runPages };
        for (const [id, results] of Object.entries(runJobs)) {
          responses[api + "runs/" + id + "/jobs?filter=all&per_page=100"] = results && pages("jobs", results);
        }
        const result = runWorkflowScript(fixture + script, {
          NOW: String(Date.parse("2026-01-02T23:00:00Z") / 1000), GITHUB_REPOSITORY: "example/repo",
          GITHUB_RUN_ID: "2", GITHUB_RUN_ATTEMPT: String(options.attempt ?? 1),
          GITHUB_OUTPUT: output, CALLS: calls, NIGHTLY_WINDOW_HOURS,
          GITHUB_STEP_SUMMARY: summary, GITHUB_SERVER_URL: "https://github.com", RESPONSES: JSON.stringify(responses),
        }, directory);
        assert.equal(result.status, 0, name + " — " + result.stderr);
        assert.equal((await readFile(output, "utf8")).trim(), skip ? "skip=true" : "", name);
        const runSummary = await readFile(summary, "utf8");
        if (skip) {
          assert.match(runSummary, /^## Nightly skipped.*no install result/imu, name);
          assert(runSummary.includes("https://github.com/example/repo/actions/runs/" + skip), name);
        } else {
          assert.equal(runSummary, "", name);
        }
        assert.equal(result.stdout.includes("::notice::"), Boolean(skip), name);
        assert.equal(result.stdout.includes("::warning::"), warn, name);
        const requestLog = (await readFile(calls, "utf8")).trim();
        const requested = requestLog ? requestLog.split("\n") : [];
        assert.equal(requested.length, requests, name);
        if (options.bounded) assert.equal(requested[0], boundedRunsPath, name);
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the nightly guard leaves a trigger within 25 hours before scheduler delay", async () => {
  const { on, jobs } = parse(await read(".github/workflows/nightly-install.yml"));
  const { env } = jobs["nightly-guard"].steps.find(step => step.id === "recent");
  const slots = on.schedule.map(({ cron }) => {
    const [minute, hour] = cron.split(" ").map(Number);
    return hour * 60 + minute;
  }).sort((a, b) => a - b);
  const nextSlots = [...slots.slice(1), slots[0] + 24 * 60];
  const longestInterval = Math.max(...slots.map((slot, index) => nextSlots[index] - slot));
  // A trigger at the exact cutoff skips, so the next nominal trigger is the worst case.
  assert(Number(env.NIGHTLY_WINDOW_HOURS) * 60 + longestInterval <= 25 * 60);
});

test("nightly registry probe reports blocked only for a TCP rejection", async () => {
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  assert.match(rehearsal, /phase registry-egress 30s bash -euo pipefail -c 'block_registry_egress; verify_registry_egress'/u);
  const verify = rehearsal.match(/^verify_registry_egress\(\) \{\r?\n[^]*?^\}/mu)?.[0];
  assert.ok(verify);
  const results = [
    [1, "dial tcp 192.0.2.1:443: connect: connection refused", 0, ""],
    [0, "", 1, "public pull succeeded after the block"],
    [1, "manifest unknown", 1, "public pull failed without a TCP rejection (exit=1)"],
    [124, "", 1, "public pull failed without a TCP rejection (exit=124)"],
  ];
  for (const [status, output, expected, reason] of results) {
    const result = runWorkflowScript(`${verify}
      timeout() {
        [[ "$*" == '15s docker pull fixture@sha256:test' ]] || return 125
        printf '%s\\n' "$PULL_OUTPUT" >&2
        return "$PULL_STATUS"
      }
      verify_registry_egress
    `, { registry_image: "fixture@sha256:test", PULL_STATUS: String(status), PULL_OUTPUT: output }, repository);
    assert.equal(result.status, expected, result.error?.message ?? result.stderr);
    assert.equal(result.stdout.trim(), expected === 0 ? "public-registry-egress=blocked" : "");
    assert.equal(result.stderr.trim(), reason ? `registry-egress reason: ${reason}` : "");
  }
});

test("nightly egress block keeps Docker's loopback port proxy on local bridges", async t => {
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  const block = rehearsal.match(/^block_registry_egress\(\) \{\r?\n[^]*?^\}/mu)?.[0];
  assert.ok(block);
  const directory = await mkdtemp(join(tmpdir(), "nightly-egress-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The guard requires each unit's cgroup to exist, so point it at synthetic groups under a temporary root.
  const guard = '[[ -n "$group" && -d "/sys/fs/cgroup$group" ]]';
  assert.equal(block.split(guard).length, 2, "cgroup guard");
  const groups = { "docker.service": "/system.slice/docker.service", "containerd.service": "/system.slice/containerd.service" };
  const root = join(directory, "cgroup");
  for (const group of Object.values(groups)) await mkdir(join(root, group), { recursive: true });
  const calls = join(directory, "calls");
  const result = runWorkflowScript(`${block.replace(guard, '[[ -n "$group" && -d "$CGROUP_ROOT$group" ]]')}
    systemctl() { [[ "$*" == "show docker.service --property=ControlGroup --value" ]] && echo "$DOCKER_GROUP" || echo "$CONTAINERD_GROUP"; }
    ip() {
      [[ "$*" == "-o -4 route show default" ]] && echo "default via 192.0.2.1 dev eth0 proto dhcp"
      return 0
    }
    sudo() { printf '%s\\n' "$*" >> "$CALLS"; }
    block_registry_egress
  `, {
    DOCKER_GROUP: groups["docker.service"], CONTAINERD_GROUP: groups["containerd.service"],
    CGROUP_ROOT: root.replaceAll("\\", "/"), CALLS: calls.replaceAll("\\", "/"),
  }, repository);
  assert.equal(result.status, 0, result.stderr);
  // Replay the inserts to get each table's final rule order.
  const chains = {};
  for (const line of (await readFile(calls, "utf8")).trim().split("\n")) {
    const [tool, action, chain, position, ...rule] = line.split(" ");
    if (action !== "-I") continue;
    assert.equal(position, "1");
    (chains[`${tool} ${chain}`] ??= []).unshift(rule.join(" "));
  }
  const cgroup = unit => `-m cgroup --path ${groups[unit].slice(1)}`;
  for (const tool of ["iptables", "ip6tables"]) {
    // Bridge traffic from Docker's cgroup is accepted before its non-loopback rejection.
    assert.deepEqual(chains[`${tool} OUTPUT`], [
      `! -o lo ${cgroup("containerd.service")} -j REJECT`,
      `-o br-+ ${cgroup("docker.service")} -j ACCEPT`,
      `-o docker0 ${cgroup("docker.service")} -j ACCEPT`,
      `! -o lo ${cgroup("docker.service")} -j REJECT`,
    ]);
  }
  assert.deepEqual(chains["iptables FORWARD"], ["-o eth0 -j REJECT"]);
  assert.equal(chains["ip6tables FORWARD"], undefined);
});

test("nightly runs the isolated held inspection and real three-database rollback before cleanup", async () => {
  const { jobs } = parse(await read(".github/workflows/nightly-install.yml"));
  const { steps } = jobs["nightly-install"];
  const installer = "scripts/release/installer-nightly.sh";
  const rollback = "scripts/dev-install/test-container-rollback.py";
  const ordinary = steps.findIndex(step => step.run === "bash " + installer);
  const held = steps.findIndex(step => runsFile(step.run ?? "", installer, "fresh-held"));
  const recovery = steps.findIndex(step => runsFile(step.run ?? "", rollback));
  const cleanup = steps.findIndex(step => runsFile(step.run ?? "", installer, "cleanup"));
  assert(ordinary >= 0 && ordinary < held && held < recovery && recovery < cleanup);
  for (const step of [steps[held], steps[recovery]]) {
    assert(Number.isSafeInteger(step["timeout-minutes"]) && step["timeout-minutes"] > 0);
    assert.equal(step.if, undefined);
    assert.equal(step["continue-on-error"], undefined);
  }
  assert.equal(steps[held].env.TRUSTED_ROOT, steps[ordinary].env.TRUSTED_ROOT);
  assert.equal(steps[cleanup].if, "always()");

  const rehearsal = await read(installer);
  assert.match(rehearsal, /^held_project=wasalx-dev-/mu);
  assert.match(rehearsal, /phase held-install [^\n]+replace [^\n]+--dev-fresh-held\n.*phase held-smoke [^\n]+smoke [^\n]+--dev-fresh-held/u);
  assert.match(rehearsal, /\(\.heldPrerequisites \| length\) > 0[^]*\.pid == 0[^]*\.startedAt == "0001-01-01T00:00:00Z"[^]*\.restartCount == 0[^]*\.maximumRetryCount == 0/u);
  assert.match(rehearsal, /\{service, state, running, pid, startedAt, restartPolicy, restartCount\}/u);
  assert.match(await read(rollback), /self\.expect\("recover", current, "RESTORED"\)[^]*self\.assert_running_digests\(previous\)[^]*self\.assert_markers\("baseline"\)[^]*self\.expect\("verify", previous, "HEALTHY"\)/u);
  const proof = steps.find(step => step.with?.name === "nightly-container-proofs");
  assert.deepEqual(proof.with.path.trim().split("\n"), [
    "${{ runner.temp }}/wasalx-nightly/diagnostics/held-services.json",
    "${{ runner.temp }}/wasalx-nightly/diagnostics/container-rollback.json",
  ]);
  assert.equal(proof.with["if-no-files-found"], "error");
  assert.equal(steps.find(step => step.with?.name === "nightly-install-diagnostics").with.path,
    "${{ runner.temp }}/wasalx-nightly/diagnostics/");
});

test("nightly proof delivery stays blocking and cannot trigger diagnostics", async () => {
  const { jobs } = parse(await read(".github/workflows/nightly-install.yml"));
  const job = jobs["nightly-install"];
  const { steps } = job;
  const proof = steps.find(step => step.with?.name === "nightly-container-proofs");
  const diagnostics = steps.find(step => step.with?.name === "nightly-install-diagnostics");
  assert.equal(diagnostics.if,
    "failure() && steps.evidence-budget.outputs.workload_outcome == 'failure' && steps.evidence-budget.outputs.timeout_minutes != ''",
    "only a genuine rehearsal or cleanup failure can select diagnostic delivery");
  const budget = steps.find(step => step.id === "evidence-budget");
  const cleanup = steps.find(step => runsFile(step.run ?? "", "scripts/release/installer-nightly.sh", "cleanup"));
  assert(steps.indexOf(cleanup) < steps.indexOf(budget) && steps.indexOf(budget) < steps.indexOf(proof));
  assert.equal(budget.env.JOB_STATUS, "${{ job.status }}");
  assert.equal(budget.env.JOB_MINUTES, job["timeout-minutes"]);
  assert.equal(budget.env.JOB_STARTED_AT, "${{ steps.evidence-clock.outputs.started_at }}");
  assert.match(budget.run, /ci-browser-evidence[.]py" nightly$/u);
  assert.equal(budget["continue-on-error"], undefined);
  assert.equal(proof.if, "success() && steps.evidence-budget.outputs.workload_outcome == 'success'");
  assert.equal(proof["continue-on-error"], undefined);
  for (const upload of [proof, diagnostics]) {
    assert.equal(upload["timeout-minutes"], "${{ fromJSON(steps.evidence-budget.outputs.timeout_minutes) }}");
  }
});

test("nightly rollback publishes a redacted test report with its exit status", async t => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-rollback-diagnostic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { jobs } = parse(await read(".github/workflows/nightly-install.yml"));
  const step = jobs["nightly-install"].steps.find(row =>
    runsFile(row.run ?? "", "scripts/dev-install/test-container-rollback.py"));
  const work = join(directory, "wasalx-nightly");
  await mkdir(join(work, "diagnostics"), { recursive: true });
  // The rehearsal env files hold generated secrets that free-form output could echo.
  await writeFile(join(work, "full.env"), "WASALX_FULL_KEYCLOAK_SMTP_PASSWORD=generated-full-value\nPORTAL_PORT=24100\n");
  await writeFile(join(work, "held.env"), "WASALX_FULL_INVITATION_PRIVATE_KEY_PEM_JSON='generated-held-value'\n");
  const report = [
    "FAIL: test_failed_candidate_restores_databases_and_images (proof)",
    "Traceback (most recent call last):",
    '  File "/runner/scripts/dev-install/test-container-rollback.py", line 345, in test_failed_candidate_restores_databases_and_images',
    "AssertionError: Tuples differ: (0, 'DEV_DEPLOY_RETRYABLE\\n', '') != (1, '', 'DEV_CONTAINER_INSTALL_FAILED: Compose exec failed')",
    'psql: error: connection to server at "127.0.0.1", port 25432 failed: server closed the connection unexpectedly',
  ];
  const secrets = [
    "PGPASSWORD=private-assignment generated-full-value generated-held-value runner-env-value",
    "Authorization: Bearer private-bearer https://private-user:private-pass@example.test/v2/",
  ];
  const result = runWorkflowScript(`
python3() {
  printf '%s\\n' "$REPORT"
  printf '%s\\n' "$FIXTURE_STDERR" >&2
  return 19
}
${step.run}
`, {
    RUNNER_TEMP: directory.replaceAll("\\", "/"), REPORT: report.join("\n"), FIXTURE_STDERR: secrets.join("\n"),
    FIXTURE_SECRET: "runner-env-value",
  }, repository);
  assert.equal(result.status, 19, result.stderr);
  assert.equal(result.stderr, "");
  const published = await readFile(join(work, "diagnostics/rollback-failure.log"), "utf8");
  assert.deepEqual(published.split("\n"), [
    ...report,
    "PGPASSWORD=[redacted] [redacted] [redacted] [redacted]",
    "Authorization: Bearer [redacted] https://[redacted]@example.test/v2/",
    "",
  ]);
  assert.equal(result.stdout, published + "::error::Container rollback proof failed (exit 19).\n");
  for (const value of ["private-", "generated-", "runner-env-value"]) {
    assert.ok(!result.stdout.includes(value), value);
  }
  assert.equal(await readFile(join(work, "rollback.raw"), "utf8"), [...report, ...secrets, ""].join("\n"));
});

test("nightly rollback report keeps working directory paths and redacts password settings", () => {
  const report = [
    '  File "/runner/work/wasalx/scripts/dev-install/test-container-rollback.py", line 345, in test_rollback',
    "cd /runner/old failed after synthetic-pwd-value and synthetic-password-value",
  ].join("\n");
  assert.equal(redactDiagnosticLog(report, [
    ["PWD", "/runner/work/wasalx"],
    ["OLDPWD", "/runner/old"],
    ["db_pwd", "synthetic-pwd-value"],
    ["SMTP_PASSWORD", "synthetic-password-value"],
  ]), [
    '  File "/runner/work/wasalx/scripts/dev-install/test-container-rollback.py", line 345, in test_rollback',
    "cd /runner/old failed after [redacted] and [redacted]",
  ].join("\n"));
});

test("nightly installer refuses an invalid runner with a command, status and reason", () => {
  const result = runWorkflowScript("bash scripts/release/installer-nightly.sh", { GITHUB_ACTIONS: "false" }, repository);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /command=bash scripts\/release\/installer-nightly\.sh exit=1 reason=requires a GitHub-hosted Actions runner/u);
});

test("nightly smoke surfaces the redacted verifier reason and keeps raw output private", async t => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-smoke-diagnostic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase, "nightly phase is missing");
  const diagnostic = "exact stack verification reason: check=zammad-package-digest reason=image package digest differs from the source catalog pin";
  const result = runWorkflowScript(`
work=$PWD
diagnostics=$PWD
failure() { printf 'exit=%s reason=%s\\n' "$1" "$3" >&2; }
timeout() { printf '%s\\n' 'private captured input' "$DIAGNOSTIC"; return 1; }
${phase}
phase fresh-smoke 3m node scripts/release/installer-stages.mjs smoke
`, { DIAGNOSTIC: diagnostic }, directory);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), `exit=1 reason=${diagnostic}`);
  assert.equal((await readFile(join(directory, "installer.log"), "utf8")).trim(), diagnostic);
});

test("nightly registry staging reports a redacted Docker failure", async t => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-registry-diagnostic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  const failure = script.match(/^failure\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase && failure, "nightly stage reporting is missing");
  const result = runWorkflowScript(`
work=$FIXTURE_WORK
diagnostics=$work
${failure}
${phase}
phase registry-stage 12m bash -c '
  echo "private captured input"
  echo "docker: Error response from daemon: port is already allocated (password=$FIXTURE_VALUE)" >&2
  exit 125
'
`, { FIXTURE_WORK: directory.replaceAll("\\", "/"), FIXTURE_VALUE: "fixture-private-value" }, repository);
  assert.equal(result.status, 125, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /command=bash \(registry-stage\) exit=125 reason=docker: Error response from daemon: port is already allocated \(password=\[redacted\]/u);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-value|private captured input/u);
});

test("nightly stage deadline names the admission step and keeps a redacted stderr tail", async t => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-deadline-diagnostic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "held.env"), "WAHA_API_KEY=fixture-env-secret-value\n");
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  const failure = script.match(/^failure\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase && failure, "nightly stage reporting is missing");
  const result = runWorkflowScript(`
work=$FIXTURE_WORK
diagnostics=$work
full_env=$work/full.env
held_env=$work/held.env
${failure}
${phase}
phase held-admission 3m bash -c '
  echo "private captured input"
  echo "hosted admission step=image:portal started at=0ms" >&2
  echo "hosted admission step=image:zammad started at=91000ms" >&2
  echo "docker: pull refused password=$FIXTURE_VALUE" >&2
  echo "compose: api key fixture-env-secret-value rejected" >&2
  exit 124
'
`, { FIXTURE_WORK: directory.replaceAll("\\", "/"), FIXTURE_VALUE: "fixture-private-value" }, repository);
  assert.equal(result.status, 124, result.error?.message ?? result.stderr);
  assert.ok(result.stderr.includes("command=bash (held-admission) exit=124 reason=stage exceeded its 3m deadline "
    + "(hosted admission step=image:zammad started at=91000ms)"), result.stderr);
  assert.equal(await readFile(join(directory, "installer.log"), "utf8"),
    "hosted admission step=image:portal started at=0ms\nhosted admission step=image:zammad started at=91000ms\n");
  const tail = await readFile(join(directory, "held-admission-deadline.log"), "utf8");
  assert.equal(tail, [
    "hosted admission step=image:portal started at=0ms",
    "hosted admission step=image:zammad started at=91000ms",
    "docker: pull refused password=[redacted]",
    "compose: api key [redacted] rejected",
    "",
  ].join("\n"));
  assert.doesNotMatch(result.stdout + result.stderr + tail, /fixture-private-value|fixture-env-secret-value|private captured input/u);
});

test("nightly stage killed before its deadline keeps the redacted stderr tail as its reason", async t => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-killed-diagnostic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  const failure = script.match(/^failure\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase && failure, "nightly stage reporting is missing");
  const result = runWorkflowScript(`
work=$FIXTURE_WORK
diagnostics=$work
full_env=$work/full.env
held_env=$work/held.env
${failure}
${phase}
phase held-admission 3m bash -c '
  echo "private captured input"
  echo "hosted admission step=image:portal started at=0ms" >&2
  echo "hosted admission step=dependencies started at=91000ms" >&2
  echo "node: worker killed by signal password=$FIXTURE_VALUE" >&2
  exit 137
'
`, { FIXTURE_WORK: directory.replaceAll("\\", "/"), FIXTURE_VALUE: "fixture-private-value" }, repository);
  assert.equal(result.status, 137, result.error?.message ?? result.stderr);
  // Only a deadline cut-off reports the admission step; any other exit keeps the stderr tail.
  assert.match(result.stderr,
    /command=bash \(held-admission\) exit=137 reason=[^\n]*node: worker killed by signal password=\[redacted\]/u);
  assert.doesNotMatch(result.stderr, /deadline/u);
  await assert.rejects(readFile(join(directory, "held-admission-deadline.log"), "utf8"), { code: "ENOENT" });
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-value|private captured input/u);
});

test("nightly stage limits are the measured p95 x 1.25, rounded up to a whole minute", async () => {
  const { nightly_install_stages: record } = JSON.parse(await read(".github/ci-timings.json"));
  assert.equal(record.workflow, ".github/workflows/nightly-install.yml");
  const script = await read(record.script);
  const names = Object.keys(record.stages);
  assert.ok(names.length > 0);
  for (const name of names) {
    const { samples, p95_seconds: p95 } = record.stages[name];
    const rows = Object.entries(samples).map(([run, row]) => ({ run: Number(run), ...row }));
    for (const row of rows) {
      assert.ok([row.run, row.job, row.seconds].every(positiveSafeInteger), name);
      assert.ok(row.exit === undefined || positiveSafeInteger(row.exit), name);
    }
    // Cut-off samples hit the old limit; only completed samples measure the stage.
    const completed = rows.filter(row => row.exit === undefined).map(row => row.seconds);
    assert.ok(completed.length > 0, name);
    assert.equal(p95, nearestRankP95(completed), name);
    const limits = [...script.matchAll(new RegExp(`^\\s*phase ${name} (\\d+)m `, "gmu"))].map(match => Number(match[1]));
    assert.deepEqual(limits, [jobLimitMinutes(p95)], name);
  }
});

test("nightly installer uses the active full Compose mirror without a second digest pin", async () => {
  const full = parse(await read("compose.full.yaml"), { logLevel: "silent" });
  const nightly = parse(await read("scripts/release/installer-nightly.compose.yaml"), { logLevel: "silent" });
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  assert.match(rehearsal, /mirrors=\$\(python3 -B scripts\/release\/installer-mirror-images\.py references\)/u);

  const python = process.platform === "win32" ? "python" : "python3";
  const references = execFileSync(python, ["-B", "scripts/release/installer-mirror-images.py", "references"], {
    cwd: repository, encoding: "utf8", timeout: 10_000,
  });
  const rows = JSON.parse(references);
  const inventory = full["x-object-storage-mirrors"];
  assert.deepEqual(Object.keys(inventory).sort(), ["minio", "minio-bootstrap"]);
  const sources = Object.entries(inventory).map(([service, row], index) => {
    assert.equal(nightly.services[service], undefined);
    const image = full.services[service].image;
    const source = image.replace(/:[^/:]+(?=@)/u, "");
    const digest = source.split("@")[1];
    assert.match(digest, /^sha256:[0-9a-f]{64}$/u);
    assert.deepEqual(rows[index], { source, mirror: `${row.mirror}@${digest}` });
    return image;
  });
  assert.equal(rows.length, sources.length);

  const registry = "127.0.0.1:5007";
  const ordinary = `docker.io/library/redis@sha256:${"d".repeat(64)}`;
  const staging = rehearsal.match(/node --input-type=module -e '([^']+)' "\$registry" "\$mirrors"/u);
  assert.ok(staging, "missing the nightly registry plan");
  const plan = (catalog, input) => spawnSync(process.execPath, ["--input-type=module", "-e", staging[1], registry, catalog], {
    cwd: repository, input: input.join("\n"), encoding: "utf8", timeout: 5_000,
  });
  const result = plan(references, [...sources, ordinary]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), [...rows.map(row => row.mirror), ordinary].map(reference => {
    const digest = reference.split("@")[1];
    return `${reference} ${registry}/staged/${digest.slice(7)}@${digest}`;
  }));

  const missing = plan(JSON.stringify([{ source: rows[0].source }, ...rows.slice(1)]), [...sources, ordinary]);
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Missing mirror for /u);
  assert.equal(missing.stdout, "");

  const absent = plan(references, [...sources.slice(1), ordinary]);
  assert.equal(absent.status, 1, absent.stderr);
  assert.match(absent.stderr, /Inventory source absent from resolved images/u);
  assert.equal(absent.stdout, "");
});

test("nightly binds qualification to a complete main publication", async t => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-publication-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { cwd: directory, encoding: "utf8", windowsHide: true };
  const git = (...args) => execFileSync("git", args, options).trim();
  const now = Date.UTC(2026, 10, 26, 12);
  const gitAt = (time, ...args) => {
    const date = new Date(time).toISOString();
    return execFileSync("git", args, {
      ...options, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    }).trim();
  };
  git("init", "--quiet", "--template=", "--initial-branch=candidate");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const catalog = "scripts/release/product-images.json";
  await mkdir(join(directory, "scripts", "release"), { recursive: true });
  await writeFile(join(directory, catalog), '[{"image":"zammad"}]');
  git("add", "--", catalog);
  for (const [i, ageSeconds] of [86_401, 86_400, 180, 120, 60].entries()) {
    gitAt(now - ageSeconds * 1000, "commit", "--quiet", "--allow-empty", "-m", "fixture " + i);
  }
  const tree = git("rev-parse", "HEAD^{tree}");
  const parent = git("rev-parse", "HEAD");
  await writeFile(join(directory, catalog), '[{"image":"unpublished"}]');
  git("add", "--", catalog);
  gitAt(now, "commit", "--quiet", "-m", "unpublished catalog");
  const side = gitAt(now, "commit-tree", tree, "-p", parent, "-m", "side branch");
  const base = gitAt(now, "commit-tree", tree, "-p", parent, "-p", side, "-m", "base merge");
  const dispatchHead = git("rev-parse", "HEAD");
  const commits = git("rev-list", "--first-parent", base).split(/\r?\n/u);
  const tag = "v0.0.0-rc.1";
  git("tag", "-a", tag, base, "-m", "fixture tag");
  git("update-ref", "refs/heads/main", base);
  git("remote", "add", "origin", ".");
  const { jobs } = parse(await read(".github/workflows/nightly-install.yml"));
  const publication = jobs["nightly-install"].steps.find(step => step.id === "publication");
  await writeFile(join(directory, "scripts", "release", "image-manifest.sh"), await read("scripts/release/image-manifest.sh"));
  const ghFixture = String.raw`
date() {
  [[ "$*" == "-u +%s" ]] || return 2
  printf '%s\n' "$NOW"
}
install() {
  [[ "$1 $2 $3" == '-d -m 0700' ]] && mkdir -p "$4"
}
gh() {
  case "$1 $2" in
    "api repos/$GITHUB_REPOSITORY/compare/$BASE...main") echo ahead ;;
    'run list')
      [[ "$*" == *"--workflow ci.yml --branch main --event push --commit "*"--status success --limit 1"* ]] || return 2
      while [[ "$1" != --commit ]]; do shift; done
      printf '%s\n' "$2" >> lookups
      case "$2" in
        "$LOOKUP_ERROR") return 17 ;;
        "$READY") echo 101 ;;
        "$INCOMPLETE") echo 102 ;;
        "$EXPIRED") echo 103 ;;
        "$NO_JOB") echo 104 ;;
      esac
      ;;
    'run view') if [[ "$3" == 104 ]]; then echo 0; else echo 1; fi ;;
    "api repos/$GITHUB_REPOSITORY/actions/runs/103/artifacts?name=images-manifest") echo 0 ;;
    "api repos/$GITHUB_REPOSITORY/actions/runs/"*"/artifacts?name=images-manifest") echo 1 ;;
    'run download')
      local commit=$READY images='{"zammad":{}}' pending='{}' complete=true
      [[ "$3" != 102 ]] || { commit=$INCOMPLETE; images='{}'; pending='{"zammad":{}}'; complete=false; }
      [[ "$INVALID" != true ]] || commit=$SIDE
      local downloaded_run=$3
      while [[ "$1" != --dir ]]; do shift; done
      [[ ! -e "$2/images-manifest.json" && ! -e "$2/images-manifest-attempt.json" ]] || return 18
      printf '%s\n' "$downloaded_run" > "$2/images-manifest-attempt.json"
      printf '{"schemaVersion":1,"repository":"%s","platform":"linux/amd64","commit":"%s","tree":"%s","images":%s,"pending":%s,"publicationComplete":%s}\n' \
        "$GITHUB_REPOSITORY" "$commit" "$(git rev-parse "$commit^{tree}")" "$images" "$pending" "$complete" > "$2/images-manifest.json"
      ;;
    *) return 2 ;;
  esac
}
`;
  const blocked = reason => `BLOCKED: Exact main publication for ${base} is unavailable (${reason}).`;
  const exact = `Exact main publication ${base} is complete (run 101).`;
  const latest = (commit, skipped) => `Selected main publication ${commit} (run 101), skipped ${skipped} newer commits.`;
  const noRecent = "BLOCKED: No complete green publication within 24 hours of the main tip (searched up to 50 first-parent main commits).";
  const quietNow = now + 2 * 86_400_000;
  const cases = [
    ...["schedule", "workflow_dispatch"].flatMap(event => [
      { event, ready: base, selected: base, lookups: [base], summary: latest(base, 0) },
      { event, ready: commits[1], selected: commits[1], lookups: commits.slice(0, 2), summary: latest(commits[1], 1) },
      { event, ready: commits[4], incomplete: commits[1], expired: commits[2], noJob: commits[3],
        selected: commits[4], lookups: commits.slice(0, 5), summary: latest(commits[4], 4) },
      { event, clock: quietNow, ready: base, selected: base, lookups: [base], summary: latest(base, 0) },
      { event, clock: quietNow, ready: commits[4], incomplete: commits[1], expired: commits[2], noJob: commits[3],
        selected: commits[4], lookups: commits.slice(0, 5), summary: latest(commits[4], 4),
        reason: `Nightly publication unavailable for ${base} (no green main CI push run)` },
      { event, clock: quietNow, ready: commits[5], incomplete: base, lookups: commits.slice(0, 5), summary: noRecent,
        reason: `Nightly publication unavailable for ${base} (images-manifest is incomplete)` },
      { event, ready: side, lookups: commits.slice(0, 5), summary: noRecent },
      { event, ready: commits[1], lookupError: base, lookups: [base], status: 17 },
      { event, ready: commits[5], lookups: commits.slice(0, 5), summary: noRecent },
    ]),
    ...[
      { ready: base, selected: base, lookups: [base], summary: exact },
      { ready: commits[1], lookups: [base], summary: blocked("no green main CI push run") },
      { ready: commits[1], incomplete: base, lookups: [base], summary: blocked("images-manifest is incomplete") },
      { ready: commits[1], expired: base, lookups: [base], summary: blocked("no available images-manifest artifact") },
      { ready: commits[1], noJob: base, lookups: [base], summary: blocked("no successful Image digest manifest job") },
      { ready: base, invalid: true, lookups: [base], status: 5, reason: "Invalid nightly publication manifest" },
    ].map(scenario => ({ event: "workflow_dispatch", input: base, ...scenario })),
    { event: "push", ready: base, selected: base, lookups: [base] },
    { event: "push", ready: commits[1], lookups: [base], reason: "No green main CI push run for the commit" },
  ];
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  for (const { ready, selected, incomplete = "", expired = "", noJob = "", lookupError = "", invalid = false,
    event, clock = now, input = "", lookups, status = selected ? 0 : 1, reason, summary = "" } of cases) {
    const head = event === "workflow_dispatch" ? dispatchHead : base;
    const tagPush = event === "push";
    git("checkout", "--quiet", "--detach", head);
    await rm(join(directory, "wasalx-nightly"), { recursive: true, force: true });
    await writeFile(join(directory, "lookups"), "");
    await writeFile(join(directory, "publication-output"), "");
    await writeFile(join(directory, "publication-summary"), "");
    const result = spawnSync(bash, ["--noprofile", "--norc", "-euo", "pipefail", "-c", ghFixture + publication.run], {
      ...options, timeout: 10_000, env: {
        ...process.env, GITHUB_REPOSITORY: "fixture/nightly", BASE: base, SIDE: side, READY: ready, INCOMPLETE: incomplete,
        EXPIRED: expired, NO_JOB: noJob, LOOKUP_ERROR: lookupError, INVALID: String(invalid),
        GITHUB_EVENT_NAME: event, GITHUB_REF_TYPE: tagPush ? "tag" : "branch",
        GITHUB_REF: tagPush ? `refs/tags/${tag}`
          : event === "workflow_dispatch" ? "refs/heads/candidate" : "refs/heads/main",
        DISPATCH_COMMIT: input, NOW: String(clock / 1000),
        GITHUB_OUTPUT: "publication-output", GITHUB_STEP_SUMMARY: "publication-summary", RUNNER_TEMP: ".",
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, `${event}\n${result.stdout}${result.stderr}`);
    assert.equal(git("rev-parse", "HEAD"), selected ?? head);
    assert.equal((await readFile(join(directory, "publication-output"), "utf8")).trim(), selected ? `commit=${selected}` : "");
    if (reason) assert.ok((result.stdout + result.stderr).includes(reason), result.stderr);
    assert.equal((await readFile(join(directory, "publication-summary"), "utf8")).trim(), summary);
    if (summary.startsWith("BLOCKED")) assert.ok(result.stderr.includes(`::error::${summary}`), result.stderr);
    if (selected) {
      const manifest = join(directory, "wasalx-nightly", "images-manifest.json");
      assert.equal(JSON.parse(await readFile(manifest, "utf8")).commit, selected);
      assert.equal((await readFile(join(directory, "wasalx-nightly", "images-manifest-attempt.json"), "utf8")).trim(), "101");
    }
    assert.deepEqual((await readFile(join(directory, "lookups"), "utf8")).trim().split(/\r?\n/u), lookups);
  }
});

test("the mailbox mirror and local TLS fixture use the same upstream Node pin", async () => {
  const full = parse(await read("compose.full.yaml"), { logLevel: "silent" });
  assert.equal(full["x-ci-fixture-mirrors"]["zammad-mailbox"].source, "docker.io/library/" + MAILBOX_FIXTURE_NODE_IMAGE);
});

test("object-storage mirrors publish only on main and qualify through read-only CI", async () => {
  const publisher = parse(await read(".github/workflows/mirror-images.yml"));
  const { mirror } = publisher.jobs;
  const inputs = [
    "compose.full.yaml",
    ".github/workflows/mirror-images.yml",
    "scripts/release/installer-mirror-images.py",
    "scripts/release/image_registry_retry.py",
  ];
  assert.deepEqual(publisher.on, { push: { branches: ["main"], paths: ["compose.yaml", ...inputs] } });
  assert.deepEqual(publisher.permissions, {});
  assert.deepEqual(Object.keys(publisher.jobs), ["mirror"]);
  assert.deepEqual(mirror.permissions, { contents: "read", packages: "write" });
  assert.equal(mirror.if,
    "github.event_name == 'push' && github.repository == 'WasalX/wasalx-platform' && github.ref == 'refs/heads/main'");
  assert.equal(mirror["runs-on"], "ubuntu-24.04");
  const actions = mirror.steps.filter(step => step.uses);
  assert(actions.every(step => /@[0-9a-f]{40}$/u.test(step.uses)));
  assert.equal(actions.find(step => step.uses.startsWith("actions/checkout@")).with["persist-credentials"], false);
  assert.equal(actions.find(step => step.uses.startsWith("docker/login-action@")).with.password, "${{ github.token }}");
  assert(!JSON.stringify(mirror).includes("secrets."));
  const publish = mirror.steps.find(step => step.run);
  assert.match(publish.run, /^python3 -B scripts\/release\/installer-mirror-images\.py publish/u);
  assert.deepEqual(publish.env, { GH_TOKEN: "${{ github.token }}" });

  const ci = parse(await read(".github/workflows/ci.yml"));
  const { changes, "ci-gate": gate } = ci.jobs;
  assert.deepEqual(ci.permissions, { contents: "read" });
  assert(gate.needs.includes("changes"));
  const step = changes.steps.find(row => row.name === "Verify active installer object-storage mirrors");
  assert.equal(step.if, ciDiffEvents);
  assert.equal(step["continue-on-error"], undefined);
  assert.deepEqual(step.env, {
    BASE: "${{ steps.selector-base.outputs.sha }}",
    DOCKER_CONFIG: "${{ runner.temp }}/public-mirror-docker",
  });
  for (const input of inputs) assert(step.run.includes(input));
  assert.match(step.run, /timeout 40s python3/u);
  const sha = "a".repeat(40);
  for (const [base, diff, verify, called, status] of [
    ["HEAD^1", 0, 0, false, 0],
    ["HEAD^1", 1, 0, true, 0],
    [sha, 1, 1, true, 1],
    ["", 0, 0, false, 2],
  ]) {
    const result = runWorkflowScript(`
git() {
  case "$1" in
    diff) return "$DIFF" ;;
    rev-parse)
      [[ "$2" == --verify && "$3" == "$BASE^{commit}" && -n "$BASE" ]] || return 2
      echo "$SHA"
      ;;
    *) return 99 ;;
  esac
}
timeout() {
  [[ "$1" == 40s ]] || return 98
  shift
  "$@"
}
python3() {
  [[ "$1 $2 $3 $4" == '-B scripts/release/installer-mirror-images.py verify --base' && "$5" == "$SHA" ]]
  echo verified
  return "$VERIFY"
}
${step.run}`, { BASE: base, DIFF: diff, VERIFY: verify, SHA: sha });
    assert.equal(result.status, status, result.error?.message ?? result.stderr);
    assert.equal(result.stdout.includes("verified"), called);
  }

  const delivery = await read("DELIVERY.md");
  assert.match(
    delivery,
    /setting the service's `staged` reference in the \[full Compose inventory\]\(compose\.full\.yaml\) to its configured fallback image at the new digest/u,
  );
  assert.doesNotMatch(delivery, /manual \[image mirror workflow\]/u);
  const dependabot = await read(".github/dependabot.yml");
  assert.doesNotMatch(dependabot, /manual ghcr\.io\/wasalx mirror dispatch/u);
});

test("required CI verifies the protected Playwright fixture using read-only registry access", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { changes, "ci-gate": gate } = jobs;
  assert(gate.needs.includes("changes"));
  assert.deepEqual(changes.permissions, { contents: "read", packages: "read" });
  const at = changes.steps.findIndex(step => step.name === "Verify the staged Playwright fixture mirror");
  assert(at > 0);
  const verify = changes.steps[at];
  const login = changes.steps[at - 1];
  assert.match(login.uses, /^docker\/login-action@[a-f0-9]{40}$/u);
  assert.deepEqual(login.with, { registry: "ghcr.io", username: "${{ github.actor }}", password: "${{ github.token }}" });
  assert.equal(login.if, verify.if);
  assert.equal(verify.if, "(" + ciDiffEvents + ") && (steps.selection.outputs.full != 'false' || steps.selection.outputs.zammad != 'false')");
  assert.equal(verify["continue-on-error"], undefined);
  assert.equal(verify.env.DOCKER_CONFIG, login.env.DOCKER_CONFIG);
  assert.equal(verify.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  for (const [base, manifestStatus, status] of [["HEAD^1", 0, 0], ["HEAD^1", 1, 1], ["", 0, 1]]) {
    const sha = "a".repeat(40);
    const result = runWorkflowScript(`
git() {
  [[ "$*" == 'rev-parse --verify HEAD^1^{commit}' ]] || exit 99
  echo "$SHA"
}
timeout() {
  [[ "$*" == "30s python3 -B scripts/release/installer-mirror-images.py verify-fixture playwright-runtime --base $SHA" ]] || exit 98
  echo inspected
  return "$MANIFEST_STATUS"
}
${verify.run}`, { BASE: base, MANIFEST_STATUS: manifestStatus, SHA: sha });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout.includes("inspected"), Boolean(base));
  }
});

test("hosted fixture images reach every consumer through the workflow environment", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { jobs: zammad } = parse(await read(".github/workflows/zammad-compatibility.yml"));
  const portalExport = 'printf \'WASALX_CI_POSTGRES_IMAGE=%s\\nWASALX_CI_REDIS_IMAGE=%s\\n\' "$postgres" "$redis" >> "$GITHUB_ENV"';
  const mailboxExport = 'echo "WASALX_CI_MAILBOX_IMAGE=$mailbox_image" >> "$GITHUB_ENV"';
  for (const [job, run, exportLine] of [
    [jobs["portal-integration"], "tests/multitenant-e2e.test.mjs", portalExport],
    [jobs["portal-integration"], "tests/platform-invitation-e2e.test.mjs", portalExport],
    [jobs["platform-operator-e2e"], "tests/hosted-platform-operator.mjs", portalExport],
    [zammad.compatibility, zammadBrowserSpec, mailboxExport],
  ]) {
    const exportAt = job.steps.findIndex(step => step.run?.split("\n").includes(exportLine));
    const runAt = job.steps.findIndex(step => step.run?.includes(run));
    assert.ok(exportAt >= 0 && exportAt < runAt, run + " must receive the mirrored images before starting");
  }

  for (const path of ["tests/multitenant-e2e.test.mjs", "tests/support/signed-platform-fixture.mjs"]) {
    const source = await read(path);
    assert.match(source, /const postgresImage = fixtureImage\(\s*"WASALX_CI_POSTGRES_IMAGE",\s*[^\s),]/u, path);
    assert.match(source, /const redisImage = fixtureImage\(\s*"WASALX_CI_REDIS_IMAGE",\s*[^\s),]/u, path);
  }
  const mailbox = await read("tests/zammad-image-browser-compat.test.mjs");
  assert.match(mailbox, /const mailboxImage = fixtureImage\(\s*"WASALX_CI_MAILBOX_IMAGE",?\s*\);/u);
  assert.match(mailbox, /prepareMailboxFixture\(\s*directory,\s*\{\s*image:\s*mailboxImage,?\s*\},?\s*\)/u);

  for (const name of ["WASALX_CI_POSTGRES_IMAGE", "WASALX_CI_REDIS_IMAGE", "WASALX_CI_MAILBOX_IMAGE"]) {
    for (const hosted of [{ GITHUB_ACTIONS: "true" }, { CI: "true" }]) {
      assert.throws(() => fixtureImage(name, "local", hosted), { message: name + " is required in CI" });
      assert.throws(() => fixtureImage(name, "local", { ...hosted, [name]: "" }), { message: name + " is required in CI" });
      assert.equal(fixtureImage(name, "local", { ...hosted, [name]: "mirror" }), "mirror");
    }
    assert.equal(fixtureImage(name, "local", {}), "local");
  }
});

test("hosted fixture consumers authenticate to private GHCR packages before pulling", async () => {
  const directory = ".github/workflows";
  const files = (await readdir(join(repository, directory))).filter(file => /\.ya?ml$/u.test(file));
  const workflows = await Promise.all(files.map(async file => [file, parse(await read(join(directory, file)))]));

  const nightly = "scripts/release/installer-nightly.sh";
  const keycloak = "scripts/release/test-foundation-keycloak.sh";
  const isNightlyRun = script => commands(script).includes("bash " + nightly);
  const usesFixture = script => /\binstaller-mirror-images\.py\s+fixture\s/u.test(script)
    || runsFile(script, keycloak) || isNightlyRun(script);
  const fixtureWorkflows = new Set();
  const consumers = [];
  const token = "${{ github.token }}";

  for (const [file, { jobs }] of workflows) {
    for (const [id, job] of Object.entries(jobs)) {
      for (const [index, step] of (job.steps ?? []).entries()) {
        const script = step.run ?? "";
        if (!usesFixture(script)) continue;

        const name = file + ":" + id;
        consumers.push(name);
        fixtureWorkflows.add("./" + directory + "/" + file);
        assert.equal(job.permissions?.packages, "read", name);
        const login = job.steps.slice(0, index).find(candidate =>
          /^docker\/login-action@[a-f0-9]{40}$/u.test(candidate.uses ?? "")
          && candidate.with?.registry === "ghcr.io");
        assert.ok(login, name + " needs pinned GHCR login before the first fixture pull");
        assert.equal(login.with.username, "${{ github.actor }}", name);
        assert.equal(login.with.password, token, name);
        assert.ok(login.if === undefined || login.if === step.if, name + " login must run with fixture pull");
        assert.equal(login["continue-on-error"], undefined, name);

        if (isNightlyRun(script)) {
          const config = "${{ runner.temp }}/nightly-fixture-docker";
          assert.equal(login.env?.DOCKER_CONFIG, config, name);
          assert.equal(step.env?.DOCKER_CONFIG, config, name);
          assert.equal(step.env.GHCR_FIXTURE_TOKEN, undefined, name);
          const rehearsal = await read(nightly);
          assert.match(rehearsal, /fixture nightly-registry --pull\)[^]*export DOCKER_CONFIG="\$work\/docker"[^]*phase registry-stage/u, name);
          assert.match(rehearsal, /^stage_registry\(\) \{[\s\S]*?docker image inspect "\$registry_image" >\/dev\/null/mu, name);
          assert.doesNotMatch(rehearsal, /\bdocker\s+login\b/u, name);
        }
      }
    }
  }

  for (const name of ["ci.yml:images", "ci.yml:portal-integration", "ci.yml:platform-operator-e2e",
    "nightly-install.yml:nightly-install", "zammad-compatibility.yml:compatibility", "zammad-compatibility.yml:database-upgrade"]) {
    assert.ok(consumers.includes(name), name + " fixture pull missing");
  }
  for (const [file, { jobs }] of workflows) {
    for (const [id, job] of Object.entries(jobs)) {
      if (fixtureWorkflows.has(job.uses)) assert.equal(job.permissions?.packages, "read", file + ":" + id);
    }
  }
});

test("workflow lint requires verified tools, both embedded diagnostics, and clean workflows", async t => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const job = jobs["workflow-lint"];
  const seed = parse(await read(".github/workflows/cache-seed.yml")).jobs["seed-caches"];
  const cache = job.steps.find(step => step.id === "workflow-tool-cache");
  const prepare = job.steps.find(step => step.name === "Prepare pinned workflow lint tools");
  const step = job.steps.find(step => step.name === "Lint workflows with actionlint");
  assert.equal(job.if, "github.event_name != 'push' && !(github.event_name == 'workflow_dispatch' && inputs.maintenance_only)");
  assert.equal(job["continue-on-error"], undefined);
  assert.equal(step.if, undefined);
  assert.equal(step["continue-on-error"], undefined);
  assert.deepEqual(cache.with, {
    path: "${{ runner.temp }}/workflow-tools",
    key: "workflow-tools-${{ runner.os }}-${{ runner.arch }}-${{ env.ACTIONLINT_SHA256 }}-${{ env.SHELLCHECK_SHA256 }}-${{ env.PYFLAKES_SHA256 }}",
  });
  assert.deepEqual(seed.env, job.env);
  const seedCache = seed.steps.findIndex(step => step.with?.path === cache.with.path);
  assert(seedCache >= 0);
  assert.match(cache.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/u);
  assert.deepEqual(seed.steps.slice(seedCache, seedCache + 2), [cache, prepare]);
  const save = seed.steps[seedCache + 2];
  assert.match(save.uses, /^actions\/cache\/save@[a-f0-9]{40}$/u);
  assert.equal(save.if, "steps.workflow-tool-cache.outputs.cache-hit != 'true'");
  assert.deepEqual(save.with, {
    path: cache.with.path,
    key: "${{ steps.workflow-tool-cache.outputs.cache-primary-key }}",
  });
  assert(job.steps.indexOf(cache) < job.steps.indexOf(prepare));
  assert(job.steps.indexOf(prepare) < job.steps.indexOf(step));
  assert.equal(prepare.if, undefined);
  assert.equal(prepare["continue-on-error"], undefined);
  assert.equal(prepare.env.DOWNLOAD_BUDGET, "30s");

  const directory = await mkdtemp(join(tmpdir(), "ci-workflow-lint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "tool"), [
    "#!/usr/bin/env bash",
    "set -eu",
    'case "${0##*/}" in',
    '  shellcheck) printf "version: %s\\n" "$SHELLCHECK_VERSION" ;;',
    '  pyflakes) printf "%s Python 3.12.3 on Linux\\n" "$PYFLAKES_VERSION" ;;',
    '  python) [[ "$*" == "-m pip --isolated install --disable-pip-version-check --no-index --no-deps "*.whl && -f "$8" ]] ;;',
    '  actionlint)',
    '    if [[ "$1" == -version ]]; then echo "actionlint $ACTIONLINT_VERSION"; exit 0; fi',
    '    [[ "$1" == -shellcheck=*/shellcheck && -x "${1#-shellcheck=}" ]] || exit 99',
    '    [[ "$2" == -pyflakes=*/pyflakes && -x "${2#-pyflakes=}" ]] || exit 99',
    '    if [[ $# == 2 ]]; then exit "$REAL_STATUS"; fi',
    '    [[ $# == 3 && -f "$3" ]] || exit 99',
    '    if [[ "$MISSING" != shellcheck ]]; then echo "SC2086: quoting [shellcheck]"; fi',
    "    if [[ \"$MISSING\" != pyflakes ]]; then echo \"undefined name 'missing_name' [pyflakes]\"; fi",
    '    exit "$FIXTURE_STATUS" ;;',
    '  *) exit 99 ;;',
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  const toolDirectory = join(directory, "workflow-tools");
  const release = "verified lint tool fixture";
  const pinnedTools = job.env;
  const toolFiles = ["actionlint.tar.gz", "shellcheck.tar.gz", pinnedTools.PYFLAKES_URL.split("/").at(-1)];
  const helper = fileURLToPath(new URL("../scripts/release/fetch-verified-asset.sh", import.meta.url));
  const sha256 = createHash("sha256").update(release).digest("hex");
  const mocks = String.raw`
bash() {
  if [[ "$1" == "$FETCH_HELPER" ]]; then
    command bash "$@"
    return
  fi
  [[ "$1" == scripts/release/fetch-verified-asset.sh && "$2" == --cache && "$3" == https://* && "$5" =~ ^[a-f0-9]{64}$ ]] || exit 99
  shift
  command bash "$FETCH_HELPER" "$@"
}
export -f bash
curl() {
  local output url expired_url="$CHECKSUM_URL"
  for url; do :; done
  if [[ "$DISABLE_NETWORK" == 1 || "$url" == "$FAIL_DOWNLOAD" ]]; then return 7; fi
  if [[ -z "$expired_url" ]]; then expired_url="$ACTIONLINT_URL"; fi
  if [[ "$url" == "$expired_url" && "$ASSET_618" != none ]]; then
    printf 'attempt\n' >> "$RUNNER_TEMP/asset-attempts"
    if [[ "$ASSET_618" == always || $(wc -l < "$RUNNER_TEMP/asset-attempts") == 1 ]]; then
      printf 618
      return 22
    fi
    [[ " $* " == *" --header Cache-Control: no-cache "* ]] || return 98
  fi
  while [[ "$1" != --output ]]; do shift; done
  output=$2
  if [[ "$url" == "$CHECKSUM_URL" ]]; then
    printf '%s  tool.tar.gz\n' "$ACTIONLINT_SHA256" > "$output"
  else
    printf '%s' "$RELEASE_CONTENTS" > "$output"
  fi
}
sleep() { [[ "$*" == 2 ]]; }
export -f curl sleep
tar() {
  [[ "$1" == -xzf && -f "$2" && "$3" == -C ]] || exit 99
  mkdir -p "$(dirname "$4/$5")"
  cp tool "$4/$5"
}
python3() {
  [[ "$1" == -m && "$2" == venv ]] || exit 99
  mkdir -p "$3/bin"
  cp tool "$3/bin/python"
  cp tool "$3/bin/pyflakes"
}
`;
  for (const [name, overrides, expected, cachedFiles] of [
    ["clean", {}, 0],
    ["valid cached tools", { DISABLE_NETWORK: "1" }, 0, toolFiles.map(() => release)],
    ...toolFiles.map((file, index) => [
      "corrupt cached " + file, { DISABLE_NETWORK: "1" }, 2,
      toolFiles.map((_, candidate) => candidate === index ? "corrupt" : release),
    ]),
    ["wrong downloaded checksum", { RELEASE_CONTENTS: "corrupt" }, 2],
    ["one expired asset redirect", { ASSET_618: "once" }, 0],
    ["repeated expired asset redirect", { ASSET_618: "always" }, 1],
    ...["ACTIONLINT_URL", "SHELLCHECK_URL", "PYFLAKES_URL"].map(key => [key, { FAIL_DOWNLOAD: pinnedTools[key] }, 1]),
    ["wrong actionlint", { ACTIONLINT_VERSION: "1.17.0" }, 1],
    ["wrong ShellCheck", { SHELLCHECK_VERSION: "0.10.0" }, 1],
    ["wrong Pyflakes", { PYFLAKES_VERSION: "3.3.0" }, 1],
    ["missing ShellCheck diagnostic", { MISSING: "shellcheck" }, 1],
    ["missing Pyflakes diagnostic", { MISSING: "pyflakes" }, 1],
    ["fixture accepted", { FIXTURE_STATUS: "0" }, 1],
    ["fixture execution error", { FIXTURE_STATUS: "3" }, 1],
    ["real finding", { REAL_STATUS: "1" }, 1],
  ]) {
    await rm(toolDirectory, { recursive: true, force: true });
    await rm(join(directory, "asset-attempts"), { force: true });
    if (cachedFiles) {
      await mkdir(toolDirectory);
      await Promise.all(toolFiles.map((file, index) => writeFile(join(toolDirectory, file), cachedFiles[index])));
    }
    const result = runWorkflowScript(mocks + prepare.run + "\n" + step.run, {
      ...pinnedTools,
      RUNNER_TEMP: directory.replaceAll("\\", "/"),
      TMPDIR: directory,
      FETCH_HELPER: helper.replaceAll("\\", "/"),
      BIN_MIRROR_BASE: "",
      ACTIONLINT_SHA256: sha256, SHELLCHECK_SHA256: sha256, PYFLAKES_SHA256: sha256,
      RELEASE_CONTENTS: release,
      DOWNLOAD_BUDGET: "30s",
      FAIL_DOWNLOAD: "", DISABLE_NETWORK: "0", ASSET_618: "none", CHECKSUM_URL: "",
      ACTIONLINT_VERSION: "1.17.1", SHELLCHECK_VERSION: "0.11.0", PYFLAKES_VERSION: "3.4.0",
      MISSING: "", FIXTURE_STATUS: "1", REAL_STATUS: "0",
      ...overrides,
    }, directory);
    assert.ifError(result.error);
    assert.equal(result.status, expected, name + "\n" + result.stdout + result.stderr);
    assert.equal(result.stdout.includes("Workflow lint passed with zero findings."), expected === 0, name);
    if (overrides.ASSET_618) {
      assert.equal((await readFile(join(directory, "asset-attempts"), "utf8")).trim().split("\n").length, 2, name);
    }
  }

  const validator = await read("scripts/validate-infra.sh");
  const prepareArchive = validator.match(/^prepare_pinned_archive\(\) \{\r?\n[^]*?^\}/mu)?.[0];
  assert.ok(prepareArchive, "missing infrastructure archive preparer");
  for (const [expiry, expected] of [["once", 0], ["always", 1]]) {
    const cache = join(directory, "infra-cache-" + expiry);
    const tools = join(directory, "infra-tools-" + expiry);
    await mkdir(cache);
    await mkdir(tools);
    await rm(join(directory, "asset-attempts"), { force: true });
    const result = runWorkflowScript(mocks + `
source "$FETCH_HELPER"
${prepareArchive}
prepare_pinned_archive "$ARCHIVE_URL" "$CHECKSUM_URL" tool.tar.gz "$ACTIONLINT_SHA256"
`, {
      ACTIONLINT_SHA256: sha256, RELEASE_CONTENTS: release, ASSET_618: expiry,
      DISABLE_NETWORK: "0", FAIL_DOWNLOAD: "", BIN_MIRROR_BASE: "",
      ARCHIVE_URL: "https://example.test/tool.tar.gz",
      CHECKSUM_URL: "https://example.test/tool.tar.gz.sha256",
      RUNNER_TEMP: directory.replaceAll("\\", "/"),
      FETCH_HELPER: helper.replaceAll("\\", "/"),
      workspace_root: repository.replaceAll("\\", "/").replace(/\/$/u, ""),
      CACHE_DIR: cache.replaceAll("\\", "/"),
      TOOLS_DIR: tools.replaceAll("\\", "/"),
    }, directory);
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.equal(await readFile(join(directory, "asset-attempts"), "utf8"), "attempt\nattempt\n");
    if (expected === 0) {
      assert.equal(await readFile(join(cache, "tool.tar.gz.sha256"), "utf8"), sha256 + "  tool.tar.gz\n");
      assert.equal(await readFile(join(tools, "tool.tar.gz"), "utf8"), release);
    } else {
      assert.match(result.stderr, /could not download upstream checksum/u);
      assert.deepEqual(await readdir(cache), []);
      assert.deepEqual(await readdir(tools), []);
    }
  }
});

test("local Docker smoke stages configurator inputs from the working tree", async t => {
  const smoke = await read("scripts/test-docker-stack.sh");
  const staging = smoke.match(/^ {2}if \[\[ "\$\{GITHUB_ACTIONS:-\}" == true \]\]; then\r?\n[\s\S]*?^ {2}fi$/mu)?.[0];
  assert.ok(staging, "missing configurator staging branches");
  const directory = await mkdtemp(join(tmpdir(), "wasalx-configurator-context-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const context = join(directory, "context");
  await mkdir(context);
  const git = (...args) => execFileSync("git", args, { cwd: directory, windowsHide: true });
  git("init", "--quiet");
  await writeFile(join(directory, "tracked"), "index");
  await writeFile(join(directory, "deleted"), "index");
  await writeFile(join(directory, ".gitignore"), "ignored\ncontext/\n");
  git("add", "tracked", "deleted", ".gitignore");
  await writeFile(join(directory, "tracked"), "working tree");
  await writeFile(join(directory, "new source"), "untracked");
  await writeFile(join(directory, "ignored"), "excluded");
  await rm(join(directory, "deleted"));
  const result = runWorkflowScript(staging, {
    GITHUB_ACTIONS: "", configurator_context: context.replaceAll("\\", "/"),
  }, directory);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(context)).sort(), [".gitignore", "new source", "tracked"]);
  assert.equal(await readFile(join(context, "tracked"), "utf8"), "working tree");
  assert.equal(await readFile(join(context, "new source"), "utf8"), "untracked");
});

async function checkPortalIntegration(read = readCiInput) {
  const { on, jobs } = parse(await read(".github/workflows/ci.yml"));
  const { integration, "integration-coverage": coverage, "portal-integration": portal,
    "ci-gate": gate, "dev-install-dryrun": dryrun } = jobs;
  assert(Object.hasOwn(on, "workflow_dispatch"));
  assert(Object.hasOwn(on, "merge_group"));
  assert.deepEqual(on.push.branches, ["main"]);
  assert.equal(integration.needs, "changes");
  assert.equal(integration.if, fullSuiteCondition);
  assert.equal(portal.needs, "portal-browser-build");
  assert.match(portal.if, /needs\.portal-browser-build\.result == 'success'/u);
  assert.deepEqual(portal.strategy, {
    "fail-fast": false,
    "max-parallel": "${{ github.event_name == 'schedule' && 1 || 2 }}",
    matrix: { suite: ["tenant", "platform"] },
  });
  assert.equal(portal["continue-on-error"], undefined);
  assert.equal(coverage.needs, "integration");
  assert.deepEqual(integration.strategy, {
    "fail-fast": false,
    "max-parallel": "${{ github.event_name == 'schedule' && 1 || 4 }}",
    matrix: { shard: [1, 2, 3, 4] },
  });
  assert.match(integration.services.postgres.options, /--tmpfs /u);
  assert(coverage.steps.some(step => runsFile(step.run ?? "", "scripts/postgres-scenario-registry.mjs")));
  assert(integration.steps.some(step => runsFile(step.run ?? "", "scripts/test-postgres-integration.mjs", "--shard")));
  assert.deepEqual(integration.permissions, { contents: "read", packages: "read" });
  assert.match(integration.services.postgres.image, /^ghcr\.io\/wasalx\/ci-postgres@sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(integration.services.postgres.credentials, {
    username: "${{ github.actor }}",
    password: "${{ github.token }}",
  });
  const devPreflightFile = "tests/installer-dev-recreatability.test.mjs";
  const smokeScript = "scripts/test-docker-stack.sh";
  const smokeSource = await read(smokeScript);
  assert(runsFile(smokeSource, devPreflightFile));
  assert(runsFile(smokeSource, "scripts/dev-install/startup-preflight.test.mjs"));
  const devPreflightSteps = jobs.checks.steps.filter(step => runsFile(step.run ?? "", smokeScript, "--smoke-model"));
  assert.equal(devPreflightSteps.length, 1);
  assert.equal(devPreflightSteps[0].if, "matrix.mode == 'unit' && matrix.shard == 1");
  assert.match(devPreflightSteps[0].env?.WASALX_DEV_COMPOSE_BINARY ?? "", /^\/.*\/docker-compose$/u);
  assert(!unitFiles.includes(devPreflightFile));
  assert(!portal.steps.some(step => runsFile(step.run ?? "", devPreflightFile)));
  const shardStep = jobs.checks.steps.find(step => runsFile(step.run ?? "", "scripts/hosted-ci.mjs", "unit"));
  assert(jobs.checks.steps.indexOf(devPreflightSteps[0]) < jobs.checks.steps.indexOf(shardStep));
  const platformOnly = "matrix.suite == 'platform'";
  assert.equal(portal.steps.find(step => step.name === "Test container DEV install and recovery")?.if, platformOnly);
  assert.equal(portal.steps.find(step => runsFile(step.run ?? "", "tests/installer-preimage.test.mjs"))?.if, platformOnly);
  assert(dryrun.steps.some(step => !step.if && runsFile(step.run ?? "", "scripts/dev-install/test_container_install.py")));
  assert(dryrun.steps.some(step => !step.if && runsFile(step.run ?? "", "scripts/dev-install/test-container-sandbox.mjs")));
  assert(dryrun.steps.some(step => !step.if && runsFile(step.run ?? "", "scripts/dev-install/test_pull_agent.py")));
  const startupStep = dryrun.steps.find(step => !step.if && runsFile(step.run ?? "", smokeScript, "--preflight"));
  assert(startupStep);
  const devCompose = dryrun.steps.find(step => step.name === "Set up pinned DEV Compose");
  assert(devCompose);
  assert(dryrun.steps.indexOf(devCompose) < dryrun.steps.indexOf(startupStep));
  assert.match(devCompose.run, /WASALX_TEST_COMPOSE=%s\\nWASALX_DEV_COMPOSE_BINARY=%s/u);
  assert.equal(portal.steps.find(step => step.name === devCompose.name)?.run, devCompose.run);
  assert.deepEqual(dryrun.needs, ["changes", "infra-validate"]);
  assert.equal(
    jobs.changes.outputs["dev-install"],
    "${{ (steps.selection.outputs.full == 'false' && steps.selection.outputs.dev-install == 'false') && 'false' || 'true' }}",
  );
  assert.equal(
    dryrun.if,
    "${{ !cancelled() && (github.event_name == 'schedule' || " + fullDispatch +
      " || github.event_name == 'merge_group' || (github.event_name == 'pull_request' &&" +
      " (needs.changes.result != 'success' || needs.changes.outputs.dev-install != 'false'))) }}",
  );
  const portalInstall = portal.steps.find(step => step.id === "pnpm");
  assert.equal(portalInstall?.uses, "./.github/actions/ci-pnpm");
  assert.equal(portalInstall.if, undefined);
  const suiteSteps = portal.steps.filter(step => step.run?.startsWith("node --test --test-concurrency=1 "));
  assert.deepEqual(suiteSteps.map(step => [step.if, ...words(step.run).slice(3)]), [
    ["matrix.suite == 'tenant'", "tests/multitenant-e2e.test.mjs"],
    [platformOnly, "tests/platform-invitation-e2e.test.mjs", "tests/portal-security-headers.test.mjs", "tests/rendered-html.test.mjs"],
  ]);
  for (const step of suiteSteps) {
    assert.deepEqual(step.env, { WASALX_E2E_CONTROL_PORT: "14101", WASALX_E2E_PORTAL_PORT: "14102" });
    assert.equal(step["continue-on-error"], undefined);
  }
  for (const job of ["integration", "portal-integration", "integration-coverage"]) assert(gate.needs.includes(job));
  assert(gate.needs.includes("dev-install-dryrun"));
  assert(gate.needs.includes("workflow-lint"));
  assert(gate.needs.includes("privacy"));
  assert.deepEqual(on.pull_request.types, ["opened", "synchronize", "reopened", "edited"]);
  const format = jobs["workflow-lint"].steps.find(step =>
    runsFile(step.run ?? "", "scripts/pr-format-check.py", "--event"));
  assert.equal(format?.if, "github.event_name == 'pull_request'");
  assert.equal(format.run, 'python3 -I -B scripts/pr-format-check.py --event "$GITHUB_EVENT_PATH"');
  assert.equal(format["continue-on-error"], undefined);
  assert(jobs["workflow-lint"].steps.some(step =>
    !step.if && runsFile(step.run ?? "", "tests/test_pr_format_check.py")), "PR format tests must run in workflow-lint");
  const metadataWorkflow = parse(await read(".github/workflows/privacy.yml"));
  assert.deepEqual(metadataWorkflow.on.pull_request.types, ["edited"]);
  assert.deepEqual(metadataWorkflow.concurrency, {
    group: "privacy-${{ github.run_id }}",
    "cancel-in-progress": false,
  });
  assert.equal(jobs.privacy.uses, "./.github/workflows/privacy.yml");
  assert.equal(metadataWorkflow.jobs["privacy-scan"].env.PR_METADATA_ONLY,
    "${{ github.event_name == 'pull_request' && github.event.action == 'edited' && github.workflow == 'privacy' }}");
  assert.equal(metadataWorkflow.jobs["privacy-scan"].steps.find(step => step.uses?.startsWith("actions/checkout@")).with["fetch-depth"],
    "${{ (github.event_name == 'issues' || env.PR_METADATA_ONLY == 'true') && '1' || '0' }}");
  assert(gate.needs.includes("installer-portal"));
  assert.equal(jobs.checks.needs, "changes");
  assert.equal(jobs.checks.if, "${{ !cancelled() && (github.event_name == 'schedule' || " + fullDispatch +
    " || ((" + ciDiffEvents + ") && needs.changes.outputs.checks != 'false')) }}");
  assert.match(jobs.checks.if, /needs\.changes\.outputs\.checks != 'false'/u);
}

test("CI gates integration and infrastructure and isolates the signed portal suites", () => checkPortalIntegration());

test("the workflow accepts a portal integration limit below its cap that fits the retry floor", async () => {
  const withLimit = minutes => ({ ci }) => { ci["portal-integration"]["timeout-minutes"] = minutes; };
  await checkJobLimitFixture(withLimit(6));
  await checkJobLimitFixture(withLimit(5));
  await assert.rejects(() => checkJobLimitFixture(withLimit(4)), /portal-integration job timeout must cover the download budget/u);
  await checkPortalIntegration(async file => {
    const source = await read(file);
    if (file !== ".github/workflows/ci.yml") return source;
    const workflow = parse(source);
    workflow.jobs["portal-integration"]["timeout-minutes"] = 5;
    return JSON.stringify(workflow);
  });
});

test("privacy CI enforces the PR opener rule with redacted output", async (t) => {
  const metadata = parse(await read(".github/workflows/privacy.yml"));
  assert(Object.hasOwn(metadata.on, "workflow_call"));
  assert.deepEqual(metadata.on.pull_request.types, ["edited"]);
  const { steps } = metadata.jobs["privacy-scan"];
  const check = steps.find(step => step.name === "Require an allowed pull request opener");
  assert(check);
  assert(!steps.some(step => step.name === "Mask the pull request opener"));
  assert(!steps.some(step => Object.hasOwn(step.env ?? {}, "PR_OPENER")));
  assert.equal(check.if, "github.event_name == 'pull_request'");
  const defaultList = "tree-publisher[bot],dependabot[bot]";
  assert.equal(check.env.PR_OPENER_ALLOWLIST, "${{ vars.PR_OPENER_ALLOWLIST || '" + defaultList + "' }}");
  const directory = await mkdtemp(join(tmpdir(), "pr-opener-event-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const eventPath = join(directory, "event.json");
  for (const [login, allowlist, status] of [
    ["tree-publisher[bot]", defaultList, 0],
    ["dependabot[bot]", defaultList, 0],
    ["fixture-app[bot]", "another-app[bot], fixture-app[bot]\nexample-app[bot]", 0],
    ["tree-publisherb", defaultList, 1],
    ["tree-publisher[bot]", "fixture-app[bot]", 1],
    ["", defaultList, 1],
    [undefined, defaultList, 1],
  ]) {
    await writeFile(eventPath, JSON.stringify({ pull_request: { user: { login } } }));
    const result = runWorkflowScript(check.run, { GITHUB_EVENT_PATH: eventPath, PR_OPENER_ALLOWLIST: allowlist });
    assert.ifError(result.error);
    assert.equal(result.status, status);
    assert.equal(result.stdout.trim(), status ? "::error::PR opener allowlist rule failed." : "");
    assert.equal(result.stderr, "");
  }
});

test("Application browser CI shards roles and locales and reuses the portal build", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const application = jobs["application-e2e"];
  const portal = jobs["portal-integration"];
  const build = jobs["portal-browser-build"];
  const operator = jobs["platform-operator-e2e"];
  assert(jobs["ci-gate"].needs.includes("application-e2e"));
  assert(jobs["ci-gate"].needs.includes("platform-operator-e2e"));
  assert.equal(operator.needs, "portal-browser-build");
  assert.equal(build.needs, "changes");
  assert.match(jobs["dependency-review"].if, /github\.event_name == 'pull_request'/u);
  assert.equal(operator.strategy["max-parallel"], "${{ github.event_name == 'schedule' && 1 || 2 }}");
  assert.deepEqual(operator.strategy.matrix.locale, application.strategy.matrix.locale);
  const operatorRun = operator.steps.find(step => runsFile(step.run ?? "", "tests/hosted-platform-operator.mjs"));
  const operatorCapture = operator.steps.find(step => step.id === "journey-captures");
  assert(operatorRun && operatorCapture);
  assert(operator.steps.indexOf(operatorRun) < operator.steps.indexOf(operatorCapture));
  assert.equal(operatorCapture.if, undefined);
  assert.equal(operatorRun.id, "operator-cases");
  assert.equal(operatorRun.env.WASALX_E2E_OPERATOR_FAILURE_DIR, "${{ runner.temp }}/platform-operator-failure");
  assert.equal(application.needs, "portal-browser-build");
  assert.equal(application.strategy["max-parallel"], "${{ github.event_name == 'schedule' && 2 || 12 }}");
  const { locale, suite } = application.strategy.matrix;
  assert.deepEqual(locale, ["en", "ar"]);
  const [{ shard_weights: ownerWeights, timeout_minutes: ownerTimeout }] = suite;
  assert.match(ownerWeights, /^[1-9][0-9]*:[1-9][0-9]*:[1-9][0-9]*$/u);
  const nonOwnerSettings = { shard_weights: "", timeout_minutes: suite[3].timeout_minutes };
  assert.deepEqual(suite, [
    ...[1, 2, 3].map(shard => ({
      roles: "tenant_owner", shard, shard_weights: ownerWeights, timeout_minutes: ownerTimeout,
    })),
    ...[1, 2, 3].map(shard => ({ roles: "tenant_admin,supervisor", shard, ...nonOwnerSettings })),
    { roles: "agent,auditor", shard: "", ...nonOwnerSettings },
  ]);
  assert.equal(application["runs-on"], "ubuntu-24.04");
  assert.equal(application.concurrency, undefined);
  assert(build.steps.some(step => step.run === "bash .github/build-portal-twice.sh"));
  const run = application.steps.find(step => runsFile(step.run ?? "", "scripts/run-application-e2e.mjs"));
  assert.deepEqual(run.env, {
    WASALX_E2E_SKIP_BUILD: "1",
    WASALX_E2E_LOCALES: "${{ matrix.locale }}",
    WASALX_E2E_ROLES: "${{ matrix.suite.roles }}",
    PWTEST_SHARD_WEIGHTS: "${{ matrix.suite.shard_weights }}",
    CI_BROWSER_SHARD: "${{ matrix.suite.shard }}",
  });
  assert.match(run.run, /export WASALX_E2E_SHARD="\$CI_BROWSER_SHARD\/3"/u);
  const download = application.steps.find(step => step.id === "download-portal-browser");
  const extract = application.steps.find(step => step.run === "tar -xzf portal-browser.tar.gz");
  assert(download && extract, "Application shards require the built portal and Chromium");
  assert(application.steps.indexOf(download) < application.steps.indexOf(extract));
  assert(application.steps.indexOf(extract) < application.steps.indexOf(run));
  assert.equal(extract.if, undefined);
  assert.equal(extract["continue-on-error"], undefined);
  const upload = build.steps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
  const chromium = jobs.storybook.steps.find(step => step.uses === "./.github/actions/ci-chromium");
  assert.equal(upload.with.path, "portal-browser.tar.gz");
  assert(build.steps.some(step => step.run === "tar -czf portal-browser.tar.gz dist packages/observability/dist"));
  assert(!build.steps.some(step => step.uses === chromium.uses));
  for (const job of [portal, application, operator]) {
    assert.deepEqual(job.env, jobs.storybook.env);
    assert.equal(job.steps.find(step => step.uses?.startsWith("actions/download-artifact@")).with.name, upload.with.name);
    const restore = job.steps.findIndex(step => step.run === extract.run);
    assert(restore >= 0, "Every portal consumer restores the build");
    assert.deepEqual(job.steps[restore + 1], chromium);
  }


});

test("Hosted operator diagnostics retain only allowed step labels and bounded observations", () => {
  const testCase = { annotations: [
    { type: "wasalx-operator:authorityStatus", description: "200" },
    { type: "wasalx-operator:authorityStatus", description: "403" },
    { type: "wasalx-operator:lostResponseStatus", description: "502" },
    { type: "wasalx-operator:lostResponseStatus", description: "503" },
    { type: "wasalx-operator:matchedLostResponseConsole", description: "0" },
    { type: "wasalx-operator:checkedCostEffects", description: "64" },
    { type: "wasalx-operator:checkedCostEffects", description: "101" },
    { type: "wasalx-operator:pendingExpectedConsole", description: "1" },
    { type: "wasalx-operator:unexpectedConsole", description: "0" },
    { type: "wasalx-operator:unexpectedConsole", description: "Raw console message" },
    { type: "wasalx-operator:transitionReads", description: "12345" },
    { type: "wasalx-operator:unregistered-count", description: "4" },
  ] };
  const completed = { title: "Verify lost transition response", duration: 7 };
  const inFlight = { title: "Check transition console", duration: -1 };
  assert.deepEqual(operatorCaseProgress(testCase, {
    steps: [completed, { title: "Unknown nested step", duration: 2 }, inFlight],
  }), {
    lastCompletedStep: completed.title,
    terminalStep: inFlight.title,
    observations: { authorityStatus: 403, lostResponseStatus: 502, matchedLostResponseConsole: 0,
      checkedCostEffects: 64, pendingExpectedConsole: 1, unexpectedConsole: 0 },
  });
  const cost = { title: "Select first-page cost effects", duration: -1 };
  assert.equal(operatorCaseProgress({}, { steps: [cost] }).terminalStep, cost.title);
  assert.equal(operatorCaseProgress({}, {
    steps: [completed, { title: inFlight.title, duration: 2, error: { message: "Raw details" } }],
  }).terminalStep, inFlight.title);
});

test("Hosted Keycloak identity job builds the project image and requires the isolated cases", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const job = jobs["keycloak-identity"];
  assert.equal(job.needs, "changes");
  assert.equal(job.if, fullSuiteCondition);
  const run = job.steps.find(step => runsFile(step.run ?? "", "tests/hosted-keycloak-identity.mjs"));
  assert.match(run.run, /^docker buildx build --load --file Dockerfile\.foundation-keycloak /u);
  assert(!job.steps.some(step => step.uses?.startsWith("actions/upload-artifact@")));
  const gate = jobs["ci-gate"];
  assert(gate.needs.includes("keycloak-identity"));
});

test("Foundation Keycloak compiles the mail fence offline with a digest-pinned JDK", async () => {
  const recipe = await read("Dockerfile.foundation-keycloak");
  const builder = recipe.split(/^FROM /mu).find(stage => stage.split("\n")[0].endsWith(" AS mail-fence"));
  const imageMatch = builder?.match(/^(\S+):21\.[^\s@]+-jdk-alpine@sha256:[a-f0-9]{64} AS mail-fence$/mu);
  assert(imageMatch, "mail-fence builder must pin a Java 21 LTS alpine JDK by digest");
  assert.deepEqual(builder.match(/^RUN.*$/gmu)?.map(command => command.split(" ").slice(0, 2)), [
    ["RUN", "--network=none"],
  ]);
  const dependabot = parse(await read(".github/dependabot.yml"));
  const docker = dependabot.updates.find(update => update["package-ecosystem"] === "docker");
  const dependabotName = imageMatch[1].replace(/^[^/]+\.[^/]+\//u, "");
  for (const name of new Set([dependabotName, dependabotName.replace(/^library\//u, "")])) {
    assert.deepEqual(
      docker?.ignore?.find(rule => rule["dependency-name"] === name),
      { "dependency-name": name, "update-types": ["version-update:semver-major"] },
      `Docker Dependabot must hold major updates for ${name} on Java 21 LTS`,
    );
  }
});

test("Hosted Keycloak cleanup verifies the prebuilt tag and attempts other resources after a failure", async () => {
  const image = "wasalx/ci-keycloak:1-1";
  const container = "wasalx-ci-keycloak-1-1";
  let tagged = true;
  let imageChecks = 0;
  const docker = async (...args) => {
    if (args[0] === "ps") {
      assert.deepEqual(args, ["ps", "-aq", "--filter", "name=^/" + container + "$"]);
      return "owned-container";
    }
    if (args[0] === "rm") {
      assert.deepEqual(args, ["rm", "-f", container]);
      throw new Error("Container removal failed");
    }
    if (args[1] === "ls") {
      assert.deepEqual(args, ["image", "ls", "-q", image]);
      imageChecks++;
      return tagged ? "owned-image" : "";
    }
    assert.deepEqual(args, ["image", "rm", image]);
    tagged = false;
  };
  const failures = await cleanupKeycloakIdentity({
    docker, image, container, callback: { listening: false }, scratch: "owned-fixtures",
    removeScratch: async () => { throw new Error("Fixture removal failed"); },
  });
  assert.deepEqual(failures, ["container", "fixtures"]);
  assert.equal(tagged, false);
  assert.equal(imageChecks, 2);
  assert.deepEqual(await cleanupKeycloakIdentity({
    docker: async () => "", image, container, callback: { listening: false },
  }), []);
});

test("Browser capture jobs make only bounded artifact delivery advisory", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const zammad = parse(await read(".github/workflows/zammad-compatibility.yml"));
  const nightly = parse(await read(".github/workflows/nightly-install.yml"));
  for (const parent of [jobs, nightly.jobs]) {
    assert.equal(parent["zammad-compatibility"].permissions.actions, "read");
  }

  const cases = [
    [jobs["application-e2e"], "application-fixtures", "application-journey-captures-${{ matrix.locale }}-" + applicationCapturePart,
      "application-e2e-${{ matrix.locale }}-${{ matrix.suite.roles }}${{ matrix.suite.shard && format('-shard-{0}', matrix.suite.shard) || '' }}",
      ["output/playwright/application*/*/report/**", "output/playwright/application*/*/results/**"]],
    [jobs["platform-operator-e2e"], "operator-cases", "application-journey-captures-${{ matrix.locale }}-platform",
      "platform-operator-failure-${{ matrix.locale }}", [
        "${{ steps.operator-cases.outputs.diagnostics }}/*-test-failed-*.png",
        "${{ steps.operator-cases.outputs.diagnostics }}/*-trace.zip",
      ]],
    ...[zammad.jobs.compatibility, zammad.jobs["database-upgrade"]].map(job => [
      job, "compatibility-tests", "zammad-agent-panel-captures", "zammad-compatibility-failure-${{ matrix.part }}", [
        "output/zammad-compat/*/native-*-failure.json",
        "output/zammad-compat/*/native-*-failure.png",
        "output/zammad-compat/*/cleanup-diagnostics.json",
      ],
    ]),
  ];

  function assertDeliveryContract(job, testId, captureName, diagnosticName, diagnosticPaths) {
    const { steps } = job;
    const uploads = steps.filter(step => step.uses?.startsWith("actions/upload-artifact@"));
    assert.equal(uploads.length, 1, "each producer gets one delivery attempt");
    const [upload] = uploads;
    const clock = steps.find(step => step.id === "evidence-clock");
    const testStep = steps.find(step => step.id === testId);
    const verifier = steps.find(step => step.id === "journey-captures");
    const plan = steps.find(step => step.id === "browser-evidence");
    const report = steps.find(step => step.name === "Report browser evidence delivery failure");
    const phases = [clock, testStep, verifier, plan, upload, report].map(step => steps.indexOf(step));
    assert(phases.every((position, index) => position >= 0 && (!index || position > phases[index - 1])));
    assert.equal(job.permissions.actions, "read");
    assert.equal(clock.env.CHECK_RUN_ID, "${{ job.check_run_id }}");
    assert.match(clock.run, /^timeout --kill-after=1s 5s .*ci-browser-evidence[.]py clock$/u);
    assert.equal(job["continue-on-error"], undefined);
    assert.equal(testStep["continue-on-error"], undefined);
    assert.equal(verifier["continue-on-error"], undefined, "local capture failures must block the job");
    assert.equal(verifier.env.CAPTURE_NAME, captureName);
    assert.match(verifier.run, /ci-browser-evidence[.]py" stage/u);
    const producerRan = testId === "operator-cases"
      ? "steps.operator-cases.outputs.diagnostics != ''" : "steps." + testId + ".outcome != 'skipped'";
    assert.equal(plan.if, "always() && " + producerRan);
    if (testId === "compatibility-tests") {
      assert.equal(plan.env.JOB_MINUTES, undefined, "shared steps must use the enclosing Zammad job's budget");
      assert.equal(job.env.JOB_MINUTES, job["timeout-minutes"]);
    } else {
      assert.equal(plan.env.JOB_MINUTES, job["timeout-minutes"]);
    }
    assert.equal(plan.env.JOB_STARTED_AT, "${{ steps.evidence-clock.outputs.started_at }}");
    assert.equal(plan.env.JOB_STATUS, "${{ job.status }}");
    assert.equal(plan.env.TEST_OUTCOME, "${{ steps." + testId + ".outcome }}");
    assert.equal(plan.env.VERIFY_OUTCOME, "${{ steps.journey-captures.outcome }}");
    assert.equal(plan.env.CAPTURE_ARCHIVE, "${{ steps.journey-captures.outputs.archive }}");
    assert.equal(plan.env.DIAGNOSTIC_NAME, diagnosticName);
    assert.deepEqual(plan.env.DIAGNOSTIC_PATHS.trim().split("\n"), diagnosticPaths);
    assert.equal(plan.run, "python3 -I -B scripts/ci-browser-evidence.py plan");
    assert.equal(upload.id, "upload-browser-evidence");
    assert.equal(upload.if, "always() && steps.browser-evidence.outputs.path != ''");
    assert.equal(upload["timeout-minutes"], "${{ fromJSON(steps.browser-evidence.outputs.timeout_minutes) }}",
      "artifact service stalls must end before the job deadline");
    assert.equal(upload["continue-on-error"], true);
    assert.deepEqual(upload.with, {
      name: "${{ steps.browser-evidence.outputs.name }}",
      path: "${{ steps.browser-evidence.outputs.path }}",
      archive: "${{ steps.browser-evidence.outputs.archive }}",
      "if-no-files-found": "${{ steps.browser-evidence.outputs.archive == 'true' && 'warn' || 'error' }}",
      "retention-days": 7,
    });
    assert.equal(report.if,
      "always() && (steps.upload-browser-evidence.outcome == 'failure' || steps.upload-browser-evidence.outcome == 'cancelled')");
    assert.deepEqual(report.env, {
      TEST_OUTCOME: "${{ steps." + testId + ".outcome }}",
      VERIFY_OUTCOME: "${{ steps.journey-captures.outcome }}",
      EVIDENCE_NAME: "${{ steps.browser-evidence.outputs.name }}",
      UPLOAD_OUTCOME: "${{ steps.upload-browser-evidence.outcome }}",
    });
    assert.equal(report.run, "python3 -I -B scripts/ci-browser-evidence.py report");
  }

  for (const [job, ...contract] of cases) {
    assertDeliveryContract(job, ...contract);
    const unbounded = structuredClone(job);
    delete unbounded.steps.find(step => step.id === "upload-browser-evidence")["timeout-minutes"];
    assert.throws(() => assertDeliveryContract(unbounded, ...contract), /before the job deadline/u);
    const additionalUpload = structuredClone(job);
    additionalUpload.steps.push(additionalUpload.steps.find(step => step.id === "upload-browser-evidence"));
    assert.throws(() => assertDeliveryContract(additionalUpload, ...contract), /one delivery attempt/u);
  }

  const zammadRun = zammad.jobs.compatibility.steps.find(step => step.id === "compatibility-tests");
  const zammadStage = zammad.jobs.compatibility.steps.find(step => step.id === "journey-captures");
  assert.equal(zammadStage.if, "success() && matrix.part == 'browser'");
  assert.equal(zammadStage.env.WASALX_ZAMMAD_CAPTURE_MANIFEST, "${{ runner.temp }}/zammad-agent-panel-paths");
  assert.equal(zammadStage.env.WASALX_ZAMMAD_CAPTURE_MANIFEST, zammadRun.env.WASALX_ZAMMAD_CAPTURE_MANIFEST);
  assert.match(zammadStage.run, /stage "\$WASALX_ZAMMAD_CAPTURE_MANIFEST" --require$/u);
});

test("Browser evidence reserves reporting time and uses raw test and verifier outcomes", () => {
  const result = execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c", `
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from unittest.mock import patch

evidence = run_path("scripts/ci-browser-evidence.py")
start = datetime(2026, 1, 1, tzinfo=timezone.utc)

class Clock(datetime):
    elapsed = 0

    @classmethod
    def now(cls, tz):
        return start + timedelta(seconds=cls.elapsed)

with TemporaryDirectory() as directory:
    root = Path(directory)
    output = root / "output"
    summary = root / "summary"
    env = {
        "GITHUB_OUTPUT": str(output),
        "GITHUB_STEP_SUMMARY": str(summary),
        "JOB_STARTED_AT": start.isoformat(),
        "JOB_MINUTES": "11",
        "JOB_STATUS": "success",
        "TEST_OUTCOME": "success",
        "VERIFY_OUTCOME": "success",
        "CAPTURE_ARCHIVE": str(root / "captures.zip"),
        "DIAGNOSTIC_NAME": "diagnostics",
        "DIAGNOSTIC_PATHS": "report/**",
    }
    with patch.dict(os.environ, env), patch.dict(evidence["plan"].__globals__, {"datetime": Clock}):
        Clock.elapsed = 570
        evidence["plan"]()
        planned = output.read_text()
        timeout = next(int(line.split("=")[1]) for line in planned.splitlines() if line.startswith("timeout_minutes="))
        assert timeout == 1 and "archive=false" in planned
        assert "name=captures.zip" in planned
        # Model a transport that never returns before the Actions step deadline.
        deadline = 11 * 60
        uploader_ends = Clock.elapsed + timeout * 60
        assert deadline - uploader_ends == 30
        with patch.dict(os.environ, {"EVIDENCE_NAME": "captures.zip", "UPLOAD_OUTCOME": "failure"}):
            with patch("sys.argv", ["ci-browser-evidence.py", "report"]):
                run_path("scripts/ci-browser-evidence.py", run_name="__main__")
        assert "Test outcome: success. Capture verification: success." in summary.read_text()
        assert "name=diagnostics" not in output.read_text()

        output.unlink()
        Clock.elapsed += 1
        evidence["plan"]()
        assert not output.exists()
        assert "remaining job time is too short" in summary.read_text()
        with patch.dict(os.environ, {"JOB_STARTED_AT": ""}):
            evidence["plan"]()
        assert not output.exists()
        assert "job start time is unavailable" in summary.read_text()

        Clock.elapsed = 45
        for test, verifier, job_status in [
            ("failure", "skipped", "failure"),
            ("cancelled", "skipped", "cancelled"),
            ("success", "failure", "failure"),
            ("success", "cancelled", "cancelled"),
        ]:
            with patch.dict(os.environ, {
                "TEST_OUTCOME": test, "VERIFY_OUTCOME": verifier, "JOB_STATUS": job_status,
            }):
                evidence["plan"]()
            planned = output.read_text()
            assert "name=diagnostics" in planned and "archive=true" in planned
            assert "report/**" in planned and "captures.zip" not in planned
            output.unlink()

        # Upload and job status alone cannot make diagnostics eligible.
        for outcome in ("failure", "cancelled"):
            with patch.dict(os.environ, {"JOB_STATUS": outcome, "UPLOAD_OUTCOME": outcome}):
                evidence["plan"]()
            assert not output.exists()

    with patch.dict(os.environ, env), patch.dict(evidence["plan_nightly"].__globals__, {"datetime": Clock}):
        Clock.elapsed = 570
        for workload in ("success", "failure"):
            with patch.dict(os.environ, {"JOB_STATUS": workload}):
                evidence["plan_nightly"]()
            # A proof upload can fail later. The recorded success still prevents diagnostics.
            assert output.read_text().splitlines() == [f"workload_outcome={workload}", "timeout_minutes=1"]
            output.unlink()

        Clock.elapsed += 1
        try:
            evidence["plan_nightly"]()
        except SystemExit as error:
            assert "proof upload" in str(error).lower()
        else:
            raise AssertionError("required nightly proof delivery was silently skipped")
        assert output.read_text().splitlines() == ["workload_outcome=success"]
        output.unlink()
        with patch.dict(os.environ, {"JOB_STATUS": "failure"}):
            evidence["plan_nightly"]()
        assert output.read_text().splitlines() == ["workload_outcome=failure"]
`], { cwd: repository, encoding: "utf8", windowsHide: true });
  assert.match(result, /::warning title=Browser evidence delivery failed::/u);
});

test("Browser capture staging fails if a nonempty required file cannot be opened", async t => {
  const directory = await mkdtemp(join(tmpdir(), "capture-read-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "unreadable.png"), "synthetic capture");
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c", `
import builtins
from pathlib import Path
from runpy import run_path
from unittest.mock import patch

stage = run_path(${JSON.stringify(join(repository, "scripts/ci-browser-evidence.py"))})["stage_capture_archive"]
source = Path("unreadable.png")
assert source.is_file() and source.stat().st_size > 0
original_open = builtins.open

def denied_open(file, *args, **kwargs):
    if isinstance(file, (str, Path)) and Path(file) == source:
        raise PermissionError("injected capture read failure")
    return original_open(file, *args, **kwargs)

with patch("builtins.open", side_effect=denied_open):
    try:
        stage([str(source)], Path("captures.zip"))
    except PermissionError as error:
        assert "injected capture read failure" in str(error)
    else:
        raise AssertionError("an unreadable required capture was accepted")
`], { cwd: directory, windowsHide: true });
});

test("Storybook uploads only failure evidence", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const uploads = jobs.storybook.steps.filter(step => step.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(uploads.length, 1);
  const [upload] = uploads;
  assert.equal(upload.if, "failure()");
  assert.equal(upload.with.name, "storybook-audit");
  assert.deepEqual(upload.with.path.trim().split("\n"), [
    "test-results/storybook", "output/playwright/design-system", "output/playwright/inbox/synthetic",
  ]);
  assert.equal(upload.with["retention-days"], 7);
});

test("Operator log assertion messages omit values and locator details", () => {
  assert.equal(operatorAssertionMessage(
    "Error: \x1b[31mexpect(locator).not.toHaveText\x1b[0m(PRIVATE_VALUE) failed\nLocator: PRIVATE_LOCATOR",
  ), "expect(locator).not.toHaveText() failed");
  assert.equal(operatorAssertionMessage("Unexpected response containing PRIVATE_VALUE"), undefined);
});

test("Public child traces omit browser data and preserve failure locations", () => {
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c", `
import io, json, runpy
from zipfile import ZipFile

raw, output = io.BytesIO(), io.BytesIO()
marker = "OMIT_PRIVATE_TRACE_DATA"
with ZipFile(raw, "w") as archive:
    events = [
        {"type": "context-options", "options": {"storageState": marker}},
        {"type": "before", "callId": "call@1", "method": "fill", "params": {"value": marker}},
        {"type": "after", "callId": "call@1", "error": {"message": marker}},
        {"type": "console", "text": marker},
    ]
    archive.writestr("trace.trace", "\\n".join(map(json.dumps, events)))
    archive.writestr("0-trace.trace", "\\n".join(map(json.dumps, events)))
    archive.writestr("test.trace", json.dumps({
        "type": "before", "method": "expect", "stepId": "expect@1",
        "title": marker, "params": {"actual": marker},
    }))
    archive.writestr("trace.network", marker)
    archive.writestr("0-trace.network", marker)
    archive.writestr("resources/body", marker)
    archive.writestr("trace.stacks", json.dumps({
        "files": [f"/{marker}/tests/inbox-browser.mjs", f"/{marker}/elsewhere.js"],
        "stacks": [[1, [[0, 23, 4, marker], [1, 10, 8, marker]]]],
    }))
runpy.run_path("tests/helpers/public-browser-trace.py")["public_trace"](raw, output)
with ZipFile(output) as archive:
    assert set(archive.namelist()) == {"trace.trace", "trace.stacks", "0-trace.trace", "test.trace"}
    assert not any(marker.encode() in archive.read(name) for name in archive.namelist())
    events = [json.loads(line) for line in archive.read("trace.trace").splitlines()]
    assert [event["type"] for event in events] == ["context-options", "before", "after"]
    assert events[1]["method"] == "fill" and events[2]["error"]["name"] == "Error"
    assert json.loads(archive.read("test.trace"))["stepId"] == "expect@1"
    assert json.loads(archive.read("trace.stacks")) == {
        "files": ["tests/inbox-browser.mjs", ""], "stacks": [[1, [[0, 23, 4, ""]]]],
    }

raw, output = io.BytesIO(), io.BytesIO()
with ZipFile(raw, "w") as archive:
    archive.writestr("0-trace.trace", "\\n".join(map(json.dumps, events)))
    archive.writestr("test.trace", json.dumps({
        "type": "before", "method": "expect", "title": marker, "params": {"expected": marker},
        "stack": [{"file": marker}],
    }))
    archive.writestr("0-trace.network", marker)
    archive.writestr("resources/screenshot.png", marker)
runpy.run_path("tests/helpers/public-browser-trace.py")["public_trace"](raw, output)
with ZipFile(output) as archive:
    assert set(archive.namelist()) == {"0-trace.trace", "test.trace"}
    assert not any(marker.encode() in archive.read(name) for name in archive.namelist())
    assert json.loads(archive.read("test.trace")) == {"type": "before", "method": "expect", "params": {}}
`], { cwd: repository, windowsHide: true });
});

test("Successful owner, administrator and platform fixture shards retain every named journey PNG", async t => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const steps = jobs["application-e2e"].steps;
  const journeys = steps.find(step => step.name === "Test application fixtures");
  const verify = steps.find(step => step.id === "journey-captures");
  const platformVerify = jobs["platform-operator-e2e"].steps.find(step => step.id === "journey-captures");
  const zammad = parse(await read(".github/workflows/zammad-compatibility.yml"));
  const zammadVerify = zammad.jobs.compatibility.steps.find(step => step.id === "journey-captures");
  assert.equal(platformVerify.env.CAPTURE_LOCALE, "${{ matrix.locale }}");
  assert(journeys);
  assert(verify);
  assert.equal(verify.if, "success() && matrix.suite.shard");
  assert(steps.indexOf(verify) > steps.indexOf(journeys));
  assert.equal(verify.env.CAPTURE_LOCALE, "${{ matrix.locale }}");
  assert.equal(verify.env.CAPTURE_PART, applicationCapturePart);

  const directory = await mkdtemp(join(tmpdir(), "journey-captures-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  function captureEnv(locale, part, output) {
    return {
      CAPTURE_LOCALE: locale,
      CAPTURE_PART: part,
      CAPTURE_NAME: `fixture-${locale}-${part}`,
      GITHUB_OUTPUT: output,
      GITHUB_WORKSPACE: repository,
      RUNNER_TEMP: directory,
    };
  }
  async function verifyArchive(env, paths) {
    const archive = join(directory, env.CAPTURE_NAME + ".zip");
    assert.equal((await readFile(env.GITHUB_OUTPUT, "utf8")).trim(), `archive=${archive}`);
    const members = execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c", `
import json
import sys
from zipfile import ZipFile

with ZipFile(sys.argv[1]) as archive:
    assert all(archive.read(member) == b"synthetic capture" for member in archive.namelist())
    print(json.dumps(archive.namelist()))
`, archive], { encoding: "utf8", windowsHide: true });
    assert.deepEqual(JSON.parse(members), paths.map(path => posix.basename(path)));
    await rm(archive);
    await rm(env.GITHUB_OUTPUT);
  }

  const zammadPaths = ["panel-light.png", "panel-dark.png"];
  for (const path of zammadPaths) await writeFile(join(directory, path), "synthetic capture");
  const zammadEnv = {
    ...captureEnv("ar", "zammad", join(directory, "zammad-output")),
    WASALX_ZAMMAD_CAPTURE_MANIFEST: join(directory, "zammad-capture-paths"),
  };
  await writeFile(zammadEnv.WASALX_ZAMMAD_CAPTURE_MANIFEST, zammadPaths.join("\n") + "\n");
  const zammadArchive = runWorkflowScript(zammadVerify.run, zammadEnv, directory);
  assert.equal(zammadArchive.status, 0, zammadArchive.stderr);
  await verifyArchive(zammadEnv, zammadPaths);
  await writeFile(zammadEnv.WASALX_ZAMMAD_CAPTURE_MANIFEST, "");
  const emptyZammad = runWorkflowScript(zammadVerify.run, zammadEnv, directory);
  assert.equal(emptyZammad.status, 1, emptyZammad.stderr);
  assert.match(emptyZammad.stderr, /Expected at least one browser capture/u);
  await assert.rejects(readFile(zammadEnv.GITHUB_OUTPUT), { code: "ENOENT" });

  for (const locale of ["en", "ar"]) {
    const viewports = ["desktop", "mobile-390"];
    const responsiveShellPaths = ["light", "dark"].flatMap(theme => [
      `tenant-shell-menu-open-mobile-390-${theme}-${locale}.png`,
      `tenant-shell-collapsed-rail-tablet-820-${theme}-${locale}.png`,
    ].map(name => `output/playwright/journey-captures/${name}`));
    const allPaths = journeyCapturePaths(locale);
    assert.deepEqual(viewports.flatMap(viewport => journeyCapturePaths(locale, viewport)).sort(), allPaths.sort());
    assert.equal(new Set(allPaths).size, allPaths.length);
    const platformPaths = ["platform-console", "platform-stale-write", "platform-meta-routing"].flatMap(screen =>
      viewports.flatMap(viewport => ["light", "dark"].map(theme =>
        `output/playwright/journey-captures/${screen}-${viewport}-${theme}-${locale}.png`,
      )),
    );
    assert(!platformPaths.some(path => allPaths.includes(path)));
    for (const shard of [...viewports, "platform"]) {
      const paths = journeyCapturePaths(locale, shard);
      assert(paths.length > 1);
      if (shard === "platform") assert.deepEqual(paths.toSorted(), platformPaths.toSorted());
      assert.deepEqual(
        paths.filter(path => responsiveShellPaths.includes(path)).sort(),
        shard === "desktop" ? responsiveShellPaths.toSorted() : [],
      );
      for (const path of paths) {
        await mkdir(join(directory, posix.dirname(path)), { recursive: true });
        await writeFile(join(directory, path), "synthetic capture");
      }

      const output = join(directory, "outputs");
      const env = captureEnv(locale, shard, output);
      const workflow = shard === "platform" ? platformVerify : verify;
      const complete = runWorkflowScript(workflow.run, env, directory);
      assert.equal(complete.status, 0, complete.stderr);
      await verifyArchive(env, paths);

      const missing = shard === "desktop" ? responsiveShellPaths[0] : paths[0];
      await rename(join(directory, missing), join(directory, missing.replace(/\.png$/u, "-renamed.png")));
      const partial = runWorkflowScript(workflow.run, env, directory);
      assert.equal(partial.status, 1, partial.stderr);
      assert(partial.stderr.includes(missing), partial.stderr);
      await assert.rejects(readFile(output), { code: "ENOENT" });
    }

    const adminScreens = ["support-access", "support-access-review", "support-teams",
      "team-access-members", "team-access-invite", "team-access-invite-email-rejected",
      "tenant-group-inbox", "tenant-rules", "tenant-ticket-workflows"];
    const desktopAdminScreens = [...adminScreens, "tenant-quick-jump"];
    const role = "tenant_admin";
    const output = join(directory, "admin-outputs");
    for (const [index, project] of [...viewports, null].entries()) {
      const shard = index + 1;
      const part = `tenant-admin-${shard}`;
      const cases = [{ project: "desktop", title: "Other journey" }];
      if (project) {
        for (const theme of ["light", "dark"]) {
          cases.push({ project, title: `${adminCaptureTitle} in ${theme}` });
        }
      }
      const report = browserReportPath(shard, locale, role);
      await mkdir(join(directory, posix.dirname(report)), { recursive: true });
      await writeFile(join(directory, report), JSON.stringify({ shard, locale, role, status: "passed", cases }));
      const screens = project === "desktop" ? desktopAdminScreens : adminScreens;
      const paths = project ? ["light", "dark"].flatMap(theme => screens.map(screen =>
        `output/playwright/journey-captures/${screen}-${project}-${theme}-${locale}.png`,
      )) : [];
      for (const path of paths) {
        assert(!allPaths.includes(path) && !platformPaths.includes(path));
        await writeFile(join(directory, path), "synthetic capture");
      }
      const env = captureEnv(locale, part, output);
      const complete = runWorkflowScript(verify.run, env, directory);
      assert.equal(complete.status, 0, complete.stderr);
      if (paths.length) {
        await verifyArchive(env, paths);
        await rm(join(directory, paths[0]));
        const partial = runWorkflowScript(verify.run, env, directory);
        assert.equal(partial.status, 1, partial.stderr);
        assert(partial.stderr.includes(paths[0]), partial.stderr);
      }
      await assert.rejects(readFile(output), { code: "ENOENT" });
    }
  }
});

test("test lint rejects fixed sleeps and accepts controlled clocks and failure deadlines", async () => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: repository });
  for (const [source, ruleId] of [
    ["await new Promise(resolve => setTimeout(resolve, 100));", "no-restricted-syntax"],
    ["await new Promise(resolve => globalThis.setTimeout(() => resolve(), 100));", "no-restricted-syntax"],
    ["const page = {}; await page['waitForTimeout'](100);", "no-restricted-syntax"],
    ["import { setTimeout as delay } from 'node:timers/promises'; await delay(100);", "no-restricted-imports"],
    ["import timers from 'node:timers/promises'; await timers.setTimeout(100);", "no-restricted-syntax"],
    ["await new Promise((_, reject) => setTimeout(() => reject(Error()), 100));", undefined],
    ["await new Promise(resolve => { const socket = {}; socket.setTimeout(100, () => socket.destroy()); resolve(); });", undefined],
    ["const t = {}; t.mock.timers.tick(100); await Promise.resolve();", undefined],
  ]) {
    const [{ messages }] = await eslint.lintText(source, { filePath: "tests/no-sleep-fixture.mjs" });
    assert.deepEqual(messages.map(message => message.ruleId), ruleId ? [ruleId] : [], source);
  }
});

test("test lint rejects glob strings in Playwright URL assertions", async t => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: repository });
  const filePath = "tests/playwright-url-fixture.ts";
  const preamble = 'import { test } from "@playwright/test";\n';
  for (const [expression, rejects] of [
    ['test.expect(page).toHaveURL("**/app")', true],
    ['test.expect(page).not["toHaveURL"]("/app/*")', true],
    ['test.expect(page).toHaveURL(`**/app`)', true],
    ['test.expect(page).toHaveURL(`${page.url()}/app/*`)', true],
    ['test.expect(page).toHaveURL(`**/${page.url()}`)', true],
    ['test.expect(page).toHaveURL(page.url() + "/app/*")', true],
    ['test.expect(page).toHaveURL(page.url() + `/app/*`)', true],
    ['test.expect(page).toHaveURL("/app")', false],
    ['test.expect(page).toHaveURL(/.*app$/u)', false],
    ['test.expect(page).toHaveURL(`${page.url()}/app`)', false],
    ['test.expect(page).toHaveURL(page.url() + "/app")', false],
    ['page.waitForURL("**/app")', false],
  ]) {
    await t.test(expression, async () => {
      const source = preamble + `test("navigation", async ({ page }) => { await ${expression}; });`;
      const [{ messages }] = await eslint.lintText(source, { filePath });
      assert.deepEqual(messages.map(({ ruleId, severity }) => [ruleId, severity]),
        rejects ? [["no-restricted-syntax", 2]] : [], expression);
      if (rejects) assert.match(messages[0].message, /waitForURL/u, expression);
    });
  }
});

test("test lint rejects HTML injection APIs in Playwright page evaluation", async t => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: repository });
  const filePath = "tests/playwright-dom-fixture.ts";
  const preamble = 'import { test } from "@playwright/test";\n';
  for (const [expression, rejects] of [
    ['page.evaluate(() => { document.body.innerHTML = "<div>Test</div>"; })', true],
    ['page.evaluate(function () { document.body["outerHTML"] = "<body>Test</body>"; })', true],
    ['mobilePage["evaluate"](() => document.body.insertAdjacentHTML("beforeend", "<div>Test</div>"))', true],
    ['({ page }).page.evaluate(() => { document.body.innerHTML = "<div>Test</div>"; })', true],
    ['({ mobilePage: page }).mobilePage.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<div>Test</div>"))', true],
    ['({ page })["page"].evaluate(() => { document.body["outerHTML"] = "<body>Test</body>"; })', true],
    ['page.evaluateHandle(() => { document.body.innerHTML = "<div>Test</div>"; })', true],
    ['({ mobilePage: page })["mobilePage"]["evaluateHandle"](() => document.body.insertAdjacentHTML("beforeend", "<div>Test</div>"))', true],
    ['page.evaluate(() => document.body.appendChild(document.createElement("div")))', false],
    ['page.evaluateHandle(() => document.body.appendChild(document.createElement("div")))', false],
    ['page.evaluate(() => document.body.textContent)', false],
    ['page.locator("body").evaluate(element => element.outerHTML)', false],
    ['({ body: page.locator("body") }).body.evaluate(element => element.innerHTML)', false],
  ]) {
    await t.test(expression, async () => {
      const pageBinding = expression.startsWith("mobilePage") ? "page: mobilePage" : "page";
      const source = preamble + `test("DOM fixture", async ({ ${pageBinding} }) => { await ${expression}; });`;
      const [{ messages }] = await eslint.lintText(source, { filePath });
      assert.deepEqual(messages.map(({ ruleId, severity }) => [ruleId, severity]),
        rejects ? [["no-restricted-syntax", 2]] : [], expression);
      if (rejects) assert.match(messages[0].message, /appendChild/u, expression);
    });
  }
});

test("a thrown readiness probe fails without being retried", { timeout: 2_000 }, async () => {
  const failure = new Error("service exited early");
  let probes = 0;
  await assert.rejects(pollFor(() => {
    if (++probes === 1) throw failure;
    return true;
  }, "service did not become ready", 10_000, 1), error => error === failure);
  assert.equal(probes, 1);
});

test("a reviewer GO re-runs ci-gate from the default branch with job-scoped write access", async () => {
  const workflow = parse(await read(".github/workflows/verdict-rerun.yml"));
  assert.deepEqual(workflow.on, { issue_comment: { types: ["created"] } });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.jobs), ["rerun-ci-gate"]);
  const job = workflow.jobs["rerun-ci-gate"];
  assert.equal(job.if, "github.event.issue.pull_request && startsWith(github.event.comment.body, 'VERDICT:')");
  assert.deepEqual(job.permissions, { actions: "write", contents: "read", "pull-requests": "read" });
  const [checkout, rerun, ...rest] = job.steps;
  assert.deepEqual(rest, []);
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/u);
  // No ref: a comment event checks out the default branch, never PR code.
  assert.deepEqual(checkout.with, {
    "persist-credentials": false,
    "sparse-checkout": ".github/critical-paths.json\n.github/verdict-rerun.py\n",
    "sparse-checkout-cone-mode": false,
  });
  assert.deepEqual(rerun.env, { GH_TOKEN: "${{ github.token }}" });
  assert.equal(rerun.run, "python3 -I -B .github/verdict-rerun.py");
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  assert(jobs["workflow-lint"].steps.some(step =>
    !step.if && runsFile(step.run ?? "", "tests/test_verdict_rerun.py")), "Verdict re-run tests must run in workflow-lint");
});

test("critical review uses the base policy and checks PR and queue verdicts", async t => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const gate = jobs["ci-gate"];
  const step = gate.steps.find(row => row.name === "Require the critical-path review verdict");
  assert.deepEqual(gate.permissions, { contents: "read", "pull-requests": "read" });
  assert.equal(step.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
  assert.equal(step.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(step.env.REVIEW_BASE, "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}");
  assert.equal(step["continue-on-error"], undefined);
  assert.equal(step.run.match(/timeout --kill-after=1s 20s gh api/gu)?.length, 2);

  const directory = await mkdtemp(join(tmpdir(), "wasalx-critical-review-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = join(directory, "responses.json");
  const eventPath = join(directory, "event.json");
  await writeFile(join(directory, "gh"), [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'test "$1" = api',
    "shift",
    'if [[ -n "$REVIEW_RETRY_ENDPOINT" && ( "${!#}" == "$REVIEW_RETRY_ENDPOINT" || "$1" == "$REVIEW_RETRY_ENDPOINT" ) ]]; then',
    '  printf "attempt\\n" >> "$REVIEW_FIXTURE.attempts"',
    '  if [[ "$REVIEW_RETRY_MODE" == always || $(wc -l < "$REVIEW_FIXTURE.attempts") == 1 ]]; then',
    '    printf "partial response\\n"',
    '    exit 124',
    '  fi',
    'fi',
    'if [[ "$1" == graphql ]]; then',
    '  endpoint="graphql:${!#}"',
    'elif [[ "${2:-}" == --jq ]]; then',
    '  jq -e --arg key "$1" \'.[$key]\' "$REVIEW_FIXTURE" | jq -r "$3"',
    '  exit',
    'else',
    '  endpoint="${!#}"',
    'fi',
    'jq -er --arg key "$endpoint" \'.[$key]\' "$REVIEW_FIXTURE"',
  ].join("\n"), { mode: 0o755 });

  await writeFile(join(directory, "sleep"), '#!/usr/bin/env bash\n[[ "$*" == 1 ]]\n', { mode: 0o755 });

  const [base, head, reviewed, candidate, headTree, reviewedTree, blob, otherBlob, queuedCandidate] =
    Array.from("abcdef012", char => char.repeat(40));
  const repo = "example/fixture";
  const origin = "repos/" + repo;
  const policyPath = ".github/critical-paths.json";
  const installed = ["critical-paths.json", "critical-review.py"].map(name => ({ type: "file", name }));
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
  const file = (sha, mode = "100644") => ({ path: filename, type: "blob", mode, sha });
  const tree = (sha, entries) => ({ sha, tree: entries, truncated: false });
  const blobEndpoint = sha => origin + "/git/blobs/" + sha;
  const gitBlob = source => {
    const bytes = Buffer.from(source);
    const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return { sha, encoding: "base64", content: bytes.toString("base64") };
  };
  const queuedCommit = (sha, treeSha, parent = base) => ({ sha, tree: { sha: treeSha }, parents: [{ sha: parent }] });
  const candidateEndpoint = origin + "/git/commits/" + candidate;

  const run = async ({
    files = [changed], comments = [[go]], current = [file(blob)], earlier = current,
    queue = false, badRef = false, staleEntry = false, failure, override = {}, expected,
    liveBase = base, liveBranch = "main", liveHead = head, body = "",
    retryEndpoint = "", retryMode = "once",
  }) => {
    const number = queue ? 205 : 104;
    const ref = queue
      ? "refs/heads/gh-readonly-queue/main/" + (badRef ? "group-" : "pr-") + number + "-" + head
      : "refs/pull/" + number + "/merge";
    const pr = { number, state: "open", head: { sha: head }, base: { sha: base, ref: "main" }, changed_files: files.length, body };
    const group = { base_ref: "refs/heads/main", base_sha: base, head_sha: candidate, head_ref: ref };
    const pull = origin + "/pulls/" + number;
    const commentsEndpoint = origin + "/issues/" + number + "/comments?per_page=100";
    const responses = {
      [baseDirectory]: installed,
      [origin + "/contents/" + policyPath + "?ref=" + base]: policy,
      [origin + "/contents/.github/critical-review.py?ref=" + base]: script,
      [pull]: { ...pr, head: { sha: liveHead }, base: { sha: liveBase, ref: liveBranch } },
      [pull + "/files?per_page=100"]: [files],
      [commentsEndpoint]: comments,
      [origin + "/git/commits/" + head]: { sha: head, tree: { sha: headTree } },
      [origin + "/git/commits/" + reviewed]: { sha: reviewed, tree: { sha: reviewedTree } },
      [candidateEndpoint]: queuedCommit(candidate, reviewedTree),
      [origin + "/git/commits/" + queuedCandidate]: queuedCommit(queuedCandidate, headTree),
      [origin + "/git/trees/" + headTree + "?recursive=1"]: tree(headTree, current),
      [origin + "/git/trees/" + reviewedTree + "?recursive=1"]: tree(reviewedTree, earlier),
      "graphql:number=205": {
        data: { repository: { pullRequest: {
          headRefOid: head,
          mergeQueueEntry: { baseCommit: { oid: base }, headCommit: { oid: staleEntry ? queuedCandidate : candidate } },
        } } },
      },
      ...override,
    };
    if (failure === "files") delete responses[pull + "/files?per_page=100"];
    if (failure === "comments") delete responses[commentsEndpoint];
    if (failure === "commit") delete responses[origin + "/git/commits/" + reviewed];
    if (failure === "snapshot") responses[pull].changed_files += 1;
    await writeFile(fixture, JSON.stringify(responses));
    await writeFile(fixture + ".attempts", "");
    await writeFile(eventPath, JSON.stringify(queue ? { merge_group: group } : { pull_request: pr }));
    const result = runWorkflowScript(step.run, {
      PATH: directory + ":" + process.env.PATH, REVIEW_FIXTURE: fixture, RUNNER_TEMP: directory,
      REVIEW_BASE: base, GITHUB_REPOSITORY: repo, GITHUB_REF: ref, GITHUB_SHA: candidate,
      REVIEW_RETRY_ENDPOINT: retryEndpoint, REVIEW_RETRY_MODE: retryMode,
      GITHUB_EVENT_NAME: queue ? "merge_group" : "pull_request", GITHUB_EVENT_PATH: eventPath,
    }, directory);
    assert.ifError(result.error);
    assert.equal(result.status, expected instanceof RegExp ? 1 : expected ?? 0, result.stdout + result.stderr);
    if (expected instanceof RegExp) assert.match(result.stderr, expected);
    if (retryEndpoint) {
      assert.equal(await readFile(fixture + ".attempts", "utf8"), "attempt\nattempt\n");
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
    filename, status: "modified",
    additions: lines.filter(line => line.startsWith("+")).length,
    deletions: lines.filter(line => line.startsWith("-")).length,
    patch: ["@@ -1 +1 @@", ...lines].join("\n"),
  });
  const testPatch = (before, after, filename) => testHunk(
    [...before.map(line => "-" + line), ...after.map(line => "+" + line)], filename,
  );
  const deletion = { filename: testFile, status: "removed" };
  const renameToSupport = {
    filename: "tests/support/renamed.mjs", previous_filename: testFile, status: "renamed",
  };
  const withoutPatch = { filename: testFile, status: "modified", additions: 1, deletions: 1 };
  const partialPatch = { ...testPatch([], ["assert.ok(result);"]), additions: 2 };
  const pythonTest = "tests/test_fixture.py";
  const skipTest = "self.skipTest('Native Node required')";
  const pythonChange = (changes, tail = [], { source: blobSource, ...blobResponse } = {}) => {
    const lines = ["     pass", ...changes];
    const hunk = testHunk(lines, pythonTest);
    const oldCount = lines.length - hunk.additions;
    const newCount = lines.length - hunk.deletions;
    const source = [
      "def test_fixture(self):",
      ...lines.filter(line => !line.startsWith("-")).map(line => line.slice(1)),
      ...tail,
      "",
    ].join("\n");
    const headBlob = gitBlob(blobSource ?? source);
    return {
      files: [{
        ...hunk, sha: headBlob.sha, patch: ["@@ -2," + oldCount + " +2," + newCount + " @@", ...lines].join("\n"),
      }],
      override: {
        [blobEndpoint(headBlob.sha)]: { ...headBlob, ...blobResponse },
      },
    };
  };
  const retryConfig = "playwright.application.config.ts";
  const cases = [
    ["docs only with no comment API call", { files: [docs], failure: "comments" }],
    ["base policy directory read recovers after one timeout", { retryEndpoint: baseDirectory }],
    ["base verifier download recovers after one timeout", { retryEndpoint: origin + "/contents/.github/critical-review.py?ref=" + base }],
    ["base policy directory read fails closed after both attempts", { retryEndpoint: baseDirectory, retryMode: "always", expected: 124 }],
    ["verifier API read recovers after one timeout", { retryEndpoint: origin + "/pulls/104/files?per_page=100" }],
    ["verifier API read fails closed after both attempts", { retryEndpoint: origin + "/pulls/104/files?per_page=100", retryMode: "always", expected: apiError }],
    ["webhook ingress change missing a verdict", { comments: [], expected: missing }],
    ["Zammad internal ticket context change missing a verdict", {
      files: [{ filename: "services/control-api/src/zammad-internal.controller.ts", status: "modified" }],
      comments: [], expected: missing,
    }],
    ["verdict from an unlisted account", { comments: [[verdict(go.body, reviewer + 1)]], expected: missing }],
    ["GO on the exact PR head", {}],
    ["GO on the same PR head after the base advances", { liveBase: reviewed }],
    ["advanced base still requires a verdict under the event policy", { liveBase: reviewed, comments: [], expected: missing }],
    ["a rerun rejects a moved PR head", { liveHead: reviewed, expected: moved }],
    ["a rerun rejects a different target branch", { liveBranch: "other", expected: moved }],
    ["GO followed by a noncritical edit", { comments: [[priorGo]], files: [changed, docs] }],
    ["newest verdict is NO_GO", { comments: [[go], [noGo]], expected: /NO_GO/u }],
    ["new GO supersedes a NO_GO", { comments: [[noGo], [go]] }],
    ["newer non-verdict comment is ignored", { comments: [[go], [verdict("Review notes only")]] }],
    ["newer untrusted verdict is ignored", { comments: [[go], [verdict(noGo.body, reviewer + 1)]] }],
    ["an abbreviated SHA fails over an older GO", { comments: [[go], [verdict("VERDICT: GO abc")]], expected: malformed }],
    ["two verdict lines in one comment", { comments: [[verdict(go.body + "\n" + noGo.body)]], expected: malformed }],
    ["a change after a GO", { comments: [[priorGo]], earlier: [file(otherBlob)], expected: stale }],
    ["a file mode change after a GO", { comments: [[priorGo]], earlier: [file(blob, "100755")], expected: stale }],
    ["a deletion after a GO", { comments: [[priorGo]], current: [], earlier: [file(blob)], expected: stale }],
    ["a deletion already covered by a GO", { comments: [[priorGo]], current: [], earlier: [] }],
    ["a critical path renamed out of scope", {
      files: [{ ...docs, status: "renamed", previous_filename: filename }], comments: [], expected: missing,
    }],
    ["a proposed path list cannot remove its own review", {
      files: [{ filename: policyPath, status: "modified" }], comments: [], expected: missing,
      override: { [origin + "/contents/" + policyPath + "?ref=" + head]: { ...policy, classes: {} } },
    }],
    ["failed files API call", { failure: "files", expected: apiError }],
    ["failed comments API call", { failure: "comments", expected: apiError }],
    ["unavailable reviewed commit", { comments: [[priorGo]], failure: "commit", expected: apiError }],
    ["truncated commit tree", {
      comments: [[priorGo]], expected: /complete tree/u,
      override: { [origin + "/git/trees/" + reviewedTree + "?recursive=1"]: { ...tree(reviewedTree, []), truncated: true } },
    }],
    ["incomplete file snapshot", { failure: "snapshot", expected: /snapshot is incomplete/u }],
    ["queue entry selects its own PR and head", { queue: true }],
    ["docs-only queue entry ignores earlier entries", { queue: true, files: [docs], failure: "comments" }],
    ["unresolvable queue ref", { queue: true, badRef: true, expected: /Merge-group ref/u }],
    ["stale queue entry", { queue: true, staleEntry: true, expected: /merge-group candidate/u }],
    ["re-created queue commit with the same tree and parents", {
      queue: true, staleEntry: true, override: { [candidateEndpoint]: queuedCommit(candidate, headTree) },
    }],
    ["re-created queue commit with different parents", {
      queue: true, staleEntry: true, override: { [candidateEndpoint]: queuedCommit(candidate, headTree, reviewed) },
      expected: /merge-group candidate/u,
    }],
    ["re-created queue commit without its tree", {
      queue: true, staleEntry: true, override: { [candidateEndpoint]: { ...queuedCommit(candidate, headTree), tree: null } },
      expected: /Could not read the tree and parents of merge-queue commit/u,
    }],
    ...[
      ["data", { data: null }],
      ["repository", { data: { repository: null } }],
      ["pullRequest", { data: { repository: { pullRequest: null } } }],
      ...[
        ["mergeQueueEntry", null],
        ["baseCommit", { baseCommit: null, headCommit: { oid: candidate } }],
        ["headCommit", { baseCommit: { oid: base }, headCommit: null }],
      ].map(([field, mergeQueueEntry]) => [
        field, { data: { repository: { pullRequest: { headRefOid: head, mergeQueueEntry } } } },
      ]),
    ].map(([field, response]) => [
      "queue response missing " + field, {
        queue: true, override: { "graphql:number=205": response },
        expected: new RegExp("PR #205 has no " + field + " object in the merge-queue response", "u"),
      },
    ]),
    ["queue accepts a stale REST base when the queue entry matches", { queue: true, liveBase: reviewed }],
    ["incomplete base installation fails closed", { override: { [baseDirectory]: installed.slice(0, 1) }, expected: 1 }],
    ["adding an assertion does not require review", {
      files: [testPatch([], ["assert.equal(result, 1);"])], failure: "comments",
    }],
    ["an add-only test file after a file removing an assertion is not bound to review", {
      files: [
        testPatch(["assert.equal(result, 1);"], [], "tests/a-removes.test.mjs"),
        testPatch([], ["assert.ok(extra);"], "tests/b-adds.test.mjs"),
      ],
      comments: [[priorGo]],
      current: [
        { ...file(blob), path: "tests/a-removes.test.mjs" },
        { ...file(otherBlob), path: "tests/b-adds.test.mjs" },
      ],
      earlier: [
        { ...file(blob), path: "tests/a-removes.test.mjs" },
        { ...file(blob), path: "tests/b-adds.test.mjs" },
      ],
    }],
    ["an add-only test file after a file removing a test declaration is not bound to review", {
      files: [
        testPatch(["test('old case', helper);"], [], "tests/a-removes-decl.test.mjs"),
        testPatch([], ["test('new case', helper);"], "tests/b-adds-decl.test.mjs"),
      ],
      comments: [[priorGo]],
      current: [
        { ...file(blob), path: "tests/a-removes-decl.test.mjs" },
        { ...file(otherBlob), path: "tests/b-adds-decl.test.mjs" },
      ],
      earlier: [
        { ...file(blob), path: "tests/a-removes-decl.test.mjs" },
        { ...file(blob), path: "tests/b-adds-decl.test.mjs" },
      ],
    }],
    ["an unchanged assertion can move to a covered browser fixture", {
      files: [testPatch(["  await expect(locator).toBeVisible();"], []),
        testPatch([], ["await expect(locator).toBeVisible();"], "tests/e2e/example.fixture.ts")],
      failure: "comments",
    }],
    ["a new test partitioned by browser project stays runnable", {
      files: [testPatch([], ['test("new test", async () => {', '  test.skip(testInfo.project.name !== "desktop");', '});'],
        "tests/e2e/example.spec.ts")],
      failure: "comments",
    }],
    ["a new partition does not consume the existing block's unchanged skip", {
      files: [testHunk([
        '+test("new test", async () => {',
        '+  test.skip(testInfo.project.name !== "desktop");',
        '+});',
        ' test("existing test", async () => {',
        '   test.skip(testInfo.project.name !== "desktop");',
        ' });',
      ], "tests/e2e/example.spec.ts")],
      failure: "comments",
    }],
    ["a test declaration can move with its coverage", {
      files: [testPatch(["test('moved case', run);"], []),
        testPatch([], ['test("moved case", run);'], "tests/e2e/example.fixture.ts")],
      failure: "comments",
    }],
    ["retry reductions do not require a verdict", {
      files: [testPatch(["  retries: 2,"], ["  retries: 1,"], retryConfig)], failure: "comments",
    }],
    ["removing a timeout after an existing skip preserves the skip marker", {
      files: [testPatch(["test.skip(!ready, 'Fixture required');test.setTimeout(90_000);"],
        ["test.skip(!ready, 'Fixture required');"])],
      failure: "comments",
    }],
    ["adding context to a Python test leaves its guarded skip unchanged", {
      ...pythonChange(["     if not node:", "         " + skipTest, "+    result = run()"]),
      failure: "comments",
    }],
    ["unchanged Python early return and expression guards need no review", {
      ...pythonChange([
        "     if cached: return", "     " + skipTest + " if not node else None",
        "     node or " + skipTest, "+    result = run()",
      ]),
      failure: "comments",
    }],
    ...[false, true].map(queue => [
      "unchanged Python chained return guards need no review" + (queue ? " in queue" : " on PR"), {
        ...pythonChange([
          "     if node:", "         return", "     elif ready:",
          "+        prepare()", "         return", "     " + skipTest,
        ]),
        queue, failure: "comments",
      },
    ]),
    ["unchanged Playwright markers and a fail method reference need no review", {
      files: [testHunk([
        " test.fixme(!ready);", " test.fail(knownIssue);", " const annotate = test.fail;", "+assert.ok(result);",
      ], "tests/e2e/example.spec.ts")],
      failure: "comments",
    }],
    ...[
      ["Python patch does not match the head blob", pythonChange(["+    result = run()"], [], {
        source: "def test_fixture(self):\n    pass\n    result = other()\n",
      })],
      ["Python blob has an unexpected encoding", pythonChange(["+    result = run()"], [], { encoding: "utf-8" })],
      ["Python head blob does not parse", pythonChange(["+    result = ("])],
      ["removed Python assertion", pythonChange(["-    self.assertEqual(result, 1)"])],
      ["Python skipTest added", pythonChange(["+    " + skipTest])],
      ["Python skipTest reason changed", pythonChange([
        "-    " + skipTest, "+    self.skipTest('Other reason')",
      ])],
      ["Python skipTest inline guard removed", pythonChange([
        "-    if not node: " + skipTest, "+    " + skipTest,
      ])],
      ["Python skipTest block guard removed", pythonChange([
        "-    if not node:", "-        " + skipTest, "+    " + skipTest,
      ])],
      ["Python skipTest block guard changed", pythonChange([
        "-    if not node:", "+    if not ready:", "         " + skipTest,
      ])],
      ...["raise unittest.SkipTest", "raise unittest.SkipTest('Fixture unavailable')"]
        .map(statement => [statement + " added", pythonChange(["+    " + statement])]),
      ["Python raise of an imported SkipTest added", pythonChange([
        "+    from unittest import SkipTest", "+    raise SkipTest",
      ])],
      ["Python raise of unittest.case.SkipTest added", pythonChange(["+    raise unittest.case.SkipTest"])],
      ["Python early return before a skip removed", pythonChange([
        "-    if node: return", "     " + skipTest,
      ])],
      ["Python chained return guard changed before a skip", pythonChange([
        "     if node:", "         return", "-    elif ready:", "+    elif cached:",
        "         return", "     " + skipTest,
      ])],
      ["Python ternary skip guard removed", pythonChange([
        "-    " + skipTest + " if not node else None", "+    " + skipTest,
      ])],
      ["Python short-circuit skip guard removed", pythonChange([
        "-    node or " + skipTest, "+    " + skipTest,
      ])],
      ["Python skip guard outside the patch", pythonChange([
        "-    if not node:", "+    if ready:", "         prepare()", "         check()", "         log()",
      ], ["        " + skipTest])],
      ...["else:", "elif cached:"].map(branch => ["Python skip in " + branch, pythonChange([
        "-    if node:", "+    if ready:", "         prepare()", "     " + branch, "         " + skipTest,
      ])]),
    ].flatMap(([name, input]) => [false, true].map(queue => [
      name + (queue ? " in queue" : " on PR"), { ...input, queue, comments: [], expected: missing },
    ])),
    ...[
      ["removed assertion", testPatch(["assert.equal(result, 1);"], [])],
      ["assertion weakened to toBeTruthy in place", testPatch(["expect(res.status).toBe(403);"], ["expect(res.status).toBeTruthy();"])],
      ["assertion replaced with tautology in place", testPatch(["expect(items).toHaveLength(0);"], ["expect(true).toBe(true);"])],
      ["removed soft assertion", testPatch(["await expect.soft(locator).toBeVisible();"], [])],
      ["removed repeated assertion", testPatch(["assert.ok(result);", "assert.ok(result);"], ["assert.ok(result);"])],
      ["removed test declared without inline assertions", testPatch(["test('old case', helper);"], [])],
      ["removed case alongside a genuinely new test", testPatch(["test('old case', helper);"], ["test('new case', helper);"])],
      ["skip", testPatch(["test('case', run);"], ["test.skip('case', run);"])],
      ["suite skip", testPatch([], ["describe.skip('suite', run);"])],
      ["skip option with a reason", testPatch(["test('case', run);"], ["test('case', {skip: 'flaky'}, run);"])],
      ["skip option with an expression", testPatch([], ["test('case', {skip: !!process.env.CI}, run);"])],
      ["changed skip option condition", testPatch(["test('case', {skip: !enabled}, run);"], ["test('case', {skip: enabled}, run);"])],
      ["changed multiline skip option", testHunk([" const options = { skip:", "-  !enabled,", "+  enabled,", " };"])],
      ["changed multiline skip call", testHunk([" test.skip(", "-  !enabled,", "+  enabled,", "   'reason');"])],
      ["changed inline skip guard", testPatch(["if (!enabled) test.skip();"], ["if (enabled) test.skip();"])],
      ...[
        "test['fixme']('case', run);",
        "test[`fixme`]('case', run);",
        'test["fail"]("case", run);',
        "test.fail.only('case', run);",
        "testInfo.fixme();",
        "testInfo.fail();",
        "testInfo.skip();",
        "testInfo['skip']();",
        "test.info().skip();",
        "test.info().fail();",
        "const pending = test.fixme;",
        "const expectedFailure = test.fail;",
        "(ready ? test : test.fixme)('case', run);",
      ].map(statement => [statement + " added", testPatch([], [statement], "tests/e2e/example.spec.ts")]),
      ...["test.fixme", "test.fail", "test.describe.fixme", "test.describe.fail", "describe.fixme", "describe.fail"]
        .map(method => [method + " added", testPatch([], [method + "('case', run);"], "tests/e2e/example.spec.ts")]),
      ["skip added to an existing browser test", testPatch([], ['  test.skip(testInfo.project.name !== "desktop");'],
        "tests/e2e/example.spec.ts")],
      ["new browser partition does not exempt a skip in another block", testHunk([
        '+test("new test", async () => {',
        '+  test.skip(testInfo.project.name !== "desktop");',
        '+});',
        ' test("existing test", async () => {',
        '+  test.skip(testInfo.project.name !== "desktop");',
        ' });',
      ], "tests/e2e/example.spec.ts")],
      ["only", testPatch([], ["test.describe.only('case', run);"])],
      ["todo", testPatch([], ["test.todo('case');"])],
      ["todo option with a reason", testPatch(["test('case', run);"], ["test('case', {todo: 'pending'}, run);"])],
      ["lowered timeout", testPatch(["test.setTimeout(8_000);"], ["test.setTimeout(4_000);"])],
      ["increased retries", testPatch(["  retries: 0,"], ["  retries: 2,"], retryConfig)],
      ["new retries", testPatch([], ["  retries: 0,"], retryConfig)],
      ["new dynamic retries", testPatch([], ["  retries: process.env.CI ? 2 : 0,"], retryConfig)],
      ["increased retries offset by a decrease elsewhere", testPatch(["  retries: 0,", "  retries: 2,"],
        ["  retries: 2,", "  retries: 0,"], retryConfig)],
      ["test deleted without a replacement", deletion],
      ["test renamed to a support file", renameToSupport],
      ["test with an omitted GitHub patch", withoutPatch],
      ["test with a partial GitHub patch", partialPatch],
      ...[
        "tests/admin-browser.mjs", "tests/mailbox-admin-native.rb", "tests/zammad-membership-integration.rb",
        "tests/native-close-rails-scenario.rb", "tests/ci-postgres-runtime.py", "tests/quarantine-real-schema-check.mjs",
        "tests/hosted-keycloak-identity.mjs", "tests/fixtures/native-session-state-contract.rb", "scripts/test-docker-stack.sh",
      ].map(filename => ["deletion of " + filename, { filename, status: "removed" }]),
    ].flatMap(([name, diff]) => [false, true].map(queue => [
      name + (queue ? " in queue" : " on PR"), { files: [diff], queue, comments: [], expected: missing },
    ])),
    ...[deletion, renameToSupport, withoutPatch].map(change =>
      ["GO clears " + change.status + " with no replacement or patch", { files: [change] }]),
    ["GO clears a partial patch", { files: [partialPatch] }],
    ...[["omitted", withoutPatch], ["partial", partialPatch]].map(([kind, change]) => [
      "a test with a " + kind + " patch binds the candidate path after a GO", {
        files: [change], comments: [[priorGo]],
        current: [{ ...file(blob), path: testFile }], earlier: [{ ...file(otherBlob), path: testFile }],
        expected: stale,
      },
    ]),
  ];
  for (const [name, input] of cases) await t.test(name, () => run(input));

  for (const criticalPath of [
    "compose.yaml",
    "infra/helm/wasalx/Chart.yaml",
    "infra/terraform/main.tf",
    "packages/core/src/security.ts",
    "services/connector-worker/src/main.ts",
    "services/connector-worker/src/routing-sync-processor.ts",
    "services/connector-worker/src/waha-worker-registry.ts",
    "services/control-api/src/app.module.ts",
    "services/control-api/src/invitation-token.service.ts",
    "services/control-api/src/main.ts",
    "services/control-api/src/meta-deletion.service.ts",
    "services/control-api/src/meta-signup.service.ts",
    "services/control-api/src/meta-webhook-apps.ts",
    "services/control-api/src/native-membership.controller.ts",
    "services/control-api/src/health.controller.ts",
    "services/control-api/src/tenant-health.controller.ts",
    "services/control-api/src/waha-workers.controller.ts",
    "app/api/meta-deletion/status/route.ts",
    "app/api/invitations/accept/start/route.ts",
    "app/api/team/invitations/route.ts",
    "app/privacy/meta-deletion/page.tsx",
    "scripts/affected-unit-tests.mjs",
    "scripts/build-corresponding-source.sh",
    "scripts/hosted-ci.mjs",
    "scripts/public-privacy.py",
    "scripts/ci-selection.mjs",
    "scripts/release/installer-nightly.sh",
    "scripts/run-application-e2e.mjs",
  ]) {
    await t.test(criticalPath + " requires a verdict", () => run({
      files: [{ filename: criticalPath, status: "modified" }], comments: [], expected: missing,
    }));
  }

  for (const nonCriticalPath of [
    "app/page.tsx",
    "app/platform/page.tsx",
    "app/api/dashboard/route.ts",
    "packages/core/src/meta-account-policy.ts",
    "packages/core/src/meta-routing.ts",
    "tests/app-first-load-js-budget.json",
    "scripts/ci-browser-evidence.py",
    "DESIGN.md",
  ]) {
    await t.test(nonCriticalPath + " passes without a verdict", () => run({
      files: [{ filename: nonCriticalPath, status: "modified" }], failure: "comments",
    }));
  }
  await t.test("tests/e2e/journey-captures.mjs non-weakening edit passes without a verdict", () => run({
    files: [testPatch([], ["const captureHelper = true;"], "tests/e2e/journey-captures.mjs")],
    failure: "comments",
  }));

  const manifestBlob = lines => gitBlob(lines.join("\n") + "\n");
  const manifestChange = (
    beforeLines,
    afterLines,
    { filename = "package.json", beforeBlobResponse = {}, blobResponse = {}, fileOverride = {} } = {},
  ) => {
    const mergeBase = "3".repeat(40);
    const mergeBaseTree = "4".repeat(40);
    const hunkLines = [...beforeLines.map(line => "-" + line), ...afterLines.map(line => "+" + line)];
    const beforeBlob = manifestBlob(beforeLines);
    const headBlob = manifestBlob(afterLines);
    return {
      files: [{
        filename,
        status: "modified",
        sha: headBlob.sha,
        additions: afterLines.length,
        deletions: beforeLines.length,
        patch: [`@@ -1,${beforeLines.length} +1,${afterLines.length} @@`, ...hunkLines].join("\n"),
        ...fileOverride,
      }],
      current: [{ ...file(headBlob.sha), path: filename }],
      override: {
        [origin + "/compare/" + base + "..." + head + "?per_page=1"]: { merge_base_commit: { sha: mergeBase } },
        [origin + "/git/commits/" + mergeBase]: { sha: mergeBase, tree: { sha: mergeBaseTree } },
        [origin + "/git/trees/" + mergeBaseTree + "?recursive=1"]: tree(mergeBaseTree, [
          { ...file(beforeBlob.sha), path: filename },
        ]),
        [blobEndpoint(beforeBlob.sha)]: { ...beforeBlob, ...beforeBlobResponse },
        [blobEndpoint(headBlob.sha)]: { ...headBlob, ...blobResponse },
      },
    };
  };
  const baseManifest = {
    name: "fixture",
    description: "Café fixture",
    private: true,
    packageManager: "pnpm@11.21.0",
    engines: { node: ">=22.23.4" },
    exports: { ".": { import: "./dist/index.mjs", default: "./dist/index.cjs" } },
    scripts: { lint: "eslint .", test: "node --test" },
    config: { offset: 0 },
    dependencies: { react: "19.3.1" },
    devDependencies: { eslint: "9.39.4" },
    prettier: { endOfLine: "auto", semi: false, tabWidth: 2 },
    stylelint: { extends: "stylelint-config-standard" },
  };
  const serviceManifestPath = "services/control-api/package.json";
  const serviceManifest = {
    name: "@wasalx/control-api",
    private: true,
    scripts: { build: "tsc -p tsconfig.json", start: "node dist/cli.js serve" },
    dependencies: { fastify: "5.12.8" },
  };
  const manifestLines = value => JSON.stringify(value, null, 2).split("\n");
  const baseManifestLines = manifestLines(baseManifest);
  const serviceManifestLines = manifestLines(serviceManifest);
  const crlfConfigLines = baseManifestLines.map(line =>
    line === '  "config": {' ? line + "\r" : line);
  const bumpReact = lines => lines.map(line => line.replace('"react": "19.3.1"', '"react": "19.3.2"'));
  const dependencyBumpLines = bumpReact(baseManifestLines);
  const dependencyBlob = manifestBlob(dependencyBumpLines);
  const crlfRemoval = manifestChange(crlfConfigLines, bumpReact(baseManifestLines));
  const [crlfRemovalFile] = crlfRemoval.files;
  const normalizedRemovalPatch = crlfRemovalFile.patch.replaceAll("\r\n", "\n");

  for (const [name, input] of [
    ["dependencies bump", manifestChange(baseManifestLines, dependencyBumpLines)],
    ["dependencies bump with unchanged CRLF in a config value", manifestChange(crlfConfigLines, bumpReact(crlfConfigLines))],
    ["devDependencies bump", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, devDependencies: { eslint: "9.39.5" },
    }))],
    ["optionalDependencies and peerDependenciesMeta update", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest,
      optionalDependencies: { fsevents: "2.3.3" },
      peerDependencies: { react: "^19.0.0" },
      peerDependenciesMeta: { react: { optional: true } },
    }))],
    ["workspace service dependencies bump", manifestChange(serviceManifestLines, manifestLines({
      ...serviceManifest, dependencies: { fastify: "5.12.9" },
    }), { filename: serviceManifestPath })],
  ]) {
    for (const queue of [false, true]) {
      await t.test(`package.json ${name} passes without a verdict${queue ? " in queue" : " on PR"}`, () => run({
        ...input,
        queue,
        failure: "comments",
      }));
    }
  }

  const scriptEditLines = manifestLines({
    ...baseManifest,
    scripts: { ...baseManifest.scripts, lint: "true" },
  });
  const scriptEdit = manifestChange(baseManifestLines, scriptEditLines);
  const serviceScriptEdit = manifestChange(serviceManifestLines, manifestLines({
    ...serviceManifest,
    scripts: { ...serviceManifest.scripts, build: "true" },
  }), { filename: serviceManifestPath });
  for (const [name, input, expected] of [
    ["mismatched head blob content", manifestChange(baseManifestLines, scriptEditLines, {
      blobResponse: { content: dependencyBlob.content },
    }), /Git blob contents did not match/u],
    ["mismatched merge-base blob content", manifestChange(scriptEditLines, dependencyBumpLines, {
      beforeBlobResponse: { content: manifestBlob(baseManifestLines).content },
    }), /Git blob contents did not match/u],
    ["changed-file blob disagrees with the head tree", {
      ...scriptEdit,
      files: [{ ...scriptEdit.files[0], sha: dependencyBlob.sha }],
      override: { ...scriptEdit.override, [blobEndpoint(dependencyBlob.sha)]: dependencyBlob },
    }, /PR file blob does not match the head tree/u],
  ]) {
    for (const queue of [false, true]) {
      await t.test(`package.json ${name} blocks admission${queue ? " in queue" : " on PR"}`, () => run({
        ...input, queue, comments: [], expected,
      }));
    }
  }
  for (const [name, input] of [
    ["scripts change", scriptEdit],
    ["workspace service scripts.build change", serviceScriptEdit],
    ["workspace package exports key reorder", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest,
      exports: { ".": { default: "./dist/index.cjs", import: "./dist/index.mjs" } },
    }), { filename: "packages/core/package.json" })],
    ["private true to 1", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, private: 1,
    }))],
    ["private true to 1.0", manifestChange(
      baseManifestLines,
      baseManifestLines.map(line => line.replace('"private": true,', '"private": 1.0,')),
    )],
    ["nested false to 0", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, prettier: { ...baseManifest.prettier, semi: 0 },
    }))],
    ["nested int 2 to float 2.0", manifestChange(
      baseManifestLines,
      baseManifestLines.map(line => line.replace('"tabWidth": 2', '"tabWidth": 2.0')),
    )],
    ["nested zero to negative zero", manifestChange(
      baseManifestLines,
      baseManifestLines.map(line => line.replace('"offset": 0', '"offset": -0')),
    )],
    ["escaped config key", manifestChange(
      baseManifestLines,
      baseManifestLines.map(line => line.replace('"config":', String.raw`"co\u006efig":`)),
    )],
    ["LF to CRLF inside a config value", manifestChange(baseManifestLines, crlfConfigLines)],
    ["CRLF to LF inside a config value with a dependency bump", crlfRemoval],
    ["CRLF removal hidden by a normalized patch with a dependency bump", {
      ...crlfRemoval,
      files: [{ ...crlfRemovalFile, patch: normalizedRemovalPatch }],
    }],
    ["bare CR inside a config value", manifestChange(
      baseManifestLines,
      baseManifestLines.map(line => line.replace('"offset": 0', '"offset":\r0')),
    )],
    ["tab indentation inside a config value", manifestChange(
      baseManifestLines,
      baseManifestLines.map(line => line.replace('    "offset":', '\t"offset":')),
    )],
    ["reordered exports keys", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest,
      exports: { ".": { default: "./dist/index.cjs", import: "./dist/index.mjs" } },
    }))],
    ["non-boolean peerDependenciesMeta optional flag", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest,
      peerDependenciesMeta: { react: { optional: 1 } },
    }))],
    ["dependencies plus scripts change", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest,
      dependencies: { react: "19.3.2" },
      scripts: { ...baseManifest.scripts, test: "true" },
    }))],
    ["prettier config change", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, prettier: { ...baseManifest.prettier, endOfLine: "lf" },
    }))],
    ["stylelint config change", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, stylelint: { rules: {} },
    }))],
    ["packageManager change", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, packageManager: "pnpm@11.22.0",
    }))],
    ["engines change", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, engines: { node: ">=24.0.0" },
    }))],
    ["new top-level config field", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, overrides: { react: "19.3.2" },
    }))],
    ["invalid dependency spec type", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, dependencies: { react: 123 },
    }))],
    ["duplicate JSON key", manifestChange(baseManifestLines, [
      "{",
      '  "name": "fixture",',
      '  "scripts": { "lint": "eslint .", "test": "node --test" },',
      '  "scripts": { "lint": "true" },',
      '  "dependencies": { "react": "19.3.2" }',
      "}",
    ])],
    ["malformed JSON", manifestChange(baseManifestLines, ["{ invalid"])],
    ["unexpected blob encoding", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, dependencies: { react: "19.3.2" },
    }), { blobResponse: { encoding: "utf-8" } })],
    ["omitted patch", { files: [{ filename: "package.json", status: "modified", additions: 1, deletions: 1 }] }],
    ["partial patch", manifestChange(baseManifestLines, manifestLines({
      ...baseManifest, dependencies: { react: "19.3.2" },
    }), { fileOverride: { additions: baseManifestLines.length + 1 } })],
    ["deleted package.json", { files: [{ filename: "package.json", status: "removed" }] }],
    ["renamed package.json", { files: [{ filename: "manifest.json", previous_filename: "package.json", status: "renamed" }] }],
    ["deleted workspace package.json", { files: [{ filename: serviceManifestPath, status: "removed" }] }],
  ]) {
    for (const queue of [false, true]) {
      await t.test(`package.json ${name} requires a verdict${queue ? " in queue" : " on PR"}`, () => run({
        ...input, queue, comments: [], expected: missing,
      }));
    }
  }
  await t.test("package.json script edit passes with GO and rejects later edits", async () => {
    await run(scriptEdit);
    await run({
      ...scriptEdit,
      comments: [[priorGo]],
      earlier: [{ ...file(manifestBlob(baseManifestLines).sha), path: "package.json" }],
      expected: stale,
    });
    await run(serviceScriptEdit);
    await run({
      ...serviceScriptEdit,
      comments: [[priorGo]],
      earlier: [{ ...file(manifestBlob(serviceManifestLines).sha), path: serviceManifestPath }],
      expected: stale,
    });
  });

  await t.test("a lockfile-only update passes without a verdict", () => run({
    files: [{ filename: "pnpm-lock.yaml", status: "modified" }], failure: "comments",
  }));
  await t.test("tsconfig.package.json is not treated as a package.json manifest", () => run({
    files: [{ filename: "packages/core/tsconfig.package.json", status: "modified" }], failure: "comments",
  }));

  await t.test("the first installation requires both files and manual workflow review", async () => {
    const override = { [baseDirectory]: [], [candidateDirectory]: installed };
    const output = await run({ override });
    assert.match(output, /^Python 3\./mu);
    assert.match(output, /requires manual workflow review/u);
    await run({ override: { ...override, [candidateDirectory]: installed.slice(0, 1) }, expected: 1 });
  });
});

test("the delivery tiers table accounts for every job in its workflows", async () => {
  const delivery = await read("DELIVERY.md");
  const tiers = delivery.split("\n### CI/CD tiers\n")[1]?.split("\n### ")[0];
  assert(tiers, "Missing CI/CD tiers section");
  const workflowPaths = new Map();
  const documentedJobs = new Map();
  const rows = tiers.split("\n").filter(line => line.startsWith("| ")).slice(2);
  for (const row of rows) {
    const entry = row.match(/^\| (.+?) \| `([\w-]+)` \| [1-3](?:, [1-3])* \| .+ \|$/u);
    assert(entry, `Invalid CI/CD tiers row: ${row}`);
    const [, workflow, job] = entry;
    const link = workflow.match(/^\[(.+?)\]\((\.github\/workflows\/[\w-]+\.yml)\)$/u);
    if (link) {
      const [, label, path] = link;
      assert(!workflowPaths.has(label) && !documentedJobs.has(path), `Duplicate workflow: ${workflow}`);
      workflowPaths.set(label, path);
      documentedJobs.set(path, []);
    }
    const path = link?.[2] ?? workflowPaths.get(workflow);
    assert(path, `Missing workflow link for ${workflow}`);
    documentedJobs.get(path).push(job);
  }
  assert(documentedJobs.has(".github/workflows/ci.yml"), "Missing main CI workflow rows");
  for (const [path, documented] of documentedJobs) {
    const { jobs } = parse(await read(path));
    assert.deepEqual(documented.sort(), Object.keys(jobs).sort(), path);
  }
});

test("the CI workflow reserves the full suite for schedules, full dispatches and the merge-group fallback", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  assert.deepEqual(Object.keys(jobs).sort(),
    [...gateJobs, "test-coverage", "ci-gate"].sort());
  assert.deepEqual([...jobs["ci-gate"].needs].sort(), [...gateJobs].sort());
  for (const id of fullSuiteJobs) {
    const dependency = {
      images: "needs.changes.result == 'success'",
      "integration-coverage": "needs.integration.result != 'skipped'",
      "portal-integration": "needs.portal-browser-build.result == 'success'",
      "application-e2e": "needs.portal-browser-build.result == 'success'",
      "platform-operator-e2e": "needs.portal-browser-build.result == 'success'",
    }[id];
    const condition = dependency ? fullSuiteCondition.replace(" }}", " && " + dependency + " }}") : fullSuiteCondition;
    assert.equal(jobs[id].if, condition, id);
    assert.equal(jobs[id]["continue-on-error"], undefined, id);
  }
  for (const id of qualificationJobs) {
    assert.equal(jobs[id].if, "${{ " + tier3Events + " }}", id);
    assert.equal(jobs[id]["continue-on-error"], undefined, id);
  }
  assert.equal(jobs.changes.if, ciDiffEvents + " || " + tier3Events);
  assert.equal(jobs["workflow-lint"].if, "github.event_name != 'push' && !(github.event_name == 'workflow_dispatch' && inputs.maintenance_only)");
  assert.equal(jobs.privacy.if, ciDiffEvents);
  assert.equal(jobs["dependency-review"].if, "${{ !cancelled() && github.event_name == 'pull_request' }}");
  assert.equal(jobs["ci-gate"].steps[0].env.REQUIRED_JOBS, "${{ toJSON(needs) }}");
});

test("Tier 1 and the merge-group fallback fail closed on every required result", async t => {
  const { jobs, on } = parse(await read(".github/workflows/ci.yml"));
  assert.deepEqual(on.schedule, [{ cron: "43 */6 * * *" }, { cron: "43 23 * * *" }]);
  const delivery = await read("DELIVERY.md");
  for (const { cron } of on.schedule) assert(delivery.includes("`" + cron + "`"), cron);
  const bothSchedules = "both [main CI schedules](#cicd-tiers)";
  for (const job of ["[Docker stack smoke preflight]", "[`dev-install-dryrun`]"]) {
    const description = delivery.split("\n").find(line => line.startsWith("- ") && line.includes(job));
    assert(description?.includes(bothSchedules), `${job} must document both main CI schedules`);
  }
  const { "ci-gate": gate, checks } = jobs;
  const [{ run }] = gate.steps;
  const lint = checks.steps.find(step => step.name === "Lint");
  const privacyTests = checks.steps.find(step => runsFile(step.run ?? "", "tests/test_public_privacy.py"));
  assert.equal(privacyTests?.if, "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && matrix.mode == 'lint'");
  assert.equal(privacyTests["continue-on-error"], undefined);
  assert.equal(checks.strategy["max-parallel"], "${{ github.event_name == 'pull_request' && 4 || github.event_name == 'schedule' && 2 || 5 }}");
  assert.deepEqual(checks.strategy.matrix.include.map(row => row.name),
    ["Lint", "Unit 1/2", "Typecheck", "Unit 2/2", "Collection"]);
  assert.equal(checks["continue-on-error"], undefined);
  assert.equal(lint.if, "matrix.mode == 'lint'");
  assert.equal(lint["continue-on-error"], undefined);
  const injectedLint = runWorkflowScript(`
pnpm() {
  [[ "$1 $2" == "run lint" ]] || return 99
  return 17
}
${lint.run}`, {});
  assert.ifError(injectedLint.error);
  assert.equal(injectedLint.status, 17, injectedLint.stderr);

  const directory = await mkdtemp(join(tmpdir(), "ci-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md").replaceAll("\\", "/");
  const expectations = required => Object.fromEntries(gateJobs.map(id => [id, {
    result: required.includes(id) ? "success" : "skipped",
  }]));
  const selection = {
    full: "false", checks: "true", "portal-http": "true", infra: "true", "dev-install": "true",
    reason: "verified diff and dependency graph",
  };
  const prRequired = [...requiredPrJobs, ...selectedPrJobs, ...prOnlySelectedJobs];
  const pr = expectations(prRequired);
  pr.changes.outputs = selection;
  const runResults = (event, needs, prelude = "curl() { return 1; }\n", env = {}) =>
    runWorkflowScript(prelude + run, {
      EVENT: event, TIER3: "false", REQUIRED_JOBS: JSON.stringify(needs), GITHUB_STEP_SUMMARY: summary, ...env,
    });
  const verify = (event, needs, status, diagnostic) => {
    const outcome = runResults(event, needs);
    assert.ifError(outcome.error);
    assert.equal(outcome.status, status, outcome.stderr);
    if (diagnostic) assert(outcome.stderr.includes(diagnostic), outcome.stderr);
  };

  verify("pull_request", pr, 0);
  verify("pull_request", { ...pr, changes: { ...pr.changes, outputs: { ...selection, full: "true" } } }, 0);
  const optional = expectations(requiredPrJobs);
  optional.changes.outputs = { ...selection, checks: "false", "portal-http": "false", infra: "false", "dev-install": "false" };
  verify("pull_request", optional, 0);
  assert.match(await readFile(summary, "utf8"), /Tier 1 checks passed \(PR selection: verified diff and dependency graph\)/u);
  for (const [id, key] of [["checks", "checks"], ["portal-http", "portal-http"], ["infra-validate", "infra"], ["dev-install-dryrun", "dev-install"]]) {
    verify("pull_request", {
      ...optional,
      changes: { ...optional.changes, outputs: { ...optional.changes.outputs, [key]: "true" } },
      [id]: { result: "success" },
    }, 0);
    for (const result of ["success", "failure", "cancelled"]) {
      verify("pull_request", { ...optional, [id]: { result } }, 5, `${id}: expected skipped, got ${result}`);
    }
  }
  for (const outputs of [
    {}, { ...selection, reason: "" }, { ...selection, checks: "" }, { ...selection, "portal-http": "" },
    { ...selection, "portal-http": "unknown" }, { ...selection, infra: "unknown" },
    { ...selection, "dev-install": "" }, { ...selection, "dev-install": "unknown" },
    { ...selection, full: "" }, { ...optional.changes.outputs, full: "true" },
    { ...selection, full: "true", "portal-http": "false" },
    { ...selection, full: "true", "dev-install": "false" },
  ]) {
    verify("pull_request", { ...optional, changes: { ...optional.changes, outputs } }, 5, "selection");
  }

  const queueRequired = [...requiredPrJobs.filter(id => id !== "dependency-review"), ...selectedPrJobs, ...fullSuiteJobs];
  const queue = expectations(queueRequired);
  verify("merge_group", queue, 0);
  for (const [event, expected, required] of [["pull_request", pr, prRequired], ["merge_group", queue, queueRequired]]) {
    for (const id of required) {
      for (const result of ["skipped", "failure", "cancelled"]) {
        const needs = { ...expected, [id]: { ...expected[id], result } };
        if (id === "dependency-review" && result === "cancelled") {
          verify(event, needs, 1);
        } else {
          verify(event, needs, 5, `${id}: expected success, got ${result}`);
        }
      }
      const remaining = { ...expected };
      delete remaining[id];
      verify(event, remaining, 5, id === "changes" && event === "pull_request"
        ? "selection" : `${id}: expected success, got missing`);
    }
    for (const id of gateJobs.filter(id => !required.includes(id))) {
      for (const result of ["success", "failure", "cancelled"]) {
        verify(event, { ...expected, [id]: { result } }, 5, `${id}: expected skipped, got ${result}`);
      }
      const remaining = { ...expected };
      delete remaining[id];
      verify(event, remaining, 5, `${id}: expected skipped, got missing`);
    }
  }

  await t.test("ci-gate identifies a dependency review cancelled at its time limit", () => {
    const metadata = `
curl() {
  case "$*" in
    *'https://example.invalid/repos/Example/platform/actions/runs/123/attempts/2/jobs?per_page=100')
      echo '{"jobs":[{"id":456,"name":"dependency-review","conclusion":"cancelled"}]}' ;;
    *'https://example.invalid/repos/Example/platform/check-runs/456/annotations')
      echo "$REVIEW_ANNOTATIONS" ;;
    *) return 1 ;;
  esac
}
`;
    const annotation = { annotation_level: "failure", message: "The job has exceeded the maximum execution time of 1m0s" };
    for (const [annotations, message] of [
      [[annotation], "::error::Dependency review was cancelled at its time limit."],
      [[{ ...annotation, message: "The operation was canceled." }], "::error::Dependency review was cancelled."],
    ]) {
      const execution = runResults("pull_request", { ...pr, "dependency-review": { result: "cancelled" } }, metadata, {
        GITHUB_API_URL: "https://example.invalid", GITHUB_REPOSITORY: "Example/platform",
        GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", REVIEW_ANNOTATIONS: JSON.stringify(annotations),
      });
      assert.ifError(execution.error);
      assert.equal(execution.status, 1, execution.stderr);
      assert.equal(execution.stdout.trim(), message);
    }
  });
});

test("full dispatch selects the same Tier 3 suite without a diff", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  for (const id of ["changes", "checks", "images", "installer-portal", "dev-install-dryrun", "infra-validate", "clamav-runtime", "codeql"]) {
    assert(jobs[id].if.includes(fullDispatch), id);
  }
  assert.deepEqual(planSelection("workflow_dispatch", ""), {
    full: true, checks: true, lanes: {}, reason: "full suite for workflow_dispatch",
  });
  assert.equal(jobs.images.strategy.matrix, "${{ fromJSON(needs.changes.outputs.matrix) }}");
  const [, imageQualification] = (await read("docs/runbooks/images-by-digest.md")).split("\n\n", 2);
  assert.match(imageQualification, /manual Tier 3 runs \(`workflow_dispatch` with `maintenance_only: false`\)/u);
  assert.equal(jobs["installer-portal"].if, fullSuiteCondition);
  for (const id of ["clamav-runtime", "codeql"]) {
    const path = ".github/workflows/" + id + ".yml";
    assert.equal(jobs[id].uses, "./" + path, id);
    const called = parse(await read(path));
    assert(Object.hasOwn(called.on, "workflow_call"), id);
    const [checkout] = Object.values(called.jobs)[0].steps;
    assert.match(checkout.uses, /^actions\/checkout@/u, id);
    assert.deepEqual(checkout.with, { "persist-credentials": false }, id);
  }
});

test("scheduled and manual Tier 3 gate every result of the full suite", async t => {
  const { on, jobs } = parse(await read(".github/workflows/ci.yml"));
  const gate = jobs["ci-gate"];
  const [step] = gate.steps;
  assert.equal(on.schedule.length, 2);
  assert.equal(jobs.changes.if, ciDiffEvents + " || " + tier3Events);
  assert.equal(gate.if, "always() && !(github.event_name == 'workflow_dispatch' && inputs.maintenance_only)");
  assert.deepEqual(planSelection("schedule", ""), {
    full: true, checks: true, lanes: {}, reason: "full suite for schedule",
  });
  for (const id of ["checks", "integration", "dev-install-dryrun", "infra-validate", "images", "installer-portal"]) {
    assert.match(jobs[id].if, /github\.event_name == 'schedule'/u, id);
  }
  for (const id of ["workflow-lint", "storybook", "portal-browser-build", "keycloak-identity", "zammad-compatibility"]) {
    assert.doesNotMatch(jobs[id].if, /github\.event_name != 'schedule'/u, id);
  }
  for (const name of ["Require additive service migrations", "Require contiguous service migration numbers",
    "Verify active installer object-storage mirrors"]) {
    assert.equal(jobs.changes.steps.find(step => step.name === name).if, ciDiffEvents);
  }
  assert.equal(jobs.changes.steps.find(step => step.id === "selector-base").if, ciDiffEvents);
  assert.equal(step.env.TIER3, "${{ " + tier3Events + " }}");
  assert.equal(jobs["clamav-runtime"].if, step.env.TIER3);
  assert.equal(jobs.codeql.if, step.env.TIER3);
  assert.deepEqual(jobs.codeql.permissions, { contents: "read", "security-events": "write" });

  const required = [
    "changes", "workflow-lint", "storybook", "checks", "images", "installer-portal", "integration",
    "portal-browser-build", "portal-integration", "application-e2e", "platform-operator-e2e",
    "keycloak-identity", "integration-coverage", "infra-validate", "dev-install-dryrun",
    "zammad-compatibility", ...qualificationJobs,
  ];
  const inapplicable = [
    "privacy", "dependency-review", "portal-http", "publish",
  ];
  assert.deepEqual([...gate.needs].sort(), [...required, ...inapplicable].sort());
  const results = Object.fromEntries(gate.needs.map(id => [id, {
    result: required.includes(id) ? "success" : "skipped",
  }]));
  const directory = await mkdtemp(join(tmpdir(), "tier3-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md");
  const run = (event, needs, tier3 = "true") => runWorkflowScript(step.run, {
    EVENT: event, TIER3: tier3, REQUIRED_JOBS: JSON.stringify(needs), GITHUB_STEP_SUMMARY: summary,
  });
  const check = (event, needs, status, diagnostic) => {
    const outcome = run(event, needs);
    assert.ifError(outcome.error);
    assert.equal(outcome.status, status, outcome.stderr);
    if (diagnostic) assert(outcome.stderr.includes(diagnostic), outcome.stderr);
  };
  check("schedule", results, 0);
  check("workflow_dispatch", results, 0);
  assert.equal(await readFile(summary, "utf8"), "Scheduled Tier 3 checks passed.\nManual Tier 3 checks passed.\n");
  for (const event of ["schedule", "workflow_dispatch"]) {
    for (const id of required) {
      for (const result of ["skipped", "cancelled", "failure"]) {
        check(event, { ...results, [id]: { result } }, 5, id + ": expected success, got " + result);
      }
      const missing = { ...results };
      delete missing[id];
      check(event, missing, 5, id + ": expected success, got missing");
    }
    for (const id of inapplicable) {
      check(event, { ...results, [id]: { result: "success" } }, 5, id + ": expected skipped, got success");
    }
    assert.notEqual(run(event, results, "false").status, 0);
  }
});

test("code-scanning admission runs only after Tier 3 CodeQL and before RC promotion", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const job = jobs["code-scanning-gate"];
  assert(job, "Missing Tier 3 code-scanning-gate");
  assert.equal(job.if, jobs.codeql.if);
  assert.deepEqual(job.needs, ["codeql"]);
  assert.equal(job["runs-on"], "ubuntu-slim");
  assert.deepEqual(job.permissions, { contents: "read", "security-events": "read" });
  const [checkout, scan] = job.steps;
  assert.deepEqual(checkout.with, { "persist-credentials": false });
  assert.equal(scan.env.GH_TOKEN, "${{ github.token }}");
  assert.deepEqual(scan.run.trim().split("\n"), [
    "source scripts/release/image-manifest.sh",
    "require_clean_code_scanning",
    "require_addon_tier3_lkgr",
  ]);

  const { jobs: release } = parse(await read(".github/workflows/release.yml"));
  assert.equal(release.stg.permissions["security-events"], "read");
  assert.equal(release.prod.permissions["security-events"], undefined);
  const promote = await read("scripts/release/promote-tag.sh");
  assert.match(promote, /if \[\[ "\$GITHUB_REF_NAME" == v\*-rc\.\* \]\]; then\n {2}require_tier3_lkgr "\$commit"\nfi/u);
  assert(promote.indexOf("require_tier3_lkgr") < promote.indexOf("download_main_image_manifest"));
});

test("browser jobs share the pinned Chromium archive installer and only main seeds the caches", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const path = "${{ github.workspace }}/.wrangler/ci-chromium";
  const action = "./.github/actions/ci-chromium";
  const onMiss = "steps.chromium-cache.outputs.cache-hit != 'true'";
  for (const id of ["storybook", "portal-integration", "application-e2e", "platform-operator-e2e", "keycloak-identity"]) {
    const job = jobs[id];
    const install = job.steps.find(step => step.uses === action);
    assert.equal(install.if, undefined, id);
    assert.deepEqual(install.with, { "browsers-path": path }, id);
    assert.equal(job.env.PLAYWRIGHT_BROWSERS_PATH, path, id);
  }
  const { jobs: seeds } = parse(await read(".github/workflows/cache-seed.yml"));
  assert.deepEqual(seeds["seed-caches"].steps.find(step => step.uses === action).with, { seed: "true" });

  const { jobs: zammadJobs } = parse(await read(".github/workflows/zammad-compatibility.yml"));
  assert(!zammadJobs.compatibility.steps.some(step => step.uses === action));
  assert(!seeds["seed-zammad-cache"].steps.some(step => step.uses === action));
  const zammadSeedInputs = seeds["seed-selection"].steps.find(step => step.id === "select").env.SEED_ZAMMAD_CACHE_INPUTS;
  assert(!zammadSeedInputs.includes(action.slice(2) + "/"));
  const { inputs, runs: { steps: [pin, restore, install, save] } } = parse(await read(action + "/action.yml"));
  assert.equal(inputs.variant.default, "browser");
  assert.equal(inputs.seed.default, "false");
  assert.equal(pin.env.PLAYWRIGHT_VERSION, JSON.parse(await read("package.json")).devDependencies["@playwright/test"]);
  assert.match(restore.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/u);
  assert.equal(restore.env.SEGMENT_DOWNLOAD_TIMEOUT_MINS, "1");
  assert.deepEqual(restore.with, {
    path: "${{ runner.temp }}/ci-chromium-archives/${{ inputs.variant }}",
    key: "playwright-archives-${{ runner.os }}-${{ runner.arch }}-${{ steps.pins.outputs.version }}-${{ steps.pins.outputs.chromium-sha256 }}-${{ steps.pins.outputs.ffmpeg-sha256 }}",
  });
  assert.equal(install.if, undefined);
  assert.equal(install["continue-on-error"], undefined);
  assert.equal(install.env.ARCHIVES, restore.with.path);
  assert.match(save.uses, /^actions\/cache\/save@[a-f0-9]{40}$/u);
  assert(save.if.includes(onMiss));
  assert.match(save.if, /inputs\.seed == 'true'.*github\.event_name == 'schedule'.*github\.ref == 'refs\/heads\/main'.*github\.repository == 'WasalX\/wasalx-platform'/u);
  assert.deepEqual(save.with, {
    path: restore.with.path, key: "${{ steps.chromium-cache.outputs.cache-primary-key }}",
  });

  for (const job of [...Object.values(jobs), zammadJobs.compatibility]) {
    for (const step of job.steps ?? []) {
      assert(!/pnpm exec playwright install (?:--only-shell|--no-shell) chromium/u.test(step.run ?? ""));
      assert(!step.with?.path?.includes(".wrangler/ci-chromium"));
    }
  }
});

test("Chromium refuses wrong checksums before extracting cached or downloaded archives", async t => {
  const { runs: { steps: [,, install] } } = parse(await read(".github/actions/ci-chromium/action.yml"));
  const root = await mkdtemp(join(tmpdir(), "ci-chromium-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = fileURLToPath(new URL("../scripts/release/fetch-verified-asset.sh", import.meta.url));
  const contents = "trusted archive";
  const sha256 = createHash("sha256").update(contents).digest("hex");
  const mocks = [
    'bash() { shift; command bash "$FETCH_HELPER" "$@"; }',
    'curl() {',
    '  [[ "$CACHE_HIT" == false ]] || exit 99',
    '  while [[ "$1" != --output ]]; do shift; done',
    '  printf "%s" "$ARCHIVE_CONTENTS" > "$2"',
    '}',
    'export -f curl',
    'unzip() {',
    '  local entry=ffmpeg-linux',
    '  if [[ "$2" == */chromium.zip ]]; then entry=chrome-linux64/chrome; fi',
    '  mkdir -p "$(dirname "$4/$entry")"',
    '  printf "#!/bin/sh\\n" > "$4/$entry"',
    '  chmod +x "$4/$entry"',
    '}',
    "",
  ].join("\n");
  for (const cacheHit of [true, false]) {
    for (const valid of [true, false]) {
      const label = (cacheHit ? "cache" : "download") + (valid ? "-valid" : "-corrupt");
      const directory = join(root, label);
      const archives = join(directory, "archives");
      const browsers = join(directory, "browsers");
      const githubEnv = join(directory, "github-env");
      const fixture = valid ? contents : "corrupt archive";
      await mkdir(archives, { recursive: true });
      if (cacheHit) {
        await writeFile(join(archives, "chromium.zip"), fixture);
        await writeFile(join(archives, "ffmpeg.zip"), contents);
      }
      const result = runWorkflowScript(mocks + install.run, {
        ARCHIVES: archives.replaceAll("\\", "/"),
        BROWSERS_PATH: browsers.replaceAll("\\", "/"),
        GITHUB_ENV: githubEnv.replaceAll("\\", "/"),
        FETCH_HELPER: helper.replaceAll("\\", "/"),
        CHROMIUM_URL: "https://fixture.example.invalid/chromium.zip",
        CHROMIUM_DIRECTORY: "chromium-1",
        CHROMIUM_EXECUTABLE: "chrome-linux64/chrome",
        CHROMIUM_SHA256: sha256,
        FFMPEG_URL: "https://fixture.example.invalid/ffmpeg.zip",
        FFMPEG_DIRECTORY: "ffmpeg-1",
        FFMPEG_SHA256: sha256,
        CACHE_HIT: String(cacheHit),
        ARCHIVE_CONTENTS: fixture,
        BIN_MIRROR_BASE: "",
      }, directory);
      assert.ifError(result.error);
      assert.equal(result.status, valid ? 0 : 2, label + ": " + result.stderr);
      if (valid) {
        assert.match(await readFile(githubEnv, "utf8"), /^PLAYWRIGHT_BROWSERS_PATH=/u);
      } else {
        assert.match(result.stderr, /failed pinned checksum verification: chromium\.zip/u);
        await assert.rejects(stat(browsers), { code: "ENOENT" });
      }
    }
  }
});

test("every main push runs the Tier 2 build, HTTP integration, and typecheck", async () => {
  const { on, permissions, jobs } = parse(await read(".github/workflows/main-fast.yml"));
  assert.deepEqual(on, { push: { branches: ["main"] } });
  assert.deepEqual(permissions, { contents: "read" });
  const build = jobs["build-integration"];
  const typecheck = jobs.typecheck;
  for (const job of [build, typecheck]) {
    assert.equal(job.needs, undefined);
    assert.equal(job.if, undefined);
    assert.equal(job["continue-on-error"], undefined);
    assert(job.steps.some(step => step.uses === "./.github/actions/ci-pnpm"));
    for (const step of job.steps) {
      assert.equal(step.if, undefined);
      assert.equal(step["continue-on-error"], undefined);
    }
  }
  assert.deepEqual(build.steps.filter(step => step.run).map(step => step.run), [
    "bash .github/build-portal-twice.sh",
    "node --test --test-concurrency=1 tests/portal-security-headers.test.mjs tests/rendered-html.test.mjs",
  ]);
  assert.deepEqual(typecheck.steps.filter(step => step.run).map(step => step.run), [
    "pnpm run zammad:package", "pnpm exec tsc --noEmit",
  ]);
  const pnpm = typecheck.steps.find(step => step.uses === "./.github/actions/ci-pnpm" && !step.with);
  const serviceBuild = typecheck.steps.find(step => step.uses === "./.github/actions/ci-pnpm" && step.with?.task === "build");
  const saveBuild = typecheck.steps.find(step => step.uses === "./.github/actions/ci-pnpm" && step.with?.task === "save-build");
  const dependencyKey = "${{ steps.pnpm.outputs.dependency-key }}";
  assert.equal(pnpm?.id, "pnpm");
  assert.deepEqual(serviceBuild?.with, {
    task: "build", "dependency-key": dependencyKey, "force-build": "true",
  });
  assert.deepEqual(saveBuild?.with, { task: "save-build", "dependency-key": dependencyKey });
  const zammadStep = typecheck.steps.findIndex(step => step.run === "pnpm run zammad:package");
  const tscStep = typecheck.steps.findIndex(step => step.run === "pnpm exec tsc --noEmit");
  assert(typecheck.steps.indexOf(pnpm) < zammadStep);
  assert(zammadStep < typecheck.steps.indexOf(serviceBuild));
  assert(typecheck.steps.indexOf(serviceBuild) < tscStep);
  assert(tscStep < typecheck.steps.indexOf(saveBuild));
  const privacy = parse(await read(".github/workflows/privacy.yml"));
  assert.deepEqual(privacy.on.push, { "branches-ignore": ["gh-readonly-queue/**"] });
});

test("main pushes gate publication and report UI coverage while maintenance seeds caches and reports unit coverage", async () => {
  const { on, jobs } = parse(await read(".github/workflows/ci.yml"));
  const { jobs: seedJobDefinitions } = parse(await read(".github/workflows/cache-seed.yml"));
  const actions = await readLocalActions();
  const seedEntries = Object.fromEntries(Object.entries(seedJobDefinitions).map(([id, job]) =>
    [id, expandedSteps(job.steps, actions)]));
  const ciEntries = Object.fromEntries(Object.entries(jobs).map(([id, job]) => [id, expandedSteps(job.steps, actions)]));
  const mainPush = "github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'WasalX/wasalx-platform'";
  const pushJobs = Object.keys(jobs).filter(id => jobs[id].if?.includes(mainPush));
  assert.deepEqual(pushJobs, ["publish"]);
  assert(on.schedule.length > 0);
  assert.deepEqual(on.workflow_dispatch.inputs.maintenance_only, {
    description: "Publish unit coverage without the full suite", type: "boolean", default: false,
  });
  const mainMaintenance = mainPush.replace("github.event_name == 'push'",
    "(github.event.schedule == '43 */6 * * *' || (github.event_name == 'workflow_dispatch' && inputs.maintenance_only))");
  const mainPushOrMaintenance = mainMaintenance.replace("(github.event.schedule",
    "(github.event_name == 'push' || github.event.schedule");
  // Seed jobs run in cache-seed.yml when seed selection finds a changed key input on a main push, and on every
  // maintenance run there. ci.yml writes no cache, so a failed seed never changes its run conclusion.
  const seedJobs = ["seed-caches", "seed-zammad-cache"];
  assert.equal(seedJobDefinitions["seed-selection"].if, "github.ref == 'refs/heads/main' && github.repository == 'WasalX/wasalx-platform'");
  assert.deepEqual(Object.keys(seedJobDefinitions).filter(id =>
    [seedJobDefinitions[id].needs ?? []].flat().includes("seed-selection")), seedJobs);
  const cacheWriters = definitions => Object.keys(definitions).filter(id => definitions[id].steps?.some(step =>
    /^actions\/cache(?:\/save)?@/u.test(step.uses ?? "") ||
    step.with?.seed === "true" || step.with?.["seed-dependencies"] === "true" || step.with?.task === "save-build"));
  assert.deepEqual(cacheWriters(jobs), []);
  assert.deepEqual(cacheWriters(seedJobDefinitions).sort(), seedJobs);
  const coverage = jobs["test-coverage"];
  assert.equal(coverage.if, mainPushOrMaintenance);
  const maintenanceDispatch = "(github.event_name == 'workflow_dispatch' && inputs.maintenance_only)";
  assert.deepEqual(Object.keys(jobs).filter(id => jobs[id].if.includes(maintenanceDispatch)
    && !jobs[id].if.includes("!" + maintenanceDispatch)), ["test-coverage"]);
  assert.equal(jobs["ci-gate"].if, "always() && !" + maintenanceDispatch);
  const coverageSteps = coverage.steps.slice(3);
  assert.equal(coverageSteps.length, 7);
  assert.match(coverageSteps[0].run, /node scripts\/ui-coverage\.mjs/u);
  assert(coverageSteps.slice(0, 2).every(step => step.if === "github.event_name == 'push'"));
  assert(coverageSteps.slice(2).every(step => step.if === "github.event_name != 'push'"));
  assert(!jobs["ci-gate"].needs.includes("test-coverage"));
  assert(!jobs.publish.needs?.includes("test-coverage"));
  assert.deepEqual(coverage.steps.filter(step => step.uses?.startsWith("actions/upload-artifact@"))
    .map(step => step.with.name), ["ui-coverage", "unit-coverage"]);
  const toolSeed = seedEntries["seed-zammad-cache"];
  const infraRestore = toolSeed.find(({ step }) => step.id === "infra-tool-cache");
  for (const id of ["checks", "infra-validate"]) {
    const consumer = ciEntries[id].find(({ step }) => step.name === infraRestore.step.name).step;
    assert.equal(consumer.uses, infraRestore.step.uses);
    assert.deepEqual(consumer.with, infraRestore.step.with);
  }
  const index = toolSeed.indexOf(infraRestore);
  assert.equal(toolSeed[index + 1].step.run, "bash scripts/validate-infra.sh --prepare-tools-only");
  const infraSave = toolSeed[index + 2];
  assert(cacheSave(infraSave.step));
  assert.deepEqual(infraSave.step.with, {
    path: infraRestore.step.with.path,
    key: "${{ steps.infra-tool-cache.outputs.cache-primary-key }}",
  });
  const dependencyGuards = {
    "portal-integration": "needs.portal-browser-build.result == 'success'",
    "application-e2e": "needs.portal-browser-build.result == 'success'",
    "platform-operator-e2e": "needs.portal-browser-build.result == 'success'",
    "integration-coverage": "needs.integration.result != 'skipped'",
  };
  for (const [id, job] of Object.entries(jobs)) {
    if (pushJobs.includes(id) || ["ci-gate", "test-coverage"].includes(id)) continue;
    assert.doesNotMatch(job.if, /github\.event_name == 'push'/u, id);
    if (job.if.includes("github.event_name == 'workflow_dispatch'") || job.if.includes("github.event_name != 'push'")) {
      assert(job.if.includes("maintenance_only"), id);
    }
    if (dependencyGuards[id]) assert(job.if.includes(dependencyGuards[id]), id);
    else assert.match(job.if, /github\.event_name (?:!= 'push'|== '(?:pull_request|merge_group|schedule|workflow_dispatch)')|github\.event\.schedule == /u, id);
  }

  const seed = seedJobDefinitions["seed-caches"];
  assert.equal(seed.if, "needs.seed-selection.outputs.seed-caches == 'true'");
  assert.equal(seed["continue-on-error"], undefined, "A failed or cut-off cache seed must fail its run visibly");
  assert.equal(seed.needs, "seed-selection");
  assert.equal(jobs.publish.needs, undefined);
  const gate = jobs["ci-gate"];
  assert(gate.needs.includes("publish"));
  assert(!gate.needs.includes("seed-caches"));
  assert(!gate.needs.includes("seed-selection"));
  assert.equal(gate.steps[0].env.PUBLICATION, "${{ needs.publish.result }}");
  for (const expected of ["true", "false", ""]) {
    for (const publication of ["success", "failure", "cancelled", "skipped", ""]) {
      const result = runWorkflowScript(gate.steps[0].run, {
        EVENT: "push", PUBLICATION_EXPECTED: expected, PUBLICATION: publication,
        REQUIRED_JOBS: JSON.stringify({ "code-scanning-gate": { result: "skipped" } }),
      });
      const passed = expected === "true" && publication === "success" ||
        expected === "false" && publication === "skipped";
      assert.equal(result.status, passed ? 0 : 1, `${expected}/${publication}: ${result.stderr}`);
    }
  }
  for (const result of ["success", "failure", "cancelled", ""]) {
    const execution = runWorkflowScript(gate.steps[0].run, {
      EVENT: "push", PUBLICATION_EXPECTED: "true", PUBLICATION: "success",
      REQUIRED_JOBS: JSON.stringify({ "code-scanning-gate": { result } }),
    });
    assert.equal(execution.status, 1, execution.stderr);
    assert.match(execution.stderr, /code-scanning-gate.*expected skipped/u);
  }
  const imageSeed = seedJobDefinitions["seed-zammad-cache"];
  assert.equal(imageSeed.if, "needs.seed-selection.outputs.seed-zammad-cache == 'true'");
  assert.equal(imageSeed["continue-on-error"], undefined, "A failed or cut-off cache seed must fail its run visibly");
  const zammadBuildLimit = jobs.images["timeout-minutes"].match(/matrix\.image == 'zammad' && (\d+)/u)?.[1];
  assert(imageSeed["timeout-minutes"] > Number(zammadBuildLimit),
    "The Zammad cache seed needs time beyond the cold build allowance to export and save layers");
  assert.equal(imageSeed.needs, "seed-selection");
  assert(!jobs["ci-gate"].needs.includes("seed-zammad-cache"));
  const imageAction = "./.github/actions/zammad-compat-image";
  assert.deepEqual(imageSeed.steps.at(-1), { uses: imageAction, with: { seed: "true" } });
  assert(imageSeed.steps.slice(0, -1).some(step => step.run === "pnpm run zammad:fetch" && step.if === undefined),
    "The Zammad cache seed must fetch the pinned add-on before building the image");
  const { jobs: zammad } = parse(await read(".github/workflows/zammad-compatibility.yml"));
  assert(zammad.compatibility.steps.some(step => step.uses === imageAction && !step.with));
  const { runs: { steps: imageSteps } } = actions[imageAction];
  const cache = imageSteps.find(step => step.id === "layers");
  assert.match(cache.with.key, /steps\.build-inputs\.outputs\.digest/u);
  assert.match(cache.with.key, /fromJSON\(steps\.build-inputs\.outputs\.config\)\.dockerfile/u);
  assert.doesNotMatch(cache.with.key, /compose\.full\.yaml/u);
  assert(imageSteps.findIndex(step => step.id === "build-inputs") < imageSteps.indexOf(cache));
  assert.match(cache.with.key, /'public\/fonts\/\*\*'/u);
  assert.match(cache.with.key, /hashFiles\(.*'infra\/docker\/full\/keycloak\/apk-add-with-retry\.sh'/su);
  const save = imageSteps.find(step => step.uses?.startsWith("actions/cache/save@"));
  assert.match(save.if, /inputs\.seed == 'true'.*github\.event_name == 'schedule'.*refs\/heads\/main/u);
  const build = imageSteps.find(step => step.name === "Build the full-profile Zammad image");
  assert.match(build.run, /--cache-from/u);
  assert.match(build.run, /--cache-to/u);
  assert.match(build.run, /COMMIT_SHA: commit, WASALX_CANDIDATE_TREE: tree/u);
  const pnpmActions = seed.steps.filter(step => step.uses === "./.github/actions/ci-pnpm");
  const dependencyKey = "${{ steps.pnpm.outputs.dependency-key }}";
  assert.equal(pnpmActions[0].id, "pnpm");
  assert.deepEqual(pnpmActions.map(step => step.with), [
    { "seed-dependencies": "true" },
    { task: "build", "dependency-key": dependencyKey, "force-build": "true" },
    { task: "save-build", "dependency-key": dependencyKey },
  ]);
  const lint = "pnpm run lint --cache --cache-strategy content --cache-location .git/hosted-eslint-cache";
  const mainSeed = seedEntries["seed-caches"];
  const prepare = ciEntries["workflow-lint"].find(({ step }) => step.name === "Prepare pinned workflow lint tools").step;
  const prepareSourceTools = mainSeed.find(({ step }) => step.name === "Prepare pinned source-hook tools");
  const sourceRestore = mainSeed.find(({ step }) => step.id === "source-hooks-cache");
  const [sourceRuntime] = cacheKeySources(mainSeed, sourceRestore, sourceRestore.step.with.key);
  const sourceInstall = mainSeed.find(({ step }) => step.name === "Install source hook environments");
  const shellSteps = [prepare.run, sourceRuntime.step.run, sourceInstall.step.run, prepareSourceTools.step.run, lint];
  assert.deepEqual(mainSeed.flatMap(({ step, call }) =>
    step.run && (!call || shellSteps.includes(step.run)) ? [step.run] : []), shellSteps);
  assertSeedStep(prepareSourceTools, "source-hook tool preparation runs on main pushes");
  assertSeedStep(sourceRuntime, "source-hook runtime detection runs on main pushes");
  assertSeedStep(mainSeed.find(({ step }) => step.run === lint), "ESLint population runs on main pushes");
  const sourceSetup = mainSeed.find(entry => nodeSetup(entry.step));
  assertSeedStep(sourceSetup, "source-hook runtime detection uses the pinned Node on main pushes");
  assert(mainSeed.indexOf(sourceSetup) < mainSeed.indexOf(sourceRuntime));
  const eslintSave = mainSeed.find(({ step }) => step.uses?.startsWith("actions/cache/save@")
    && step.with.path === ".git/hosted-eslint-cache");
  assert.equal(eslintSave.step.if, "steps.eslint-cache.outputs.cache-hit != 'true'");
  assert.deepEqual(eslintSave.step.with, {
    path: ".git/hosted-eslint-cache", key: "${{ steps.eslint-cache.outputs.cache-primary-key }}",
  });
  // The seed writes the ESLint cache entry Lint restores: the same path, key and restore keys.
  assert.deepEqual(mainSeed.find(({ step }) => step.id === "eslint-cache").step.with,
    ciEntries.checks.find(({ step }) => step.id === "eslint-cache").step.with);
  const prLint = { ...eventContext("pull_request"), "matrix.mode": "lint" };
  const lintReader = ciEntries.checks.find(({ step }) => step.run === lint);
  assert(lintReader && conditionResult(jobs.checks.if, prLint) !== false && reachable(lintReader, prLint),
    "The Lint leg reads the ESLint cache on PRs");
  const lintIndex = mainSeed.findIndex(({ step }) => step.run === lint);
  assert(lintIndex >= 0);
  assert(lintIndex < mainSeed.indexOf(eslintSave));
});

// The comma-separated arguments of every hashFiles() call in a workflow or action text.
function hashFilesArguments(text) {
  const found = [];
  for (let start = text.indexOf("hashFiles("); start >= 0; start = text.indexOf("hashFiles(", start + 1)) {
    let depth = 0;
    let end = start + "hashFiles".length;
    for (; end < text.length; end += 1) {
      if (text[end] === "(") depth += 1;
      else if (text[end] === ")" && (depth -= 1) === 0) break;
    }
    assert(end < text.length, "Unclosed hashFiles call");
    found.push(...text.slice(start + "hashFiles(".length, end).split(",").map(argument => argument.trim()));
  }
  return found;
}

// A hashFiles pattern as a path regex: `**/` spans directories, a trailing `/**` takes the tree, `*` one segment.
const hashFilesPattern = pattern => new RegExp("^" + pattern.split(/(\*\*\/|\/\*\*$|\*)/u).map(part =>
  ({ "**/": "(?:.*/)?", "/**": "/.*", "*": "[^/]*" })[part] ?? part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("") + "$", "u");

test("main pushes that change a cache-key input seed that cache", async t => {
  const workflow = ".github/workflows/cache-seed.yml";
  const seedWorkflow = parse(await read(workflow));
  const { jobs } = seedWorkflow;
  const compose = await read("compose.full.yaml");
  const selection = jobs["seed-selection"];
  const select = selection.steps.find(step => step.id === "select");
  const seedJobs = ["seed-caches", "seed-zammad-cache"];
  const inputsVariable = id => id.toUpperCase().replaceAll("-", "_") + "_INPUTS";
  assert.deepEqual(selection.outputs, Object.fromEntries(seedJobs.map(id => [id, "${{ steps.select.outputs." + id + " }}"])));
  assert.deepEqual(selection.steps[0].with, { "fetch-depth": 2, "persist-credentials": false });
  assert.equal(select.env.EVENT, "${{ github.event_name }}");
  assert.equal(select.env.BEFORE, "${{ github.event.before }}");
  const listed = new Map(seedJobs.map(id => {
    const inputs = select.env[inputsVariable(id)]?.trimEnd().split("\n") ?? [];
    assert(inputs.length > 0 && inputs.every(Boolean), id + " needs its key inputs");
    assert.equal(new Set(inputs).size, inputs.length, id + " lists an input twice");
    return [id, inputs];
  }));

  // The Tier 2 fast guard saves the service build from every main push with the same Node version.
  const ciPnpm = "./.github/actions/ci-pnpm";
  const workflows = await readWorkflows();
  const actions = await readLocalActions();
  const contexts = workflowContexts(workflows);
  const fastGuard = workflows["main-fast.yml"];
  assert.deepEqual(fastGuard.on, { push: { branches: ["main"] } });
  const fastSaves = job => job.steps?.find(step => step.uses === ciPnpm && step.with?.task === "save-build");
  const fastSaveJob = Object.entries(fastGuard.jobs).find(([, job]) => fastSaves(job));
  assert(fastSaveJob, "the fast guard saves the service build");
  const [fastId, fastSaver] = fastSaveJob;
  assert.equal(fastSaver.if, undefined, "the fast guard saves the service build on every push");
  assert.equal(fastSaver.needs, undefined, "the fast guard saves the service build on every push");
  assert.equal(fastSaves(fastSaver).if, undefined, "the fast guard saves the service build on every push");
  // The dependency key includes the active Node version. Compare the legs that actually use this cache.
  const serviceBuildNode = {};
  for (const [file, { jobs }] of Object.entries(workflows)) {
    for (const [id, job] of Object.entries(jobs)) {
      const label = `${file}:${id}`;
      const pins = serviceBuildPins(job, contexts[file].values(), actions, label);
      if (pins.length) serviceBuildNode[label] = pins;
    }
  }
  assert(Object.hasOwn(serviceBuildNode, "cache-seed.yml:seed-caches"), "the seed saves the service build");
  const fastPin = serviceBuildNode["main-fast.yml:" + fastId]?.[0];
  assert(fastPin, "the fast guard saves the service build on main pushes");
  assert.equal(new Set(Object.values(serviceBuildNode).flat()).size, 1,
    "Service-build jobs pin different Node versions: " + JSON.stringify(serviceBuildNode));
  for (const job of [fastSaver, jobs["seed-caches"]]) {
    const entries = expandedSteps(job.steps, actions);
    const mainMiss = cacheScenarios(entries, selectionContext(seedWorkflow, "push"))[0];
    const operations = serviceBuildOperations(entries);
    const savesOnMainMiss = operations.some(({ entry }) => cacheSave(entry.step) &&
      entryConditions(entry, mainMiss).every(({ condition, context }) => conditionResult(condition, context) === true));
    assert(savesOnMainMiss, "The service-build cache writer runs on a main push miss");
  }

  // A seed job's keys come from its own steps and every local action they use, nested actions included.
  for (const id of seedJobs) {
    const inputs = listed.get(id);
    const files = [workflow];
    const patterns = [];
    const sourcePatterns = [];
    const sources = [{ text: JSON.stringify(jobs[id].steps), steps: jobs[id].steps }];
    const actions = [...new Set(jobs[id].steps.flatMap(step => step.uses?.startsWith("./.github/actions/") ? [step.uses] : []))];
    for (const action of actions) {
      const file = action.slice(2) + "/action.yml";
      const text = await read(file);
      const { runs: { steps } } = parse(text);
      files.push(file);
      sources.push({ text, steps });
      for (const step of steps) if (step.uses?.startsWith("./.github/actions/") && !actions.includes(step.uses)) actions.push(step.uses);
    }
    for (const { text, steps } of sources) {
      for (const argument of hashFilesArguments(text)) {
        const literal = argument.match(/^'([^']+)'$/u)?.[1];
        if (literal) patterns.push(literal);
        else {
          assert.equal(argument, "fromJSON(steps.build-inputs.outputs.config).dockerfile", id + " has an unresolved key input");
          files.push(zammadBuildConfig(compose).dockerfile);
        }
      }
      // Files read by a step whose outputs a cache key uses.
      const keys = steps.filter(step => /^actions\/cache\/(?:restore|save)@/u.test(step.uses ?? "")).map(step => JSON.stringify(step.with));
      for (const [, stepId] of keys.join("\n").matchAll(/steps\.([\w-]+)\.outputs\./gu)) {
        const run = steps.find(step => step.id === stepId)?.run ?? "";
        for (const [, opened, imported, script] of run.matchAll(/readFileSync\('([^']+)'|from '\.\/([^']+)'|bash ([\w./-]+\.sh)/gu)) {
          files.push(opened ?? imported ?? script);
        }
        // A tracked-file listing feeds the key every file its pathspecs match.
        for (const [, command] of run.matchAll(/\bgit ls-files\b(.*?)(?:\||$)/gmu)) {
          const pathspecs = command.split(" -- ")[1]?.trim().split(/\s+/u) ?? [];
          assert(pathspecs.length > 0, `${id} key step ${stepId} lists tracked files without a pathspec`);
          for (const pathspec of pathspecs) {
            const specs = pathspec === '"${sources[@]}"'
              ? [...run.match(/^\s*sources=\((.*)\)$/mu)?.[1].matchAll(/'([^']+)'/gu) ?? []].map(([, spec]) => spec)
              : [pathspec.match(/^'([^']+)'$/u)?.[1]];
            assert(specs.length > 0 && specs.every(spec => spec?.startsWith(":(glob)")),
              `${id} key step ${stepId} lists ${pathspec}, which seed selection cannot match`);
            sourcePatterns.push(...specs.map(spec => ({ stepId, pattern: spec.slice(":(glob)".length) })));
          }
        }
      }
    }
    const savesBuild = jobs[id].steps.some(step => step.uses === ciPnpm && step.with?.task === "save-build");
    assert(sourcePatterns.some(({ stepId }) => stepId === "build-key"), id + " service build sources");
    for (const { stepId, pattern } of sourcePatterns) {
      if (inputs.includes(pattern)) continue;
      // Only the service build key lists sources, and the fast guard saves it on every push.
      assert(stepId === "build-key" && (!savesBuild || fastPin === serviceBuildNode["cache-seed.yml:" + id]?.[0]),
        `${id} seeds a key that lists ${pattern}, so seed selection must list it`);
    }
    assert(patterns.length > 0, id + " key inputs");
    for (const pattern of new Set(patterns)) assert(inputs.includes(pattern), `${id} seeds a key that hashes ${pattern}, so seed selection must list it`);
    for (const file of new Set(files.filter(Boolean))) {
      assert(inputs.some(input => hashFilesPattern(input).test(file)), `${id} key input ${file} has no seeding trigger`);
    }
  }

  const directory = await mkdtemp(join(tmpdir(), "seed-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: directory, encoding: "utf8", windowsHide: true,
  }).trim();
  git("init", "--quiet", "--template=");
  const output = join(directory, ".selection").replaceAll("\\", "/");
  const change = async file => {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(join(directory, file), file + " " + git("rev-list", "--all", "--count") + "\n");
    git("add", "--", file);
    git("commit", "--quiet", "-m", "Change " + file);
  };
  const run = async (event, before = git("rev-parse", "HEAD^")) => {
    await writeFile(output, "");
    const context = { ...selectionContext(seedWorkflow, event), "github.event.before": before };
    const env = Object.fromEntries(Object.entries(select.env).map(([key, value]) => [key, expressionValue(value, context)]));
    env.GITHUB_OUTPUT = output;
    const result = runWorkflowScript(select.run, env, directory);
    assert.equal(result.status, 0, result.stderr);
    const emitted = Object.fromEntries((await readFile(output, "utf8")).trimEnd().split("\n").map(line => line.split("=")));
    assert.deepEqual(Object.keys(emitted).sort(), [...seedJobs].sort());
    for (const [id, value] of Object.entries(emitted)) context[`steps.${select.id}.outputs.${id}`] = value;
    for (const [id, binding] of Object.entries(selection.outputs)) {
      context[`needs.seed-selection.outputs.${id}`] = expressionValue(binding, context);
    }
    for (const id of seedJobs) {
      assert.equal(jobs[id].needs, "seed-selection");
      assert.equal(String(conditionResult(jobs[id].if, context)), emitted[id], `${event} must propagate select to ${id}`);
    }
    return emitted;
  };
  for (const file of ["docs/base.md", "docs/older.md", "docs/unrelated.md"]) await change(file);
  assert.deepEqual(await run("push"), { "seed-caches": "false", "seed-zammad-cache": "false" });
  for (const event of ["schedule", "workflow_dispatch"]) {
    assert.deepEqual(await run(event), { "seed-caches": "true", "seed-zammad-cache": "true" }, event);
  }
  for (const before of ["0".repeat(40), git("rev-parse", "HEAD~1^"), ""]) {
    assert.deepEqual(await run("push", before), { "seed-caches": "true", "seed-zammad-cache": "true" },
      "A push that cannot be compared with the previous main commit seeds every cache");
  }
  // A changed path matching any listed pattern seeds that job, the hashFiles way.
  const unseeded = new Map(seedJobs.map(id => [id, 0]));
  for (const [id, inputs] of listed) {
    for (const input of inputs) {
      const file = input.replace(/^\*\*\//u, "nested/").replace(/\/\*\*$/u, "/fixture").replaceAll("*", "fixture");
      assert.match(file, hashFilesPattern(input));
      await change(file);
      const selected = await run("push");
      assert.equal(selected[id], "true", `${id} must seed when ${file} changes`);
      // An input listed for one seed job leaves the other job unseeded.
      for (const [other, otherInputs] of listed) {
        if (other === id || otherInputs.some(pattern => hashFilesPattern(pattern).test(file))) continue;
        assert.equal(selected[other], "false", `${other} must not seed when only ${file} changes`);
        unseeded.set(other, unseeded.get(other) + 1);
      }
    }
  }
  for (const [id, count] of unseeded) assert(count > 0, id + " must stay unseeded by another job's input");
  await change("services/fixture/nested/tsconfig.json");
  assert.deepEqual(await run("push"), { "seed-caches": "false", "seed-zammad-cache": "false" },
    "Seed selection matches a single directory for `*`, as hashFiles does");
});

test("cache seeds run in their own workflow, outside ci.yml and every release and deploy gate", async () => {
  const workflowDir = ".github/workflows";
  const seedFile = "cache-seed.yml";
  const seedWorkflow = parse(await read(workflowDir + "/" + seedFile));
  const ci = parse(await read(workflowDir + "/ci.yml"));
  const seedJobs = ["seed-selection", "seed-caches", "seed-zammad-cache"];
  assert.deepEqual(Object.keys(seedWorkflow.jobs), seedJobs);
  assert.deepEqual(seedWorkflow.on, { push: { branches: ["main"] }, schedule: [{ cron: "43 */6 * * *" }], workflow_dispatch: null });
  assert.deepEqual(ci.on.schedule.map(({ cron }) => cron).filter(cron => cron === "43 */6 * * *"), ["43 */6 * * *"]);
  assert.notEqual(seedWorkflow.name, ci.name);
  // A failed or cut-off seed must turn its own run red.
  for (const [id, job] of Object.entries(seedWorkflow.jobs)) {
    assert.equal(job["continue-on-error"], undefined, id);
    assert(job.steps.every(step => step["continue-on-error"] === undefined), id);
  }

  // No other workflow runs a seed or waits on one, so a red seed run cannot fail ci.yml or a gate's run.
  for (const file of await readdir(join(repository, workflowDir))) {
    if (!/\.ya?ml$/u.test(file) || file === seedFile) continue;
    const { jobs } = parse(await read(workflowDir + "/" + file));
    for (const [id, job] of Object.entries(jobs)) {
      assert(!seedJobs.includes(id), `${file} must not run the ${id} seed job`);
      assert.deepEqual([job.needs ?? []].flat().filter(need => seedJobs.includes(need)), [], `${file}/${id} must not need a seed`);
    }
  }
  assert(!ci.jobs["ci-gate"].needs.some(need => seedJobs.includes(need)));

  // Image aliases, releases, Tier 3 qualification and DEV deploys read only ci.yml run conclusions.
  const aliases = parse(await read(workflowDir + "/main-image-aliases.yml"));
  assert.deepEqual(aliases.on.workflow_run.workflows, [ci.name]);
  const workflowReads = text => new Set([...text.matchAll(/workflows\/([\w.-]+\.yml)|--workflow ([\w.-]+)/gu)]
    .map(([, path, flag]) => path ?? flag));
  for (const file of [
    workflowDir + "/main-image-aliases.yml",
    workflowDir + "/release.yml",
    "scripts/release/image-manifest.sh",
    "scripts/dev-install/templates/pull-agent.py",
    "scripts/dev-install/templates/dev-deploy.py",
  ]) {
    const reads = workflowReads(await read(file));
    assert(reads.has("ci.yml"), file);
    assert(!reads.has(seedFile), file + " must not read cache seed runs");
  }
  assert.match(await read("scripts/release/promote-tag.sh"), /^source scripts\/release\/image-manifest\.sh$/mu);
});

test("Zammad build fingerprint tracks resolved image settings and ignores unrelated Compose edits", async () => {
  const source = await read("compose.full.yaml");
  const fingerprint = text => zammadBuildFingerprint(zammadBuildConfig(text));
  const base = zammadBuildConfig(source);
  assert.equal(base.dockerfile, "infra/docker/Dockerfile.zammad");
  const unrelated = source.replace("mirror: ghcr.io/wasalx/minio", "mirror: ghcr.io/wasalx/fixture");
  assert.notEqual(unrelated, source);
  assert.equal(fingerprint(unrelated), fingerprint(source));
  const stamped = source.replace("COMMIT_SHA: ${COMMIT_SHA:-unknown}", "COMMIT_SHA: fixture");
  assert.notEqual(stamped, source);
  assert.equal(fingerprint(stamped), fingerprint(source));
  const image = source.replace(base.image, base.image + "-fixture");
  assert.notEqual(fingerprint(image), fingerprint(source));
  const build = source.replace(base.args.ZAMMAD_BASE_IMAGE, "example.invalid/zammad@sha256:" + "a".repeat(64));
  assert.notEqual(fingerprint(build), fingerprint(source));
});

test("CI restores pnpm caches and builds cleanly in the merge queue", async t => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { jobs: comparison } = parse(await read(".github/workflows/typescript-comparison.yml"));
  const actionPath = "./.github/actions/ci-pnpm";
  const action = parse(await read(".github/actions/ci-pnpm/action.yml"));

  for (const job of [jobs.checks, jobs.integration]) {
    assert.equal(job.steps.find(step => step.id === "pnpm")?.uses, actionPath);
  }
  const eslintRestore = jobs.checks.steps.find(step => step.id === "eslint-cache");
  assert.match(eslintRestore.uses, /^actions\/cache\/restore@/u);
  assert.equal(eslintRestore.with["fail-on-cache-miss"], undefined);
  const modules = action.runs.steps.find(step => step.id === "modules");
  const restoreEvents = ["pull_request", "merge_group", "push", "schedule", "workflow_dispatch"];
  assert.equal(modules.if, "inputs.task == 'install' && (" +
    restoreEvents.map(event => `github.event_name == '${event}'`).join(" || ") + ")");
  const store = action.runs.steps.find(step => step.id === "store");
  const comparisonStore = comparison["typescript-comparison"].steps.find(step => step.with?.path === "${{ env.PNPM_STORE_PATH }}");
  for (const step of [modules, store, comparisonStore]) {
    assert.match(step.uses, /^actions\/cache\/restore@/u);
    assert.equal(step.env?.SEGMENT_DOWNLOAD_TIMEOUT_MINS, "1", step.id ?? step.with.path);
  }
  assert(action.runs.steps.indexOf(modules) < action.runs.steps.indexOf(store));
  assert(store?.if.includes("steps.modules.outputs.cache-hit != 'true'"));
  assert.equal(modules.with.key, "${{ steps.pnpm.outputs.dependency-key }}");
  assert(!Object.hasOwn(modules.with, "restore-keys"), "Workspace modules require an exact dependency key");
  const cacheDir = "${{ runner.temp }}/ci-pnpm";
  assert(modules.with.path.split("\n").includes(`${cacheDir}/lockfile-verified.jsonl`));
  const proof = jobs.checks.steps.find(step => step.name === "Verify the offline pnpm workspace cache");
  assert.equal(proof.if, "matrix.mode == 'lint'");
  assert.equal(proof.run, "bash tests/ci-pnpm-offline.test.sh");
  assert.deepEqual(proof.env, { PNPM_CACHE_DIR: cacheDir, COREPACK_ENABLE_NETWORK: "0" });
  assert(jobs.checks.steps.indexOf(proof) > jobs.checks.steps.findIndex(step => step.id === "pnpm"));

  const keyStep = action.runs.steps.find(step => step.id === "pnpm");
  assert.deepEqual(keyStep.env, {
    MODULES_HASH: "${{ hashFiles('pnpm-lock.yaml', 'pnpm-workspace.yaml', '**/package.json', 'patches/**', '.npmrc') }}",
    RUNNER_PLATFORM: "${{ runner.os }}-${{ runner.arch }}",
  });
  const directory = await mkdtemp(join(tmpdir(), "wasalx-cache-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyScript = `
corepack() {
  printf 'corepack %s\\n' "$*" >> "$BOOTSTRAP_TRACE"
}
pnpm() {
  printf 'pnpm %s\\n' "$*" >> "$BOOTSTRAP_TRACE"
  if [[ -n "$STORE_FAILURE" ]]; then return "$STORE_FAILURE"; fi
  echo /fixture-store
}
timeout() {
  printf 'deadline %s %s\\n' "$1" "$2" >> "$BOOTSTRAP_TRACE"
  shift 2
  "$@"
}
export -f corepack pnpm timeout
node() { echo "$NODE_VERSION"; }
` + keyStep.run;
  const trace = join(directory, "trace").replaceAll("\\", "/");
  const fixture = { BOOTSTRAP_TRACE: trace, STORE_FAILURE: "" };
  for (const [index, platform, version, hash] of [
    [1, "Linux-X64", "v24.13.1", "hash1"],
    [2, "Linux-ARM64", "v24.13.1", "hash1"],
    [3, "Linux-X64", "v24.13.2", "hash1"],
    [4, "Linux-X64", "v24.13.1", "hash2"],
  ]) {
    const output = join(directory, String(index)).replaceAll("\\", "/");
    const result = runWorkflowScript(keyScript, {
      ...fixture, GITHUB_OUTPUT: output, MODULES_HASH: hash, RUNNER_PLATFORM: platform, NODE_VERSION: version,
    }, repository);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await readFile(output, "utf8")).trim(), "store=/fixture-store\n" +
      `dependency-key=pnpm-modules-v1-${platform}-${version}-${hash}`);
  }
  await writeFile(trace, "");
  const timedOutOutput = join(directory, "timed-out-output").replaceAll("\\", "/");
  const timedOut = runWorkflowScript(keyScript, {
    ...fixture, STORE_FAILURE: "124", GITHUB_OUTPUT: timedOutOutput, MODULES_HASH: "hash1",
    RUNNER_PLATFORM: "Linux-X64", NODE_VERSION: "v24.13.1",
  }, repository);
  assert.equal(timedOut.status, 124, "Bootstrap must preserve the store lookup timeout status");
  assert.match(timedOut.stderr, /::error::Could not resolve the pnpm store \(exit 124\)/u);
  assert.deepEqual((await readFile(trace, "utf8")).trim().split(/\r?\n/u), [
    "deadline --kill-after=2s 5s", "corepack enable",
    "deadline --kill-after=2s 20s", "corepack install",
    "deadline --kill-after=2s 10s", "pnpm store path --silent",
  ]);
  await assert.rejects(stat(timedOutOutput), { code: "ENOENT" });

  if (process.env.GITHUB_ACTIONS === "true") {
    await t.test("cold Corepack cache without network fails during manager installation", async () => {
      const cache = join(directory, "corepack").replaceAll("\\", "/");
      await mkdir(cache);
      const output = join(directory, "offline-output").replaceAll("\\", "/");
      const result = runWorkflowScript(keyStep.run, {
        COREPACK_HOME: cache, COREPACK_ENABLE_NETWORK: "0", GITHUB_OUTPUT: output,
        MODULES_HASH: "hash1", RUNNER_PLATFORM: "Linux-X64",
      }, repository);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /::error::Could not install the pinned manager \(exit 1\)/u);
      await assert.rejects(stat(output), { code: "ENOENT" });
    });
  }

  const buildSaveMain = "(github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main'";
  // Main pushes that change a key input seed dependency caches as well as maintenance runs.
  const maintenanceMain = buildSaveMain;
  const buildSaveScope = `inputs.task == 'save-build' && ${buildSaveMain} && github.repository == 'WasalX/wasalx-platform'`;
  const saveSteps = action.runs.steps.filter(step => step.uses?.startsWith("actions/cache/save@"));
  assert.equal(saveSteps.length, 3);
  assert.equal(saveSteps.find(step => step.with.key === modules.with.key)?.with.path, modules.with.path);
  for (const step of saveSteps) {
    if (step.with.key === "${{ steps.build-key.outputs.key }}") {
      assert.equal(step.if, `${buildSaveScope} && steps.existing-build.outputs.cache-hit != 'true'`);
    } else {
      assert(step.if.startsWith("inputs.task == 'install' && inputs.seed-dependencies == 'true' && "));
      assert(step.if.includes(maintenanceMain));
      assert(step.if.includes("github.repository == 'WasalX/wasalx-platform'"));
    }
  }

  const build = jobs.checks.steps.find(step => step.with?.task === "build");
  assert.equal(build?.with["force-build"], "${{ github.event_name == 'merge_group' && matrix.mode == 'typecheck' }}");
  for (const job of [jobs.integration, jobs["portal-integration"]]) {
    const build = job.steps.find(step => step.uses === actionPath && step.with?.task === "build");
    assert.equal(build?.with["force-build"], "true");
  }
  const restore = action.runs.steps.find(step => step.id === "services");
  assert(restore?.if.includes("inputs.force-build != 'true'"));
  assert(restore.if.includes("github.event_name == 'merge_group'"));
  assert(restore.if.includes("github.event_name == 'pull_request'"));
  assert.equal(restore.with.key, "${{ steps.build-key.outputs.key }}");
  assert.equal(restore.with["restore-keys"], "${{ github.event_name == 'pull_request' && steps.build-key.outputs.prefix || '' }}");
  const existingBuild = action.runs.steps.find(step => step.id === "existing-build");
  const saveBuild = saveSteps.find(step => step.with.key === "${{ steps.build-key.outputs.key }}");
  assert.match(existingBuild?.uses ?? "", /^actions\/cache\/restore@/u);
  assert.equal(existingBuild.if, buildSaveScope);
  assert.equal(existingBuild.with.path, restore.with.path);
  assert.equal(existingBuild.with.key, "${{ steps.build-key.outputs.key }}");
  assert.equal(existingBuild.with["lookup-only"], true);
  assert(!Object.hasOwn(existingBuild.with, "restore-keys"), "Exact build lookup must not match prefix keys");
  assert.equal(saveBuild?.with.path, restore.with.path);
  assert(action.runs.steps.findIndex(step => step.id === "build-key") < action.runs.steps.indexOf(existingBuild));
  assert(action.runs.steps.indexOf(existingBuild) < action.runs.steps.indexOf(saveBuild));
  assert.equal(action.runs.steps.find(step => step.id === "build-key").env.BUILD_CONFIG,
    "${{ hashFiles('tsconfig.json', 'services/*/tsconfig*.json', 'packages/*/tsconfig*.json', 'scripts/build-services.mjs', '.gitattributes') }}");
  assert.equal(action.runs.steps.find(step => step.name === "Report service build cache hit").if,
    "always() && inputs.task == 'build'");

  const commands = name => 'pnpm() { printf "%s\\n" "$*"; }\n' + action.runs.steps.find(step => step.name === name).run;
  const installStep = action.runs.steps.find(step => step.name === "Install workspace dependencies");
  assert.equal(installStep.env.PNPM_CACHE_DIR, cacheDir);
  const metadata = join(directory, "metadata cache").replaceAll("\\", "/");
  await mkdir(metadata);
  const record = join(metadata, "lockfile-verified.jsonl").replaceAll("\\", "/");
  const install = `set -f
rm() {
  printf '%s\\n' "cleanup $*"
  if [[ "$1" == -f ]]; then command rm "$@"; fi
}
pnpm() {
  printf '%s\\n' "$*"
  if [[ "$MODULES_HIT" != true ]]; then
    test ! -e "$PNPM_CACHE_DIR/lockfile-verified.jsonl"
    if [[ "$WRITE_RECORD" == true ]]; then
      printf 'fresh\\n' >"$PNPM_CACHE_DIR/lockfile-verified.jsonl"
    fi
  fi
}
` + installStep.run;
  const offline = `install --frozen-lockfile --offline --cache-dir ${metadata}`;
  const cold = [
    "cleanup -rf -- node_modules services/*/node_modules packages/*/node_modules",
    `cleanup -f -- ${record}`,
    `install --frozen-lockfile --fetch-retries=2 --cache-dir ${metadata}`,
  ];
  for (const [hit, lines, expected] of [
    ["true", [offline], "restored\n"],
    ["false", cold, "fresh\n"],
    ["", cold, "fresh\n"],
  ]) {
    await writeFile(record, "restored\n");
    const result = runWorkflowScript(install, { MODULES_HIT: hit, PNPM_CACHE_DIR: metadata, WRITE_RECORD: "true" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/u), lines);
    assert.equal(await readFile(record, "utf8"), expected);
  }

  const missing = "::error::Missing pnpm lockfile verification record for the workspace dependency cache.";
  const unverified = runWorkflowScript(install, { MODULES_HIT: "false", PNPM_CACHE_DIR: metadata, WRITE_RECORD: "false" });
  assert.equal(unverified.status, 1, unverified.stderr);
  assert.deepEqual(unverified.stdout.trim().split(/\r?\n/u), [...cold, missing]);
  await assert.rejects(stat(record), { code: "ENOENT" });

  const incomplete = runWorkflowScript(install, { MODULES_HIT: "true", PNPM_CACHE_DIR: metadata, WRITE_RECORD: "false" });
  assert.equal(incomplete.status, 1, incomplete.stderr);
  assert.equal(incomplete.stdout.trim(), missing);
  for (const [force, exact, matched, suffix] of [
    ["true", "", "", " --force"],
    ["false", "true", "main-key", " --build"],
    ["false", "", "", " --build"],
    ["false", "false", "main-key", " --incremental"],
  ]) {
    const result = runWorkflowScript(commands("Build services"), {
      FORCE_BUILD: force, EXACT_BUILD: exact, MATCHED_BUILD: matched,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `run build:services${suffix}`);
  }
});

test("pnpm fails offline when lockfile policy metadata is missing", async t => {
  const fixture = await mkdtemp(join(tmpdir(), "wasalx-pnpm-offline-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const { packageManager } = JSON.parse(await read("package.json"));
  const dependency = "wasalx-offline-fixture";
  await writeFile(join(fixture, "package.json"), JSON.stringify({
    private: true, packageManager, dependencies: { [dependency]: "1.0.0" },
  }));
  await writeFile(join(fixture, "pnpm-workspace.yaml"), "minimumReleaseAge: 1440\n");
  await writeFile(join(fixture, "pnpm-lock.yaml"), `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:
  .:
    dependencies:
      ${dependency}:
        specifier: 1.0.0
        version: 1.0.0

packages:
  ${dependency}@1.0.0:
    resolution: {integrity: sha512-${createHash("sha512").digest("base64")}}

snapshots:
  ${dependency}@1.0.0: {}
`);
  const result = runWorkflowScript(
    "pnpm install --frozen-lockfile --offline --lockfile-only --registry=http://127.0.0.1:1 --cache-dir=./cache --store-dir=./store --fetch-retries=0",
    { COREPACK_ENABLE_NETWORK: "0" }, fixture,
  );
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, /ERR_PNPM_NO_OFFLINE_META/u);
});

test("signing, promotion and nightly workflows use the same Cosign pin", async () => {
  const pinPath = "scripts/release/cosign-pin.json";
  const pin = JSON.parse(await read(pinPath));
  assert.match(pin.version, /^v\d+\.\d+\.\d+$/u);
  assert.match(pin.linuxAmd64Sha256, /^[0-9a-f]{64}$/u);

  const installJobs = {
    "branch-image": ["publish"],
    "main-image-aliases": ["aliases"],
    release: ["stg", "prod"],
    "nightly-install": ["nightly-install"],
    "zammad-compatibility": [],
  };
  for (const [workflow, expectedJobs] of Object.entries(installJobs)) {
    const { jobs } = parse(await read(`.github/workflows/${workflow}.yml`));
    for (const [job, { steps = [] }] of Object.entries(jobs)) {
      const installs = steps.filter(step => step.uses === cosignAction || step.uses?.startsWith("sigstore/cosign-installer@"));
      assert.deepEqual(installs.map(step => step.uses), expectedJobs.includes(job) ? [cosignAction] : [], `${workflow}/${job}`);
    }
  }

  const { runs } = parse(await read(`${cosignAction}/action.yml`));
  const [version, install, verify] = runs.steps;
  assert.match(version.run, /jq -er '.version' scripts\/release\/cosign-pin\.json/u);
  assert.equal(install.with["cosign-release"], "${{ steps.pin.outputs.version }}");
  assert.match(install.uses, /^sigstore\/cosign-installer@[0-9a-f]{40}$/u);
  for (const script of [verify.run, await read("scripts/release/promote-tag.sh")]) {
    assert.match(script, /jq -er '.linuxAmd64Sha256' scripts\/release\/cosign-pin\.json/u);
    assert.match(script, /sha256sum --check --strict/u);
  }
  assert.match(await read("scripts/dev-install/pull-verify.mjs"),
    /assert\.equal\(hash\.digest\("hex"\), cosignPin\.linuxAmd64Sha256/u);
});

test("the full image matrix and main publication share pinned build tools", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const branch = parse(await read(".github/workflows/branch-image.yml")).jobs;
  const { images, "ci-gate": gate, publish } = jobs;
  assert(gate.needs.includes("images"));
  assert.deepEqual(images.needs, ["changes"]);
  assert.equal(images.if, "${{ !cancelled() && " + fullSuiteEvents + " && needs.changes.result == 'success' }}");
  assert.equal(images.strategy["max-parallel"], "${{ github.event_name == 'schedule' && 2 || 8 }}");
  assert.equal(images.strategy["fail-fast"], false);
  const imageBuilder = images.steps.find(step => step.uses?.startsWith("docker/setup-buildx-action@"));
  const publisherBuilder = branch.publish.steps.find(step => step.uses?.startsWith("docker/setup-buildx-action@"));
  assert.equal(imageBuilder.uses, publisherBuilder.uses);
  const buildxCache = "./.github/actions/ci-buildx";
  const { runs: { steps: buildxSteps } } = parse(await read(buildxCache + "/action.yml"));
  const [pin, restore, prepare, save] = buildxSteps;
  assert(pin.run.includes("version=" + publisherBuilder.with.version));
  assert.match(pin.run, /sha256=[a-f0-9]{64}/u);
  assert.match(restore.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/u);
  assert.match(restore.with.key, /steps\.pin\.outputs\.version.*steps\.pin\.outputs\.sha256/u);
  assert.match(prepare.run, /prepare-buildx-cache\.sh --hosted --install/u);
  assert.match(save.if, /github\.event_name == 'schedule'.*refs\/heads\/main/u);
  assert.deepEqual(save.with, {
    path: restore.with.path, key: "${{ steps.buildx-cache.outputs.cache-primary-key }}",
  });
  assert.deepEqual(images.steps[images.steps.indexOf(imageBuilder) - 1],
    { if: imageBuilder.if, uses: buildxCache });
  const { jobs: seeds } = parse(await read(".github/workflows/cache-seed.yml"));
  assert(seeds["seed-zammad-cache"].steps.some(step => step.uses === buildxCache && step.with.seed === "true"));
  const { runs: { steps: zammadBuild } } = parse(await read(".github/actions/zammad-compat-image/action.yml"));
  const zammadBuilder = zammadBuild.findIndex(step => step.uses?.startsWith("docker/setup-buildx-action@"));
  assert.deepEqual(zammadBuild[zammadBuilder - 1], { if: zammadBuild[zammadBuilder].if, uses: buildxCache });
  assert.equal(zammadBuild[zammadBuilder].with.version, undefined);
  assert.equal(imageBuilder.with.version, undefined);
  assert.equal(imageBuilder.with["cache-binary"], false);
  assert.equal(publisherBuilder.with["cache-binary"], false);
  assert.equal(imageBuilder.with.cleanup, false);
  assert.equal(images["continue-on-error"], undefined);
  assert.equal(publish.needs, undefined);
  assert.equal(branch.publish.needs, "queue");
  assert.deepEqual(branch.queue.permissions, { actions: "read", contents: "read", "pull-requests": "read" });
  assert.equal(publish.permissions.actions, "read");
  assert.equal(publish.permissions["pull-requests"], "read");
  const build = images.steps.find(step => step.name === "Build and inspect without publication");
  assert.equal(build.run, 'python3 scripts/release/images-by-digest.py build --ci --cache read --image "$IMAGE" --output "records/$IMAGE.json"');
  assert.equal(publish.if, "${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'WasalX/wasalx-platform' }}");
  assert.equal(publish.uses, "./.github/workflows/branch-image.yml");
  assert.equal(jobs.privacy.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
  assert.deepEqual(publish.concurrency, { group: "release-${{ github.sha }}", "cancel-in-progress": false });
  assert.equal(branch.publish.strategy["max-parallel"], 8);
  assert.equal(branch.manifest.needs, "publish");
  assert.equal(branch.manifest.concurrency, undefined);
  assert.equal(branch.aliases, undefined);


});

test("main checks the rebuilt foundation PostgreSQL image before publishing it", async () => {
  const { publish } = parse(await read(".github/workflows/branch-image.yml")).jobs;
  const { images } = parse(await read(".github/workflows/ci.yml")).jobs;
  const name = "Verify foundation PostgreSQL compatibility";
  const build = publish.steps.findIndex(step => step.name === "Build without cache imports, export layers and inspect");
  const compatibility = publish.steps.findIndex(step => step.name === name);
  const push = publish.steps.findIndex(step => step.name === "Publish, sign, attest and inspect the published digest");
  assert(build >= 0 && build < compatibility && compatibility < push,
    "The main build must pass PostgreSQL compatibility before publication");
  const step = publish.steps[compatibility];
  assert.equal(step.if, "matrix.image == 'foundation-postgres' && steps.image.outputs.pending == 'false'");
  assert.equal(step["continue-on-error"], undefined);
  assert.equal(step.run, images.steps.find(step => step.name === name).run);
});

test("Prometheus build and publication share one deadline", async t => {
  const { publish } = parse(await read(".github/workflows/branch-image.yml")).jobs;
  const build = publish.steps.find(step => step.name === "Build without cache imports, export layers and inspect");
  const push = publish.steps.find(step => step.name === "Publish, sign, attest and inspect the published digest");
  const install = publish.steps.findIndex(step => step.uses === cosignAction);
  assert(build && push);
  assert(install >= 0 && install < publish.steps.indexOf(build));
  const directory = await mkdtemp(join(tmpdir(), "ci-publication-deadline-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "env");
  const mock = String.raw`
read() { uptime="$FIXTURE_UPTIME"; }
timeout() { printf '%s\n' "$@"; }
export -f read timeout
`;
  const env = {
    IMAGE: "production-prometheus", HOSTED_KIND: "github-hosted", FIXTURE_UPTIME: "100.50", GITHUB_ENV: output,
  };
  const initialize = runWorkflowScript(mock + publish.steps[0].run, env, repository);
  assert.equal(initialize.status, 0, initialize.stderr);
  const binding = (await readFile(output, "utf8")).trim();
  assert.equal(binding, "PROMETHEUS_PUBLICATION_DEADLINE=605");
  env.PROMETHEUS_PUBLICATION_DEADLINE = binding.split("=")[1];

  for (const [step, phase, clock, remaining] of [[build, "build", "122.00", "483s"], [push, "publish", "500.00", "105s"]]) {
    const result = runWorkflowScript(mock + step.run, { ...env, FIXTURE_UPTIME: clock }, repository);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split("\n").slice(0, 6), [
      "--verbose", "--kill-after=5s", remaining, "python3", "scripts/release/images-by-digest.py", phase,
    ]);
  }
  const spent = runWorkflowScript(mock + push.run, { ...env, FIXTURE_UPTIME: "605.00" }, repository);
  assert.equal(spent.status, 124, spent.stderr);
  assert.equal(spent.stdout, "");
  assert.match(spent.stderr, /Prometheus publication deadline has expired/u);
  const missing = runWorkflowScript(mock + push.run, { ...env, PROMETHEUS_PUBLICATION_DEADLINE: "" }, repository);
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /Prometheus publication deadline is required/u);
  const other = runWorkflowScript(
    'bash scripts/release/with-publication-deadline.sh printf "%s" unchanged',
    { ...env, IMAGE: "control-api" }, repository,
  );
  assert.equal(other.status, 0, other.stderr);
  assert.equal(other.stdout, "unchanged");
});

test("main publication requires a successful queue or merged PR gate bound to the exact commit", async t => {
  const { jobs } = parse(await read(".github/workflows/branch-image.yml"));
  const script = jobs.queue.steps.find(step => step.id === "source").run;
  const directory = await mkdtemp(join(tmpdir(), "ci-main-publication-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md").replaceAll("\\", "/");
  const callLog = join(directory, "calls").replaceAll("\\", "/");
  const sha = "a".repeat(40);
  const head = "b".repeat(40);
  const repo = "WasalX/wasalx-platform";
  const repoIdentity = { full_name: repo };
  const queueRun = { id: 123, run_attempt: 2, event: "merge_group", status: "completed",
    path: ".github/workflows/ci.yml", repository: repoIdentity, head_repository: repoIdentity,
    head_sha: sha, head_branch: "gh-readonly-queue/main/pr-1" };
  const pr = { number: 1, state: "closed", draft: false, merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: sha,
    base: { repo: repoIdentity, ref: "main" }, head: { repo: repoIdentity, ref: "feature", sha: head } };
  const prWorkflow = { path: `${repo}/.github/workflows/branch-image.yml@${"c".repeat(40)}`, ref: "refs/pull/1/merge" };
  const prRun = { ...queueRun, id: 234, run_attempt: 3, event: "pull_request", head_sha: head,
    head_branch: pr.head.ref, referenced_workflows: [prWorkflow], pull_requests: [] };
  const wrongPrRun = { ...prRun, referenced_workflows: [{ ...prWorkflow, ref: "refs/pull/2/merge" }] };
  const gate = { name: "ci-gate", status: "completed", conclusion: "success" };
  const mock = String.raw`
unset SECONDS
SECONDS=0
timeout() {
  [[ "$1 $2 $3 $4" == '--kill-after=1s 20s gh api' ]] || return 98
  shift 2
  TIMED=1 "$@"
}
sleep() {
  printf 'sleep %s\n' "$1" >> "$CALL_LOG"
  SECONDS=$((SECONDS + $1 + FAKE_BACKOFF_OVERRUN))
}
gh() {
  local endpoint response
  case "$*" in
    "api --method GET repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs -f event=merge_group -f head_sha=$GITHUB_SHA -F per_page=100")
      endpoint=queue-runs response=$QUEUE_RUNS ;;
    "api --method GET repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs -f event=pull_request -f head_sha=$PR_HEAD -F per_page=100")
      endpoint=pr-runs response=$PR_RUNS ;;
    "api --paginate --slurp repos/$GITHUB_REPOSITORY/commits/$GITHUB_SHA/pulls?per_page=100")
      endpoint=associated-prs response=$PR_PAGES ;;
    "api --paginate --slurp repos/$GITHUB_REPOSITORY/actions/runs/123/attempts/2/jobs?per_page=100")
      endpoint=queue-jobs response=$QUEUE_JOBS ;;
    "api --paginate --slurp repos/$GITHUB_REPOSITORY/actions/runs/234/attempts/3/jobs?per_page=100")
      endpoint=pr-jobs response=$PR_JOBS ;;
    "api --paginate --slurp repos/$GITHUB_REPOSITORY/actions/runs/234/attempts/2/jobs?per_page=100")
      endpoint=previous-pr-jobs response=$QUEUE_JOBS ;;
    *) return 99 ;;
  esac
  [[ "$TIMED" == 1 ]] || printf 'missing timeout\n' >> "$CALL_LOG"
  printf '%s\n' "$endpoint" >> "$CALL_LOG"
  if [[ "$endpoint" == "$FAILURE_ENDPOINT" ]] && (( $(grep -Fxc -- "$endpoint" "$CALL_LOG") <= FAILURE_COUNT )); then
    printf '%s\n' "$FAILURE_DIAGNOSTIC" >&2
    printf '%s\n' "$FAILURE_BODY"
    return "$FAILURE_STATUS"
  fi
  [[ -n "$response" ]] && printf '%s\n' "$response"
}
`;
  const otherJobs = Array.from({ length: 100 }, (_, index) => ({ name: `Build image ${index}` }));
  const queuePassed = `Queue ci-gate passed for ${sha} in run 123 (attempt 2).\n`;
  const prPassed = `PR #1 ci-gate passed for head ${head} merged as ${sha} in run 234 (attempt 3).\n`;
  const successfulPr = { prs: [[pr]], prRuns: [prRun] };
  const queueWithPr = { ...successfulPr, queueRuns: [queueRun], noPrLookup: true };
  const failedGate = { ...gate, conclusion: "failure" };
  const pendingGate = { ...gate, status: "in_progress", conclusion: null };
  const cancelledGate = { ...gate, conclusion: "cancelled" };
  const runList = (runs, count = runs.length) => JSON.stringify({ total_count: count, workflow_runs: runs });
  const jobPages = (pages, count = pages.flat().length) => JSON.stringify(pages.map(jobs => ({ total_count: count, jobs })));
  async function runAdmission(overrides, failureEnv = {}) {
    const { queueRuns = [], queueJobs = [[gate]], prs = [[]], prRuns = [], prJobs = [[gate]],
      queueRunCount, queueJobCount, prRunCount, prJobCount,
      repository = repo, ref = "refs/heads/main", event = "push" } = overrides;
    await writeFile(summary, "");
    await writeFile(callLog, "");
    const result = runWorkflowScript(mock + script, {
      GITHUB_SHA: sha, GITHUB_REPOSITORY: repository, GITHUB_REF: ref, GITHUB_EVENT_NAME: event, GITHUB_STEP_SUMMARY: summary,
      PR_HEAD: head, QUEUE_RUNS: runList(queueRuns, queueRunCount), QUEUE_JOBS: jobPages(queueJobs, queueJobCount),
      PR_PAGES: prs === null ? "" : JSON.stringify(prs), PR_RUNS: runList(prRuns, prRunCount), PR_JOBS: jobPages(prJobs, prJobCount),
      CALL_LOG: callLog, TIMED: "", FAILURE_ENDPOINT: "", FAKE_BACKOFF_OVERRUN: "0", ...failureEnv,
    });
    assert.ifError(result.error);
    return {
      ...result,
      writtenSummary: await readFile(summary, "utf8"),
      calls: (await readFile(callLog, "utf8")).trim().split("\n").filter(Boolean),
    };
  }
  for (const [label, overrides, expected = ""] of [
    ["queue qualifies without a PR lookup", { queueRuns: [queueRun], prs: null }, queuePassed],
    ["queue gate on a later page", { queueRuns: [queueRun], queueJobs: [otherJobs, [gate]], prs: null }, queuePassed],
    ["in-progress queue run with a passing gate", { ...queueWithPr, queueRuns: [{ ...queueRun, status: "in_progress" }] }, queuePassed],
    ["duplicate queue gates across pages", { ...queueWithPr, queueJobs: [[gate, ...otherJobs.slice(1)], [gate]] }],
    ["missing queue gate", { ...queueWithPr, queueJobs: [[]] }],
    ["queue run of a different commit", { queueRuns: [{ ...queueRun, head_sha: head }] }],
    ["queue run of a different event", { queueRuns: [{ ...queueRun, event: "pull_request" }] }],
    ["queue run for a non-main queue", { queueRuns: [{ ...queueRun, head_branch: "gh-readonly-queue/other/pr-1" }] }],
    ["failed queue gate", { ...queueWithPr, queueJobs: [[failedGate]] }],
    ["unfinished queue gate", { ...queueWithPr, queueRuns: [{ ...queueRun, status: "in_progress" }], queueJobs: [[pendingGate]] }],
    ["cancelled queue gate", { ...queueWithPr, queueJobs: [[cancelledGate]] }],
    ["malformed queue branch evidence", { ...queueWithPr, queueRuns: [{ ...queueRun, head_branch: null }] }],
    ["malformed queue attempt ID", { ...queueWithPr, queueRuns: [{ ...queueRun, run_attempt: "2" }] }],
    ["duplicate queue run IDs", { ...queueWithPr, queueRuns: [queueRun, { ...queueRun, run_attempt: 3 }] }],
    ["malformed queue job entry alongside the gate", { ...queueWithPr, queueJobs: [[gate, {}]] }],
    ["queue jobs response is incomplete", { ...queueWithPr, queueJobCount: 2 }],
    ["queue runs response exceeds its limit", { ...queueWithPr, queueRunCount: 101 }],
    ["merged PR qualifies without a queue run", successfulPr, prPassed],
    ["neither path has evidence", {}],
    ["PR merged as a different commit", { ...successfulPr, prs: [[{ ...pr, merge_commit_sha: head }]] }],
    ["PR to a non-main branch", { ...successfulPr, prs: [[{ ...pr, base: { ...pr.base, ref: "dev" } }]] }],
    ["PR to another repository", { ...successfulPr, prs: [[{ ...pr, base: { ...pr.base, repo: { full_name: "example/fork" } } }]] }],
    ["closed PR without a merge", { ...successfulPr, prs: [[{ ...pr, merged_at: null }]] }],
    ["non-closed PR with merge metadata", { ...successfulPr, prs: [[{ ...pr, state: "open" }]], invalidPr: true }],
    ["draft PR", { ...successfulPr, prs: [[{ ...pr, draft: true }]] }],
    ["PR head repository is null", { ...successfulPr, prs: [[{ ...pr, head: { ...pr.head, repo: null } }]], invalidPr: true }],
    ["PR head repository name is empty", { ...successfulPr, prs: [[{ ...pr, head: { ...pr.head, repo: { full_name: "" } } }]], invalidPr: true }],
    ["PR head ref is not a string", { ...successfulPr, prs: [[{ ...pr, head: { ...pr.head, ref: 1 } }]], invalidPr: true }],
    ["PR number is not numeric in the API", { ...successfulPr, prs: [[{ ...pr, number: "1" }]], invalidPr: true }],
    ["ambiguous merged PRs across pages", { ...successfulPr, prs: [[pr], [{ ...pr, number: 2 }]] }],
    ["PR run of a different head", { ...successfulPr, prRuns: [{ ...prRun, head_sha: sha }] }],
    ["PR run from a different base repository", { ...successfulPr, prRuns: [{ ...prRun, repository: { full_name: "example/fork" } }] }],
    ["PR run from a different head repository", { ...successfulPr, prRuns: [{ ...prRun, head_repository: { full_name: "example/fork" } }] }],
    ["PR run from a different head branch", { ...successfulPr, prRuns: [{ ...prRun, head_branch: "another-feature" }] }],
    ["PR run for the same head on a different PR", { ...successfulPr, prRuns: [wrongPrRun] }],
    ["newer wrong PR run cannot replace the matching run", { ...successfulPr, prRuns: [prRun, { ...wrongPrRun, id: 235 }] }, prPassed],
    ["PR run lacks reusable workflow evidence", { ...successfulPr, prRuns: [{ ...prRun, referenced_workflows: undefined }] }],
    ["PR run has malformed reusable workflow evidence", { ...successfulPr, prRuns: [{ ...prRun, referenced_workflows: { 0: prWorkflow } }] }],
    ["PR run references a noncanonical reusable workflow", { ...successfulPr, prRuns: [{ ...prRun,
      referenced_workflows: [{ ...prWorkflow, path: prWorkflow.path.replace(repo, "example/fork") }] }] }],
    ["PR runs response is incomplete", { ...successfulPr, prRunCount: 101 }],
    ["PR jobs response is incomplete", { ...successfulPr, prJobCount: 2 }],
    ["in-progress PR run with a passing gate", { ...successfulPr, prRuns: [{ ...prRun, status: "in_progress" }] }, prPassed],
    ["in-progress PR gate", { ...successfulPr, prRuns: [{ ...prRun, status: "in_progress" }], prJobs: [[pendingGate]] }],
    ["failed latest PR gate with a passing previous attempt", { ...successfulPr, prJobs: [[failedGate]] }],
    ["missing PR gate", { ...successfulPr, prJobs: [[]] }],
    ["duplicate PR gates", { ...successfulPr, prJobs: [[gate, gate]] }],
    ["PR lookup fails", { ...successfulPr, prs: null }],
    ["non-canonical execution repository", { ...successfulPr, repository: "example/fork" }],
    ["non-main push", { ...successfulPr, ref: "refs/heads/dev" }],
    ["non-push event", { ...successfulPr, event: "workflow_dispatch" }],
  ]) {
    const result = await runAdmission(overrides);
    assert.equal(result.status === 0, expected !== "", `${label}: ${result.stderr}`);
    if (overrides.noPrLookup) assert(!result.calls.includes("associated-prs"), label);
    if (overrides.invalidPr) assert.match(result.stderr, /Invalid merged main PR metadata/u, label);
    assert.equal(result.writtenSummary, expected, label);
  }

  const serverError = "gh: Server Error (HTTP 502)";
  const transportError = 'Get "https://api.github.com/example": net/http: TLS handshake timeout';
  const queuePath = ["queue-runs", "queue-jobs"];
  const prPath = ["queue-runs", "associated-prs", "pr-runs", "pr-jobs"];
  const retryBackoffs = [2, 4, 8, 16];
  const queueRetryCalls = backoffs => ["queue-runs", ...backoffs.flatMap(delay => [`sleep ${delay}`, "queue-runs"])];
  for (const [endpoint, diagnostic, overrides, path, expected] of [
    ["queue-runs", serverError, queueWithPr, queuePath, queuePassed],
    ["queue-jobs", serverError, queueWithPr, queuePath, queuePassed],
    ["associated-prs", serverError, successfulPr, prPath, prPassed],
    ["pr-runs", transportError, successfulPr, prPath, prPassed],
    ["pr-jobs", serverError, successfulPr, prPath, prPassed],
  ]) {
    await t.test(`recovers from a transient error on ${endpoint}`, async () => {
      const result = await runAdmission(overrides, {
        FAILURE_ENDPOINT: endpoint, FAILURE_STATUS: "1", FAILURE_COUNT: "1",
        FAILURE_DIAGNOSTIC: diagnostic, FAILURE_BODY: "synthetic failed response body",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.writtenSummary, expected);
      assert.deepEqual(result.calls, path.flatMap(call => call === endpoint ? [call, "sleep 2", call] : [call]));
      assert.doesNotMatch(result.stdout + result.stderr, /synthetic failed response body|Server Error|api\.github\.com/u);
    });
  }

  await t.test("recovers on the fifth attempt after four HTTP 502 responses", async () => {
    const result = await runAdmission(queueWithPr, {
      FAILURE_ENDPOINT: "queue-runs", FAILURE_STATUS: "1", FAILURE_COUNT: "4", FAILURE_DIAGNOSTIC: serverError,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.writtenSummary, queuePassed);
    assert.deepEqual(result.calls, [...queueRetryCalls(retryBackoffs), "queue-jobs"]);
    assert.match(result.stderr, /GitHub API attempt 4\/5 failed \(HTTP 502\)/u);
  });

  await t.test("stops before a retry that cannot fit the delay, timeout and kill grace", async () => {
    const result = await runAdmission(queueWithPr, {
      FAILURE_ENDPOINT: "queue-runs", FAILURE_STATUS: "124", FAILURE_COUNT: "5",
      FAILURE_DIAGNOSTIC: "", FAILURE_BODY: "", FAKE_BACKOFF_OVERRUN: "69",
    });
    assert.notEqual(result.status, 0);
    assert.equal(result.writtenSummary, "");
    // With 24 seconds left, the 4-second delay and 20-second timeout leave no kill grace.
    assert.deepEqual(result.calls, queueRetryCalls([2]));
    assert.match(result.stderr, /GitHub API read stopped before the admission deadline/u);
  });

  for (const [label, status, diagnostic, backoffs, body] of [
    ["five consecutive HTTP 502 responses", "1", serverError, retryBackoffs],
    ["exhausted timeouts", "124", "", retryBackoffs],
    ["HTTP 403 even with a transport diagnostic", "1", `gh: Forbidden (HTTP 403)\n${transportError}`, []],
    ["HTTP 404", "1", "gh: Not Found (HTTP 404)", []],
    ["HTTP 302", "1", "gh: Found (HTTP 302)", []],
    ["unknown CLI error", "1", "gh: invalid option", []],
    ["invalid JSON", "0", "", [], "{invalid"],
    ["incomplete JSON evidence", "0", "", [], runList([], 1)],
  ]) {
    await t.test(`fails closed on ${label}`, async () => {
      const result = await runAdmission(queueWithPr, {
        FAILURE_ENDPOINT: "queue-runs", FAILURE_STATUS: status, FAILURE_COUNT: "5",
        FAILURE_DIAGNOSTIC: diagnostic, FAILURE_BODY: body ?? "",
      });
      assert.notEqual(result.status, 0);
      assert.equal(result.writtenSummary, "");
      assert.deepEqual(result.calls, queueRetryCalls(backoffs));
    });
  }
});

test("main alias updates report independently and use the exact successful CI attempt's manifest", async t => {
  const workflow = parse(await read(".github/workflows/main-image-aliases.yml"));
  const { aliases } = workflow.jobs;
  assert.deepEqual(workflow.on, { workflow_run: { workflows: ["ci"], types: ["completed"], branches: ["main"] } });
  assert.match(aliases.if, /github\.repository == 'WasalX\/wasalx-platform'/u);
  assert.match(aliases.if, /head_repository\.full_name == github\.repository/u);
  assert.match(aliases.if, /path == '\.github\/workflows\/ci\.yml'/u);
  assert.match(aliases.if, /event == 'push'/u);
  assert.match(aliases.if, /head_branch == 'main'/u);
  assert.match(aliases.if, /conclusion == 'success'/u);
  assert.deepEqual(aliases.concurrency, { group: "release-main", "cancel-in-progress": false, queue: "max" });
  assert.equal(aliases["continue-on-error"], undefined);
  assert.deepEqual(aliases.steps.find(step => step.uses?.startsWith("actions/checkout@")).with,
    { ref: "${{ github.sha }}", "fetch-depth": 0, "persist-credentials": false });
  const resolve = aliases.steps.find(step => step.id === "artifact");
  const download = aliases.steps.find(step => step.uses?.startsWith("actions/download-artifact@"));
  assert.deepEqual(download.with,
    { "artifact-ids": "${{ steps.artifact.outputs.id }}", path: "${{ runner.temp }}/publication",
      "github-token": "${{ github.token }}", "run-id": "${{ github.event.workflow_run.id }}" });
  const validate = aliases.steps.find(step => step.id === "publication");
  assert.equal(validate.run,
    'python3 scripts/release/advance-main-image-aliases.py --validate-only "$RUNNER_TEMP/publication/images-manifest.json"');
  assert(aliases.steps.indexOf(resolve) < aliases.steps.indexOf(download));
  assert(aliases.steps.indexOf(download) < aliases.steps.indexOf(validate));
  assert.deepEqual(aliases.steps.slice(aliases.steps.indexOf(validate) + 1).map(step => step.if),
    Array(4).fill("steps.publication.outputs.ready == 'true'"));
  const install = aliases.steps.findIndex(step => step.uses === cosignAction);
  assert(aliases.steps.indexOf(validate) < install && install < aliases.steps.length - 1);
  assert.equal(aliases.steps.at(-1).run,
    'python3 scripts/release/advance-main-image-aliases.py "$RUNNER_TEMP/publication/images-manifest.json"');
  assert.equal(aliases.steps.at(-1)["continue-on-error"], undefined);

  const { manifest } = parse(await read(".github/workflows/branch-image.yml")).jobs;
  const receiptDownload = manifest.steps.find(step => step.id === "download-image-published");
  assert.equal(manifest.permissions.actions, "read");
  assert.deepEqual(receiptDownload.env, { GH_TOKEN: "${{ github.token }}" });
  assert.equal(receiptDownload.run, "python3 scripts/release/images-by-digest.py download-receipts --records records");
  assert.equal(manifest.steps[manifest.steps.indexOf(receiptDownload) + 1].run,
    "python3 scripts/release/images-by-digest.py assemble --records records --output images-manifest.json");
  const report = manifest.steps.find(step => step.id === "complete").run;
  const attest = manifest.steps.find(step => step.id === "attest-compose");
  const verify = manifest.steps.find(step => step.name === "Verify the DEV Compose bundle before publication");
  const bind = manifest.steps.find(step => step.name === "Bind manifest bytes to this publishing attempt");
  const upload = manifest.steps.find(step => step.with?.name === "images-manifest");
  const proof = manifest.steps.find(step => step.with?.name === "dev-compose-attestation");
  assert.deepEqual(attest.with, { "subject-path": "dev-compose.json" });
  assert.equal(verify.env.ATTESTATION_BUNDLE, "${{ steps.attest-compose.outputs.bundle-path }}");
  assert.match(verify.run, /verify_published_subject dev-compose\.json "\$GITHUB_SHA"/u);
  assert(manifest.steps.indexOf(attest) < manifest.steps.indexOf(verify));
  assert.equal(proof.with.path, "dev-compose.sigstore.json");
  assert(manifest.steps.indexOf(verify) < manifest.steps.indexOf(proof));
  assert(manifest.steps.indexOf(proof) < manifest.steps.indexOf(upload));
  assert.equal(upload.with.name, "images-manifest");
  assert.deepEqual(upload.with.path.trim().split("\n"), ["images-manifest.json", "images-manifest-attempt.json", "dev-compose.json"]);
  assert(manifest.steps.indexOf(bind) < manifest.steps.indexOf(upload));
  const directory = await mkdtemp(join(tmpdir(), "wasalx-publication-outcome-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const commit = "a".repeat(40);
  for (const publicationComplete of [true, false]) {
    const summary = join(directory, String(publicationComplete));
    const output = summary + ".output";
    const manifestPath = join(directory, "images-manifest.json");
    const raw = JSON.stringify({ commit, publicationComplete }, null, 2) + "\n";
    await writeFile(manifestPath, raw);
    const compose = JSON.stringify({ model: {} });
    await writeFile(join(directory, "dev-compose.json"), compose);
    const binding = runWorkflowScript(bind.run, { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" }, directory);
    assert.equal(binding.status, 0, binding.stderr);
    assert.equal(await readFile(manifestPath, "utf8"), raw);
    assert.deepEqual(JSON.parse(await readFile(join(directory, "images-manifest-attempt.json"), "utf8")), {
      runId: "123", runAttempt: "2", manifestSha256: "sha256:" + createHash("sha256").update(raw).digest("hex"),
      composeSha256: "sha256:" + createHash("sha256").update(compose).digest("hex"),
    });
    const result = runWorkflowScript(report, {
      GITHUB_SHA: commit, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
    }, directory);
    assert.equal(result.status, 0, result.stderr);
    assert.equal((await readFile(output, "utf8")).trim(), `complete=${publicationComplete}`);
    assert.equal((await readFile(summary, "utf8")).trim(),
      `Immutable image publication complete for \`${commit}\`: ${publicationComplete}`);
  }
  const wrongSource = runWorkflowScript(report, {
    GITHUB_SHA: "b".repeat(40), GITHUB_OUTPUT: join(directory, "wrong.output"),
    GITHUB_STEP_SUMMARY: join(directory, "wrong.summary"),
  }, directory);
  assert.notEqual(wrongSource.status, 0);

  const output = join(directory, "artifact.output");
  const available = { id: 412, name: "images-manifest", expired: false };
  for (const artifacts of [[], [available], [available, { ...available, id: 413 }], [{ ...available, expired: true }]]) {
    await writeFile(output, "");
    const result = runWorkflowScript(`gh() {
      [[ "$*" == 'api repos/WasalX/wasalx-platform/actions/runs/123/artifacts?name=images-manifest' ]] || return 1
      printf '%s' "$ARTIFACTS"
    }\n${resolve.run}`, {
      SOURCE_RUN: "123", GITHUB_REPOSITORY: "WasalX/wasalx-platform", GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: join(directory, "artifact.summary"),
      ARTIFACTS: JSON.stringify({ total_count: artifacts.length, artifacts }),
    }, directory);
    const accepted = artifacts.length === 1 && !artifacts[0].expired;
    assert.equal(result.status, accepted ? 0 : 1, result.stderr);
    assert.equal(await readFile(output, "utf8"), accepted ? "id=412\n" : "");
  }
});

test("Tier 1 PR portal HTTP job builds and checks bundle budget and security headers when selected", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { jobs: mainFast } = parse(await read(".github/workflows/main-fast.yml"));
  const { changes, "portal-http": portalHttp, "ci-gate": gate } = jobs;
  assert.equal(
    changes.outputs["portal-http"],
    "${{ (steps.selection.outputs.full == 'false' && steps.selection.outputs.portal-http == 'false') && 'false' || 'true' }}",
  );
  assert.ok(portalHttp, "ci.yml must define a portal-http job");
  assert.equal(portalHttp.needs, "changes");
  assert.equal(
    portalHttp.if,
    "${{ !cancelled() && github.event_name == 'pull_request' && (needs.changes.result != 'success' || needs.changes.outputs.portal-http != 'false') }}",
  );
  assert.deepEqual(portalHttp.concurrency, { group: "wasalx-pr-app-6", queue: "max" });
  assert.equal(portalHttp["runs-on"], "ubuntu-24.04");
  assert.equal(portalHttp["continue-on-error"], undefined);
  assert.deepEqual(
    portalHttp.steps.filter(step => step.run).map(step => step.run),
    mainFast["build-integration"].steps.filter(step => step.run).map(step => step.run),
  );
  for (const step of portalHttp.steps) {
    assert.equal(step.if, undefined);
    assert.equal(step["continue-on-error"], undefined);
  }
  assert(gate.needs.includes("portal-http"));
});

test("PR infrastructure validation selects affected paths and runs on diff errors", async t => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const { "infra-validate": job, "ci-gate": gate, changes } = jobs;
  assert(!Object.hasOwn(jobs, "terraform-test"));
  assert.equal(job.needs, "changes");
  assert.equal(job.if, "${{ !cancelled() && (github.event_name == 'schedule' || " + fullDispatch +
    " || ((" + ciDiffEvents + ") && (needs.changes.result != 'success' || needs.changes.outputs.infra != 'false'))) }}");
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.deepEqual(job.steps.slice(-3).map(({ run, if: condition }) => [run, condition]), [
    ["timeout --verbose --kill-after=2s 25s bash scripts/validate-infra.sh --prepare-tools-only", undefined],
    ["bash scripts/validate-infra.sh", undefined],
    ["bash scripts/validate-infra.sh --terraform-test-only", undefined],
  ]);
  assert(gate.needs.includes("infra-validate"));
  assert.equal(changes.outputs.infra, "${{ (steps.selection.outputs.full == 'true' || steps.selection.outputs.infra == 'true') && 'true' || steps.infra.outputs.needed }}");
  const paths = [
    "infra/helm/", "infra/terraform/", ":(glob)scripts/validate-*", "scripts/release/fetch-verified-asset.sh",
    "compose.full.yaml", "tests/fixtures/production-backup-alerts.yaml", "tests/secret-adapter-readiness.test.rb",
    "docs/runbooks/alert-response.md", "infra/docker/full/prometheus/alerts.yaml", ".github/workflows/ci.yml",
  ].join(" ");
  const directory = await mkdtemp(join(tmpdir(), "wasalx-infra-validate-changes-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const detector = changes.steps.find(step => step.id === "infra");
  assert.equal(detector.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  for (const [base, status, needed] of [["HEAD^1", 0, false], ["HEAD^1", 1, true], ["HEAD^1", 128, true], ["", 0, true]]) {
    const outputFile = join(directory, `infra-${base ? status : "empty"}`);
    const result = runWorkflowScript(`git() {
  test "$*" = "diff --quiet --no-ext-diff --no-renames HEAD^1 HEAD -- $DIFF_PATHS" || exit 99
  return "$DIFF_STATUS"
}
${detector.run}`, {
      GITHUB_OUTPUT: outputFile.replaceAll("\\", "/"), DIFF_PATHS: paths, DIFF_STATUS: String(status), BASE: base,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal((await readFile(outputFile, "utf8")).trim(), `needed=${needed}`);
  }
});

test("fixture-only PRs select dependency lanes and fail closed on an unmapped helper", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ci-selection-fixtures-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: directory, encoding: "utf8", windowsHide: true,
  }).trim();
  git("init", "--quiet");
  const portal = "tests/support/workspace-picker.fixture.mjs";
  const zammad = "tests/fixtures/zammad-ticket-template-fixture.mjs";
  const preload = "tests/helpers/operator-input-fixtures.mjs";
  const unmapped = "tests/helpers/unmapped.fixture.mjs";
  const workflow = ".github/workflows/zammad-compatibility.yml";
  const actionPaths = ["ci-pnpm", "zammad-compat-image", "ci-buildx"]
    .map(name => `.github/actions/${name}/action.yml`);
  for (const [path, contents] of Object.entries({
    "package.json": await read("package.json"),
    [workflow]: await read(workflow),
    ...Object.fromEntries(await Promise.all(actionPaths.map(async path => [path, await read(path)]))),
    "tests/multitenant-e2e.test.mjs": 'import "./support/workspace-picker.fixture.mjs";\n',
    "tests/zammad-image-browser-compat.test.mjs": 'import "./fixtures/zammad-ticket-template-fixture.mjs";\n',
    [portal]: "export const fixture = true;\n",
    [zammad]: "export const fixture = true;\n",
    [preload]: "export const fixture = true;\n",
    [unmapped]: "export const fixture = true;\n",
  })) {
    await mkdir(join(directory, posix.dirname(path)), { recursive: true });
    await writeFile(join(directory, path), contents);
    git("add", "--", path);
  }
  git("commit", "--quiet", "-m", "Seed the fixture dependencies");

  for (const [fixture, lanes] of [
    [portal, ["integration"]],
    [zammad, ["zammad"]],
    [preload, ["integration", "zammad"]],
    [unmapped, []],
  ]) {
    await t.test(fixture, async () => {
      const base = git("rev-parse", "HEAD");
      await writeFile(join(directory, fixture), "updated fixture\n");
      git("add", "--", fixture);
      const tree = git("write-tree");
      const feature = git("commit-tree", tree, "-p", base, "-m", "Modify the fixture");
      git("update-ref", "HEAD", git("commit-tree", tree, "-p", base, "-p", feature, "-m", "PR test merge"));
      assert.equal(git("diff", "--name-status", base, "HEAD"), "M\t" + fixture);

      const selection = planSelection("pull_request", base, directory);
      assert.equal(selection.full, lanes.length === 0, selection.reason);
      assert.equal(selection.checks, true);
      assert.deepEqual(Object.keys(selection.lanes).filter(key => selection.lanes[key]), lanes);
      if (lanes.length === 0) assert.equal(selection.reason, "unmapped input (" + fixture + ")");
    });
  }
});

function assertRequiredZammadStep(step) {
  assert(step, "The Zammad check must exist");
  assert(!Object.hasOwn(step, "if"), "The Zammad check must use the default step condition");
  assert(!Object.hasOwn(step, "continue-on-error"), "The Zammad check must propagate failures");
}

test("Zammad sidebar harness guard rejects skip and error-suppression directives", () => {
  assert.throws(() => assertRequiredZammadStep({ if: "${{ false }}" }), /default step condition/u);
  assert.throws(() => assertRequiredZammadStep({ "continue-on-error": true }), /propagate failures/u);
});

test("Zammad compatibility gates CI and reuses the same job on the nightly schedule", async t => {
  const workflow = ".github/workflows/zammad-compatibility.yml";
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const nightly = parse(await read(".github/workflows/nightly-install.yml"));
  const compatibility = parse(await read(workflow));
  const job = jobs["zammad-compatibility"];
  assert.equal(job.needs, "changes");
  assert.equal(job.if, fullSuiteCondition);
  assert.equal(job.uses, `./${workflow}`);
  assert(jobs["ci-gate"].needs.includes("zammad-compatibility"));
  assert(nightly.on.schedule.length > 0);
  assert.equal(nightly.jobs["zammad-compatibility"].uses, job.uses);
  assert.match(nightly.jobs["zammad-compatibility"].if, /github\.event_name == 'schedule'/u);
  assert(Object.hasOwn(compatibility.on, "workflow_call"));
  assert.deepEqual(compatibility.permissions, { contents: "read" });
  const { compatibility: shards, "source-checks": source, "database-upgrade": upgrade } = compatibility.jobs;
  assert.deepEqual(shards.strategy, { "fail-fast": false, "max-parallel": 2, matrix: {
    part: ["browser", "native"],
    exclude: "${{ fromJSON(inputs.browser-only && '[{\"part\":\"native\"}]' || '[]') }}",
  } });
  assert.deepEqual(matrixRows(shards.strategy.matrix, { "inputs.browser-only": true }), [{ part: "browser" }]);
  assert.deepEqual(matrixRows(shards.strategy.matrix, { "inputs.browser-only": false }), [{ part: "browser" }, { part: "native" }]);
  assert.deepEqual(upgrade.strategy, { matrix: { part: ["upgrade"] } });
  assert.equal(upgrade.needs, "source-checks");
  assert.equal(upgrade.if, "${{ !cancelled() && !inputs.browser-only }}");
  assert.equal(upgrade["runs-on"], shards["runs-on"]);
  assert.equal(upgrade["continue-on-error"], undefined);
  assert.deepEqual(upgrade.steps, shards.steps);
  const part = shards.steps.find(step => runsFile(step.run ?? "", zammadBrowserSpec));
  const outbound = source.steps.find(step => runsFile(step.run ?? "", "tests/outbound-media.test.mjs"));
  assertRequiredZammadStep(part);
  assertRequiredZammadStep(outbound);
  assert.equal(part.env.WASALX_ZAMMAD_COMPATIBILITY_PART, "${{ matrix.part }}");

  for (const [lane, check] of [[shards, part], [source, outbound]]) {
    assert.equal(lane["runs-on"], "ubuntu-24.04");
    assert.equal(lane.needs, undefined);
    assert.equal(lane.if, lane === source ? "${{ !inputs.browser-only }}" : undefined);
    assert.equal(lane["continue-on-error"], undefined);
    const steps = lane.steps;
    const pnpm = steps.find(step => step.id === "pnpm" && step.uses === "./.github/actions/ci-pnpm");
    const build = steps.find(step => step.uses === "./.github/actions/ci-pnpm" && step.with?.task === "build");
    assertRequiredZammadStep(pnpm);
    assertRequiredZammadStep(build);
    assert(steps.indexOf(pnpm) < steps.indexOf(build) && steps.indexOf(build) < steps.indexOf(check),
      "Zammad tests import built workspace packages");
    assert.equal(build.with["dependency-key"], "${{ steps.pnpm.outputs.dependency-key }}");
  }
  const steps = source.steps;
  const fetch = steps.findIndex(step => /^pnpm run zammad:fetch$/mu.test(step.run ?? ""));
  const install = steps.findIndex(step => step["working-directory"] === ".zammad-addon/tests/zammad-sidebar-component"
    && step.run === 'bash "$GITHUB_WORKSPACE/.github/actions/ci-pnpm/bootstrap.sh" >/dev/null\n'
      + "COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile\n");
  const harness = steps.findIndex(step => runsFile(step.run ?? "", "tests/zammad-sidebar-component-harness.test.mjs"));
  assert(fetch >= 0 && fetch < install && install < harness);
  assertRequiredZammadStep(steps[install]);
  assertRequiredZammadStep(steps[harness]);
  const manifest = JSON.parse(await read("infra/docker/full/zammad/typecheck-upstream.json"));
  const dockerfile = (await read("infra/docker/Dockerfile.zammad")).replaceAll("\r\n", "\n");
  assert.match(manifest.revision, /^[a-f0-9]{40}$/u);
  assert(dockerfile.includes("FROM archive-tools AS typecheck-source\n"
    + "RUN sh /usr/local/bin/fetch-source-archive zammad/zammad " + manifest.revision));
  assert.match(dockerfile, /[a-f0-9]{64} \/source\/app\/frontend app\/frontend/u);
  assert.match(dockerfile, /^FROM \$\{ZAMMAD_BASE_IMAGE\} AS zammad-base$/mu);
  assert.match(dockerfile, /^COPY --from=zammad-base \/opt\/zammad\/package\.json \/tmp\/zammad-package\.json$/mu);
  assert.match(dockerfile, /^COPY --chown=1000:1000 --from=node-toolchain \/usr\/local\/share\/corepack \/usr\/local\/share\/corepack$/mu);
  assert.match(dockerfile, /^ENV COREPACK_HOME=\/usr\/local\/share\/corepack COREPACK_ENABLE_NETWORK=0$/mu);
  const bootstrap = dockerfile.match(/^RUN <<'PNPM'\n([\s\S]*?)\nPNPM$/mu)?.[1];
  assert(bootstrap?.includes("/tmp/zammad-package.json"));
  const script = `
corepack() { printf '%s\\n' "$*"; }
timeout() {
  test "$1" = '--kill-after=2s'
  case "$2 $3 $4" in
    '5s corepack enable' | '20s corepack install' | '5s pnpm --version') ;;
    *) return 99 ;;
  esac
  shift 2
  "$@"
}
pnpm() {
  test "$COREPACK_ENABLE_NETWORK" = 0
  printf '%s\\n' "$PNPM_VERSION"
}
` + bootstrap.replace("/tmp/zammad-package.json", '"$PIN_MANIFEST"');
  const directory = await mkdtemp(join(tmpdir(), "zammad-toolchain-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(job.with, undefined);
  assert.deepEqual(compatibility.on, { workflow_call: { inputs: {
    "browser-only": { description: "Run the browser leg for advisory PR evidence.", type: "boolean", default: false },
  } } });
  const pinManifest = join(directory, "package.json").replaceAll("\\", "/");
  const version = "11.21.0";
  for (const packageManager of [undefined, "yarn@1.0.0", "pnpm@latest", "pnpm@11.21.0+sha512.00"]) {
    await writeFile(pinManifest, JSON.stringify({ packageManager }));
    const rejected = runWorkflowScript(script, { PIN_MANIFEST: pinManifest, PNPM_VERSION: version });
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, "", "Reject the upstream pin before invoking Corepack");
    assert.match(rejected.stderr, /Zammad packageManager must pin a pnpm release/u);
  }
  const packageManager = `pnpm@${version}+sha512.${"a".repeat(128)}`;
  await writeFile(pinManifest, JSON.stringify({ packageManager }));
  for (const [reported, status] of [["11.21.1", 1], [version, 0]]) {
    const result = runWorkflowScript(script, { PIN_MANIFEST: pinManifest, PNPM_VERSION: reported });
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/u), ["enable", `install --global ${packageManager}`]);
  }
  assert.match(dockerfile, /^FROM zammad-base AS package-source$/mu);
  const typecheck = dockerfile.split(/^RUN /mu).find(run => run.includes("pnpm lint:ts"));
  assert(dockerfile.includes("COPY --chown=1000:1000 --from=typecheck-source /source/ /tmp/typecheck-upstream/"));
  assert.match(typecheck, /prepare-zammad-typecheck\.mjs restore \/opt\/zammad \/tmp\/typecheck-upstream\.json \/tmp\/typecheck-upstream [\s\S]+rm -rf \/tmp\/typecheck-upstream[\s\S]+pnpm lint:ts[\s\S]+prepare-zammad-typecheck\.mjs remove/u);
});

test("advisory Zammad browser evidence uses verified selection and the measured compatibility leg", async () => {
  const { on, jobs } = parse(await read(".github/workflows/zammad-browser-evidence.yml"));
  const { jobs: tierOne } = parse(await read(".github/workflows/ci.yml"));
  assert.deepEqual(on, { pull_request: { types: ["opened", "synchronize", "reopened", "closed"] } });
  const select = jobs["select-zammad-browser"];
  assert.equal(select.if, "github.event.action != 'closed'");
  assert.deepEqual(select.steps[0].with, { "fetch-depth": 2, "persist-credentials": false });
  assert.deepEqual(select.steps[1], { id: "selection", env: { BASE: "HEAD^1" }, run: "node scripts/ci-selection.mjs" });
  assert.equal(select.outputs.needed, "${{ steps.selection.outputs.full == 'false' && steps.selection.outputs.zammad == 'false' && 'false' || 'true' }}");
  const browser = jobs["zammad-browser"];
  assert.equal(browser.needs, "select-zammad-browser");
  assert.equal(browser.if, "${{ !cancelled() && github.event.action != 'closed' && needs.select-zammad-browser.outputs.needed != 'false' }}");
  assert.equal(browser.uses, tierOne["zammad-compatibility"].uses);
  assert.deepEqual(browser.permissions, tierOne["zammad-compatibility"].permissions);
  assert.deepEqual(browser.with, { "browser-only": true });
  assert(!Object.hasOwn(tierOne, "zammad-browser"));
});

test("Zammad browser compatibility prepares Chromium without Ubuntu package downloads", async t => {
  const { jobs } = parse(await read(".github/workflows/zammad-compatibility.yml"));
  const steps = jobs.compatibility.steps;
  for (const step of steps) {
    assert.doesNotMatch(step.run ?? "", /\b(?:apt-get|install-deps)\b/u,
      "Zammad Chromium setup must not fetch Ubuntu packages during compatibility runs");
    assert.notEqual(step.uses, "./.github/actions/ci-chromium", "The pinned runtime supplies Chromium itself");
  }

  const prepare = steps.find(step => step.name === "Prepare pinned Zammad Chromium runtime");
  assert(prepare, "The browser lane must prepare the pinned Playwright runtime");
  assert.equal(prepare.if, "matrix.part == 'browser'");
  assert.equal(prepare["timeout-minutes"], 7);
  assert.equal(prepare["continue-on-error"], undefined);
  const scenario = steps.find(step => runsFile(step.run ?? "", zammadBrowserSpec));
  assert.equal(scenario.run, `exec node --experimental-test-isolation=none --test ${zammadBrowserSpec}`);
  assert(steps.indexOf(prepare) < steps.indexOf(scenario));
  assert.equal(scenario.env.WASALX_ZAMMAD_PINNED_BROWSER, "${{ matrix.part == 'browser' && '1' || '' }}");

  const directory = await mkdtemp(join(tmpdir(), "zammad-chromium-prepare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const githubEnv = join(directory, "github-env");
  const { mirror, source } = playwrightFixtureImage();
  const registry = parse(await read("compose.full.yaml"), { logLevel: "silent" });
  assert.equal(source, registry["x-ci-fixture-mirrors"]["playwright-runtime"].source);
  await writeFile(join(directory, "docker"), '#!/usr/bin/env bash\n[[ "$#" == 2 && "$1" == pull && "$2" == "$EXPECTED_MIRROR" ]]\n', { mode: 0o700 });
  for (const tool of ["apt", "apt-get", "pnpm", "sudo"]) {
    await writeFile(join(directory, tool), '#!/usr/bin/env bash\necho "Live package installation is forbidden" >&2\nexit 97\n', { mode: 0o700 });
  }
  const env = { PATH: directory + delimiter + process.env.PATH, GITHUB_ENV: githubEnv, EXPECTED_MIRROR: mirror };
  const old = runWorkflowScript("bash -c 'pnpm exec playwright install-deps chromium'", env, repository);
  assert.equal(old.status, 97);
  assert.match(old.stderr, /Live package installation is forbidden/u);
  const result = runWorkflowScript(prepare.run, env, repository);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(githubEnv, "utf8"), `WASALX_CI_PLAYWRIGHT_IMAGE=${mirror}\n`);
});

test("PostgreSQL coverage requires an exact report from every shard", async t => {
  assert.deepEqual(parsePostgresShardArgs(["--shard", "3/4", "--report", "report.json"]), { shard: 3, report: "report.json" });
  for (const selection of ["0/4", "5/4", "1/3", "1/4x"]) assert.throws(() => parsePostgresShardArgs(["--shard", selection]));
  const directory = await mkdtemp(join(tmpdir(), "postgres-scenario-coverage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const report = (index, scenarios) => writeFile(join(directory, "postgres-shard-" + index + ".json"),
    JSON.stringify({ shard: index, scenarios }));
  for (const [index, names] of postgresScenarioGroups.entries()) await report(index + 1, names);
  assert.equal(await verifyPostgresReports(directory), postgresScenarioGroups.flat().length);
  const [first, second] = postgresScenarioGroups;
  await report(1, first.slice(1));
  await assert.rejects(verifyPostgresReports(directory), /coverage in PostgreSQL shard 1/u);
  await report(1, [...first, first[0]]);
  await assert.rejects(verifyPostgresReports(directory), /coverage in PostgreSQL shard 1/u);
  await report(1, [...first.slice(1), second[0]]);
  await assert.rejects(verifyPostgresReports(directory), /coverage in PostgreSQL shard 1/u);
  await rm(join(directory, "postgres-shard-1.json"));
  await assert.rejects(verifyPostgresReports(directory), /one report from each PostgreSQL shard/u);
});

test("PR unit selection catches a hidden transitive regression and falls back on shared inputs", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wasalx-unit-selection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    ...args], { cwd: directory, encoding: "utf8", windowsHide: true }).trim();
  const [affected, dynamic, unrelated] = ["tests/affected.test.mjs", "tests/dynamic.test.mjs", "tests/unrelated.test.mjs"];
  const all = [affected, dynamic, unrelated];
  const files = {
    "lib/leaf.mjs": "export const answer = 42;\n",
    "lib/public.mjs": "export { answer } from './leaf.mjs';\n",
    "lib/unreached.mjs": "export const unused = 42;\n",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "tsconfig.json": "{}\n",
    ".github/workflows/ci.yml": "name: fixture\n",
    "tests/fixtures/shared.mjs": "export const fixture = true;\n",
    [affected]: "import assert from 'node:assert/strict'; import test from 'node:test'; "
      + "import { answer } from '../lib/public.mjs'; test('hidden transitive regression', () => assert.equal(answer, 42));\n",
    [dynamic]: "const path = '../lib/leaf.mjs'; await import(path);\n",
    [unrelated]: "import test from 'node:test'; test('unrelated test', () => {});\n",
  };
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(join(directory, file), contents);
  }
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const select = event => selectUnitFiles(all, { event, cwd: directory });
  assert.match(select("pull_request").reason, /merge base unavailable/u);

  function mergeFixture() {
    git("add", ".");
    const tree = git("write-tree");
    const head = git("commit-tree", tree, "-p", base, "-m", "feature");
    git("update-ref", "HEAD", git("commit-tree", tree, "-p", base, "-p", head, "-m", "PR test merge"));
  }

  await writeFile(join(directory, "lib/leaf.mjs"), "export const answer = 41;\n");
  mergeFixture();
  assert.deepEqual(select("pull_request").files, [affected, dynamic]);
  assert.deepEqual([1, 2].flatMap(shard => shardFiles(select("pull_request").files, shard, 2)).sort(), [affected, dynamic]);
  for (const event of ["push", "merge_group", "workflow_dispatch", "release"]) {
    assert.deepEqual(select(event).files, all);
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const red = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1", ...select("pull_request").files],
    { cwd: directory, env, encoding: "utf8", windowsHide: true });
  assert.equal(red.status, 1, red.error?.message ?? red.stderr);
  assert.match(red.stdout, /not ok \d+ - hidden transitive regression/u);
  assert.doesNotMatch(red.stdout, /unrelated test/u);

  await writeFile(join(directory, "lib/leaf.mjs"), files["lib/leaf.mjs"]);
  for (const file of ["pnpm-lock.yaml", "tsconfig.json", ".github/workflows/ci.yml", "tests/fixtures/shared.mjs", "lib/unreached.mjs"]) {
    await writeFile(join(directory, file), files[file] + "\n");
    mergeFixture();
    assert.deepEqual(select("pull_request").files, all, file);
    await writeFile(join(directory, file), files[file]);
  }

  await writeFile(join(directory, "lib/added.mjs"), "export const added = true;\n");
  mergeFixture();
  assert.equal(git("diff", "--name-status", base, "HEAD"), "A\tlib/added.mjs");
  const addition = select("pull_request");
  assert.deepEqual(addition.files, all);
  assert.match(addition.reason, /structural changes/u);

  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  assert(!Object.hasOwn(jobs, "full-unit"));
  assert(jobs.checks.if.includes(fullDispatch));
  assert.deepEqual(jobs.checks.strategy.matrix.include.filter(row => row.mode === "unit"), [
    { name: "Unit 1/2", mode: "unit", shard: 1 }, { name: "Unit 2/2", mode: "unit", shard: 2 },
  ]);
  assert.match(jobs.checks.steps[0].with["fetch-depth"], /github\.event_name == 'pull_request' && matrix\.mode == 'unit' && '2'/u);
  assert(jobs["ci-gate"].needs.includes("checks"));
});

test("the PR unit selector exposes a hidden change to the product literal matcher", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "literal-matcher-selection-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, encoding: "utf8", windowsHide: true }).trim();
  const matcher = "lib/literal-matcher.ts";
  const affected = "tests/literal.test.mjs";
  const unrelated = "tests/unrelated.test.mjs";
  const source = await read(matcher);
  await Promise.all([mkdir(join(cwd, "lib")), mkdir(join(cwd, "tests"))]);
  await Promise.all([
    writeFile(join(cwd, matcher), source),
    writeFile(join(cwd, "lib/facade.mjs"), 'export { containsMatches } from "./literal-matcher.ts";'),
    writeFile(join(cwd, affected), `import assert from "node:assert/strict";
import test from "node:test";
import { containsMatches } from "../lib/facade.mjs";
test("literal matching is case-insensitive", () => assert.equal(containsMatches("AbC", "ABC", 1).length, 1));`),
    writeFile(join(cwd, unrelated), 'import test from "node:test"; test("unrelated", () => {});'),
  ]);
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = files => spawnSync(process.execPath, ["--experimental-strip-types", "--test", "--test-reporter=tap", ...files],
    { cwd, env, encoding: "utf8", windowsHide: true });
  const clean = run([affected]);
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);

  const broken = source.replace("input.toUpperCase()", "input.toLowerCase()");
  assert.notEqual(source, broken, "The mutation must change the product matcher");
  await writeFile(join(cwd, matcher), broken);
  git("add", "--", matcher);
  const tree = git("write-tree");
  const feature = git("commit-tree", tree, "-p", base, "-m", "Change the matcher");
  git("update-ref", "HEAD", git("commit-tree", tree, "-p", base, "-p", feature, "-m", "PR test merge"));
  const selection = planSelection("pull_request", base, cwd);
  assert.equal(selection.full, false, selection.reason);
  assert.equal(selection.checks, true);
  const { files } = selectUnitFiles([affected, unrelated], { event: "pull_request", cwd });
  assert.deepEqual(files, [affected]);
  const red = run(files);
  assert.equal(red.status, 1, red.stderr || red.stdout);
  const failure = red.stdout.match(/^not ok \d+ - literal matching is case-insensitive$/mu)?.[0];
  assert(failure, red.stdout);
  console.log(`Hidden product change selected and rejected: ${failure}`);
});

test("source style checks additions, rename destinations, and modified Java, FreeMarker, and Dockerfiles", async t => {
  const { env, jobs } = parse(await read(".github/workflows/ci.yml"));
  const step = jobs.checks.steps.find(step => step.name === "Check source style");
  assert.match(jobs.checks.steps[0].with["fetch-depth"], /matrix\.mode == 'lint' && \(github\.event_name == 'merge_group' && '0' \|\| '2'\)/u);
  assert.equal(step.if, "matrix.mode == 'lint'");
  assert.equal(step.env.STYLE_BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || github.event.merge_group.base_sha || ((github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 'HEAD^') }}");
  assert.match(jobs.checks.if, /needs\.changes\.outputs\.checks != 'false'/u);
  const hooks = parse(await read(".pre-commit-config.yaml")).repos.find(({ repo }) => repo === "local").hooks;
  assert.equal(hooks.find(({ id }) => id === "dockerfile-format").files,
    hooks.find(({ id }) => id === "hadolint").files);

  const directory = await mkdtemp(join(tmpdir(), "source-style-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", windowsHide: true });
  const write = async (path, content) => {
    await mkdir(join(directory, posix.dirname(path)), { recursive: true });
    await writeFile(join(directory, path), content);
  };
  const commit = () => {
    git("add", "--all");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m", "Fixture");
  };
  git("init", "--quiet");
  git("config", "diff.renames", "true");
  await write(".pre-commit-config.yaml", await read(".pre-commit-config.yaml"));
  await write("scripts/filter-source-files.rb", await read("scripts/filter-source-files.rb"));
  await write("existing.ts", "export const version = 1;\n");
  await write("Existing.java", "class Existing {}\n");
  await write("existing.ftl", "<#-- original -->\n");
  await write("original.txt", "#!/bin/sh\nprintf 'renamed file with identical contents\\n'\n");
  const modifiedDockerfiles = ["Dockerfile", "nested/Dockerfile.worker", "nested/worker.DOCKERFILE"];
  for (const path of modifiedDockerfiles) await write(path, "FROM scratch\n");
  await write("old-dockerfile.txt", "FROM scratch\nCMD [\"rename\"]\n");
  commit();

  const queueBase = git("rev-parse", "HEAD").trim();
  await write("queued.sh", "#!/bin/sh\nexit 0\n");
  commit();

  const selected = [
    "button component.tsx", "style.css", "worker.py", "test.rb", "view.sql", "deploy.sh",
    "deploy.ash", "deploy.dash", "deploy.ksh", "deploy.mksh", "deploy.cbsd", "deploy.TCSH", "Gemfile",
    "scripts/hosted-ci-baseline.mjs", "Added.java", "added.ftl", "Dockerfile.worker", "infra/docker/Dockerfile.zammad",
    "nested/config.yaml", "nested/settings.yml", "nested/added.dockerfile",
  ];
  for (const path of [...selected, "README.md", "next-env.d.ts", "cloudflare-env.d.ts",
    "services/control-api/migrations/000_fixture.SQL"]) {
    await write(path, "fixture\n");
  }
  if (process.platform !== "win32") {
    await write("entrypoint", "#!/bin/dash\nexit 0\n");
    await chmod(join(directory, "entrypoint"), 0o755);
    await symlink("view.sql", join(directory, "linked.sql"));
    selected.push("entrypoint");
  }
  await write("existing.ts", "export const version = 2;\n");
  await write("Existing.java", "class Existing { int version = 2; }\n");
  await write("existing.ftl", "<#-- updated -->\n");
  for (const path of modifiedDockerfiles) await write(path, "FROM scratch\nCMD [\"updated\"]\n");
  await rename(join(directory, "original.txt"), join(directory, "renamed.sh"));
  await rename(join(directory, "old-dockerfile.txt"), join(directory, "nested/Dockerfile.renamed"));
  commit();
  assert.match(git("diff", "--name-status", "HEAD^1", "HEAD"), /^R100\toriginal\.txt\trenamed\.sh$/mu);

  await write(".git/bin/pipx", "#!/usr/bin/env bash\n"
    + 'while [[ "$1" != --files && $# -gt 0 ]]; do shift; done\n'
    + 'shift || exit 1\nprintf "%s\\0" "$@"\n');
  await chmod(join(directory, ".git/bin/pipx"), 0o755);
  const run = 'export PATH="$PWD/.git/bin:$PATH"\n' + step.run;
  const execute = STYLE_BASE => runWorkflowScript(run, { PRE_COMMIT_VERSION: env.PRE_COMMIT_VERSION, STYLE_BASE }, directory);
  const result = execute("HEAD^1");
  assert.equal(result.status, 0, result.stderr);
  const expected = [...selected, "renamed.sh", "Existing.java", "existing.ftl",
    ...modifiedDockerfiles, "nested/Dockerfile.renamed"];
  assert.deepEqual(result.stdout.split("\0").filter(Boolean).sort(), expected.sort());
  const empty = execute("HEAD");
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "");
  assert.equal(execute("invalid-base").status, 128);
  const queue = execute(queueBase);
  assert.equal(queue.status, 0, queue.stderr);
  assert.deepEqual(queue.stdout.split("\0").filter(Boolean).sort(),
    [...expected, "queued.sh"].sort());
  assert.equal(execute("0".repeat(40)).status, 128);
});

test("source hook environments use the same runtime-specific key and save only on main", async t => {
  const { env, jobs } = parse(await read(".github/workflows/ci.yml"));
  const seedWorkflow = parse(await read(".github/workflows/cache-seed.yml"));
  // The hook key hashes env.PRE_COMMIT_VERSION, so the seed must run with the same workflow env as Lint.
  assert.deepEqual(seedWorkflow.env, env);
  const actions = await readLocalActions();
  const seedEntries = expandedSteps(seedWorkflow.jobs["seed-caches"].steps, actions);
  const checkEntries = expandedSteps(jobs.checks.steps, actions);
  const leafSteps = entries => entries.filter(entry => !entry.localCall).map(({ step }) => step);
  const seed = leafSteps(seedEntries);
  const checks = leafSteps(checkEntries);
  const restore = steps => steps.find(step => step.id === "source-hooks-cache");
  const lintRestore = restore(checks);
  const seedRestore = restore(seed);
  const runtime = (entries, restoreStep) =>
    cacheKeySources(entries, entries.find(entry => entry.step === restoreStep), restoreStep.with.key)[0];
  const lintRuntime = runtime(checkEntries, lintRestore);
  const seedRuntime = runtime(seedEntries, seedRestore);
  assert.match(env.PRE_COMMIT_VERSION, /^\d+\.\d+\.\d+$/u);
  assert.equal(lintRuntime.step.run, seedRuntime.step.run);
  assert.deepEqual(effectiveConditions(lintRuntime), ["matrix.mode == 'lint'"]);
  assert.equal(lintRestore.if, "matrix.mode == 'lint'");
  assert.match(lintRestore.uses, /^actions\/cache\/restore@/u);
  assert.equal(lintRestore.uses, seedRestore.uses);
  assert.deepEqual(lintRestore.with, seedRestore.with);
  assert.equal(lintRestore.with.key, "pre-commit-v2-${{ runner.os }}-${{ runner.arch }}-${{ steps.source-hook-runtime.outputs.versions }}-${{ env.PRE_COMMIT_VERSION }}-${{ hashFiles('.pre-commit-config.yaml', '.rubocop.yml', '.github/run-source-style-shellcheck.sh', '.github/run-source-style-shfmt.sh', '.github/run-source-style-freemarker.sh', '.github/freemarker-tool.json') }}");
  assert.deepEqual(lintRestore.with.path.trim().split("\n"), ["~/.cache/pre-commit", ".git/source-hook-pipx"]);
  assert.equal(lintRestore.with["restore-keys"], undefined);
  assert(!checks.some(step => step.uses?.startsWith("actions/cache/save@") && step.with?.path === lintRestore.with.path));

  const install = seed.find(step => step.name === "Install source hook environments");
  const save = seed.find(step => step.with?.path === lintRestore.with.path && step.uses?.startsWith("actions/cache/save@"));
  assert.equal(install.if, "steps.source-hooks-cache.outputs.cache-hit != 'true'");
  assert.match(install.run, /pipx run --python python3 .* pre-commit install-hooks/u);
  assert.equal(save.if, install.if);
  const prepareSourceTools = seed.find(step => step.name === "Prepare pinned source-hook tools");
  assert(seed.indexOf(seedRestore) < seed.indexOf(install) && seed.indexOf(install) < seed.indexOf(prepareSourceTools) && seed.indexOf(prepareSourceTools) < seed.indexOf(save));
  assert.match(prepareSourceTools.run, /safe_load_file\("\.pre-commit-config\.yaml", aliases: true\)/u);
  assert.match(prepareSourceTools.run, /bash \.github\/run-source-style-java\.sh "\$url" "\$digest" --prefetch/u);
  assert.match(prepareSourceTools.run, /bash \.github\/run-source-style-shfmt\.sh --prefetch/u);
  assert.match(prepareSourceTools.run, /bash \.github\/run-source-style-freemarker\.sh --prefetch/u);
  const hookConfig = parse(await read(".pre-commit-config.yaml"));
  const localHooks = hookConfig.repos.find(repo => repo.repo === "local").hooks;
  const shfmt = localHooks.find(hook => hook.id === "shfmt");
  const shellcheck = localHooks.find(hook => hook.id === "shellcheck");
  assert.match(prepareSourceTools.run, /bash \.github\/run-source-style-shellcheck\.sh --prefetch/u);
  assert.deepEqual(shellcheck.types, ["shell"]);
  assert.deepEqual(shellcheck.args, ["--"]);
  assert.equal(shellcheck.require_serial, true);
  assert.match(await read(".github/run-source-style-shellcheck.sh"), /fetch-verified-asset\.sh --cache/u);
  assert.deepEqual(shfmt.args, ["--diff", "--indent", "2"]);
  assert.deepEqual(shfmt.types, ["shell"]);
  assert.deepEqual(shfmt.exclude_types, ["csh", "tcsh", "zsh"]);
  assert.match(await read(".github/run-source-style-shfmt.sh"), /fetch-verified-asset\.sh --cache/u);
  for (const name of ["Check source style", "Prove Java, Dockerfile and YAML source hooks"]) {
    assert.equal(checks.find(step => step.name === name).env.PIPX_HOME, install.env.PIPX_HOME);
  }
  assert.equal(save.with.key, "${{ steps.source-hooks-cache.outputs.cache-primary-key }}");

  const directory = await mkdtemp(join(tmpdir(), "source-hook-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output").replaceAll("\\", "/");
  const mocks = "node() { echo v24.13.1; }\npython3() { echo 3.12.3; }\nruby() { echo 3.2.3; }\n";
  const result = runWorkflowScript(mocks + lintRuntime.step.run, { GITHUB_OUTPUT: output });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(output, "utf8")).trim(), "versions=node-v24.13.1-python-3.12.3-ruby-3.2.3");
});

test("source gate settings are critical and pending RuboCop cops are enabled", async () => {
  const path = ".github/critical-paths.json";
  const policy = JSON.parse(await read(path));
  const critical = policy.classes["repo-settings-branch-protection-and-release-gates"];
  for (const name of [".pre-commit-config.yaml", ".rubocop.yml", "eslint.config.*", ".gitignore",
    "prettier.config.*", "stylelint.config.*", ".prettierignore", ".stylelintignore"]) {
    assert(critical.includes(name), name);
  }
  assert(!critical.includes("package.json"), "routine package.json dependency updates are filtered in critical-review.py");
  assert(!critical.includes("scripts/test-quarantine.json"), "removed quarantine file must not stay in critical-paths.json");
  for (const file of ["AGENTS.md", "DELIVERY.md"]) assert((await read(file)).includes("(" + path + ")"), file);
  assert.equal(parse(await read(".rubocop.yml")).AllCops.NewCops, "enable");
});

test("release gates require critical-path review while test helpers and budgets do not", async () => {
  const { classes } = JSON.parse(await read(".github/critical-paths.json"));
  const releaseGates = classes["repo-settings-branch-protection-and-release-gates"];
  for (const path of [
    "scripts/affected-unit-tests.mjs",
    "scripts/ci-selection.mjs",
    "scripts/hosted-ci.mjs",
    "scripts/pr-format-check.py",
    "scripts/public-privacy.py",
    "scripts/release/installer-nightly.sh",
    "scripts/run-application-e2e.mjs",
    "scripts/test-postgres-integration.mjs",
    "scripts/test-unit.mjs",
    "tests/source-endpoint-allowlist.json",
  ]) assert(releaseGates.some(glob => posix.matchesGlob(path, glob)), path);
  for (const path of [
    "scripts/ci-browser-evidence.py",
    "tests/app-first-load-js-budget.json",
    "tests/e2e/journey-captures.mjs",
  ]) assert(!Object.values(classes).some(globs => globs.some(glob => posix.matchesGlob(path, glob))), path);
});

test("host review covers production and outside access while DEV credentials stay critical", async () => {
  const { classes } = JSON.parse(await read(".github/critical-paths.json"));
  const hosts = "hosts-networks-and-firewalls";
  const secrets = "secrets-and-credentials";
  const realData = "personal-and-customer-data";
  const releaseGates = "repo-settings-branch-protection-and-release-gates";
  const matches = (path, globs) => globs.some(glob => posix.matchesGlob(path, glob));

  for (const path of [
    "compose.yaml",
    "compose.full.yaml",
    "infra/helm/wasalx/templates/networkpolicy.yaml",
    "infra/terraform/main.tf",
    "scripts/preflight-production.sh",
    "services/control-api/src/main.ts",
    "services/tenant-provisioner/src/kubernetes.ts",
    "services/workspace-provider/src/kubernetes.ts",
  ]) assert(matches(path, classes[hosts]), path);

  for (const path of [
    "infra/docker/full/keycloak/wasalx-realm.json",
    "infra/helm/wasalx/Chart.yaml",
  ]) assert(matches(path, classes.production), path);

  for (const path of [
    "compose.smoke.yaml",
    "infra/helm/wasalx/ci/managed-waha-values.yaml",
    "infra/helm/wasalx/ci/production-secret-sidecar-values.yaml",
    "infra/helm/wasalx/ci/production-values.yaml",
    "infra/terraform/tests/production_plan.tftest.hcl",
  ]) assert(!Object.values(classes).some(globs => matches(path, globs)), path);

  for (const [category, paths] of [
    [secrets, [
      "scripts/dev-install/probe.mjs",
      "scripts/dev-install/templates/dev-deploy.py",
      "scripts/dev-install/templates/pull-agent.py",
      "scripts/dev-install/templates/wasalx-dev-pull.service",
    ]],
    [realData, ["services/control-api/src/privacy.controller.ts", "services/control-api/src/database.service.ts"]],
    [releaseGates, [
      "scripts/dev-install/pull-verify.mjs",
      "scripts/dev-install/templates/dev-deploy.py",
      "scripts/dev-install/templates/pull-agent.py",
    ]],
  ]) for (const path of paths) {
    assert(matches(path, classes[category]), path);
    assert(!matches(path, classes[hosts]), path);
    assert(!matches(path, classes.production), path);
  }
});

const codeWins = "the code wins and this file is fixed in the same PR";
const linkTarget = String.raw`(?:<([^>\n]+)>|([^\s)]+))`;
const markdownLinks = [
  new RegExp(String.raw`\]\(\s*${linkTarget}`, "gu"),
  new RegExp(String.raw`^ {0,3}\[[^\]\n]+\]:\s*${linkTarget}`, "gmu"),
];

function markdownAnchors(source) {
  const anchors = new Set();
  for (const [, atx, setext] of source.matchAll(/^ {0,3}#{1,6}\s+([^\n]+)|^([^\n]+)\n(?:=+|-+)\s*$/gmu)) {
    const slug = (atx ?? setext).trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replaceAll(" ", "-");
    let anchor = slug;
    for (let suffix = 1; anchors.has(anchor); suffix++) anchor = slug + "-" + suffix;
    anchors.add(anchor);
  }
  for (const [, anchor] of source.matchAll(/<a\s+[^>]*(?:name|id)=["']([^"']+)["']/giu)) anchors.add(anchor);
  return anchors;
}

async function checkAgentInstructions(source, scripts) {
  assert(Buffer.byteLength(source) <= 8_000, "Agent instructions exceed 8,000 bytes");
  assert(source.includes(codeWins), "Agent instructions must say that the code wins");
  for (const [, name] of source.matchAll(/\bpnpm run ([\w:-]+)/gu)) {
    assert(Object.hasOwn(scripts, name), "Unknown package script: " + name);
  }
  for (const pattern of markdownLinks) for (const [, angle, plain] of source.matchAll(pattern)) {
    const link = angle ?? plain;
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(link)) continue;
    const target = new URL(link, "https://example.invalid/AGENTS.md");
    const file = join(repository, decodeURIComponent(target.pathname));
    await assert.doesNotReject(stat(file), "Missing link target: " + link);
    if (target.hash) {
      const document = target.pathname === "/AGENTS.md" ? source : await readFile(file, "utf8");
      assert(markdownAnchors(document).has(decodeURIComponent(target.hash.slice(1))), "Missing link anchor: " + link);
    }
  }
}

test("agent instructions resolve their links, anchors, scripts and size limit", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  await checkAgentInstructions(await read("AGENTS.md"), scripts);
  const clean = "# Example\n" + codeWins + "\n" +
    "[self](#example) [docs](DELIVERY.md#checks) [directory][migrations] `pnpm run lint`\n" +
    "[migrations]: services/control-api/migrations/\n";
  await checkAgentInstructions(clean, scripts);
  for (const [bad, expected] of [
    [clean.replace("DELIVERY.md", "missing.md"), /Missing link target/u],
    [clean.replace("#checks", "#missing"), /Missing link anchor/u],
    [clean.replace("run lint", "run missing"), /Unknown package script/u],
    [clean.replace(codeWins, ""), /code wins/u],
    [clean + "x".repeat(8_000), /8,000 bytes/u],
  ]) await assert.rejects(checkAgentInstructions(bad, scripts), expected);
});

test("agent instructions use the shared PR body template", async () => {
  const source = await read("AGENTS.md");
  assert.match(source, /\[PR template\]\(\.github\/pull_request_template\.md\)/u);
  assert.doesNotMatch(source, /`(?:Closes #n|Refs #n|No issue:|What:|Why:|Test:|Changelog:)/u);
});

function checkApplicationE2eCommand(script) {
  const nodeCommands = commands(script).map(words).filter(args => args[0] === "node");
  assert.deepEqual(nodeCommands, [
    ["node", "--test", "tests/application-e2e-harness.test.mjs"],
    ["node", "scripts/run-application-e2e.mjs"],
  ]);
}

test("application E2E runs only its explicit harness before Playwright", async () => {
  const script = JSON.parse(await read("package.json")).scripts["test:e2e"];
  checkApplicationE2eCommand(script);
  assert.throws(() => checkApplicationE2eCommand(script.replace(" tests/application-e2e-harness.test.mjs", "")));
});

test("CI accepts new service migrations and refuses changes to base migrations", async t => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const step = jobs.changes.steps.find(row => row.name === "Require additive service migrations");
  assert.equal(step.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  assert.equal(step.if, ciDiffEvents);
  const directory = await mkdtemp(join(tmpdir(), "migration-diff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", windowsHide: true });
  const commit = (message) => {
    git("add", "-A");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
  };
  const existing = "services/example/migrations/001.sql";
  const added = "services/example/migrations/002.sql";
  git("init", "-q");
  await mkdir(join(directory, posix.dirname(existing)), { recursive: true });
  await writeFile(join(directory, existing), "SELECT 1;\n");
  commit("base");
  const base = git("rev-parse", "HEAD").trim();
  await writeFile(join(directory, added), "SELECT 2;\n");
  commit("add");
  const run = BASE => runWorkflowScript(step.run, { BASE }, directory);
  assert.equal(run(base).status, 0);
  assert.equal(run("").status, 1);
  assert.notEqual(run("missing").status, 0);
  await writeFile(join(directory, existing), "SELECT 3;\n");
  commit("edit");
  const edited = run(base);
  assert.equal(edited.status, 1);
  assert(edited.stdout.includes(existing));
  await writeFile(join(directory, existing), "SELECT 1;\n");
  commit("restore");
  git("mv", existing, "moved.sql");
  commit("rename outside migrations");
  assert.equal(run(base).status, 1);
  await rm(join(directory, "moved.sql"));
  commit("delete");
  assert.equal(run(base).status, 1);
});

test("CI checks service migration numbers against current main and the combined tree", async t => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const step = jobs.changes.steps.find(row => row.name === "Require contiguous service migration numbers");
  assert.equal(step.env.EVENT, "${{ github.event_name }}");
  assert.equal(step.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  assert.equal(step.if, ciDiffEvents);
  const directory = await mkdtemp(join(tmpdir(), "migration-numbers-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", windowsHide: true });
  const commit = (message) => {
    git("add", "-A");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
  };
  const migration = name => `services/example/migrations/${name}.sql`;
  const add = async path => {
    await mkdir(join(directory, posix.dirname(path)), { recursive: true });
    await writeFile(join(directory, path), "SELECT 1;\n");
  };
  const guard = ".github/check-migration-numbers.mjs";
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", ".");
  await mkdir(join(directory, ".github"));
  await writeFile(join(directory, guard), await read(guard));
  await add(migration("0001_initial"));
  commit("original main");
  const base = git("rev-parse", "HEAD").trim();
  git("switch", "-qc", "proposal");
  const proposed = [migration("0002_proposed"), migration("0003_followup")];
  for (const path of proposed) await add(path);
  await add("services/worker/migrations/0001_initial.sql");
  commit("add proposed migrations");
  const run = EVENT => runWorkflowScript(step.run, { EVENT, BASE: base }, directory);
  const initial = run("pull_request");
  assert.equal(initial.status, 0, initial.stderr);

  git("switch", "-q", "main");
  const landed = [migration("0002_landed"), migration("0003_landed")];
  for (const path of landed) await add(path);
  commit("advance main");
  git("switch", "-q", "proposal");
  const collision = run("pull_request");
  assert.equal(collision.status, 1);
  for (const [index, path] of proposed.entries()) {
    assert(collision.stderr.includes(`${path} and ${landed[index]} both use migration number`));
  }

  git("mv", proposed[0], migration("0005_proposed"));
  git("mv", proposed[1], migration("0006_followup"));
  commit("leave a gap");
  const gap = run("pull_request");
  assert.equal(gap.status, 1);
  assert.match(gap.stderr, /0005_proposed\.sql has migration number 0005\. Expected 0004\./u);
  git("mv", migration("0005_proposed"), migration("0004_proposed"));
  git("mv", migration("0006_followup"), migration("0005_followup"));
  commit("close the gap");
  const distinct = run("pull_request");
  assert.equal(distinct.status, 0, distinct.stderr);

  git("checkout", "main", "--", ...landed);
  commit("combine the migrations");
  const combined = run("merge_group");
  assert.equal(combined.status, 0, combined.stderr);
  await add(migration("0005_duplicate"));
  await add(migration("0007_gap"));
  commit("combine conflicting migrations");
  const invalidGroup = run("merge_group");
  assert.equal(invalidGroup.status, 1);
  assert(invalidGroup.stderr.includes(`${migration("0005_followup")} and ${migration("0005_duplicate")} both use migration number 0005`));
  assert.match(invalidGroup.stderr, /0007_gap\.sql has migration number 0007\. Expected 0006\./u);
});

test("shards cover each file once regardless of inventory order or duplicates", () => {
  const files = ["d", "a", "b", "c", "a"];
  const shards = [1, 2, 3].map(shard => shardFiles(files, shard, 3));
  assert.deepEqual(shards, [["a", "d"], ["b"], ["c"]]);
  assert.deepEqual(shards.flat().sort(), ["a", "b", "c", "d"]);
  assert.throws(() => shardFiles(files, 0, 3));
  assert.throws(() => shardFiles(files, 4, 3));
  assert.throws(() => shardFiles(files, 1, 0));
});

test("measured sharding spreads slow files and packs the remaining work", () => {
  const durations = { a: 10, b: 9, c: 8, d: 7, e: 6, f: 5 };
  const files = Object.keys(durations).reverse();
  const shards = [1, 2, 3].map(shard => shardFiles(files, shard, 3, durations));
  assert.deepEqual(shards, [["a", "f"], ["b", "e"], ["c", "d"]]);
});

const invalidPositiveTimings = [0, -1, 1.5, NaN, Infinity, "10", null, undefined, Number.MAX_SAFE_INTEGER + 1];
const invalidSetupTimings = [-1, 0.5, NaN, Infinity, "10", null, Number.MAX_SAFE_INTEGER];

test("timing profiles validate every required field and duration row", () => {
  const profile = { source: "Fixture", defaultMs: 10, firstShardSetupMs: 0, filesMs: { "tests/fixture.test.mjs": 20 } };
  assert.equal(validateTimings(profile), profile);
  for (const invalid of [null, [], "fixture", Object.create(profile)]) {
    assert.throws(() => validateTimings(invalid), /hosted-ci-timings\.json must be a plain object/u);
  }
  for (const field of Object.keys(profile)) {
    const incomplete = { ...profile };
    delete incomplete[field];
    assert.throws(() => validateTimings(incomplete), { message: `hosted-ci-timings.json is missing ${field}` });
  }
  assert.throws(() => validateTimings({ ...profile, extra: 10 }), /unknown field extra/u);
  for (const source of [null, "", " ", 1]) {
    assert.throws(() => validateTimings({ ...profile, source }), /\.source must be a non-empty string/u);
  }
  for (const firstShardSetupMs of invalidSetupTimings) {
    assert.throws(() => validateTimings({ ...profile, firstShardSetupMs }), /\.firstShardSetupMs.*safe integer/u);
  }
  for (const filesMs of [null, [], "fixture", Object.create(profile.filesMs)]) {
    assert.throws(() => validateTimings({ ...profile, filesMs }), /\.filesMs must be a plain object/u);
  }
  for (const ms of invalidPositiveTimings) {
    assert.throws(() => validateTimings({ ...profile, defaultMs: ms }), /\.defaultMs must be a positive safe integer/u);
    assert.throws(() => validateTimings({ ...profile, filesMs: { "tests/fixture.test.mjs": ms } }),
      /\.filesMs\["tests\/fixture\.test\.mjs"\] must be a positive safe integer/u);
  }
  assert.throws(() => validateTimings({ ...profile, filesMs: { "": 10 } }), /\.filesMs\[""\].*non-empty/u);
});

test("hosted CI rejects a malformed timing profile on import", () => {
  const script = new URL("../scripts/hosted-ci.mjs", import.meta.url);
  const profile = new URL("./hosted-ci-timings.json", script);
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const readFileSync = fs.readFileSync;
    fs.readFileSync = (file, ...args) => String(file) === process.argv[1]
      ? '{"source":"Fixture","defaultMs":10,"firstShardSetupMs":-1,"filesMs":{}}'
      : readFileSync(file, ...args);
    syncBuiltinESMExports();
    await import(process.argv[2]);
  `, profile.href, script.href], { encoding: "utf8", windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /hosted-ci-timings\.json.*firstShardSetupMs/u);
});

test("sharding rejects invalid overrides even for one or three shards", () => {
  const files = ["tests/selected.test.mjs"];
  for (const durations of [null, [], "fixture", Object.create({ unused: 10 })]) {
    assert.throws(() => shardFiles(files, 1, 1, durations), /durations.*plain object/u);
  }
  for (const duration of invalidPositiveTimings) {
    assert.throws(() => shardFiles(files, 1, 3, { "tests/unselected.test.mjs": duration }),
      /durations\["tests\/unselected\.test\.mjs"\].*positive safe integer/u);
  }
  for (const setup of invalidSetupTimings) {
    assert.throws(() => shardFiles(files, 1, 1, {}, setup), /firstShardSetupMs.*safe integer/u);
    assert.throws(() => shardFiles(files, 1, 3, {}, setup), /firstShardSetupMs.*safe integer/u);
  }
  assert.throws(() => shardFiles(files, 1, 3, { "": 10 }), /durations\[""\].*non-empty/u);
  assert.throws(() => shardFiles(files, 1, 3, { [Symbol("fixture")]: 10 }), /durations\["Symbol\(fixture\)"\].*string/u);
  assert.throws(() => shardFiles(files, 1, 3, { get unused() { return 10; } }), /durations\["unused"\]/u);
});

test("sharding rejects malformed file and shard inputs by field", () => {
  for (const files of [null, "a", new Set(["a"])]) {
    assert.throws(() => shardFiles(files, 1, 1), /files.*array/u);
  }
  for (const files of [["a", null], ["a", ""], ["a", " "], ["a", 1], Object.assign(Array(2), { 0: "a" })]) {
    assert.throws(() => shardFiles(files, 1, 1), /files\[1\].*non-empty string/u);
  }
  for (const value of [0, -1, NaN, Infinity, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => shardFiles(["a"], value, 1), /Invalid shard$/u);
    assert.throws(() => shardFiles(["a"], 1, value), /Invalid shard count/u);
  }
});

test("sharding uses fallback weights for missing files and inherited names", async () => {
  const files = ["profiled", "unprofiled", "toString", "constructor", "__proto__"];
  const plan = (input, durations) => [1, 2].map(shard => shardFiles(input, shard, 2, durations, 0));
  const { defaultMs } = JSON.parse(await read("scripts/hosted-ci-timings.json"));
  const durations = { profiled: defaultMs };
  const shards = plan(files, durations);
  assert.deepEqual(shards, [["__proto__", "profiled", "unprofiled"], ["constructor", "toString"]]);
  assert.deepEqual(shards, plan(files.toReversed(), durations));
  assert.deepEqual(shards.flat().sort(), files.toSorted());
  assert.deepEqual(plan(["profiled", "toString", "__proto__"], { profiled: 200, toString: 300, ["__proto__"]: 400 }),
    [["__proto__"], ["toString", "profiled"]]);
});

test("sharding compares accumulated loads exactly beyond safe integers", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const durations = { a: max, b: max - 1, c: 5, d: 5, e: 1 };
  const files = Object.keys(durations);
  assert.deepEqual(shardFiles(files, 1, 2, durations, 0), ["a", "d"]);
  assert.deepEqual(shardFiles(files, 2, 2, durations, 0), ["b", "c", "e"]);
});

test("sharding keeps empty shards when there are fewer files than shards", () => {
  const total = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(shardFiles([], 1, total), []);
  assert.deepEqual(shardFiles(["a"], 1, total, {}, 1), []);
  assert.deepEqual(shardFiles(["a"], 2, total, {}, 1), ["a"]);
  assert.deepEqual(shardFiles(["a"], total, total, {}, 1), []);
});

test("two unit shards account for the first shard's serial setup", () => {
  const durations = { a: 24_000, b: 16_000, c: 12_000, d: 8_000, e: 4_000 };
  const files = Object.keys(durations);
  const plan = (setupMs) =>
    [1, 2].map((shard) => shardFiles(files, shard, 2, durations, setupMs));
  const workerLoads = (shards) =>
    shards.map(
      (selected, index) =>
        selected.reduce((sum, file) => sum + durations[file], 0) +
        (index === 0 ? 16_000 : 0),
    );
  assert.deepEqual(workerLoads(plan(0)), [48_000, 32_000]);
  assert.deepEqual(workerLoads(plan(4_000)), [40_000, 40_000]);
});

test("collection includes allowlisted imports and discovers nested test extensions", () => {
  const nested = ["tests/nested/new.test.mts", "tests/nested/new.test.cts", "tests/nested/new.test.tsx"];
  const files = inventory([...nested, nested[0], "tests/fixture.mjs", "tests/zammad-sidebar-component/view.test.tsx"]);
  assert.equal(files.filter(file => nested.includes(file)).length, nested.length);
  assert(!files.includes("tests/fixture.mjs"));
  assert(!files.includes("tests/zammad-sidebar-component/view.test.tsx"));
  const allowlisted = ["tests/installer-preimage.test.mjs", "tests/storybook-static-contract.test.mjs"];
  const excluded = [
    "tests/dev-secret-sidecar.test.mjs", "tests/visual/renderer.test.mjs", "tests/zammad-image-browser-compat.test.mjs",
    "tests/portal-security-headers.test.mjs", "tests/rendered-html.test.mjs",
  ];
  assert.deepEqual(collectionFiles([...allowlisted, ...excluded]), allowlisted);
});

test("collection succeeds when there are no additional files to collect", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-empty-collection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { cwd: directory, env: { ...process.env, GITHUB_STEP_SUMMARY: "" }, encoding: "utf8", windowsHide: true };
  execFileSync("git", ["init", "--quiet"], options);
  const script = fileURLToPath(new URL("../scripts/hosted-ci.mjs", import.meta.url));
  assert.match(execFileSync(process.execPath, [script, "collection"], options), /^no additional files to collect$/mu);
});

test("collection skips test bodies, reports import errors and kills hanging imports", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-ci-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const valid = join(directory, "valid.mjs"), invalid = join(directory, "invalid.mjs"), hanging = join(directory, "hanging.mjs");
  const body = join(directory, "body-ran");
  await writeFile(valid, "import { writeFileSync } from 'node:fs'; import test from 'node:test'; "
    + "test('skipped body', () => writeFileSync(" + JSON.stringify(body) + ", 'ran'));\n");
  await writeFile(invalid, "throw new Error('IMPORT_FAILED');\n");
  await writeFile(hanging, "setInterval(()=>{},1000); await new Promise(()=>{});\n");
  assert.equal((await collectFile(valid)).failed, false);
  await assert.rejects(readFile(body), { code: "ENOENT" });
  const failure = await collectFile(invalid);
  assert.equal(failure.failed, true);
  const timeout = await collectFile(hanging, 2000);
  assert.equal(timeout.failed, true);
  assert.equal(timeout.diagnostic, "Collection import timed out");
});

test("unit runners fail before launching tests when a staged add-on input is missing", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-addon-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const missingFixture = "tests/portal-upload-expiry-test.rb";
  const archive = "build/zammad/wasalx-1.2.3.zpm";
  const stage = async file => {
    await mkdir(join(directory, posix.dirname(file)), { recursive: true });
    await writeFile(join(directory, file), "fixture");
  };
  await writeFile(join(directory, "zammad-addon.json"), JSON.stringify({ packageVersion: "1.2.3" }));
  await Promise.all(unitAddonSources.filter(file => file !== missingFixture).map(stage));
  const options = { cwd: directory, encoding: "utf8", timeout: 10_000, windowsHide: true };
  for (const missing of [missingFixture, archive]) {
    for (const [file, ...args] of [["hosted-ci.mjs", "unit", "1", "2"], ["test-unit.mjs"]]) {
      const result = spawnSync(process.execPath, [join(repository, "scripts", file), ...args], options);
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Missing required Zammad add-on inputs/u);
      assert(result.stderr.includes(missing), result.stderr);
      assert.equal(result.stdout, "");
    }
    await stage(missing);
  }
  assert.doesNotThrow(() => validateUnitAddonInputs(directory));
});

test("hosted unit coverage writes both reports to a new nested directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hosted-unit-coverage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const coverageDir = join(directory, "reports", "unit");
  const [fixture] = shardFiles(unitFiles, 1, unitFiles.length);
  const source = "app/coverage-fixture.mjs";
  const files = [
    ...unitAddonSources.map((file) => [file, "fixture"]),
    ["zammad-addon.json", JSON.stringify({ packageVersion: "1.2.3" })],
    ["build/zammad/wasalx-1.2.3.zpm", "fixture"],
    [
      "tests/helpers/operator-input-fixtures.mjs",
      await read("tests/helpers/operator-input-fixtures.mjs"),
    ],
    [
      "scripts/unit-coverage-reporter.mjs",
      await read("scripts/unit-coverage-reporter.mjs"),
    ],
    [source, "export const covered = true;\n"],
    [
      fixture,
      `import assert from "node:assert/strict";
import test from "node:test";
import { covered } from "${posix.relative(posix.dirname(fixture), source)}";
test("covers a source module", () => assert.equal(covered, true));
`,
    ],
  ];
  await Promise.all(
    files.map(async ([file, contents]) => {
      await mkdir(join(directory, posix.dirname(file)), { recursive: true });
      await writeFile(join(directory, file), contents);
    }),
  );
  const env = {
    ...process.env,
    GITHUB_ACTIONS: "false",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_STEP_SUMMARY: "",
    WASALX_UNIT_COVERAGE_DIR: coverageDir,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  const options = {
    cwd: directory,
    env,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  };
  execFileSync("git", ["init", "--quiet"], options);
  const result = spawnSync(
    process.execPath,
    [
      join(repository, "scripts/hosted-ci.mjs"),
      "unit",
      "1",
      String(unitFiles.length),
    ],
    options,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    await readFile(join(coverageDir, "unit-coverage.md"), "utf8"),
    /Line coverage: 100\.00%/u,
  );
  assert.match(
    await readFile(join(coverageDir, "lcov.info"), "utf8"),
    /^SF:.*coverage-fixture\.mjs$/mu,
  );
});

test("full unit shards cover the unit inventory, including the add-on fixture consumers", () => {
  const shards = [1, 2].map((shard) => shardFiles(unitFiles, shard, 2));
  const covered = shards.flat();
  assert.deepEqual(covered.toSorted(), unitFiles.toSorted());
  assert.deepEqual(
    [1, 2].map((shard) => shardFiles(unitFiles.toReversed(), shard, 2)),
    shards,
  );
  for (const file of ["workspace-binary", "simulation-native-group", "application-e2e-harness",
    "zammad-agent-context", "portal-workspace", "workspace-configurator"]) {
    assert(covered.includes(`tests/${file}.test.mjs`), file);
  }
});

test("expressionValue parses workflow expressions linearly without regex backtracking", () => {
  const context = {
    "inputs.flag": true,
    "inputs.count": 7,
    "inputs.name": "alpha",
    "inputs.obj": { nested: true },
  };
  assert.strictEqual(expressionValue("${{ inputs.flag }}", context), true);
  assert.strictEqual(expressionValue("${{ inputs.count }}", context), 7);
  assert.strictEqual(expressionValue("${{ null }}", context), null);
  assert.strictEqual(expressionValue("${{ inputs.obj }}", context), undefined);
  assert.strictEqual(expressionValue("prefix-${{ inputs.name }}-${{ inputs.count }}", context), "prefix-alpha-7");
  assert.strictEqual(expressionValue("a-${{ null }}-b", context), "a--b");
  assert.strictEqual(expressionValue("${{ 'it''s }} ok' }}", context), "it's }} ok");
  assert.strictEqual(expressionValue("wrap:${{ 'a''b}}c' }}:end", context), "wrap:a'b}}c:end");
  assert.strictEqual(expressionValue("${{ 'a' == '}' }}", context), false);
  assert.strictEqual(expressionValue("${{ 'a' }}}", context), "a}");
  assert.strictEqual(expressionValue("plain text", context), "plain text");
  assert.strictEqual(expressionValue(42, context), 42);
  assert.strictEqual(expressionValue("${{ inputs.flag", context), undefined);
  assert.strictEqual(expressionValue("prefix ${{ 'unclosed", context), undefined);
  assert.strictEqual(expressionValue("${{ 'ok' }} ${{ unclosed", context), undefined);
  assert.strictEqual(expressionValue("${{ 'unclosed ${{ 'ok' }}", context), undefined);

  const adversarialInputs = [
    "${{" + "''".repeat(10_000) + "'",
    "${{" + "}".repeat(10_000),
    "${{".repeat(5_000) + "''".repeat(5_000) + "'",
  ];
  for (const input of adversarialInputs) {
    const start = performance.now();
    assert.strictEqual(expressionValue(input, context), undefined);
    const elapsedMs = performance.now() - start;
    assert(elapsedMs < 50, `Expected linear scan under 50ms, got ${elapsedMs.toFixed(2)}ms`);
  }
});
