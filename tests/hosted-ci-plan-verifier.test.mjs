import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { read, repository } from "./hosted-ci-support.mjs";

const planVerifier = ".github/ci-evidence/verify.py";
const bootstrapBase = "4a24e11fdef46d3fe6b152e0c2a91dd132993045";

function verifier(command, input) {
  const result = spawnSync("python3", ["-I", "-B", planVerifier, command], {
    cwd: repository,
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

// The exact changes that turn `base` into `value`: object members are set or
// deleted by path; any other differing value is replaced whole.
function changes(base, value, path = [], found = { set: [], delete: [] }) {
  if (base === value) return found;
  const object = (item) =>
    item !== null && typeof item === "object" && !Array.isArray(item);
  if (object(base) && object(value)) {
    for (const key in base)
      if (!Object.hasOwn(value, key) || value[key] === undefined)
        found.delete.push([...path, key]);
    for (const key in value) {
      const item = value[key];
      if (item === undefined || item === base[key]) continue;
      if (!Object.hasOwn(base, key)) found.set.push([[...path, key], item]);
      else changes(base[key], item, [...path, key], found);
    }
  } else if (!isDeepStrictEqual(base, value)) {
    found.set.push([path, value]);
  }
  return found;
}

// Each case travels as its changes against its shared control, so the batch
// carries every fixture's exact evidence without repeating the tracked tree and
// sources.
function verifyPlans(evidence, bases) {
  const cases = evidence.map((item) => {
    const base = item.tier3 === true ? "tier3" : "pr";
    const found = changes(bases[base], item);
    assert(found.set.every(([path]) => path.length > 0));
    return { base, ...found };
  });
  const result = verifier("evaluate-batch", { bases, cases });
  assert.equal(result.status, 0, result.stderr);
  const reports = JSON.parse(result.stdout);
  assert.equal(reports.length, evidence.length);
  return reports;
}

function trackedTree() {
  const tree = {};
  for (const line of execFileSync("git", ["ls-files", "-s", "-z"], {
    cwd: repository,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }).split("\0")) {
    const match = /^\d+ ([0-9a-f]{40}) \d\t(.+)$/su.exec(line);
    if (match) tree[match[2]] = match[1];
  }
  return tree;
}

async function planEvidence() {
  const policy = JSON.parse(await read(".github/ci-evidence/plan.json"));
  const critical = JSON.parse(await read(".github/critical-paths.json"));
  const unitList = await read("scripts/test-unit.mjs");
  const config = JSON.parse(await read("scripts/hosted-ci-config.json"));
  const products = JSON.parse(
    await read("scripts/release/product-images.json"),
  );
  const tree = trackedTree();
  const invocations = {};
  for (const { invokedBy } of Object.values(policy.inventory.executors))
    invocations[invokedBy] = await read(invokedBy);
  for (const { invokedBy } of Object.values(policy.inventory.runners))
    for (const path of invokedBy) invocations[path] = await read(path);
  // The plan's workflow (which must run the selector) and its image inventory.
  invocations[policy.workflow] = await read(policy.workflow);
  const imagePath = policy.jobs.images.matrixLegs.inventory.path;
  invocations[imagePath] = await read(imagePath);
  const base = "b".repeat(40);
  const head = "c".repeat(40);
  const tested = "d".repeat(40);
  const selectorBlob = "e".repeat(40);
  const runId = 4242;
  const executionSteps = policy.jobs.checks.executionSteps;
  const job = (name, conclusion = "success", sha = head) => ({
    name,
    conclusion,
    run_id: runId,
    run_attempt: 1,
    head_sha: sha,
    steps: executionSteps[name]
      ? [{ name: executionSteps[name], conclusion: "success" }]
      : [],
  });
  const selection = {
    full: "false",
    checks: "true",
    "portal-http": "false",
    infra: "false",
    "dev-install": "false",
  };
  const needs = {};
  const jobs = [];
  for (const [name, spec] of Object.entries(policy.jobs)) {
    const mode = spec.pull_request;
    const required = mode === "always" || selection[mode] === "true";
    needs[name] = { result: required ? "success" : "skipped", outputs: {} };
    for (const leg of required ? spec.legs : []) jobs.push(job(leg));
  }
  // Skipped jobs keep their unexpanded names; they ran nothing.
  for (const name of [
    "PostgreSQL ${{ matrix.shard }}/4",
    "zammad-compatibility",
    "Test coverage",
  ])
    jobs.push(job(name, "skipped"));
  needs["candidate-gate"].outputs.needs_confirmation = "false";
  jobs.push({ ...job("unit-confirmation", "skipped"), status: "completed" });
  needs.changes.outputs = {
    ...selection,
    reason: "verified diff and dependency graph",
    "base-plan": JSON.stringify({
      schema: 1,
      base,
      head: tested,
      full: false,
      checks: true,
      lanes: {
        integration: false,
        "portal-http": false,
        "application-e2e": false,
        "keycloak-identity": false,
        storybook: false,
        zammad: false,
        infra: false,
        "dev-install": false,
      },
      reason: "verified diff and dependency graph",
      selector: selectorBlob,
    }),
  };
  const pr = {
    event: "pull_request",
    tier3: false,
    ref: "refs/pull/7/merge",
    repository: "WasalX/wasalx-platform",
    run: { id: runId, attempt: 1 },
    apiRun: {
      id: runId,
      run_attempt: 1,
      repository: "WasalX/wasalx-platform",
      event: "pull_request",
      path: ".github/workflows/ci.yml",
      head_sha: head,
    },
    pr: { number: 7, head, base },
    bootstrap: false,
    tested: { sha: tested, parents: [base, head] },
    truncatedTree: false,
    tree,
    baseTree: { ...tree },
    needs,
    jobs,
    basePolicy: policy,
    candidatePolicy: policy,
    baseCritical: critical,
    candidateCritical: critical,
    baseSelectorBlob: selectorBlob,
    imageInventory: null,
    invocations,
    inventory: {
      candidate: { unitList, config },
      base: { unitList, config },
    },
    // The candidate plan's own inputs, gathered from the paths it names.
    candidateInputs: {
      inventory: {
        candidate: { unitList, config },
        base: { unitList, config },
      },
      invocations,
    },
  };
  const {
    inventory: images,
    prefix,
    pendingSuffix,
  } = {
    ...policy.jobs.images.matrixLegs,
  };
  const matrix = [
    ...products.map((row) => ({
      image: row.image,
      pending: row.stagesAddon === true && row.image === "zammad",
    })),
    ...images.additional.map((image) => ({ image, pending: false })),
  ];
  const tier3Needs = {};
  const tier3Jobs = [];
  for (const [name, spec] of Object.entries(policy.jobs)) {
    const required = spec.tier3 === "always";
    tier3Needs[name] = {
      result: required ? "success" : "skipped",
      outputs: {},
    };
    if (!required) continue;
    const legs =
      spec.legs ??
      matrix.map(
        ({ image, pending }) => prefix + image + (pending ? pendingSuffix : ""),
      );
    for (const leg of legs) tier3Jobs.push(job(leg, "success", tested));
  }
  for (const name of ["privacy", "dependency-review", "Portal HTTP"])
    tier3Jobs.push(job(name, "skipped", tested));
  tier3Jobs.push(job("Test coverage", "success", tested));
  tier3Needs["candidate-gate"].outputs.needs_confirmation = "false";
  tier3Jobs.push({
    ...job("unit-confirmation", "skipped", tested),
    status: "completed",
  });
  tier3Needs.changes.outputs = { matrix: JSON.stringify({ include: matrix }) };
  const tier3 = {
    ...pr,
    event: "schedule",
    tier3: true,
    ref: "refs/heads/main",
    apiRun: { ...pr.apiRun, event: "schedule", head_sha: tested },
    pr: null,
    tested: { sha: tested, parents: [base] },
    baseTree: null,
    needs: tier3Needs,
    jobs: tier3Jobs,
    basePolicy: null,
    candidatePolicy: policy,
    baseSelectorBlob: null,
    imageInventory: products,
    inventory: { candidate: { unitList, config }, base: null },
    candidateInputs: null,
  };
  return { pr, tier3, unitList, config, policy, critical, tree, products };
}

test("base-bound plan verifier passes controls and blocks each negative-proof fixture", async () => {
  const { pr, tier3, unitList, config, policy, critical, tree, products } =
    await planEvidence();
  // Evidence is JSON data: copy every object and array, share immutable strings.
  const clone = (value) => {
    if (Array.isArray(value)) return value.map(clone);
    if (value === null || typeof value !== "object") return value;
    const copy = {};
    for (const key in value) copy[key] = clone(value[key]);
    return copy;
  };
  const unitFiles = [...unitList.matchAll(/["'](tests\/[^"']+)["']/gu)].map(
    (match) => match[1],
  );
  const [first, second] = unitFiles;
  const mutate = (source, change) => {
    const evidence = clone(source);
    change(evidence);
    return evidence;
  };
  const basePlan = (evidence, change) => {
    const record = JSON.parse(evidence.needs.changes.outputs["base-plan"]);
    change(record);
    evidence.needs.changes.outputs["base-plan"] = JSON.stringify(record);
  };
  const fullCandidate = (evidence) => {
    Object.assign(evidence.needs.changes.outputs, {
      full: "true",
      checks: "true",
      "portal-http": "true",
      infra: "true",
      "dev-install": "true",
    });
    for (const [name, leg] of [
      ["portal-http", "Portal HTTP"],
      ["infra-validate", "infra-validate"],
      ["dev-install-dryrun", "dev-install-dryrun"],
    ]) {
      evidence.needs[name].result = "success";
      evidence.jobs.push({ ...evidence.jobs[0], name: leg, steps: [] });
    }
  };
  const selfGate = (evidence, leg) => {
    evidence.jobs.find((job) => job.name === leg).steps[0].conclusion =
      "skipped";
  };
  const unaffected = (evidence) => {
    evidence.needs.changes.outputs.checks = "false";
    basePlan(evidence, (record) => {
      record.checks = false;
    });
  };
  const imageMatrix = (evidence, change) => {
    const matrix = JSON.parse(evidence.needs.changes.outputs.matrix);
    change(matrix.include);
    evidence.needs.changes.outputs.matrix = JSON.stringify(matrix);
  };
  const bootstrap = (evidence) => {
    evidence.basePolicy = null;
    evidence.bootstrap = true;
    evidence.pr.base = bootstrapBase;
    evidence.tested.parents = [bootstrapBase, evidence.pr.head];
    basePlan(evidence, (record) => {
      record.base = bootstrapBase;
    });
  };
  const zammadLegs = policy.jobs["zammad-compatibility"].legs;
  const cases = [
    ["PR control", pr, "pass"],
    ["Tier 3 control", tier3, "pass"],
    [
      "missing matrix leg",
      mutate(pr, (e) => {
        e.jobs = e.jobs.filter((job) => job.name !== "Unit 2/2");
      }),
      "fail",
      /checks: missing leg Unit 2\/2/u,
    ],
    [
      "duplicate leg substituted for a missing leg at constant count",
      mutate(pr, (e) => {
        e.jobs = e.jobs.map((job) =>
          job.name === "Unit 2/2" ? { ...job, name: "Unit 1/2" } : job,
        );
      }),
      "fail",
      /leg Unit 1\/2 ran 2 times/u,
    ],
    [
      "extra successful leg",
      mutate(pr, (e) => {
        e.jobs.push({ ...e.jobs[0], name: "Unit 3/2" });
      }),
      "fail",
      /unplanned leg Unit 3\/2 concluded success/u,
    ],
    [
      "extra successful leg of a skipped job",
      mutate(pr, (e) => {
        e.jobs.push({ ...e.jobs[0], name: "PostgreSQL 1/4" });
      }),
      "fail",
      /unplanned leg PostgreSQL 1\/4 concluded success/u,
    ],
    [
      "missing job in the gate's needs",
      mutate(pr, (e) => {
        delete e.needs.checks;
      }),
      "fail",
      /checks: missing from ci-gate needs/u,
    ],
    [
      "failed leg under a green job result",
      mutate(pr, (e) => {
        e.jobs.find((job) => job.name === "Collection").conclusion =
          "cancelled";
      }),
      "fail",
      /leg Collection concluded cancelled/u,
    ],
    [
      "unit leg self-gates while the base selector requires checks",
      mutate(pr, (e) => selfGate(e, "Unit 2/2")),
      "fail",
      /leg Unit 2\/2 self-gated its required step Run unit shard \(skipped\)/u,
    ],
    [
      "collection leg self-gates while checks are selected",
      mutate(pr, (e) => {
        basePlan(e, (record) => {
          record.checks = false;
        });
        selfGate(e, "Collection");
      }),
      "fail",
      /leg Collection self-gated its required step Collect tests/u,
    ],
    [
      "unit leg drops its execution step",
      mutate(pr, (e) => {
        e.jobs.find((job) => job.name === "Unit 1/2").steps = [];
      }),
      "fail",
      /leg Unit 1\/2 self-gated its required step Run unit shard \(0 steps\)/u,
    ],
    [
      "unaffected PR self-gates its unit and collection legs",
      mutate(pr, (e) => {
        unaffected(e);
        for (const leg of ["Unit 1/2", "Unit 2/2", "Collection"])
          selfGate(e, leg);
      }),
      "pass",
    ],
    [
      "unit leg self-gates in Tier 3",
      mutate(tier3, (e) => selfGate(e, "Unit 1/2")),
      "fail",
      /leg Unit 1\/2 self-gated its required step/u,
    ],
    [
      "missing PostgreSQL leg in Tier 3",
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter((job) => job.name !== "PostgreSQL 3/4");
      }),
      "fail",
      /integration: missing leg PostgreSQL 3\/4/u,
    ],
    [
      "missing browser leg in Tier 3",
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter(
          (job) => job.name !== "Application E2E (ar, agent,auditor)",
        );
      }),
      "fail",
      /application-e2e: missing leg Application E2E \(ar, agent,auditor\)/u,
    ],
    ...zammadLegs.map((leg) => [
      `missing Zammad leg ${leg} in Tier 3`,
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter((job) => job.name !== leg);
      }),
      "fail",
      new RegExp(
        `zammad-compatibility: missing leg ${leg.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
        "u",
      ),
    ]),
    [
      "retired single Zammad browser leg in Tier 3",
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter((job) => !/\(browser-[12]\)$/u.test(job.name));
        e.jobs.push({
          ...e.jobs[0],
          name: "zammad-compatibility / Zammad compatibility (browser)",
        });
      }),
      "fail",
      /unplanned leg zammad-compatibility \/ Zammad compatibility \(browser\)/u,
    ],
    [
      "inherited green job from an earlier attempt on a verdict-only rerun",
      mutate(tier3, (e) => {
        e.run.attempt = 2;
        e.apiRun.run_attempt = 2;
      }),
      "pass",
    ],
    [
      "stale failed job from an earlier attempt",
      mutate(tier3, (e) => {
        e.run.attempt = 2;
        e.apiRun.run_attempt = 2;
        e.jobs.find((job) => job.name === "Test coverage").conclusion =
          "failure";
      }),
      "fail",
      /job Test coverage is stale evidence from attempt 1/u,
    ],
    [
      "job attempt zero",
      mutate(pr, (e) => {
        e.jobs[0].run_attempt = 0;
      }),
      "fail",
      /invalid attempt/u,
    ],
    [
      "run attempt zero",
      mutate(pr, (e) => {
        e.run.attempt = 0;
        e.apiRun.run_attempt = 0;
      }),
      "fail",
      /run identity is not a positive run and attempt/u,
    ],
    [
      "missing external image leg in Tier 3",
      mutate(tier3, (e) => {
        e.jobs = e.jobs.filter((job) => job.name !== "Build portal");
      }),
      "fail",
      /images: missing leg Build portal/u,
    ],
    [
      "malformed external image plan in Tier 3",
      mutate(tier3, (e) => {
        e.needs.changes.outputs.matrix = '{"include":[]}';
      }),
      "fail",
      /images: external matrix plan is missing, empty or malformed/u,
    ],
    [
      "external image plan drops a protected image together with its leg",
      mutate(tier3, (e) => {
        imageMatrix(e, (rows) =>
          rows.splice(
            rows.findIndex((row) => row.image === "portal"),
            1,
          ),
        );
        e.jobs = e.jobs.filter((job) => job.name !== "Build portal");
      }),
      "fail",
      /external matrix plan differs from scripts\/release\/product-images\.json \(missing \['portal'\]/u,
    ],
    [
      "external image plan marks an image pending without an add-on stage",
      mutate(tier3, (e) => {
        imageMatrix(e, (rows) => {
          rows.find((row) => row.image === "portal").pending = true;
        });
        e.jobs.find((job) => job.name === "Build portal").name =
          "Build portal (pending add-on source)";
      }),
      "fail",
      /marks portal pending without an add-on stage/u,
    ],
    [
      "unreadable protected image inventory",
      mutate(tier3, (e) => {
        e.imageInventory = null;
      }),
      "fail",
      /protected image inventory .* is unreadable/u,
    ],
    [
      "protected image inventory with a whitespace-only image name",
      mutate(tier3, (e) => {
        e.imageInventory = clone(products);
        e.imageInventory[0].image = "   ";
      }),
      "fail",
      /protected image inventory .* is unreadable/u,
    ],
    [
      "external image plan with a whitespace-only leg",
      mutate(tier3, (e) => {
        imageMatrix(e, (rows) => rows.push({ image: " ", pending: false }));
        e.jobs.push({ ...e.jobs[0], name: "Build  ", steps: [] });
      }),
      "fail",
      /images: external matrix plan has an unnamed leg/u,
    ],
    [
      "plan image inventory with a whitespace-only image name",
      mutate(pr, (e) => {
        const imagePath = policy.jobs.images.matrixLegs.inventory.path;
        const rows = clone(products);
        rows[0].image = " \t ";
        e.invocations = { ...e.invocations, [imagePath]: JSON.stringify(rows) };
      }),
      "fail",
      /plan image inventory scripts\/release\/product-images\.json has no named image rows/u,
    ],
    [
      "Tier 3 run from another ref",
      mutate(tier3, (e) => {
        e.ref = "refs/heads/feature";
      }),
      "fail",
      /provenance mismatch: Tier 3 ref/u,
    ],
    [
      "duplicate unit file substituted for a missing one at constant count",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(
          `"${second}"`,
          `"${first}"`,
        );
      }),
      "fail",
      new RegExp(`unexplained removal of ${second}`, "u"),
    ],
    [
      "unit plan names an untracked file",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(
          `"${first}"`,
          `"${first}","tests/missing-file.test.mjs"`,
        );
      }),
      "fail",
      /unit plan lists untracked tests\/missing-file\.test\.mjs/u,
    ],
    [
      "changed exclusion hides a base unit test",
      mutate(pr, (e) => {
        e.inventory.candidate.config = {
          ...clone(config),
          excludedPatterns: [...config.excludedPatterns, first],
        };
      }),
      "fail",
      new RegExp(`changed exclusion hides ${first}`, "u"),
    ],
    [
      "unit test moved to a reviewed runner",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
        e.invocations["scripts/test-postgres-integration.mjs"] +=
          `\nexecFileSync(process.execPath, ["--test", "${first}"], { stdio: "inherit" });\n`;
      }),
      "pass",
      null,
      new RegExp(
        `${first} moved from the unit plan to runner:integration`,
        "u",
      ),
    ],
    [
      "unit test with two owners",
      mutate(pr, (e) => {
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Duplicate owner.",
        };
      }),
      "fail",
      new RegExp(`${first} has more than one owner`, "u"),
    ],
    [
      "new test that only collection imports",
      mutate(pr, (e) => {
        e.tree["tests/import-only.test.mjs"] = "a".repeat(40);
      }),
      "fail",
      /tests\/import-only\.test\.mjs has no execution owner \(collection only imports it\)/u,
    ],
    [
      "base test deleted and dropped from the unit plan",
      mutate(pr, (e) => {
        delete e.tree[first];
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
      }),
      "fail",
      new RegExp(`base test ${first} was deleted`, "u"),
    ],
    [
      "base test renamed with the same content and owner",
      mutate(pr, (e) => {
        const renamed = first.replace(/\.test\.mjs$/u, "-renamed.test.mjs");
        e.tree[renamed] = e.tree[first];
        delete e.tree[first];
        e.inventory.candidate.unitList = unitList.replace(
          `"${first}"`,
          `"${renamed}"`,
        );
      }),
      "pass",
      null,
      new RegExp(`base test ${first} moved to`, "u"),
    ],
    [
      "executor that does not run its test",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] = "jobs: {}";
      }),
      "fail",
      /tests\/pull-verify\.test\.mjs executor \.github\/workflows\/nightly-install\.yml does not run it/u,
    ],
    [
      "unknown base plan without run_all",
      mutate(pr, (e) => {
        delete e.needs.changes.outputs["base-plan"];
      }),
      "fail",
      /record is missing; the unknown plan requires run_all/u,
    ],
    [
      "unknown base plan with run_all",
      mutate(pr, (e) => {
        delete e.needs.changes.outputs["base-plan"];
        fullCandidate(e);
      }),
      "pass",
    ],
    [
      "base selector requires the full plan",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.full = true;
          record.lanes = {};
          record.reason = "selection unavailable (graph error)";
        }),
      ),
      "fail",
      /skips work the base selector requires/u,
    ],
    [
      "candidate drops a base-selected lane",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.lanes["portal-http"] = true;
        }),
      ),
      "fail",
      /skips portal-http/u,
    ],
    [
      "base record names its base as HEAD^1",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.base = "HEAD^1";
        }),
      ),
      "fail",
      /record base is not a full commit or blob ID/u,
    ],
    [
      "malformed base record cannot be bypassed by a full candidate",
      mutate(pr, (e) => {
        basePlan(e, (record) => {
          record.base = "HEAD^1";
        });
        fullCandidate(e);
      }),
      "fail",
      /record base is not a full commit or blob ID/u,
    ],
    [
      "partial base record without a lane map",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          delete record.lanes;
        }),
      ),
      "fail",
      /record has the wrong fields/u,
    ],
    [
      "partial base record with an incomplete lane map",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          delete record.lanes.infra;
        }),
      ),
      "fail",
      /record lane map is incomplete/u,
    ],
    [
      "base record with a non-boolean lane",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.lanes.infra = "true";
        }),
      ),
      "fail",
      /record lane map is malformed/u,
    ],
    [
      "base record with an extra field",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.override = true;
        }),
      ),
      "fail",
      /record has the wrong fields/u,
    ],
    [
      "base record that is not JSON",
      mutate(pr, (e) => {
        e.needs.changes.outputs["base-plan"] = "{";
      }),
      "fail",
      /record is not JSON/u,
    ],
    [
      "spoofed base plan tree",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.head = "f".repeat(40);
        }),
      ),
      "fail",
      /computed for another tree/u,
    ],
    [
      "spoofed base selector",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.selector = "0".repeat(40);
        }),
      ),
      "fail",
      /did not run the protected base selector/u,
    ],
    [
      "job from another run",
      mutate(pr, (e) => {
        e.jobs[0].run_id = 1;
      }),
      "fail",
      /belongs to another run/u,
    ],
    [
      "job from a later attempt",
      mutate(pr, (e) => {
        e.jobs[0].run_attempt = 2;
      }),
      "fail",
      /invalid attempt/u,
    ],
    [
      "other workflow",
      mutate(pr, (e) => {
        e.apiRun.path = ".github/workflows/other.yml";
      }),
      "fail",
      /provenance mismatch: workflow path/u,
    ],
    [
      "other PR head",
      mutate(pr, (e) => {
        e.apiRun.head_sha = "f".repeat(40);
      }),
      "fail",
      /provenance mismatch: PR head/u,
    ],
    [
      "tested tree from another base",
      mutate(pr, (e) => {
        e.tested.parents = ["f".repeat(40), e.pr.head];
      }),
      "fail",
      /provenance mismatch: tested base/u,
    ],
    [
      "candidate deletes the plan",
      mutate(pr, (e) => {
        e.candidatePolicy = null;
      }),
      "fail",
      /candidate removes \.github\/ci-evidence\/plan\.json/u,
    ],
    [
      "candidate unprotects the plan",
      mutate(pr, (e) => {
        e.candidateCritical = clone(critical);
        for (const paths of Object.values(e.candidateCritical.classes))
          paths.splice(
            0,
            paths.length,
            ...paths.filter((p) => p !== ".github/**"),
          );
      }),
      "fail",
      /candidate critical paths do not protect \.github\/ci-evidence\/verify\.py/u,
    ],
    [
      "candidate plan cannot excuse a missing base-plan leg",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.checks.legs = [
          "Lint",
          "Unit 1/2",
          "Typecheck",
          "Collection",
        ];
        delete e.candidatePolicy.jobs.checks.executionSteps["Unit 2/2"];
        e.jobs = e.jobs.filter((job) => job.name !== "Unit 2/2");
      }),
      "fail",
      /^checks: missing leg Unit 2\/2$/u,
    ],
    [
      "candidate plan drops a leg that still runs",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.checks.legs = [
          "Lint",
          "Unit 1/2",
          "Typecheck",
          "Collection",
        ];
        delete e.candidatePolicy.jobs.checks.executionSteps["Unit 2/2"];
      }),
      "pass",
      null,
      /candidate plan changes job checks/u,
    ],
    [
      "candidate plan adds a leg that runs",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.checks.legs.push("Unit 3/3");
        e.jobs.push({ ...e.jobs[0], name: "Unit 3/3", steps: [] });
      }),
      "pass",
      null,
      /candidate plan changes job checks/u,
    ],
    [
      "candidate plan adds a leg that does not run",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.checks.legs.push("Unit 3/3");
      }),
      "fail",
      /candidate plan: checks: missing leg Unit 3\/3/u,
    ],
    [
      "invalid candidate plan",
      mutate(pr, (e) => {
        e.candidatePolicy = { ...clone(policy), schemaVersion: 2 };
      }),
      "fail",
      /candidate plan is invalid/u,
    ],
    [
      "unplanned job failure",
      mutate(pr, (e) => {
        e.needs.extra = { result: "failure", outputs: {} };
      }),
      "fail",
      /extra: unplanned job concluded failure/u,
    ],
    [
      "unplanned job success",
      mutate(pr, (e) => {
        e.needs.extra = { result: "success", outputs: {} };
      }),
      "fail",
      /extra: unplanned job concluded success/u,
    ],
    // Each plan is judged on its own inputs, and the candidate keeps the verifier.
    [
      "candidate removes the verifier",
      mutate(pr, (e) => {
        delete e.tree[".github/ci-evidence/verify.py"];
      }),
      "fail",
      /candidate removes \.github\/ci-evidence\/verify\.py/u,
    ],
    [
      "candidate plan names a nonexistent unit list",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.inventory.unitList = "scripts/missing-unit.mjs";
        e.candidateInputs.inventory = {
          candidate: null,
          base: null,
        };
      }),
      "invalid",
      /candidate plan candidate test inventory is missing/u,
    ],
    [
      "candidate plan names a nonexistent inventory config",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.inventory.config = "scripts/missing-config.json";
        e.candidateInputs.inventory = {
          candidate: { unitList, config: null },
          base: null,
        };
      }),
      "invalid",
      /candidate plan candidate inventory config needs/u,
    ],
    [
      "candidate plan names a nonexistent selector",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.selection.selector = "scripts/missing-selector.mjs";
      }),
      "fail",
      /candidate plan: plan selector scripts\/missing-selector\.mjs is not tracked/u,
    ],
    [
      "candidate plan names a non-selector file as its selector",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.selection.selector = "DELIVERY.md";
      }),
      "fail",
      /candidate plan: plan selector DELIVERY\.md is not a Node selector module/u,
    ],
    [
      "candidate plan names a module its workflow never runs as its selector",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.selection.selector = "scripts/test-unit.mjs";
      }),
      "fail",
      /candidate plan: plan selector scripts\/test-unit\.mjs is not run by \.github\/workflows\/ci\.yml/u,
    ],
    [
      "candidate selector named only in a step name and a diagnostic",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.selection.selector = "scripts/test-unit.mjs";
        e.candidateInputs.invocations = { ...e.candidateInputs.invocations };
        e.candidateInputs.invocations[".github/workflows/ci.yml"] +=
          "\n      - name: node scripts/test-unit.mjs\n        run: echo node scripts/test-unit.mjs\n";
      }),
      "fail",
      /candidate plan: plan selector scripts\/test-unit\.mjs is not run by/u,
    ],
    // Only the changes job's selection step command runs the selector.
    [
      "protected selector only as an argument of node --eval in the selection step",
      mutate(pr, (e) => {
        const step = "        run: node scripts/ci-selection.mjs\n";
        e.invocations = {
          ...e.invocations,
          [policy.workflow]: e.invocations[policy.workflow].replace(
            step,
            "        run: node --eval 'void 0' scripts/ci-selection.mjs\n",
          ),
        };
      }),
      "fail",
      /^plan selector scripts\/ci-selection\.mjs is not run by \.github\/workflows\/ci\.yml \(job changes, step selection\)/u,
    ],
    ...[
      [
        "the selector self-test another changes step runs",
        "scripts/ci-selection.test.mjs",
      ],
      ["a module another job runs", "scripts/hosted-ci.mjs"],
      [
        "an argument of the selector in the selection step",
        "scripts/test-unit.mjs",
        "node scripts/ci-selection.mjs scripts/test-unit.mjs",
      ],
      [
        "an argument of node -e in the selection step",
        "scripts/test-unit.mjs",
        `node -e "import(process.argv[1])" scripts/test-unit.mjs`,
      ],
      ...["--check", "-c", "--version", "-h"].map((flag) => [
        `only syntax-checked by node ${flag} in the selection step`,
        "scripts/test-unit.mjs",
        `node ${flag} scripts/test-unit.mjs`,
      ]),
      [
        "only text in a multiline node -e string in the selection step",
        "scripts/test-unit.mjs",
        `|\n          node -e "\n          node scripts/test-unit.mjs\n          "`,
      ],
      [
        "only a heredoc body line in the selection step",
        "scripts/test-unit.mjs",
        "|\n          cat <<'EOF'\n          node scripts/test-unit.mjs\n          EOF",
      ],
      [
        "a selection step outside the changes job",
        "scripts/test-unit.mjs",
        null,
        "\n      - id: selection\n        run: node scripts/test-unit.mjs\n",
      ],
      [
        "an env value named run in the selection step",
        "scripts/test-unit.mjs",
        "node scripts/ci-selection.mjs\n        env:\n          run: node scripts/test-unit.mjs",
      ],
    ].map(([kind, selector, command, appended]) => [
      `candidate selector is ${kind}`,
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.selection.selector = selector;
        const workflow = e.candidateInputs.invocations[policy.workflow];
        const step = "        run: node scripts/ci-selection.mjs\n";
        assert.equal(workflow.split(step).length, 2);
        e.candidateInputs.invocations = {
          ...e.candidateInputs.invocations,
          [policy.workflow]:
            (command
              ? workflow.replace(step, `        run: ${command}\n`)
              : workflow) + (appended ?? ""),
        };
      }),
      "fail",
      new RegExp(
        `candidate plan: plan selector ${selector.replaceAll(".", "\\.")} is not run by \\.github/workflows/ci\\.yml \\(job changes, step selection\\)`,
        "u",
      ),
    ]),
    [
      "candidate plan names a nonexistent image inventory",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.images.matrixLegs.inventory.path =
          "scripts/release/missing-images.json";
        e.candidateInputs.invocations = { ...e.candidateInputs.invocations };
        e.candidateInputs.invocations["scripts/release/missing-images.json"] =
          null;
      }),
      "fail",
      /candidate plan: plan image inventory scripts\/release\/missing-images\.json is not tracked/u,
    ],
    [
      "candidate plan names an unparsable image inventory",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.images.matrixLegs.inventory.path = "DELIVERY.md";
        e.candidateInputs.invocations = { ...e.candidateInputs.invocations };
        e.candidateInputs.invocations["DELIVERY.md"] = "# Delivery\n";
      }),
      "fail",
      /candidate plan: plan image inventory DELIVERY\.md is missing or not JSON/u,
    ],
    [
      "candidate plan names a JSON file without image rows",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.images.matrixLegs.inventory.path =
          ".github/critical-paths.json";
        e.candidateInputs.invocations = { ...e.candidateInputs.invocations };
        e.candidateInputs.invocations[".github/critical-paths.json"] =
          JSON.stringify(critical);
      }),
      "fail",
      /candidate plan: plan image inventory \.github\/critical-paths\.json has no named image rows/u,
    ],
    [
      "candidate plan names a nonexistent executor script",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.inventory.executors[
          "tests/pull-verify.test.mjs"
        ].invokedBy = "scripts/missing-executor.sh";
      }),
      "fail",
      /candidate plan: plan executor scripts\/missing-executor\.sh is not tracked/u,
    ],
    [
      "candidate plan is checked against its own inventory",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.checks.legs.push("Unit 3/3");
        e.jobs.push({ ...e.jobs[0], name: "Unit 3/3", steps: [] });
        e.candidateInputs.inventory.candidate = {
          unitList: unitList.replace(`"${first}",`, ""),
          config,
        };
      }),
      "fail",
      new RegExp(`candidate plan: unexplained removal of ${first}`, "u"),
    ],
    [
      "changed candidate plan without its own inputs",
      mutate(pr, (e) => {
        e.candidatePolicy = clone(policy);
        e.candidatePolicy.jobs.checks.legs.push("Unit 3/3");
        e.jobs.push({ ...e.jobs[0], name: "Unit 3/3", steps: [] });
        e.candidateInputs = null;
      }),
      "invalid",
      /candidate plan inputs are missing/u,
    ],
    // The selection record has an exact schema and lane map.
    [
      "base record with a boolean schema",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.schema = true;
        }),
      ),
      "fail",
      /record has an unknown schema/u,
    ],
    [
      "base record with an unexpected lane",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.lanes.override = false;
        }),
      ),
      "fail",
      /record names unexpected lanes \['override'\]/u,
    ],
    [
      "partial base record with only the output lanes",
      mutate(pr, (e) =>
        basePlan(e, (record) => {
          record.lanes = {
            "portal-http": false,
            infra: false,
            "dev-install": false,
          };
        }),
      ),
      "fail",
      /record lane map is incomplete/u,
    ],
    [
      "full base record with a partial lane map",
      mutate(pr, (e) => {
        basePlan(e, (record) => {
          record.full = true;
          record.lanes = { infra: true };
        });
        fullCandidate(e);
      }),
      "fail",
      /record lane map is incomplete/u,
    ],
    [
      "full base record with no lanes and a full candidate",
      mutate(pr, (e) => {
        basePlan(e, (record) => {
          record.full = true;
          record.lanes = {};
        });
        fullCandidate(e);
      }),
      "pass",
    ],
    // Only code that runs a test owns it; comments run nothing.
    [
      "runner assignment without an invocation",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
      }),
      "fail",
      new RegExp(`${first} runner integration does not run it`, "u"),
    ],
    [
      "runner invocation only in a comment",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
        e.invocations["scripts/test-postgres-integration.mjs"] +=
          `\n// run(["--test", "${first}"]);\n/* ${first} */\n`;
      }),
      "fail",
      new RegExp(`${first} runner integration does not run it`, "u"),
    ],
    [
      "comment-only executor",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "# node --test tests/pull-verify.test.mjs\njobs: {} # tests/installer-nightly-grafana.test.mjs\n";
      }),
      "fail",
      /tests\/pull-verify\.test\.mjs executor \.github\/workflows\/nightly-install\.yml does not run it/u,
    ],
    [
      "runner invocation only in a step name and diagnostics",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "portal-integration",
          reason: "Needs the portal stack.",
        };
        e.invocations[".github/workflows/ci.yml"] +=
          `\n      - name: node --test ${first}\n` +
          `        run: |\n` +
          `          echo "node --test ${first}"\n` +
          `          printf '%s\\n' ${first}\n` +
          `          node -e "console.log('${first}')"\n`;
      }),
      "fail",
      new RegExp(`${first} runner portal-integration does not run it`, "u"),
    ],
    [
      "runner invocation only in a log line and an error message",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
        e.invocations["scripts/test-postgres-integration.mjs"] +=
          `\nconsole.log("${first}");\nthrow new Error("run ${first} by hand");\n` +
          `const skipped = ["--test", "${first}"];\n`;
      }),
      "fail",
      new RegExp(`${first} runner integration does not run it`, "u"),
    ],
    [
      "executor invocation only in a step name",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "jobs:\n  verify:\n    steps:\n" +
          "      - name: node --test tests/pull-verify.test.mjs\n" +
          "        run: echo tests/installer-nightly-grafana.test.mjs\n";
      }),
      "fail",
      /tests\/pull-verify\.test\.mjs executor \.github\/workflows\/nightly-install\.yml does not run it/u,
    ],
    [
      "executor invocation only under env, with and defaults run keys",
      mutate(pr, (e) => {
        const run = "node --test tests/pull-verify.test.mjs";
        e.invocations[".github/workflows/nightly-install.yml"] =
          `env:\n  run: ${run}\ndefaults:\n  run:\n    shell: ${run}\n` +
          `jobs:\n  verify:\n    env:\n      run: ${run}\n    steps:\n` +
          `      - name: verify\n        env:\n          run: ${run}\n` +
          `        with:\n          run: ${run}\n` +
          "        run: node --test tests/installer-nightly-grafana.test.mjs\n";
      }),
      "fail",
      /tests\/pull-verify\.test\.mjs executor \.github\/workflows\/nightly-install\.yml does not run it/u,
    ],
    [
      "executor run by a compact step list after its env",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "jobs:\n  verify:\n    steps:\n    - name: verify\n      env:\n" +
          "        run: echo\n      run: >-\n        node --test\n" +
          "        ./tests/pull-verify.test.mjs tests/installer-nightly-grafana.test.mjs\n";
      }),
      "pass",
    ],
    [
      "executor invocation only as inline-code and script arguments",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "jobs:\n  verify:\n    steps:\n      - run: |\n" +
          "          node --test tests/installer-nightly-grafana.test.mjs\n" +
          `          node -e "require('node:child_process')" tests/pull-verify.test.mjs\n` +
          "          node --eval 'void 0' tests/pull-verify.test.mjs\n" +
          "          node -p 1 --test tests/pull-verify.test.mjs\n" +
          "          node scripts/hosted-ci.mjs tests/pull-verify.test.mjs\n";
      }),
      "fail",
      /tests\/pull-verify\.test\.mjs executor \.github\/workflows\/nightly-install\.yml does not run it/u,
    ],
    ...[
      ["node --check", "node --check tests/pull-verify.test.mjs"],
      ["node -c before --test", "node -c --test tests/pull-verify.test.mjs"],
      ["node --test -c", "node --test -c tests/pull-verify.test.mjs"],
      ["combined node -vc", "node -vc tests/pull-verify.test.mjs"],
      ["node --help", "node --help tests/pull-verify.test.mjs"],
      [
        "a multiline node -e string",
        'node -e "\n          node --test tests/pull-verify.test.mjs\n          "',
      ],
      [
        "a multiline single-quoted node --print string",
        "node --print 'x\n          node tests/pull-verify.test.mjs'",
      ],
      [
        "a quoted heredoc body",
        "cat <<'EOF'\n          node --test tests/pull-verify.test.mjs\n          EOF",
      ],
      [
        "a tab-stripped heredoc body after another command",
        "cat > run.sh <<-DONE && echo ok\n          node --test tests/pull-verify.test.mjs\n          DONE",
      ],
      [
        "a heredoc body ended only by its unindented delimiter",
        "cat <<'EOF'\n            EOF\n          node --test tests/pull-verify.test.mjs\n          EOF",
      ],
      [
        "an unterminated heredoc body",
        "cat <<EOF\n          node --test tests/pull-verify.test.mjs",
      ],
      [
        "a double-quoted string after a quoted heredoc-like word",
        "echo '<<X '\n          echo \"\n          X\n" +
          '          node --test tests/pull-verify.test.mjs # "',
      ],
      [
        "an ANSI-C quoted string that spans lines",
        "echo $'\\'\n          node --test tests/pull-verify.test.mjs\n          a'b\\'",
      ],
      ...[
        "--title tests/pull-verify.test.mjs /dev/null",
        "--env-file-if-exists tests/pull-verify.test.mjs /dev/null",
        "--redirect-warnings tests/pull-verify.test.mjs /dev/null",
        "--test --test-only tests/pull-verify.test.mjs",
        "--test --test-skip-pattern=. tests/pull-verify.test.mjs",
        "--test --test-name-pattern . tests/pull-verify.test.mjs",
        "--test --test-shard=1/2 tests/pull-verify.test.mjs",
      ].map((args) => [
        `a node ${args.split(/[ =]/u).find((word) => word !== "--test")} option`,
        `node ${args}`,
      ]),
      [
        "a command substitution whose quote hides a comment",
        `echo "$(echo '"')"\n          # '; node --test tests/pull-verify.test.mjs`,
      ],
      [
        "a parameter expansion whose quote hides a comment",
        `echo "\${x:-"'"}"\n          # '; node --test tests/pull-verify.test.mjs`,
      ],
      [
        "a backtick substitution whose quote hides a comment",
        "echo \"`echo '\"'`\"\n          # '; node --test tests/pull-verify.test.mjs",
      ],
      ...[
        "NODE_OPTIONS=--test-only node",
        "env NODE_OPTIONS=--test-only node",
        "PATH=/tmp/fake node",
        "env -u FOO node",
        "env -S node",
        "export NODE_OPTIONS=--test-only\n          node",
        'echo "NODE_OPTIONS=--test-only" >> "$GITHUB_ENV"\n          node',
        "if export NODE_OPTIONS=--test-only; then :; fi\n          node",
        "{ PATH=/tmp/fake; }\n          node",
        "builtin export NODE_OPTIONS=--test-only\n          node",
        "command export NODE_OPTIONS=--test-only\n          node",
        "PATH+=:/tmp/fake\n          node",
        "PATH[0]=/tmp/fake\n          node",
        'echo "Tk9ERV9PUFRJT05TPS0tdGVzdC1vbmx5" | base64 -d >> "$GITHUB_ENV"\n          node',
      ].map((prefix) => [
        `a node command after ${prefix.split("\n")[0].replace(/ node$/u, "")}`,
        `${prefix} --test tests/pull-verify.test.mjs`,
      ]),
    ].map(([kind, line]) => [
      `executor invocation only in ${kind}`,
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "jobs:\n  verify:\n    steps:\n      - run: |\n" +
          "          node --test tests/installer-nightly-grafana.test.mjs\n" +
          `          ${line}\n`;
      }),
      "fail",
      /tests\/pull-verify\.test\.mjs executor \.github\/workflows\/nightly-install\.yml does not run it/u,
    ]),
    [
      "executor run after literal echo and printf GITHUB_ENV writes",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "jobs:\n  verify:\n    steps:\n" +
          "      - run: |\n" +
          `          printf 'WASALX_A=%s\\nWASALX_B=%s\\n' "$a" "$b" >> "$GITHUB_ENV"\n` +
          '          echo "WASALX_C=$c" >> "$GITHUB_ENV"\n' +
          "      - run: node --test tests/installer-nightly-grafana.test.mjs tests/pull-verify.test.mjs\n";
      }),
      "pass",
    ],
    [
      "executor run beside nested substitutions, PATH=$PATH and a commented uses",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "jobs:\n  verify:\n    steps:\n" +
          "      - uses: actions/checkout@v1 # pinned\n" +
          "      - run: |\n" +
          `          ids="$(node -p "require('./x.json').ids.join('\\n')")"\n` +
          '          sha="${SHA:-$(git rev-parse HEAD)}"\n' +
          '          env -i PATH="$PATH" node --test tests/installer-nightly-grafana.test.mjs \\\n' +
          "            tests/pull-verify.test.mjs # done\n";
      }),
      "pass",
    ],
    [
      "executor run after a heredoc and a multiline quoted string",
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          "jobs:\n  verify:\n    steps:\n      - run: |\n" +
          "          cat <<'EOF' > notes.txt\n" +
          "          node --test is documented here\n" +
          "          EOF\n" +
          '          echo "two\n' +
          '          lines" |\n' +
          "          tee -a notes.txt\n" +
          "          node --test tests/installer-nightly-grafana.test.mjs \\\n" +
          "            tests/pull-verify.test.mjs\n";
      }),
      "pass",
    ],
    ...[
      [
        "a block scalar with an explicit indentation indicator",
        "      - run: |2\n" +
          "            cat <<'EOF'\n" +
          "            EOF\n" +
          "            node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "a folded empty-delimiter heredoc across a blank line",
        "      - run: >\n" +
          "          cat <<''\n" +
          "\n" +
          "          node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "a quoted heredoc whose delimiter appears only across a backslash-newline",
        "      - run: |\n" +
          "          cat <<'E OF'\n" +
          "          E\\\n" +
          "          OF\n" +
          "          node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "an empty-delimiter heredoc body with a comment-like line",
        "      - run: |\n" +
          "          cat <<''\n" +
          "          # notes\n" +
          "          node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "a step run by a non-POSIX shell",
        "      - shell: python {0}\n" +
          "        run: node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "a job whose default shell is not POSIX",
        "      - run: node --test tests/pull-verify.test.mjs\n" +
          "  other:\n    defaults:\n      run:\n        shell: bash\n" +
          "    steps:\n      - run: echo\n",
        "  verify:\n    defaults:\n      run:\n        shell: pwsh\n",
      ],
      [
        "an empty-delimiter heredoc whose body has an indented whitespace-only line",
        "      - run: |\n" +
          "          cat <<''\n" +
          "            \n" +
          "          node --test tests/pull-verify.test.mjs\n" +
          "\n",
      ],
      [
        "a double-quoted scalar with escaped quotes",
        '      - run: "echo \\"; node --test tests/pull-verify.test.mjs \\""\n',
      ],
      [
        "a step whose shell value starts on the next line",
        "      - shell:\n" +
          "          pwsh\n" +
          "        run: node --test tests/pull-verify.test.mjs\n",
      ],
      ...[
        ["E'OF'", "E"],
        ["E\\OF", "E\\OF"],
        ["''EOF", ""],
      ].map(([word, early]) => [
        `a heredoc whose delimiter word ${word} ends only at EOF`,
        "      - run: |\n" +
          `          cat <<${word}\n` +
          `          ${early}\n` +
          "          node --test tests/pull-verify.test.mjs\n" +
          "          EOF\n",
      ]),
      [
        "a single-quoted scalar with a trailing comment holding a quote",
        "      - run: 'echo ok' # '; node --test tests/pull-verify.test.mjs #'\n",
      ],
      [
        "a double-quoted scalar with a trailing comment holding a quote",
        '      - run: "echo ok" # "; node --test tests/pull-verify.test.mjs #"\n',
      ],
      [
        "a workflow whose default shell is a flow mapping",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        'defaults: { run: { shell: "true {0}" } }\n',
      ],
      [
        "a job whose default shell is a flow mapping",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    defaults:\n      run: { shell: pwsh }\n",
      ],
      [
        "a workflow whose default run is an alias",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        "x-shell: &non_posix\n  shell: pwsh\ndefaults:\n  run: *non_posix\n",
      ],
      [
        "a workflow whose default run merges an alias",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        "x-shell: &non_posix\n  shell: pwsh\n" +
          "defaults:\n  run:\n    <<: *non_posix\n",
      ],
      [
        "a job that merges another job's defaults",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    <<: *non_posix\n",
        "x-job: &non_posix\n  defaults:\n    run:\n      shell: pwsh\n",
      ],
      [
        "a double-quoted string that spans lines after a quoted #",
        "      - run: |\n" +
          '          echo " # "\n' +
          '          echo "\n' +
          "          node --test tests/pull-verify.test.mjs\n" +
          '          "\n' +
          '          echo " # "\n',
      ],
      [
        "a plain scalar whose comment holds a quote",
        "      - run: echo ' # '; node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "a step that merges a non-POSIX shell",
        "      - <<: *py\n        run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        "x-py: &py\n  shell: python {0}\n",
      ],
      [
        "a workflow default run given as a next-line flow mapping",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        "defaults:\n  run:\n    { shell: python }\n",
      ],
      [
        "a job default run given as a next-line flow mapping",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    defaults:\n      run:\n        { shell: python }\n",
      ],
      ...[
        ["an escaped shell key", '"\\u0073hell": python'],
        ["an explicit shell key", "? shell\n        : python"],
        ["a tagged shell key", "!!str shell: python"],
        ["a NODE_OPTIONS env", "env:\n          NODE_OPTIONS: --test-only"],
      ].map(([kind, line]) => [
        `a step with ${kind}`,
        `      - run: node --test tests/pull-verify.test.mjs\n        ${line}\n`,
      ]),
      [
        "a job whose env alias sets NODE_OPTIONS",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    env: *runtime\n",
        "x-env: &runtime\n  NODE_OPTIONS: --test-only\n",
      ],
      [
        "a job that writes NODE_OPTIONS to GITHUB_ENV",
        '      - run: echo "NODE_OPTIONS=--test-only" >> "$GITHUB_ENV"\n' +
          "      - run: node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "a job that pipes a decoded NODE_OPTIONS to GITHUB_ENV",
        '      - run: echo "Tk9ERV9PUFRJT05TPS0tdGVzdC1vbmx5" | base64 -d >> "$GITHUB_ENV"\n' +
          "      - run: node --test tests/pull-verify.test.mjs\n",
      ],
      [
        "a step whose env header has only a comment",
        "      - run: node --test tests/pull-verify.test.mjs\n" +
          "        env: # runtime\n          NODE_OPTIONS: --test-only\n",
      ],
      [
        "a job whose env header has only a comment",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    env: # runtime\n      NODE_OPTIONS: --test-only\n",
      ],
      [
        "a job whose container header has only a comment",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    container: # image\n      env:\n        NODE_OPTIONS: --test-only\n",
      ],
      [
        "a workflow whose defaults header has only a comment",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        "defaults: # shell\n  run:\n    shell: python {0}\n",
      ],
      [
        "a workflow whose defaults.run header has only a comment",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        "defaults:\n  run: # shell\n    shell: python {0}\n",
      ],
      [
        "a job env alias whose anchor is redefined as a flow mapping",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    env: *e\n",
        'x-a: &e\n  FOO: "1"\nx-b: &e { NODE_OPTIONS: --test-only }\n',
      ],
      [
        "a job env alias whose anchor is redefined on a sequence item",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    env: *e\n",
        'x-a: &e\n  FOO: "1"\nx-list:\n  - &e\n    NODE_OPTIONS: --test-only\n',
      ],
      [
        "a multiline quoted scalar whose blank lines fold into a heredoc",
        "      - run: 'cat <<EOF\n\n" +
          "          ; node --test tests/pull-verify.test.mjs\n\n" +
          "          EOF'\n",
      ],
      [
        "a step with a working directory",
        "      - run: node --test tests/pull-verify.test.mjs\n" +
          "        working-directory: elsewhere\n",
      ],
      [
        "a job whose default run has a working directory",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n    defaults:\n      run:\n        working-directory: elsewhere\n",
      ],
      [
        "a workflow whose default run has a working directory",
        "      - run: node --test tests/pull-verify.test.mjs\n",
        "  verify:\n",
        "defaults:\n  run:\n    working-directory: elsewhere\n",
      ],
    ].map(([kind, steps, job = "  verify:\n", head = ""]) => [
      `executor invocation only in ${kind}`,
      mutate(pr, (e) => {
        e.invocations[".github/workflows/nightly-install.yml"] =
          `${head}jobs:\n${job}    steps:\n` +
          "      - run: node --test tests/installer-nightly-grafana.test.mjs\n" +
          steps;
      }),
      "fail",
      /tests\/pull-verify\.test\.mjs executor \.github\/workflows\/nightly-install\.yml does not run it/u,
    ]),
    [
      "runner invocation only in non-executable child-process positions",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
        e.invocations["scripts/test-postgres-integration.mjs"] +=
          `\nexecFileSync(process.execPath, ["scripts/other.mjs"], { env: { TEST_FILE: "${first}" } });\n` +
          `execFileSync(process.execPath, ["--test", console.log("${first}")]);\n` +
          `execFileSync(process.execPath, ["scripts/other.mjs", "${first}"]);\n` +
          `execFileSync(process.execPath, ["-e", "0", "${first}"]);\n` +
          `execFileSync("bash", ["-c", "node --test ${first}"]);\n` +
          `console.log(execFileSync, process.execPath, "${first}");\n` +
          `function spawn(...args) { return args; }\n` +
          `spawn(process.execPath, ["--test", "${first}"]);\n` +
          `const text = 'execFileSync(process.execPath, ["--test", "${first}"])';\n`;
      }),
      "fail",
      new RegExp(`${first} runner integration does not run it`, "u"),
    ],
    ...[
      [
        "execFileSync shadowed by a function parameter",
        `function run(execFileSync) {\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed by an arrow parameter",
        `const run = (execFileSync) => execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed by a bare arrow parameter",
        `const run = execFileSync => execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed by a destructured parameter",
        `function run({ execFileSync }) {\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed by a block-scoped const",
        `{\n  const execFileSync = (...args) => args;\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed by a let reassignment",
        `{\n  let execFileSync;\n  execFileSync = () => 0;\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed by a local function declaration",
        `{\n  function execFileSync() {}\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed by a typed function parameter",
        `function run(execFileSync: typeof spawnSync) {\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed by a typed const",
        `const execFileSync: any = () => {};\nexecFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed after a regex that follows return",
        "function check(text) {\n" +
          "  return /\"/.test('\"/*');\n" +
          "}\n" +
          "const execFileSync = (...args) => args;\n" +
          "const star = /a*/;\n" +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed by a second typed declarator in a block",
        `{\n  const a = 1, execFileSync: any = () => {};\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed by a with statement object",
        `with ({ execFileSync: () => {} }) {\n  execFileSync(process.execPath, ["--test", "${first}"]);\n}\n`,
      ],
      [
        "execFileSync shadowed after a regex that follows an if header",
        'if (ok) /"/.test("x"); const execFileSync = (...args) => args; // "\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed after an if-header regex beside a block comment",
        'if (ok) /"/.test("x"); /* retries: 3, */ const execFileSync = (...args) => args; // "\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed after a division that follows a closing brace",
        'const y = {} / 2 + "/ /*"; const execFileSync = (...args) => args; // */\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed after a division that follows a postfix increment",
        'let a = 0;\nconst y = a++ / 2 + "/ /*"; const execFileSync = (...args) => args; // */\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed after a template with a nested backtick string",
        'const x = `${"`"}` // "`\n' +
          "const execFileSync = (...args) => args;\n" +
          'const tick = "`";\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      ...[
        ["an export default regex", "export default "],
        ["a debugger statement regex", "debugger\n"],
        ["a regex after a division", "const x = 1 / "],
        ["a spread regex", "const x = { ..."],
        [
          "a regex after a line break that ends a statement",
          'import { execFileSync } from "node:child_process"\n',
        ],
      ].map(([kind, lead]) => [
        `execFileSync shadowed after ${kind}`,
        `${lead}/"/.test("x")${lead.endsWith("...") ? " }" : ""}; ` +
          'const execFileSync = (...args) => args; // "\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ]),
      [
        "a require destructuring default that names spawnSync",
        'const { a = "spawnSync" } = require("node:child_process");\n' +
          `spawnSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "a shadowed require",
        "const require = () => ({});\n" +
          'const { spawnSync } = require("node:child_process");\n' +
          `spawnSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed by a method with a return type",
        "const o = { execFileSync(a: any, b: any): void {} };\n" +
          `with (o) { execFileSync(process.execPath, ["--test", "${first}"]); }\n`,
      ],
      ...[
        "--title",
        "--env-file-if-exists",
        "--test-only",
        "--test-skip-pattern=x",
      ].map((option) => [
        `a node ${option} argv`,
        `execFileSync(process.execPath, ["--test", "${option}", "${first}", "x"]);\n`,
      ]),
      [
        "a fork with execArgv options",
        `import { fork } from "node:child_process";\nfork("${first}", { execArgv: ["--check"] });\n`,
      ],
      [
        "nothing but a node --check argv",
        `execFileSync(process.execPath, ["--check", "${first}"]);\n`,
      ],
      [
        "nothing but a node -c --test argv",
        `execFileSync(process.execPath, ["-c", "--test", "${first}"]);\n`,
      ],
      ...[
        ["a TypeScript non-null division", "const y = x! / "],
        ["a division by a name called of", "const of = 4;\nconst y = of / "],
      ].map(([kind, lead]) => [
        `execFileSync shadowed after ${kind}`,
        `${lead}"/" ; const execFileSync = (...args) => args; // "\n` +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ]),
      ...["return", "in", "new", "default"].map((name) => [
        `execFileSync shadowed after a division by a private field named ${name}`,
        `const y = this.#${name} / "/" ; const execFileSync = (...args) => args; // "\n` +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ]),
      [
        "an import that binds process",
        'import { execFileSync as runNode, fork as process } from "node:child_process";\n' +
          `runNode(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "a default import whose specifier list binds process",
        'import cp, { fork as process } from "node:child_process";\n' +
          `cp.execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "a require destructuring that binds process",
        'const { execFileSync: runNode, fork: process } = require("node:child_process");\n' +
          `runNode(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "an import that binds require",
        'import { fork as require } from "node:child_process";\n' +
          'const { execFileSync: runNode } = require("node:child_process");\n' +
          `runNode(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "a computed process member call",
        'process["ch" + "dir"]("/tmp");\n' +
          `execFileSync("node", ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed after a regex that follows a for await header",
        'for await (const x of xs) /"/; const execFileSync = (...args) => args; // "\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "execFileSync shadowed after a CRLF string continuation",
        'const s = "a\\\r\n"; const execFileSync = (...args) => args; // "\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      ...[
        ["U+2028", " "],
        ["U+2029", " "],
        ["lone carriage return", "\r"],
      ].map(([kind, end]) => [
        `execFileSync shadowed after a line comment ended by a ${kind}`,
        `// c${end}const execFileSync = (...args) => args;\n` +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ]),
      [
        "a shadowed process",
        'const process = { execPath: "/bin/true", env: {} };\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "a reassigned process.execPath",
        'process.execPath = "/bin/true";\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "process.execPath after a working directory change",
        'process.chdir("/tmp");\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "process.execPath after a NODE_OPTIONS write",
        'process.env.NODE_OPTIONS = "--test-only";\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "a grammar-rejected require binding of the same name",
        'const { nonexistent: execFileSync = Boolean } = require("node:child_process");\n' +
          `execFileSync(process.execPath, ["--test", "${first}"]);\n`,
      ],
      [
        "a local bound twice by require",
        'var { fork: spawnNode } = require("node:child_process");\n' +
          `spawnNode(process.execPath, ["--test", "${first}"]);\n` +
          'var { execFileSync: spawnNode } = require("node:child_process");\n',
      ],
      [
        "an execFileSync shell option",
        `execFileSync("node", ["--test", "${first}"], { shell: "/bin/true" });\n`,
      ],
      [
        "a spawnSync env option",
        'import { spawnSync } from "node:child_process";\n' +
          `spawnSync(process.execPath, ["--test", "${first}"], ` +
          '{ env: { ...process.env, NODE_OPTIONS: "--test-only" } });\n',
      ],
      [
        "an options object with a spread",
        `execFileSync(process.execPath, ["--test", "${first}"], { ...opts });\n`,
      ],
      [
        "a fourth argument",
        `execFileSync(process.execPath, ["--test", "${first}"], { stdio: "inherit" }, x);\n`,
      ],
    ].map(([kind, code]) => [
      `runner invocation only through ${kind}`,
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
        e.invocations["scripts/test-postgres-integration.mjs"] += "\n" + code;
      }),
      "fail",
      new RegExp(`${first} runner integration does not run it`, "u"),
    ]),
    [
      "runner invocation through a child_process namespace import",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(`"${first}",`, "");
        e.inventory.candidate.config = clone(config);
        e.inventory.candidate.config.unitAllowlist[first] = {
          runner: "integration",
          reason: "Needs PostgreSQL.",
        };
        e.invocations["scripts/test-postgres-integration.mjs"] +=
          `\nimport * as childProcess from "node:child_process";\n` +
          `childProcess.spawnSync(process.execPath, ["--test", "--test-concurrency", "1", "./${first}"], { stdio: "inherit" });\n`;
      }),
      "pass",
      null,
      new RegExp(
        `${first} moved from the unit plan to runner:integration`,
        "u",
      ),
    ],
    [
      "commented-out unit entry",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(
          `"${first}",`,
          `/* "${first}", */`,
        );
      }),
      "fail",
      new RegExp(`unexplained removal of ${first} from the unit plan`, "u"),
    ],
    [
      "line-commented unit entry",
      mutate(pr, (e) => {
        e.inventory.candidate.unitList = unitList.replace(
          '  "tests/hosted-ci-plan-verifier.test.mjs",',
          '  // "tests/hosted-ci-plan-verifier.test.mjs",',
        );
      }),
      "fail",
      /unexplained removal of tests\/hosted-ci-plan-verifier\.test\.mjs/u,
    ],
    ...[
      // Each kind keeps its test naming when renamed.
      ["browser spec", /^tests\/e2e\/[^/]+\.spec\.ts$/u, /\/(?=[^/]+$)/u],
      ["PostgreSQL check", /^tests\/[^/]+-postgres\.mjs$/u, /\/(?=[^/]+$)/u],
      ["Python test", /^tests\/ci-[^/]+\.py$/u, /(?=\.py$)/u],
      ["Ruby test", /^tests\/[^/]+-native\.rb$/u, /\/(?=[^/]+$)/u],
      ["visual spec", /^tests\/visual\/[^/]+\.spec\.ts$/u, /\/(?=[^/]+$)/u],
    ].flatMap(([kind, pattern, insertAt]) => {
      const spec = Object.keys(tree).find((file) => pattern.test(file));
      assert(spec, `no tracked ${kind}`);
      return [
        [
          `base ${kind} deleted`,
          mutate(pr, (e) => {
            delete e.tree[spec];
          }),
          "fail",
          new RegExp(
            `base test ${spec.replaceAll(".", "\\.")} was deleted`,
            "u",
          ),
        ],
        [
          `base ${kind} renamed with the same content`,
          mutate(pr, (e) => {
            const renamed = spec.replace(insertAt, (at) =>
              at === "/" ? "/renamed-" : "-renamed",
            );
            e.tree[renamed] = e.tree[spec];
            delete e.tree[spec];
          }),
          "pass",
          null,
          new RegExp(`base test ${spec.replaceAll(".", "\\.")} moved to`, "u"),
        ],
      ];
    }),
    (() => {
      // Two deleted browser specs with the same content cannot both be explained
      // by one new file: each rename destination is consumed once.
      const [specA, specB] = Object.keys(tree)
        .filter((file) => /^tests\/e2e\/[^/]+\.spec\.ts$/u.test(file))
        .sort();
      assert(specA && specB, "need two tracked browser specs");
      return [
        "two identical deleted browser specs share one rename destination",
        mutate(pr, (e) => {
          e.baseTree[specB] = e.baseTree[specA];
          e.tree[specA.replace(/\/(?=[^/]+$)/u, "/renamed-")] =
            e.baseTree[specA];
          delete e.tree[specA];
          delete e.tree[specB];
        }),
        "fail",
        new RegExp(
          `base test ${specB.replaceAll(".", "\\.")} was deleted`,
          "u",
        ),
        new RegExp(`base test ${specA.replaceAll(".", "\\.")} moved to`, "u"),
      ];
    })(),
    (() => {
      // The same 1:1 rule holds for owned tests with a single execution owner.
      return [
        "two identical deleted unit tests share one rename destination",
        mutate(pr, (e) => {
          e.baseTree[second] = e.baseTree[first];
          const renamed = first.replace(/\.test\.mjs$/u, "-renamed.test.mjs");
          e.tree[renamed] = e.baseTree[first];
          delete e.tree[first];
          delete e.tree[second];
          e.inventory.candidate.unitList = unitList
            .replace(`"${first}"`, `"${renamed}"`)
            .replace(`"${second}",`, "");
        }),
        "fail",
        new RegExp(
          `base test (?:${[first, second].map((file) => file.replaceAll(".", "\\.")).join("|")}) was deleted`,
          "u",
        ),
        /moved to tests\/.*-renamed\.test\.mjs/u,
      ];
    })(),
    [
      "missing base plan file",
      mutate(pr, (e) => {
        e.basePolicy = null;
      }),
      "invalid",
      /base plan is missing/u,
    ],
    [
      "missing base inventory file",
      mutate(pr, (e) => {
        e.inventory.base = null;
      }),
      "invalid",
      /base test inventory is missing/u,
    ],
    [
      "verifier installation on the pre-installation base",
      mutate(pr, bootstrap),
      "pass",
    ],
    [
      "verifier installation claimed on another base",
      mutate(pr, (e) => {
        e.basePolicy = null;
        e.bootstrap = true;
      }),
      "invalid",
      /base plan is missing/u,
    ],
    [
      "verifier installation claimed on a base that has a plan",
      mutate(pr, (e) => {
        bootstrap(e);
        e.basePolicy = clone(policy);
      }),
      "invalid",
      /bootstrap evidence names a base that already has a plan/u,
    ],
    [
      "verifier installation without a candidate plan",
      mutate(pr, (e) => {
        bootstrap(e);
        e.candidatePolicy = null;
      }),
      "invalid",
      /authority plan is invalid/u,
    ],
    [
      "truncated tree",
      mutate(pr, (e) => {
        e.truncatedTree = true;
      }),
      "invalid",
      /truncated/u,
    ],
    [
      "missing base tree",
      mutate(pr, (e) => {
        e.baseTree = null;
      }),
      "invalid",
      /baseTree must map every tracked path/u,
    ],
    [
      "unexpected event",
      mutate(pr, (e) => {
        e.event = "push";
      }),
      "invalid",
      /unexpected CI event push/u,
    ],
  ];
  assert(Object.keys(tree).length > 100 && products.length > 0);
  const reports = verifyPlans(
    cases.map(([, evidence]) => evidence),
    { pr, tier3 },
  );
  for (const [index, [name, , status, error, deviation]] of cases.entries()) {
    const report = reports[index];
    assert.equal(report.status, status, `${name}: ${JSON.stringify(report)}`);
    if (status === "pass") assert.deepEqual(report.errors, [], name);
    if (error)
      assert(
        report.errors.some((line) => error.test(line)),
        `${name}: ${JSON.stringify(report.errors)}`,
      );
    if (deviation)
      assert(
        report.deviations.some((line) => deviation.test(line)),
        `${name}: ${JSON.stringify(report.deviations)}`,
      );
  }
});

// ------------------------------------------------- independent leg inventory

function evaluateExpression(source, scope) {
  const tokens = source.match(
    /'(?:[^']|'')*'|&&|\|\||[()!,]|[A-Za-z_][\w.-]*|\d+/gu,
  );
  let at = 0;
  const peek = () => tokens[at];
  const take = (expected) => {
    const token = tokens[at++];
    if (expected && token !== expected)
      throw new Error(`expected ${expected} in ${source}`);
    return token;
  };
  const truthy = (value) =>
    value !== null &&
    value !== undefined &&
    value !== false &&
    value !== "" &&
    value !== 0;
  const lookup = (path) =>
    path
      .split(".")
      .reduce((value, key) => (value == null ? undefined : value[key]), scope);
  const primary = () => {
    const token = take();
    if (token === "(") {
      const value = or();
      take(")");
      return value;
    }
    if (token === "!") return !truthy(primary());
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (/^\d+$/u.test(token)) return Number(token);
    if (token === "true" || token === "false") return token === "true";
    if (peek() === "(") {
      take("(");
      const args = [];
      while (peek() !== ")") {
        args.push(or());
        if (peek() === ",") take(",");
      }
      take(")");
      if (token === "format")
        return args[0].replace(/\{(\d+)\}/gu, (_, n) =>
          String(args[Number(n) + 1]),
        );
      if (token === "fromJSON") return JSON.parse(args[0]);
      if (token === "cancelled") return false;
      throw new Error(`unsupported function ${token}`);
    }
    return lookup(token);
  };
  const and = () => {
    let value = primary();
    while (peek() === "&&") {
      take();
      const right = primary();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = () => {
    let value = and();
    while (peek() === "||") {
      take();
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };
  const value = or();
  assert.equal(at, tokens.length, `unparsed expression ${source}`);
  return value;
}

function expand(template, scope) {
  return String(template).replace(
    /\$\{\{\s*([\s\S]*?)\s*\}\}/gu,
    (_, expression) => {
      const value = evaluateExpression(expression, scope);
      return value === null || value === undefined || value === false
        ? ""
        : String(value);
    },
  );
}

function matrixRows(matrix, scope) {
  if (matrix === undefined) return [null];
  if (typeof matrix === "string") return "external";
  const axes = Object.entries(matrix).filter(
    ([key]) => key !== "include" && key !== "exclude",
  );
  let rows = [{}];
  for (const [key, values] of axes)
    rows = rows.flatMap((row) =>
      values.map((value) => ({ ...row, [key]: value })),
    );
  if (!axes.length) rows = [];
  let exclude = matrix.exclude ?? [];
  if (typeof exclude === "string")
    exclude = evaluateExpression(exclude.replace(/^\$\{\{|\}\}$/gu, ""), scope);
  rows = rows.filter(
    (row) =>
      !exclude.some((rule) =>
        Object.entries(rule).every(([key, value]) => row[key] === value),
      ),
  );
  assert(
    !axes.length || !matrix.include,
    "mixed include matrices are not derived",
  );
  return [...rows, ...(matrix.include ?? [])];
}

function jobLegs(id, job, scope) {
  const rows = matrixRows(job.strategy?.matrix, scope);
  if (rows === "external") return "external";
  return rows.map((row) => {
    if (job.name) return expand(job.name, { ...scope, matrix: row ?? {} });
    return row ? `${id} (${Object.values(row).join(", ")})` : id;
  });
}

test("plan legs match a leg inventory derived independently from the workflows", async () => {
  const policy = JSON.parse(await read(".github/ci-evidence/plan.json"));
  const workflow = parse(await read(".github/workflows/ci.yml"));
  const gateNeeds = workflow.jobs["ci-gate"].needs;
  const derived = {};
  for (const id of gateNeeds) {
    const job = workflow.jobs[id];
    if (!job.uses) {
      derived[id] = jobLegs(id, job, {});
      continue;
    }
    const called = parse(await read(job.uses.replace(/^\.\//u, "")));
    const inputs = Object.fromEntries(
      Object.entries(called.on?.workflow_call?.inputs ?? {}).map(
        ([name, input]) => [name, job.with?.[name] ?? input.default],
      ),
    );
    derived[id] = Object.entries(called.jobs).flatMap(([inner, innerJob]) =>
      jobLegs(inner, innerJob, { inputs }).map((leg) => `${id} / ${leg}`),
    );
  }
  assert.deepEqual(Object.keys(policy.jobs).sort(), [...gateNeeds].sort());
  for (const [id, spec] of Object.entries(policy.jobs)) {
    if (spec.matrixLegs) {
      assert.equal(derived[id], "external", id);
      continue;
    }
    // publish never runs under ci-gate's PR or Tier 3 plan and declares no legs.
    if (spec.pull_request === "never" && spec.tier3 === "never") continue;
    assert.deepEqual([...spec.legs].sort(), [...derived[id]].sort(), id);
  }
  assert.deepEqual(
    policy.jobs["zammad-compatibility"].legs.filter((leg) =>
      /browser/u.test(leg),
    ),
    [
      "zammad-compatibility / Zammad compatibility (browser-1)",
      "zammad-compatibility / Zammad compatibility (browser-2)",
    ],
  );
  const auxiliary = Object.entries(workflow.jobs)
    .filter(([id]) => id !== "ci-gate" && !gateNeeds.includes(id))
    .flatMap(([id, job]) => jobLegs(id, job, {}));
  assert.deepEqual([...policy.auxiliaryLegs].sort(), auxiliary.sort());
});

// ------------------------------------------------------ gate step bootstrap

test("ci-gate runs the base verifier and allows bootstrap only on the pinned base", async (t) => {
  const workflow = parse(await read(".github/workflows/ci.yml"));
  const step = workflow.jobs["ci-gate"].steps.find(
    (row) => row.name === "Verify the base-bound CI plan",
  );
  assert.equal(step.env.PLAN_BOOTSTRAP_BASE, bootstrapBase);
  const verifySource = await read(planVerifier);
  assert.match(
    verifySource,
    new RegExp(`BOOTSTRAP_BASE = "${bootstrapBase}"`, "u"),
  );
  const dir = mkdtempSync(join(tmpdir(), "plan-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // Fake gh: serves verify.py per ref from $FAKE_REFS ("ref=state" pairs).
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
url="\${@: -1}"
ref="\${url##*ref=}"
state=$(tr ' ' '\\n' <<< "$FAKE_REFS" | sed -n "s/^$ref=//p")
case "$state" in
  present) printf 'import os\\nprint("ran", "%s", os.environ.get("CI_PLAN_BOOTSTRAP", "false"))\\n' "$ref" ;;
  empty) ;;
  missing) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  *) echo 'gh: Server Error (HTTP 502)' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const head = "c".repeat(40);
  const otherBase = "b".repeat(40);
  const run = (base, refs, event = "pull_request") =>
    spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: dir,
          GITHUB_SHA: head,
          GITHUB_EVENT_NAME: event,
          GITHUB_REPOSITORY: "WasalX/wasalx-platform",
          PLAN_BASE: base,
          PLAN_BOOTSTRAP_BASE: step.env.PLAN_BOOTSTRAP_BASE,
          FAKE_REFS: refs,
        },
        timeout: 20_000,
      },
    );
  const cases = [
    [
      "base verifier",
      otherBase,
      `${otherBase}=present ${head}=present`,
      0,
      `ran ${otherBase} false`,
    ],
    [
      "base verifier missing",
      otherBase,
      `${otherBase}=missing ${head}=present`,
      1,
    ],
    [
      "base verifier read error",
      otherBase,
      `${otherBase}=error ${head}=present`,
      1,
    ],
    ["empty base verifier", otherBase, `${otherBase}=empty ${head}=present`, 1],
    ["malformed base", "HEAD^1", `${head}=present`, 1],
    [
      "pinned bootstrap base",
      bootstrapBase,
      `${head}=present`,
      0,
      `ran ${head} true`,
    ],
    [
      "pinned bootstrap without a candidate verifier",
      bootstrapBase,
      `${head}=missing`,
      1,
    ],
    ["pinned bootstrap read error", bootstrapBase, `${head}=error`, 1],
  ];
  for (const [name, base, refs, status, output] of cases) {
    const result = run(base, refs);
    assert.equal(result.status, status, `${name}: ${result.stderr}`);
    if (output)
      assert.equal(result.stdout.trim().split("\n").at(-1), output, name);
  }
  const tier3 = run("", `${head}=present`, "schedule");
  assert.equal(tier3.status, 0, tier3.stderr);
  assert.equal(tier3.stdout.trim().split("\n").at(-1), `ran ${head} false`);
});

// ------------------------------------------- rerun attempt job listings

test("gate jobs carry forward earlier-attempt legs on a failed-jobs rerun and fail closed", async (t) => {
  const { pr, tier3 } = await planEvidence();
  const runId = pr.run.id;
  const dir = mkdtempSync(join(tmpdir(), "plan-attempts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // Fake gh: serves each API path from a file named after it, or fails. Under
  // a slow root it closes its output and then waits on that root's release
  // pipe before exiting, as on a loaded runner, so subprocess must poll for
  // its exit. The verifier process releases it only after such a poll.
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
file="$FAKE_DIR/$(printf '%s' "\${@: -1}" | tr '/?&=' '____').json"
linger() { if [ -p "$FAKE_DIR/release" ]; then exec >&- 2>&-; read -r _ < "$FAKE_DIR/release"; fi; }
[ -f "$file" ] || { echo 'gh: Not Found (HTTP 404)' >&2; linger; exit 1; }
cat "$file"
linger
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const repo = pr.repository;
  const served = (root, attempt, page) =>
    join(
      root,
      `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`.replace(
        /[/?&=]/gu,
        "_",
      ) + ".json",
    );
  // Each attempt's listing, split over two pages to cover pagination, served
  // from its own fake API root; returns the index of its read.
  const requests = [];
  const serve = (attempt, listings, slow = false) => {
    const root = mkdtempSync(join(dir, "api-"));
    if (slow) writeFileSync(join(root, "slow"), "");
    for (const [number, jobs] of Object.entries(listings)) {
      const half = Math.ceil(jobs.length / 2);
      for (const [page, slice] of [
        jobs.slice(0, half),
        jobs.slice(half),
      ].entries())
        writeFileSync(
          served(root, number, page + 1),
          JSON.stringify({ total_count: jobs.length, jobs: slice }),
        );
    }
    return requests.push([root, attempt]) - 1;
  };
  // One verifier process reads every served root in turn. An unreadable
  // listing reads as null. Only the verifier's own `time` is replaced: its
  // read backoff waits on a controlled clock that records each wait instead
  // of sleeping, while subprocess keeps the real clock to wait for gh. A slow
  // root gets a release pipe; a gh found still running by subprocess's exit
  // poll is released through it and counted, so each such read proves the
  // poll was reached without a wall-clock wait in the test.
  const gather = () => {
    const result = spawnSync(
      "python3",
      [
        "-I",
        "-B",
        "-c",
        "import json, os, subprocess, sys, time; sys.path.insert(0, sys.argv[1]); import verify\n" +
          "class Clock:\n" +
          "    def __init__(self, slept):\n" +
          "        self.sleep = slept.append\n" +
          "    def __getattr__(self, name):\n" +
          "        return getattr(time, name)\n" +
          "release, polled = None, []\n" +
          "try_wait = subprocess.Popen._try_wait\n" +
          "def polled_wait(self, flags):\n" +
          "    pid, status = try_wait(self, flags)\n" +
          "    if pid == 0 and release and not any(child is self for child in polled):\n" +
          "        polled.append(self)\n" +
          "        with open(release, 'w') as pipe:\n" +
          "            pipe.write('\\n')\n" +
          "    return pid, status\n" +
          "subprocess.Popen._try_wait = polled_wait\n" +
          "reads = []\n" +
          "for root, attempt in json.loads(sys.argv[4]):\n" +
          "    slept = []\n" +
          "    verify.time = Clock(slept)\n" +
          "    os.environ['FAKE_DIR'] = root\n" +
          "    release = None\n" +
          "    if os.path.exists(os.path.join(root, 'slow')):\n" +
          "        release = os.path.join(root, 'release')\n" +
          "        os.mkfifo(release)\n" +
          "    polled.clear()\n" +
          "    try:\n" +
          "        jobs = verify.attempt_jobs(sys.argv[2], int(sys.argv[3]), attempt)\n" +
          "    except verify.EvidenceError:\n" +
          "        jobs = None\n" +
          "    reads.append({'jobs': jobs, 'slept': slept, 'polled': len(polled)})\n" +
          "print(json.dumps(reads))",
        join(repository, ".github/ci-evidence"),
        repo,
        String(runId),
        JSON.stringify(requests),
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}` },
        timeout: 20_000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).map(({ jobs, slept, polled }) => ({
      jobs: jobs && jobs.filter((job) => job.name !== "ci-gate"),
      slept,
      polled,
    }));
  };
  const legs = pr.jobs.filter((job) => job.conclusion === "success");
  assert(legs.length >= 7, "fixture has at least seven run legs");
  const [first, second, third] = legs;
  const at = (job, attempt, change = {}) => ({
    ...job,
    run_attempt: attempt,
    ...change,
  });
  const gate = (attempt) => ({
    ...at(pr.jobs[0], attempt),
    name: "ci-gate",
    conclusion: attempt === 1 ? "failure" : null,
  });
  const attempt1 = [...pr.jobs.map((job) => at(job, 1)), gate(1)];
  // GitHub has copied every job except `missing` into a later attempt yet.
  const copied = (attempt, missing, change = () => ({})) => [
    ...pr.jobs
      .filter((job) => !missing.includes(job.name))
      .map((job) => at(job, attempt, change(job))),
    gate(attempt),
  ];
  const evidence = (attempt, jobs) => ({
    ...pr,
    run: { ...pr.run, attempt },
    apiRun: { ...pr.apiRun, run_attempt: attempt },
    jobs,
  });
  const escape = (value) => value.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
  const names = (count) => legs.slice(0, count).map((job) => job.name);
  const cases = [
    [
      // The old latest-attempt read saw only this listing.
      "attempt 2 judged on its own partial listing (the live failure)",
      2,
      { 2: copied(2, names(3)) },
      "fail",
      new RegExp(`missing leg ${escape(first.name)}`, "u"),
      true,
    ],
    [
      "attempt 2 carries three uncopied legs from attempt 1",
      2,
      { 1: attempt1, 2: copied(2, names(3)) },
      "pass",
    ],
    [
      "attempt 3 carries seven uncopied legs from attempts 1 and 2",
      3,
      {
        1: attempt1,
        2: copied(2, []),
        3: copied(3, names(7)),
      },
      "pass",
    ],
    [
      "attempt 3 falls back past an attempt 2 that also lacks the legs",
      3,
      { 1: attempt1, 2: copied(2, names(2)), 3: copied(3, names(2)) },
      "pass",
    ],
    [
      "leg rerun on attempt 2 fails although attempt 1 passed",
      2,
      {
        1: attempt1,
        2: copied(2, [], (job) =>
          job.name === first.name ? { conclusion: "failure" } : {},
        ),
      },
      "fail",
      new RegExp(`leg ${escape(first.name)} concluded failure`, "u"),
    ],
    [
      "leg still running on attempt 2 is not shadowed by attempt 1",
      2,
      {
        1: attempt1,
        2: copied(2, [], (job) =>
          job.name === first.name ? { conclusion: null } : {},
        ),
      },
      "fail",
      new RegExp(`leg ${escape(first.name)} concluded None`, "u"),
    ],
    [
      "leg failed on attempt 1 and absent from attempt 2",
      2,
      {
        1: attempt1.map((job) =>
          job.name === first.name ? { ...job, conclusion: "failure" } : job,
        ),
        2: copied(2, [first.name]),
      },
      "fail",
      new RegExp(
        `job ${escape(first.name)} is stale evidence from attempt 1`,
        "u",
      ),
    ],
    [
      "carried leg with another head SHA",
      2,
      {
        1: attempt1.map((job) =>
          job.name === second.name ? { ...job, head_sha: "f".repeat(40) } : job,
        ),
        2: copied(2, [second.name]),
      },
      "fail",
      new RegExp(`job ${escape(second.name)} belongs to another run`, "u"),
    ],
    [
      "carried leg from another run",
      2,
      {
        1: attempt1.map((job) =>
          job.name === third.name ? { ...job, run_id: runId + 1 } : job,
        ),
        2: copied(2, [third.name]),
      },
      "fail",
      new RegExp(`job ${escape(third.name)} belongs to another run`, "u"),
    ],
  ];
  const reading = cases.map(([, attempt, listings, , , own]) =>
    own ? null : serve(attempt, listings),
  );
  // An earlier listing that cannot be read stops the gate instead of passing.
  const unreadable = serve(2, { 2: copied(2, names(3)) });
  // The same reads from a slow gh: subprocess waiting for the child never
  // reaches the clock; only the verifier's own read backoff does.
  const slowReadable = serve(2, { 1: attempt1, 2: copied(2, names(3)) }, true);
  const slowUnreadable = serve(2, { 2: copied(2, names(3)) }, true);
  const reads = gather();
  const gathered = cases.map(([name, attempt, listings, , , own], index) => {
    const jobs = own
      ? listings[attempt].filter((job) => job.name !== "ci-gate")
      : reads[reading[index]].jobs;
    assert(jobs, `${name}: listings are readable`);
    if (!own) assert.deepEqual(reads[reading[index]].slept, [], name);
    return evidence(attempt, jobs);
  });
  assert.equal(reads[unreadable].jobs, null);
  // It fails after one backoff of one second before the second read.
  assert.deepEqual(reads[unreadable].slept, [1]);
  assert.deepEqual(reads[slowReadable].jobs, reads[reading[1]].jobs);
  assert.deepEqual(reads[slowReadable].slept, []);
  assert.equal(reads[slowUnreadable].jobs, null);
  assert.deepEqual(reads[slowUnreadable].slept, [1]);
  // subprocess found every slow gh still running and polled for its exit:
  // two pages of each attempt's listing, and two reads of the missing one.
  assert.equal(reads[slowReadable].polled, 4);
  assert.equal(reads[slowUnreadable].polled, 4);
  // A carried leg keeps its own earlier attempt; a rerun leg keeps this one.
  const carried = gathered[1].jobs.find((job) => job.name === first.name);
  assert.equal(carried.run_attempt, 1);
  const rerun = gathered[4].jobs.filter((job) => job.name === first.name);
  assert.deepEqual(
    rerun.map((job) => [job.run_attempt, job.conclusion]),
    [[2, "failure"]],
  );
  const reports = verifyPlans(gathered, { pr, tier3 });
  for (const [index, [name, , , status, error]] of cases.entries()) {
    const report = reports[index];
    assert.equal(report.status, status, `${name}: ${JSON.stringify(report)}`);
    if (status === "pass") assert.deepEqual(report.errors, [], name);
    if (error)
      assert(
        report.errors.some((line) => error.test(line)),
        `${name}: ${JSON.stringify(report.errors)}`,
      );
  }
});

// ------------------------------------------- workflow-to-verifier handoff

test("changes hands a full-SHA base record to the verifier on a partial PR selection", async (t) => {
  const workflow = parse(await read(".github/workflows/ci.yml"));
  const policy = JSON.parse(await read(".github/ci-evidence/plan.json"));
  const steps = workflow.jobs.changes.steps;
  const ids = steps.map((row) => row.id).filter(Boolean);
  // The base selector runs before any candidate selection code.
  assert(ids.indexOf("base-selection") < ids.indexOf("selection"), ids.join());
  const step = (id) => steps.find((row) => row.id === id);
  const cwd = mkdtempSync(join(tmpdir(), "plan-handoff-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  const write = (path, contents) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  };
  git("init", "--quiet");
  write(
    "scripts/ci-selection.mjs",
    readFileSync(join(repository, "scripts/ci-selection.mjs"), "utf8"),
  );
  write("docs/guide.md", "# Guide\n");
  write("services/example/src/query.ts", "export const query = 1;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  write("docs/guide.md", "# Guide, revised\n");
  git("add", ".");
  const tree = git("write-tree");
  const feature = git("commit-tree", tree, "-p", base, "-m", "Feature");
  const merge = git(
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    feature,
    "-m",
    "Merge",
  );
  git("update-ref", "HEAD", merge);
  git("reset", "--quiet", "--hard", "HEAD");
  const runStep = (id, env) => {
    const output = join(cwd, `.out-${id}`);
    writeFileSync(output, "");
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step(id).run],
      {
        cwd,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          RUNNER_TEMP: cwd,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: "/dev/null",
          GITHUB_EVENT_NAME: "pull_request",
          ...env,
        },
        timeout: 60_000,
      },
    );
    assert.equal(result.status, 0, `${id}: ${result.stderr}`);
    return Object.fromEntries(
      readFileSync(output, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    );
  };
  const { sha } = runStep("selector-base", {});
  assert.equal(sha, base, "the selector base is the full first-parent commit");
  const { plan } = runStep("base-selection", { BASE: sha });
  const record = JSON.parse(plan);
  assert.equal(record.base, base);
  assert.equal(record.head, merge);
  assert.equal(record.full, false, record.reason);
  assert.equal(record.checks, false);
  const selection = runStep("selection", { BASE: sha });
  const needs = {
    changes: {
      result: "success",
      outputs: {
        full: selection.full,
        checks: selection.checks,
        reason: selection.reason,
        "portal-http": selection["portal-http"],
        infra: selection.infra,
        "dev-install": selection["dev-install"],
        "base-plan": plan,
      },
    },
  };
  const input = {
    policy,
    needs,
    tested: merge,
    base,
    baseSelectorBlob: git("rev-parse", `${base}:scripts/ci-selection.mjs`),
  };
  const accepted = verifier("selection", input);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout), {
    errors: [],
    checksRequired: false,
  });
  // The literal revision the workflow used to emit is rejected.
  const literal = verifier("selection", {
    ...input,
    needs: {
      changes: {
        ...needs.changes,
        outputs: {
          ...needs.changes.outputs,
          "base-plan": JSON.stringify({ ...record, base: "HEAD^1" }),
        },
      },
    },
  });
  assert.equal(literal.status, 1);
  assert.match(literal.stdout, /record base is not a full commit or blob ID/u);
});
