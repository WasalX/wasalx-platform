import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, posix } from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { redactDiagnosticLog } from "../scripts/release/installer-stages.mjs";
import { unitFiles } from "../scripts/test-unit.mjs";
import { MAILBOX_FIXTURE_NODE_IMAGE } from "../scripts/contracts/prepare-mailbox-tls-fixture.mjs";
import {
  zammadBuildConfig,
  zammadBuildFingerprint,
} from "../scripts/zammad-compat-image.mjs";
import { fixtureImage } from "./support/ci-fixture-image.mjs";
import { playwrightFixtureImage } from "../scripts/release/ci-browser-runtime.mjs";
import {
  ciDiffEvents,
  commands,
  cosignAction,
  fullDispatch,
  fullSuiteCondition,
  fullSuiteEvents,
  mapWithConcurrency,
  positiveSafeInteger,
  read,
  repository,
  runsFile,
  runWorkflowScript,
  runWorkflowScriptAsync,
  words,
  zammadBrowserSpec,
} from "./hosted-ci-support.mjs";

test("nightly install is report-only, read-only and runs on schedule, dispatch and RC tags", async () => {
  const path = ".github/workflows/scheduled.yml";
  const { on, permissions, jobs } = parse(await read(path));
  const job = jobs["nightly-install"];
  assert.equal(job["continue-on-error"], undefined);
  assert.deepEqual(
    on.schedule.map(({ cron }) => cron),
    ["17 2 * * *", "43 3 * * 0", "17 4 1 1,4,7,10 *"],
  );
  assert.deepEqual(on.push, { branches: ["main"], tags: ["v*-rc.*"] });
  assert.deepEqual(on.workflow_dispatch.inputs.commit, {
    description: "Exact published main commit SHA (optional)",
    type: "string",
    required: false,
  });
  assert.deepEqual(on.workflow_dispatch.inputs.full_nightly, {
    description: "Run the full nightly suite, including Docker smoke",
    type: "boolean",
    default: false,
  });
  assert.equal(jobs["nightly-guard"]["runs-on"], "ubuntu-slim");
  assert.deepEqual(jobs["nightly-guard"].permissions, { actions: "read" });
  assert.deepEqual(jobs["nightly-guard"].concurrency, {
    group: "nightly-install-admission",
    queue: "max",
  });
  for (const name of ["nightly-install", "docker-smoke"]) {
    assert.equal(jobs[name].needs, "nightly-guard", name);
    assert.match(
      jobs[name].if,
      /!cancelled\(\) && needs\.nightly-guard\.outputs\.skip != 'true'/u,
      name,
    );
  }
  const smokeRuntime = jobs["docker-smoke"];
  assert.match(
    smokeRuntime.if,
    /\(github\.event_name == 'schedule' && github\.event\.schedule == '17 2 \* \* \*'\) \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.full_nightly && \(inputs\.job == 'nightly' \|\| inputs\.job == 'all'\)\)/u,
  );
  const runtimeStep = smokeRuntime.steps.find((step) =>
    runsFile(step.run ?? "", "scripts/test-docker-stack.sh"),
  );
  assert.ok(runtimeStep);
  assert.equal(runtimeStep.if, undefined);
  assert.equal(runtimeStep["continue-on-error"], undefined);
  assert.match(
    job.if,
    /\(github\.event_name == 'push' && github\.ref_type == 'tag'\)/u,
  );
  assert.match(job.if, /github\.event_name == 'workflow_dispatch'/u);
  assert.deepEqual(permissions, { contents: "read" });
  assert.deepEqual(job.permissions, {
    contents: "read",
    actions: "read",
    packages: "read",
  });
  assert.equal(job["runs-on"], "ubuntu-24.04");
  const actions = job.steps.filter((step) => step.uses);
  const { runs } = parse(await read(cosignAction + "/action.yml"));
  const remoteActions = actions.flatMap((step) =>
    step.uses === cosignAction
      ? runs.steps.filter((nested) => nested.uses)
      : [step],
  );
  assert(remoteActions.every((step) => /@[0-9a-f]{40}$/u.test(step.uses)));
  assert.equal(
    actions.find((step) => step.uses.startsWith("actions/checkout@")).with[
      "persist-credentials"
    ],
    false,
  );
  assert(!JSON.stringify(job).includes("secrets."));
  assert(job.steps.some((step) => step.if?.startsWith("always()")));
  assert(
    !parse(await read(".github/workflows/ci.yml")).jobs[
      "ci-gate"
    ].needs.includes("nightly-install"),
  );
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  const probe = await read("scripts/dev-install/probe.mjs");
  assert.match(
    rehearsal,
    /phase native-preflight [^]*phase probe-scan 5m sudo -H env "PATH=\$PATH" node scripts\/dev-install\/probe\.mjs [^]*--held-services ''[^]*\.services == \.expected_services[^]*\.rerendered_hashes == \.expected_services[^]*phase configured-reinstall/u,
  );
  assert.match(
    probe,
    /const active = activeServiceNames\(model, composeProfiles\);[^]*expected_services: active\.length/u,
  );
  for (const source of [probe, rehearsal, await read(path)]) {
    assert.doesNotMatch(source, /\b37\b/u);
  }
});

test("the latest ended installer decides whether to skip the nightly", async () => {
  const { jobs } = parse(await read(".github/workflows/scheduled.yml"));
  const {
    run: script,
    env: { NIGHTLY_WINDOW_HOURS },
  } = jobs["nightly-guard"].steps.find((step) => step.id === "recent");
  const directory = await mkdtemp(join(tmpdir(), "nightly-guard-"));
  const nightlyHead = "a".repeat(40);
  const schedule = {
    id: 1,
    event: "schedule",
    head_sha: nightlyHead,
    run_started_at: "2026-01-02T04:00:00Z",
    updated_at: "2026-01-02T05:00:00Z",
    status: "completed",
    conclusion: "success",
  };
  const dispatch = {
    ...schedule,
    id: 3,
    event: "workflow_dispatch",
    run_started_at: "2026-01-02T20:00:00Z",
    updated_at: "2026-01-02T22:00:00Z",
  };
  const failed = { ...dispatch, conclusion: "failure" };
  const inProgress = { ...dispatch, status: "in_progress", conclusion: null };
  const cancelled = { ...dispatch, conclusion: "cancelled" };
  const admitted = {
    id: 302,
    name: "nightly-guard",
    conclusion: "success",
    run_attempt: 1,
    steps: [{ name: "Admit full nightly", conclusion: "success" }],
  };
  const installer = (
    conclusion,
    completed_at = "2026-01-02T21:00:00Z",
    id = 303,
  ) => ({
    id,
    name: "nightly-install",
    status: "completed",
    conclusion,
    completed_at,
    run_attempt: 1,
  });
  const older = installer("success", "2026-01-02T05:00:00Z", 101);
  const running = { ...installer(null, null, 304), status: "in_progress" };
  const rerun = { ...inProgress, run_attempt: 2 };
  const api = "repos/example/repo/actions/";
  const boundedRunsPath = (event) =>
    api +
    `workflows/scheduled.yml/runs?branch=main&event=${event}&created=%3E%3D2025-12-03T04:00:00Z&per_page=100`;
  const unfilteredBoundedRunsPath =
    api +
    "workflows/scheduled.yml/runs?branch=main&created=%3E%3D2025-12-03T04:00:00Z&per_page=100";
  const pages = (field, entries) =>
    entries.length
      ? entries.map((entry) => ({
          total_count: entries.length,
          [field]: [entry],
        }))
      : [{ total_count: 0, [field]: [] }];
  const cappedAllEventPages = Array.from({ length: 10 }, (_, page) => ({
    total_count: 1050,
    workflow_runs: Array.from({ length: 100 }, (_, offset) => {
      const index = page * 100 + offset;
      return index === 0
        ? schedule
        : {
            id: 1000 + index,
            event: index % 2 === 0 ? "push" : "workflow_run",
            status: "completed",
            conclusion: "success",
            updated_at: "2026-01-02T22:00:00Z",
          };
    }),
  }));
  const fixture = String.raw`
date() {
  if [[ "$*" == '-u +%s' ]]; then printf '%s\n' "$NOW"; else command date "$@"; fi
}
timeout() {
  [[ "$1 $2 $3 $4 $5 $6" == '--kill-after=1s 5s gh api --paginate --slurp' ]] || return 2
  printf '%s\n' "$7" >> "$CALLS"
  local response status
  response=$(jq -c --arg path "$7" '.[$path]' "$RESPONSES_FILE") || return
  status=$(jq -r --arg path "$7" '.[$path] // 0' "$FAIL_STATUS_FILE") || return
  [[ "$response" != null ]] || return 1
  printf '%s\n' "$response"
  return "$status"
}
`;
  try {
    const nightlyGuardCases = [
      [
        "old and current runs outside the decision",
        [
          {
            ...schedule,
            run_started_at: "2026-01-02T03:59:59Z",
            updated_at: "2026-01-02T03:59:59Z",
          },
          { ...schedule, id: 2 },
        ],
        {},
        null,
        2,
      ],
      ["no runs for either event requires the full suite", [], {}, null, 2],
      [
        "ended installer from a run started before the window",
        [{ ...schedule, run_started_at: "2026-01-02T03:59:59Z" }],
        { 1: [older] },
        1,
        3,
      ],
      [
        "expired installer with a recently finished sibling",
        [schedule],
        { 1: [installer("success", "2026-01-02T03:59:59Z")] },
        null,
        3,
      ],
      [
        "history request covers the installer window and 30-day rerun limit",
        [schedule],
        { 1: [older] },
        1,
        3,
        false,
        { bounded: true },
      ],
      [
        "all-event history over 1,000 runs still skips when per-event history is small",
        [schedule],
        { 1: [older] },
        1,
        3,
        false,
        {
          bounded: true,
          extraResponses: {
            [unfilteredBoundedRunsPath]: cappedAllEventPages,
          },
        },
      ],
      [
        "a scheduled rerun always runs the full suite",
        [schedule, { ...rerun, id: 2, event: "schedule" }],
        {
          1: [older],
          2: [installer("failure"), { ...running, run_attempt: 2 }],
        },
        null,
        0,
        false,
        { attempt: 2 },
      ],
      [
        "successful full dispatch",
        [dispatch],
        { 3: [admitted, installer("success")] },
        3,
        3,
      ],
      [
        "successful nightly for an older main SHA must not skip",
        [{ ...schedule, head_sha: "b".repeat(40) }],
        { 1: [older] },
        null,
        3,
      ],
      ["no ended installer", [inProgress], { 3: [running] }, null, 3],
      [
        "in-progress run with a failed installer supersedes an older success",
        [inProgress, schedule],
        { 1: [older], 3: [admitted, installer("failure")] },
        null,
        4,
      ],
      [
        "in-progress installer is considered and leaves an older success eligible",
        [inProgress, schedule],
        { 1: [older], 3: [admitted, running] },
        1,
        4,
      ],
      [
        "earlier attempt failure is visible while a re-run is in progress",
        [rerun, schedule],
        {
          1: [older],
          3: [{ ...running, run_attempt: 2 }, admitted, installer("failure")],
        },
        null,
        4,
      ],
      [
        "newer successful installer supersedes a failed earlier attempt",
        [{ ...rerun, status: "completed", conclusion: "success" }, schedule],
        {
          1: [older],
          3: [
            admitted,
            installer("failure"),
            {
              ...installer("success", "2026-01-02T21:30:00Z", 305),
              run_attempt: 2,
            },
          ],
        },
        3,
        4,
      ],
      [
        "a successful installer in an in-progress full nightly still requires the suite",
        [inProgress, schedule],
        { 1: [older], 3: [admitted, installer("success")] },
        null,
        4,
      ],
      [
        "failed full dispatch supersedes a success",
        [failed, schedule],
        { 1: [older], 3: [admitted, installer("failure")] },
        null,
        4,
      ],
      [
        "failed ordinary dispatch supersedes a success",
        [failed, schedule],
        { 1: [older], 3: [installer("failure")] },
        null,
        4,
      ],
      [
        "cancelled workflow with a failed installer supersedes a success",
        [cancelled, schedule],
        { 1: [older], 3: [admitted, installer("failure")] },
        null,
        4,
      ],
      [
        "cancelled installer at its time limit supersedes a success",
        [cancelled, schedule],
        { 1: [older], 3: [admitted, installer("cancelled")] },
        null,
        4,
      ],
      [
        "timed-out installer supersedes a success",
        [cancelled, schedule],
        { 1: [older], 3: [installer("timed_out")] },
        null,
        4,
      ],
      [
        "other completed installer conclusion forces a run",
        [{ ...dispatch, conclusion: "neutral" }, schedule],
        { 1: [older], 3: [installer("neutral")] },
        null,
        4,
      ],
      [
        "a failed full nightly sibling job prevents a deferral",
        [failed],
        { 3: [admitted, installer("success")] },
        null,
        3,
      ],
      [
        "a cancelled full nightly sibling job prevents a deferral",
        [cancelled],
        { 3: [admitted, installer("success")] },
        null,
        3,
      ],
      [
        "an ordinary success still requires the full suite",
        [dispatch, schedule],
        { 1: [older], 3: [installer("success")] },
        null,
        4,
      ],
      [
        "a skipped installer as the newest result forces the suite",
        [cancelled, schedule],
        { 1: [older], 3: [installer("skipped")] },
        null,
        4,
      ],
      [
        "an absent installer leaves an older success eligible",
        [cancelled, schedule],
        { 1: [older], 3: [admitted] },
        1,
        4,
      ],
      [
        "absence of any installer result requires a run",
        [cancelled],
        { 3: [] },
        null,
        3,
      ],
      [
        "completion order overrides run start order",
        [schedule, dispatch],
        {
          1: [installer("failure", "2026-01-02T21:30:00Z", 101)],
          3: [admitted, installer("success")],
        },
        null,
        4,
      ],
      [
        "a failure tied for latest completion forces the suite",
        [schedule, dispatch],
        {
          1: [installer("success", "2026-01-02T21:00:00Z", 501)],
          3: [installer("failure")],
        },
        null,
        4,
      ],
      [
        "a completed failure ahead of the runner clock supersedes an older success",
        [schedule, { ...failed, updated_at: "2026-01-02T23:00:02Z" }],
        { 1: [older], 3: [installer("failure", "2026-01-02T23:00:01Z")] },
        null,
        4,
      ],
      [
        "bounded history with fewer runs than reported requires the suite",
        [schedule],
        {},
        null,
        1,
        true,
        {
          bounded: true,
          eventPages: {
            schedule: [{ total_count: 2, workflow_runs: [schedule] }],
          },
        },
      ],
      [
        "incomplete workflow_dispatch history after a qualifying schedule run requires the suite",
        [schedule],
        { 1: [older] },
        null,
        2,
        true,
        {
          bounded: true,
          eventPages: {
            workflow_dispatch: [{ total_count: 2, workflow_runs: [dispatch] }],
          },
        },
      ],
      [
        "incomplete history reported by a later page requires the suite",
        [schedule],
        { 1: [older] },
        null,
        1,
        true,
        {
          eventPages: {
            schedule: [
              { total_count: 2, workflow_runs: [schedule] },
              { total_count: 3, workflow_runs: [{ ...schedule, id: 2 }] },
            ],
          },
        },
      ],
      [
        "a duplicate run on two bounded pages keeps the decision",
        [schedule],
        { 1: [older] },
        1,
        3,
        false,
        {
          bounded: true,
          eventPages: {
            schedule: [
              { total_count: 1, workflow_runs: [schedule] },
              { total_count: 1, workflow_runs: [schedule] },
            ],
          },
        },
      ],
      [
        "run list API error",
        [dispatch],
        { 3: [admitted, installer("success")] },
        null,
        1,
        true,
        { eventPages: { schedule: null } },
      ],
      [
        "workflow_dispatch list API error after a qualifying schedule run",
        [schedule],
        { 1: [older] },
        null,
        2,
        true,
        { eventPages: { workflow_dispatch: null } },
      ],
      [
        "workflow_dispatch command failure with valid JSON still aborts via pipefail",
        [schedule],
        { 1: [older] },
        null,
        2,
        true,
        { failStatus: { [boundedRunsPath("workflow_dispatch")]: 124 } },
      ],
      [
        "job list API error after a qualifying result",
        [schedule, dispatch],
        { 1: [older], 3: null },
        null,
        4,
        true,
      ],
    ];
    await mapWithConcurrency(
      nightlyGuardCases,
      8,
      async (
        [name, runs, runJobs, skip, requests, warn = false, options = {}],
        index,
      ) => {
        const caseOutput = join(directory, `output-${index}`).replaceAll(
          "\\",
          "/",
        );
        const caseCalls = join(directory, `calls-${index}`).replaceAll(
          "\\",
          "/",
        );
        const caseSummary = join(directory, `summary-${index}`).replaceAll(
          "\\",
          "/",
        );
        const caseResponses = join(
          directory,
          `responses-${index}.json`,
        ).replaceAll("\\", "/");
        const caseFailStatus = join(
          directory,
          `fail-status-${index}.json`,
        ).replaceAll("\\", "/");
        const eventPages = options.eventPages ?? {};
        const pagesFor = (event) =>
          Object.hasOwn(eventPages, event)
            ? eventPages[event]
            : runs &&
              pages(
                "workflow_runs",
                runs.filter((run) => run.event === event),
              );
        const responses = {
          [boundedRunsPath("schedule")]: pagesFor("schedule"),
          [boundedRunsPath("workflow_dispatch")]: pagesFor("workflow_dispatch"),
          ...options.extraResponses,
        };
        for (const [id, results] of Object.entries(runJobs)) {
          responses[api + "runs/" + id + "/jobs?filter=all&per_page=100"] =
            results && pages("jobs", results);
        }
        await Promise.all([
          writeFile(caseOutput, ""),
          writeFile(caseCalls, ""),
          writeFile(caseSummary, ""),
          writeFile(caseResponses, JSON.stringify(responses)),
          writeFile(caseFailStatus, JSON.stringify(options.failStatus ?? {})),
        ]);
        const result = await runWorkflowScriptAsync(
          fixture + script,
          {
            NOW: String(Date.parse("2026-01-02T23:00:00Z") / 1000),
            GITHUB_REPOSITORY: "example/repo",
            GITHUB_RUN_ID: "2",
            GITHUB_SHA: nightlyHead,
            CURRENT_MAIN_SHA: nightlyHead,
            GITHUB_RUN_ATTEMPT: String(options.attempt ?? 1),
            GITHUB_OUTPUT: caseOutput,
            CALLS: caseCalls,
            NIGHTLY_WINDOW_HOURS,
            GITHUB_STEP_SUMMARY: caseSummary,
            GITHUB_SERVER_URL: "https://github.com",
            RESPONSES_FILE: caseResponses,
            FAIL_STATUS_FILE: caseFailStatus,
          },
          directory,
        );
        assert.equal(result.status, 0, name + " — " + result.stderr);
        assert.equal(
          (await readFile(caseOutput, "utf8")).trim(),
          skip ? "skip=true" : "",
          name,
        );
        const runSummary = await readFile(caseSummary, "utf8");
        if (skip) {
          assert.match(
            runSummary,
            /^## Nightly skipped.*no install result/imu,
            name,
          );
          assert(
            runSummary.includes(
              "https://github.com/example/repo/actions/runs/" + skip,
            ),
            name,
          );
        } else {
          assert.equal(runSummary, "", name);
        }
        assert.equal(result.stdout.includes("::notice::"), Boolean(skip), name);
        assert.equal(result.stdout.includes("::warning::"), warn, name);
        const requestLog = (await readFile(caseCalls, "utf8")).trim();
        const requested = requestLog ? requestLog.split("\n") : [];
        assert.equal(requested.length, requests, name);
        if (options.bounded) {
          const expectedRunPaths = [
            boundedRunsPath("schedule"),
            boundedRunsPath("workflow_dispatch"),
          ].slice(0, Math.min(2, requests));
          assert.deepEqual(
            requested.slice(0, expectedRunPaths.length),
            expectedRunPaths,
            name,
          );
        }
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the nightly guard leaves consecutive daily triggers unskipped", async () => {
  const { on, jobs } = parse(await read(".github/workflows/scheduled.yml"));
  const { env } = jobs["nightly-guard"].steps.find(
    (step) => step.id === "recent",
  );
  const slots = on.schedule
    .filter(({ cron }) => /^\d+ \d+ \* \* \*$/u.test(cron))
    .map(({ cron }) => {
      const [minute, hour] = cron.split(" ").map(Number);
      return hour * 60 + minute;
    })
    .sort((a, b) => a - b);
  const nextSlots = [...slots.slice(1), slots[0] + 24 * 60];
  const longestInterval = Math.max(
    ...slots.map((slot, index) => nextSlots[index] - slot),
  );
  // Leave at least 5 hours between the dedup window and the daily interval for run time and scheduler jitter.
  assert(
    Number(env.NIGHTLY_WINDOW_HOURS) * 60 +
      jobs["nightly-install"]["timeout-minutes"] <
      longestInterval,
  );
});

test("nightly registry probe reports blocked only for a TCP rejection", async () => {
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  assert.match(
    rehearsal,
    /phase registry-egress 30s bash -euo pipefail -c 'block_registry_egress; verify_registry_egress'/u,
  );
  const verify = rehearsal.match(
    /^verify_registry_egress\(\) \{\r?\n[^]*?^\}/mu,
  )?.[0];
  assert.ok(verify);
  const results = [
    [1, "dial tcp 192.0.2.1:443: connect: connection refused", 0, ""],
    [0, "", 1, "public pull succeeded after the block"],
    [
      1,
      "manifest unknown",
      1,
      "public pull failed without a TCP rejection (exit=1)",
    ],
    [124, "", 1, "public pull failed without a TCP rejection (exit=124)"],
  ];
  for (const [status, output, expected, reason] of results) {
    const result = runWorkflowScript(
      `${verify}
      timeout() {
        [[ "$*" == '15s docker pull fixture@sha256:test' ]] || return 125
        printf '%s\\n' "$PULL_OUTPUT" >&2
        return "$PULL_STATUS"
      }
      verify_registry_egress
    `,
      {
        registry_image: "fixture@sha256:test",
        PULL_STATUS: String(status),
        PULL_OUTPUT: output,
      },
      repository,
    );
    assert.equal(
      result.status,
      expected,
      result.error?.message ?? result.stderr,
    );
    assert.equal(
      result.stdout.trim(),
      expected === 0 ? "public-registry-egress=blocked" : "",
    );
    assert.equal(
      result.stderr.trim(),
      reason ? `registry-egress reason: ${reason}` : "",
    );
  }
});

test("nightly egress block keeps Docker's loopback port proxy on local bridges", async (t) => {
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  const block = rehearsal.match(
    /^block_registry_egress\(\) \{\r?\n[^]*?^\}/mu,
  )?.[0];
  assert.ok(block);
  const directory = await mkdtemp(join(tmpdir(), "nightly-egress-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The guard requires each unit's cgroup to exist, so point it at synthetic groups under a temporary root.
  const guard = '[[ -n "$group" && -d "/sys/fs/cgroup$group" ]]';
  assert.equal(block.split(guard).length, 2, "cgroup guard");
  const groups = {
    "docker.service": "/system.slice/docker.service",
    "containerd.service": "/system.slice/containerd.service",
  };
  const root = join(directory, "cgroup");
  for (const group of Object.values(groups))
    await mkdir(join(root, group), { recursive: true });
  const calls = join(directory, "calls");
  const result = runWorkflowScript(
    `${block.replace(guard, '[[ -n "$group" && -d "$CGROUP_ROOT$group" ]]')}
    systemctl() { [[ "$*" == "show docker.service --property=ControlGroup --value" ]] && echo "$DOCKER_GROUP" || echo "$CONTAINERD_GROUP"; }
    ip() {
      [[ "$*" == "-o -4 route show default" ]] && echo "default via 192.0.2.1 dev eth0 proto dhcp"
      return 0
    }
    sudo() { printf '%s\\n' "$*" >> "$CALLS"; }
    block_registry_egress
  `,
    {
      DOCKER_GROUP: groups["docker.service"],
      CONTAINERD_GROUP: groups["containerd.service"],
      CGROUP_ROOT: root.replaceAll("\\", "/"),
      CALLS: calls.replaceAll("\\", "/"),
    },
    repository,
  );
  assert.equal(result.status, 0, result.stderr);
  // Replay the inserts to get each table's final rule order.
  const chains = {};
  for (const line of (await readFile(calls, "utf8")).trim().split("\n")) {
    const [tool, action, chain, position, ...rule] = line.split(" ");
    if (action !== "-I") continue;
    assert.equal(position, "1");
    (chains[`${tool} ${chain}`] ??= []).unshift(rule.join(" "));
  }
  const cgroup = (unit) => `-m cgroup --path ${groups[unit].slice(1)}`;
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
  const { jobs } = parse(await read(".github/workflows/scheduled.yml"));
  const { steps } = jobs["nightly-install"];
  const installer = "scripts/release/installer-nightly.sh";
  const rollback = "scripts/dev-install/test-container-rollback.py";
  const ordinary = steps.findIndex((step) => step.run === "bash " + installer);
  const held = steps.findIndex((step) =>
    runsFile(step.run ?? "", installer, "fresh-held"),
  );
  const recovery = steps.findIndex((step) =>
    runsFile(step.run ?? "", rollback),
  );
  const cleanup = steps.findIndex((step) =>
    runsFile(step.run ?? "", installer, "cleanup"),
  );
  assert(
    ordinary >= 0 && ordinary < held && held < recovery && recovery < cleanup,
  );
  for (const step of [steps[held], steps[recovery]]) {
    assert(
      Number.isSafeInteger(step["timeout-minutes"]) &&
        step["timeout-minutes"] > 0,
    );
    assert.equal(step.if, undefined);
    assert.equal(step["continue-on-error"], undefined);
  }
  assert.equal(steps[held].env.TRUSTED_ROOT, steps[ordinary].env.TRUSTED_ROOT);
  assert.equal(steps[cleanup].if, "always()");

  const rehearsal = await read(installer);
  assert.match(rehearsal, /^held_project=wasalx-dev-/mu);
  assert.match(
    rehearsal,
    /phase held-install [^\n]+replace [^\n]+--dev-fresh-held\n.*phase held-smoke [^\n]+smoke [^\n]+--dev-fresh-held/u,
  );
  assert.match(
    rehearsal,
    /\(\.heldPrerequisites \| length\) > 0[^]*\.pid == 0[^]*\.startedAt == "0001-01-01T00:00:00Z"[^]*\.restartCount == 0[^]*\.maximumRetryCount == 0/u,
  );
  assert.match(
    rehearsal,
    /\{service, state, running, pid, startedAt, restartPolicy, restartCount\}/u,
  );
  assert.match(
    await read(rollback),
    /self\.expect\("recover", current, "RESTORED"\)[^]*self\.assert_running_digests\(previous\)[^]*self\.assert_markers\("baseline"\)[^]*self\.expect\("verify", previous, "HEALTHY"\)/u,
  );
  const proof = steps.find(
    (step) => step.with?.name === "nightly-container-proofs",
  );
  assert.deepEqual(proof.with.path.trim().split("\n"), [
    "${{ runner.temp }}/wasalx-nightly/diagnostics/held-services.json",
    "${{ runner.temp }}/wasalx-nightly/diagnostics/container-rollback.json",
  ]);
  assert.equal(proof.with["if-no-files-found"], "error");
  assert.equal(
    steps.find((step) => step.with?.name === "nightly-install-diagnostics").with
      .path,
    "${{ runner.temp }}/wasalx-nightly/diagnostics/",
  );
});

test("nightly proof delivery stays blocking and cannot trigger diagnostics", async () => {
  const { jobs } = parse(await read(".github/workflows/scheduled.yml"));
  const job = jobs["nightly-install"];
  const { steps } = job;
  const proof = steps.find(
    (step) => step.with?.name === "nightly-container-proofs",
  );
  const diagnostics = steps.find(
    (step) => step.with?.name === "nightly-install-diagnostics",
  );
  assert.equal(
    diagnostics.if,
    "failure() && steps.evidence-budget.outputs.workload_outcome == 'failure' && steps.evidence-budget.outputs.timeout_minutes != ''",
    "only a genuine rehearsal or cleanup failure can select diagnostic delivery",
  );
  const budget = steps.find((step) => step.id === "evidence-budget");
  const cleanup = steps.find((step) =>
    runsFile(step.run ?? "", "scripts/release/installer-nightly.sh", "cleanup"),
  );
  assert(
    steps.indexOf(cleanup) < steps.indexOf(budget) &&
      steps.indexOf(budget) < steps.indexOf(proof),
  );
  assert.equal(budget.env.JOB_STATUS, "${{ job.status }}");
  assert.equal(budget.env.JOB_MINUTES, job["timeout-minutes"]);
  assert.equal(
    budget.env.JOB_STARTED_AT,
    "${{ steps.evidence-clock.outputs.started_at }}",
  );
  assert.match(budget.run, /ci-browser-evidence[.]py" nightly$/u);
  assert.equal(budget["continue-on-error"], undefined);
  assert.equal(
    proof.if,
    "success() && steps.evidence-budget.outputs.workload_outcome == 'success'",
  );
  assert.equal(proof["continue-on-error"], undefined);
  for (const upload of [proof, diagnostics]) {
    assert.equal(
      upload["timeout-minutes"],
      "${{ fromJSON(steps.evidence-budget.outputs.timeout_minutes) }}",
    );
  }
});

test("nightly rollback publishes a redacted test report with its exit status", async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), "nightly-rollback-diagnostic-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { jobs } = parse(await read(".github/workflows/scheduled.yml"));
  const step = jobs["nightly-install"].steps.find((row) =>
    runsFile(row.run ?? "", "scripts/dev-install/test-container-rollback.py"),
  );
  const work = join(directory, "wasalx-nightly");
  await mkdir(join(work, "diagnostics"), { recursive: true });
  // The rehearsal env files hold generated secrets that free-form output could echo.
  await writeFile(
    join(work, "full.env"),
    "WASALX_FULL_KEYCLOAK_SMTP_PASSWORD=generated-full-value\nPORTAL_PORT=24100\n",
  );
  await writeFile(
    join(work, "held.env"),
    "WASALX_FULL_INVITATION_PRIVATE_KEY_PEM_JSON='generated-held-value'\n",
  );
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
  const result = runWorkflowScript(
    `
python3() {
  printf '%s\\n' "$REPORT"
  printf '%s\\n' "$FIXTURE_STDERR" >&2
  return 19
}
${step.run}
`,
    {
      RUNNER_TEMP: directory.replaceAll("\\", "/"),
      REPORT: report.join("\n"),
      FIXTURE_STDERR: secrets.join("\n"),
      FIXTURE_SECRET: "runner-env-value",
    },
    repository,
  );
  assert.equal(result.status, 19, result.stderr);
  assert.equal(result.stderr, "");
  const published = await readFile(
    join(work, "diagnostics/rollback-failure.log"),
    "utf8",
  );
  assert.deepEqual(published.split("\n"), [
    ...report,
    "PGPASSWORD=[redacted] [redacted] [redacted] [redacted]",
    "Authorization: Bearer [redacted] https://[redacted]@example.test/v2/",
    "",
  ]);
  assert.equal(
    result.stdout,
    published + "::error::Container rollback proof failed (exit 19).\n",
  );
  for (const value of ["private-", "generated-", "runner-env-value"]) {
    assert.ok(!result.stdout.includes(value), value);
  }
  assert.equal(
    await readFile(join(work, "rollback.raw"), "utf8"),
    [...report, ...secrets, ""].join("\n"),
  );
});

test("nightly rollback report keeps working directory paths and redacts password settings", () => {
  const report = [
    '  File "/runner/work/wasalx/scripts/dev-install/test-container-rollback.py", line 345, in test_rollback',
    "cd /runner/old failed after synthetic-pwd-value and synthetic-password-value",
  ].join("\n");
  assert.equal(
    redactDiagnosticLog(report, [
      ["PWD", "/runner/work/wasalx"],
      ["OLDPWD", "/runner/old"],
      ["db_pwd", "synthetic-pwd-value"],
      ["SMTP_PASSWORD", "synthetic-password-value"],
    ]),
    [
      '  File "/runner/work/wasalx/scripts/dev-install/test-container-rollback.py", line 345, in test_rollback',
      "cd /runner/old failed after [redacted] and [redacted]",
    ].join("\n"),
  );
});

test("nightly installer refuses an invalid runner with a command, status and reason", () => {
  const result = runWorkflowScript(
    "bash scripts/release/installer-nightly.sh",
    { GITHUB_ACTIONS: "false" },
    repository,
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /command=bash scripts\/release\/installer-nightly\.sh exit=1 reason=requires a GitHub-hosted Actions runner/u,
  );
});

test("nightly smoke surfaces the redacted verifier reason and keeps raw output private", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-smoke-diagnostic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase, "nightly phase is missing");
  const diagnostic =
    "exact stack verification reason: check=zammad-package-digest reason=image package digest differs from the source catalog pin";
  const result = runWorkflowScript(
    `
work=$PWD
diagnostics=$PWD
failure() { printf 'exit=%s reason=%s\\n' "$1" "$3" >&2; }
timeout() { printf '%s\\n' 'private captured input' "$DIAGNOSTIC"; return 1; }
${phase}
phase fresh-smoke 3m node scripts/release/installer-stages.mjs smoke
`,
    { DIAGNOSTIC: diagnostic },
    directory,
  );
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), `exit=1 reason=${diagnostic}`);
  assert.equal(
    (await readFile(join(directory, "installer.log"), "utf8")).trim(),
    diagnostic,
  );
});

test("nightly registry staging reports a redacted Docker failure", async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), "nightly-registry-diagnostic-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  const failure = script.match(/^failure\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase && failure, "nightly stage reporting is missing");
  const result = runWorkflowScript(
    `
work=$FIXTURE_WORK
diagnostics=$work
${failure}
${phase}
phase registry-stage 12m bash -c '
  echo "private captured input"
  echo "docker: Error response from daemon: port is already allocated (password=$FIXTURE_VALUE)" >&2
  exit 125
'
`,
    {
      FIXTURE_WORK: directory.replaceAll("\\", "/"),
      FIXTURE_VALUE: "fixture-private-value",
    },
    repository,
  );
  assert.equal(result.status, 125, result.error?.message ?? result.stderr);
  assert.match(
    result.stderr,
    /command=bash \(registry-stage\) exit=125 reason=docker: Error response from daemon: port is already allocated \(password=\[redacted\]/u,
  );
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /fixture-private-value|private captured input/u,
  );
});

test("nightly stage deadline names the admission step and keeps a redacted stderr tail", async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), "nightly-deadline-diagnostic-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, "held.env"),
    "WAHA_API_KEY=fixture-env-secret-value\n",
  );
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  const failure = script.match(/^failure\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase && failure, "nightly stage reporting is missing");
  const result = runWorkflowScript(
    `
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
`,
    {
      FIXTURE_WORK: directory.replaceAll("\\", "/"),
      FIXTURE_VALUE: "fixture-private-value",
    },
    repository,
  );
  assert.equal(result.status, 124, result.error?.message ?? result.stderr);
  assert.ok(
    result.stderr.includes(
      "command=bash (held-admission) exit=124 reason=stage exceeded its 3m deadline " +
        "(hosted admission step=image:zammad started at=91000ms)",
    ),
    result.stderr,
  );
  assert.equal(
    await readFile(join(directory, "installer.log"), "utf8"),
    "hosted admission step=image:portal started at=0ms\nhosted admission step=image:zammad started at=91000ms\n",
  );
  const tail = await readFile(
    join(directory, "held-admission-deadline.log"),
    "utf8",
  );
  assert.equal(
    tail,
    [
      "hosted admission step=image:portal started at=0ms",
      "hosted admission step=image:zammad started at=91000ms",
      "docker: pull refused password=[redacted]",
      "compose: api key [redacted] rejected",
      "",
    ].join("\n"),
  );
  assert.doesNotMatch(
    result.stdout + result.stderr + tail,
    /fixture-private-value|fixture-env-secret-value|private captured input/u,
  );
});

test("nightly stage killed before its deadline keeps the redacted stderr tail as its reason", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-killed-diagnostic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = await read("scripts/release/installer-nightly.sh");
  const phase = script.match(/^phase\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  const failure = script.match(/^failure\(\) \{\n[\s\S]*?^\}/mu)?.[0];
  assert.ok(phase && failure, "nightly stage reporting is missing");
  const result = runWorkflowScript(
    `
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
`,
    {
      FIXTURE_WORK: directory.replaceAll("\\", "/"),
      FIXTURE_VALUE: "fixture-private-value",
    },
    repository,
  );
  assert.equal(result.status, 137, result.error?.message ?? result.stderr);
  // Only a deadline cut-off reports the admission step; any other exit keeps the stderr tail.
  assert.match(
    result.stderr,
    /command=bash \(held-admission\) exit=137 reason=[^\n]*node: worker killed by signal password=\[redacted\]/u,
  );
  assert.doesNotMatch(result.stderr, /deadline/u);
  await assert.rejects(
    readFile(join(directory, "held-admission-deadline.log"), "utf8"),
    { code: "ENOENT" },
  );
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /fixture-private-value|private captured input/u,
  );
});

test("nightly stage limits are the measured p95 x 1.25, rounded up to a whole minute", async () => {
  const { nightly_install_stages: record } = JSON.parse(
    await read(".github/ci-timings.json"),
  );
  assert.equal(record.workflow, ".github/workflows/scheduled.yml");
  const script = await read(record.script);
  const names = Object.keys(record.stages);
  assert.ok(names.length > 0);
  for (const name of names) {
    const { samples, p95_seconds: p95 } = record.stages[name];
    const rows = Object.entries(samples).map(([run, row]) => ({
      run: Number(run),
      ...row,
    }));
    for (const row of rows) {
      assert.ok(
        [row.run, row.job, row.seconds].every(positiveSafeInteger),
        name,
      );
      assert.ok(row.exit === undefined || positiveSafeInteger(row.exit), name);
    }
    // Cut-off samples hit the old limit; only completed samples measure the stage.
    const completed = rows
      .filter((row) => row.exit === undefined)
      .map((row) => row.seconds)
      .sort((a, b) => a - b);
    assert.ok(completed.length > 0, name);
    assert.equal(p95, completed[Math.ceil(completed.length * 0.95) - 1], name);
    const limits = [
      ...script.matchAll(new RegExp(`^\\s*phase ${name} (\\d+)m `, "gmu")),
    ].map((match) => Number(match[1]));
    assert.deepEqual(limits, [Math.ceil((p95 * 1.25) / 60)], name);
  }
});

test("nightly installer uses the active full Compose mirror without a second digest pin", async () => {
  const full = parse(await read("compose.full.yaml"), { logLevel: "silent" });
  const nightly = parse(
    await read("scripts/release/installer-nightly.compose.yaml"),
    { logLevel: "silent" },
  );
  const rehearsal = await read("scripts/release/installer-nightly.sh");
  assert.match(
    rehearsal,
    /mirrors=\$\(python3 -B scripts\/release\/installer-mirror-images\.py references\)/u,
  );

  const python = process.platform === "win32" ? "python" : "python3";
  const references = execFileSync(
    python,
    ["-B", "scripts/release/installer-mirror-images.py", "references"],
    {
      cwd: repository,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  const rows = JSON.parse(references);
  const inventory = full["x-object-storage-mirrors"];
  assert.deepEqual(Object.keys(inventory).sort(), ["minio", "minio-bootstrap"]);
  const sources = Object.entries(inventory).map(([service, row], index) => {
    assert.equal(nightly.services[service], undefined);
    const image = full.services[service].image;
    const source = image.replace(/:[^/:]+(?=@)/u, "");
    const digest = source.split("@")[1];
    assert.match(digest, /^sha256:[0-9a-f]{64}$/u);
    assert.deepEqual(rows[index], {
      source,
      mirror: `${row.mirror}@${digest}`,
    });
    return image;
  });
  assert.equal(rows.length, sources.length);

  const registry = "127.0.0.1:5007";
  const ordinary = `docker.io/library/redis@sha256:${"d".repeat(64)}`;
  const staging = rehearsal.match(
    /node --input-type=module -e '([^']+)' "\$registry" "\$mirrors"/u,
  );
  assert.ok(staging, "missing the nightly registry plan");
  const plan = (catalog, input) =>
    spawnSync(
      process.execPath,
      ["--input-type=module", "-e", staging[1], registry, catalog],
      {
        cwd: repository,
        input: input.join("\n"),
        encoding: "utf8",
        timeout: 5_000,
      },
    );
  const result = plan(references, [...sources, ordinary]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.stdout.trim().split(/\r?\n/u),
    [...rows.map((row) => row.mirror), ordinary].map((reference) => {
      const digest = reference.split("@")[1];
      return `${reference} ${registry}/staged/${digest.slice(7)}@${digest}`;
    }),
  );

  const missing = plan(
    JSON.stringify([{ source: rows[0].source }, ...rows.slice(1)]),
    [...sources, ordinary],
  );
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Missing mirror for /u);
  assert.equal(missing.stdout, "");

  const absent = plan(references, [...sources.slice(1), ordinary]);
  assert.equal(absent.status, 1, absent.stderr);
  assert.match(absent.stderr, /Inventory source absent from resolved images/u);
  assert.equal(absent.stdout, "");
});

test("nightly binds qualification to a complete main publication", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightly-publication-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { cwd: directory, encoding: "utf8", windowsHide: true };
  const git = (...args) => execFileSync("git", args, options).trim();
  const now = Date.UTC(2026, 10, 26, 12);
  const gitAt = (time, ...args) => {
    const date = new Date(time).toISOString();
    return execFileSync("git", args, {
      ...options,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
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
    gitAt(
      now - ageSeconds * 1000,
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "fixture " + i,
    );
  }
  const tree = git("rev-parse", "HEAD^{tree}");
  const parent = git("rev-parse", "HEAD");
  await writeFile(join(directory, catalog), '[{"image":"unpublished"}]');
  git("add", "--", catalog);
  gitAt(now, "commit", "--quiet", "-m", "unpublished catalog");
  const side = gitAt(
    now,
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    "side branch",
  );
  const base = gitAt(
    now,
    "commit-tree",
    tree,
    "-p",
    parent,
    "-p",
    side,
    "-m",
    "base merge",
  );
  const dispatchHead = git("rev-parse", "HEAD");
  const commits = git("rev-list", "--first-parent", base).split(/\r?\n/u);
  const tag = "v0.0.0-rc.1";
  git("tag", "-a", tag, base, "-m", "fixture tag");
  git("update-ref", "refs/heads/main", base);
  git("remote", "add", "origin", ".");
  const { jobs } = parse(await read(".github/workflows/scheduled.yml"));
  const publication = jobs["nightly-install"].steps.find(
    (step) => step.id === "publication",
  );
  await writeFile(
    join(directory, "scripts", "release", "image-manifest.sh"),
    await read("scripts/release/image-manifest.sh"),
  );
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
  const blocked = (reason) =>
    `BLOCKED: Exact main publication for ${base} is unavailable (${reason}).`;
  const exact = `Exact main publication ${base} is complete (run 101).`;
  const latest = (commit, skipped) =>
    `Selected main publication ${commit} (run 101), skipped ${skipped} newer commits.`;
  const noRecent =
    "BLOCKED: No complete green publication within 24 hours of the main tip (searched up to 50 first-parent main commits).";
  const quietNow = now + 2 * 86_400_000;
  const cases = [
    ...["schedule", "workflow_dispatch"].flatMap((event) => [
      {
        event,
        ready: base,
        selected: base,
        lookups: [base],
        summary: latest(base, 0),
      },
      {
        event,
        ready: commits[1],
        selected: commits[1],
        lookups: commits.slice(0, 2),
        summary: latest(commits[1], 1),
      },
      {
        event,
        ready: commits[4],
        incomplete: commits[1],
        expired: commits[2],
        noJob: commits[3],
        selected: commits[4],
        lookups: commits.slice(0, 5),
        summary: latest(commits[4], 4),
      },
      {
        event,
        clock: quietNow,
        ready: base,
        selected: base,
        lookups: [base],
        summary: latest(base, 0),
      },
      {
        event,
        clock: quietNow,
        ready: commits[4],
        incomplete: commits[1],
        expired: commits[2],
        noJob: commits[3],
        selected: commits[4],
        lookups: commits.slice(0, 5),
        summary: latest(commits[4], 4),
        reason: `Nightly publication unavailable for ${base} (no green main CI push run)`,
      },
      {
        event,
        clock: quietNow,
        ready: commits[5],
        incomplete: base,
        lookups: commits.slice(0, 5),
        summary: noRecent,
        reason: `Nightly publication unavailable for ${base} (images-manifest is incomplete)`,
      },
      { event, ready: side, lookups: commits.slice(0, 5), summary: noRecent },
      {
        event,
        ready: commits[1],
        lookupError: base,
        lookups: [base],
        status: 17,
      },
      {
        event,
        ready: commits[5],
        lookups: commits.slice(0, 5),
        summary: noRecent,
      },
    ]),
    ...[
      { ready: base, selected: base, lookups: [base], summary: exact },
      {
        ready: commits[1],
        lookups: [base],
        summary: blocked("no green main CI push run"),
      },
      {
        ready: commits[1],
        incomplete: base,
        lookups: [base],
        summary: blocked("images-manifest is incomplete"),
      },
      {
        ready: commits[1],
        expired: base,
        lookups: [base],
        summary: blocked("no available images-manifest artifact"),
      },
      {
        ready: commits[1],
        noJob: base,
        lookups: [base],
        summary: blocked("no successful Image digest manifest job"),
      },
      {
        ready: base,
        invalid: true,
        lookups: [base],
        status: 5,
        reason: "Invalid nightly publication manifest",
      },
    ].map((scenario) => ({
      event: "workflow_dispatch",
      input: base,
      ...scenario,
    })),
    { event: "push", ready: base, selected: base, lookups: [base] },
    {
      event: "push",
      ready: commits[1],
      lookups: [base],
      reason: "No green main CI push run for the commit",
    },
  ];
  const workerRoot = await mkdtemp(join(tmpdir(), "nightly-pub-workers-"));
  t.after(() => rm(workerRoot, { recursive: true, force: true }));
  await mapWithConcurrency(
    cases,
    8,
    async (
      {
        ready,
        selected,
        incomplete = "",
        expired = "",
        noJob = "",
        lookupError = "",
        invalid = false,
        event,
        clock = now,
        input = "",
        lookups,
        status = selected ? 0 : 1,
        reason,
        summary = "",
      },
      index,
    ) => {
      const caseDir = join(workerRoot, `case-${index}`);
      await cp(directory, caseDir, { recursive: true });
      const head = event === "workflow_dispatch" ? dispatchHead : base;
      const tagPush = event === "push";
      execFileSync("git", ["checkout", "--quiet", "--detach", head], {
        cwd: caseDir,
        encoding: "utf8",
        windowsHide: true,
      });
      await Promise.all([
        writeFile(join(caseDir, "lookups"), ""),
        writeFile(join(caseDir, "publication-output"), ""),
        writeFile(join(caseDir, "publication-summary"), ""),
      ]);
      const result = await runWorkflowScriptAsync(
        "set -u\n" + ghFixture + publication.run,
        {
          GITHUB_REPOSITORY: "fixture/nightly",
          BASE: base,
          SIDE: side,
          READY: ready,
          INCOMPLETE: incomplete,
          EXPIRED: expired,
          NO_JOB: noJob,
          LOOKUP_ERROR: lookupError,
          INVALID: String(invalid),
          GITHUB_EVENT_NAME: event,
          GITHUB_REF_TYPE: tagPush ? "tag" : "branch",
          GITHUB_REF: tagPush
            ? `refs/tags/${tag}`
            : event === "workflow_dispatch"
              ? "refs/heads/candidate"
              : "refs/heads/main",
          DISPATCH_COMMIT: input,
          NOW: String(clock / 1000),
          GITHUB_OUTPUT: "publication-output",
          GITHUB_STEP_SUMMARY: "publication-summary",
          RUNNER_TEMP: ".",
        },
        caseDir,
      );
      assert.ifError(result.error);
      assert.equal(
        result.status,
        status,
        `${event}\n${result.stdout}${result.stderr}`,
      );
      const actualHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: caseDir,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
      assert.equal(actualHead, selected ?? head);
      assert.equal(
        (await readFile(join(caseDir, "publication-output"), "utf8")).trim(),
        selected ? `commit=${selected}` : "",
      );
      if (reason)
        assert.ok(
          (result.stdout + result.stderr).includes(reason),
          result.stderr,
        );
      assert.equal(
        (await readFile(join(caseDir, "publication-summary"), "utf8")).trim(),
        summary,
      );
      if (summary.startsWith("BLOCKED"))
        assert.ok(result.stderr.includes(`::error::${summary}`), result.stderr);
      if (selected) {
        const manifest = join(
          caseDir,
          "wasalx-nightly",
          "images-manifest.json",
        );
        assert.equal(
          JSON.parse(await readFile(manifest, "utf8")).commit,
          selected,
        );
        assert.equal(
          (
            await readFile(
              join(caseDir, "wasalx-nightly", "images-manifest-attempt.json"),
              "utf8",
            )
          ).trim(),
          "101",
        );
      }
      assert.deepEqual(
        (await readFile(join(caseDir, "lookups"), "utf8"))
          .trim()
          .split(/\r?\n/u),
        lookups,
      );
    },
  );
});

test("the mailbox mirror and local TLS fixture use the same upstream Node pin", async () => {
  const full = parse(await read("compose.full.yaml"), { logLevel: "silent" });
  assert.equal(
    full["x-ci-fixture-mirrors"]["zammad-mailbox"].source,
    "docker.io/library/" + MAILBOX_FIXTURE_NODE_IMAGE,
  );
});

test("object-storage mirrors publish only on main and qualify through read-only CI", async () => {
  const ci = parse(await read(".github/workflows/ci.yml"));
  const scheduled = parse(await read(".github/workflows/scheduled.yml"));
  const { changes, "ci-gate": gate } = ci.jobs;
  const { "mirror-images": mirror, "seed-selection": selection } =
    scheduled.jobs;
  const inputs = [
    "compose.full.yaml",
    ".github/workflows/scheduled.yml",
    "scripts/release/installer-mirror-images.py",
    "scripts/release/image_registry_retry.py",
  ];
  assert.deepEqual(
    selection.steps
      .find((step) => step.id === "select")
      .env.MIRROR_IMAGES_INPUTS.trim()
      .split("\n"),
    ["compose.yaml", ...inputs],
  );
  assert.deepEqual(mirror.permissions, { contents: "read", packages: "write" });
  assert.equal(
    mirror.if,
    "${{ !cancelled() && github.event_name == 'push' && github.repository == 'WasalX/wasalx-platform' && github.ref == 'refs/heads/main' && needs.seed-selection.outputs.mirror-images == 'true' }}",
  );
  assert.equal(mirror["runs-on"], "ubuntu-24.04");
  const actions = mirror.steps.filter((step) => step.uses);
  assert(actions.every((step) => /@[0-9a-f]{40}$/u.test(step.uses)));
  assert.equal(
    actions.find((step) => step.uses.startsWith("actions/checkout@")).with[
      "persist-credentials"
    ],
    false,
  );
  assert.equal(
    actions.find((step) => step.uses.startsWith("docker/login-action@")).with
      .password,
    "${{ github.token }}",
  );
  assert(!JSON.stringify(mirror).includes("secrets."));
  const publish = mirror.steps.find((step) => step.run);
  assert.match(
    publish.run,
    /^python3 -B scripts\/release\/installer-mirror-images\.py publish/u,
  );
  assert.deepEqual(publish.env, { GH_TOKEN: "${{ github.token }}" });

  assert.deepEqual(ci.permissions, { contents: "read" });
  assert(gate.needs.includes("changes"));
  const step = changes.steps.find(
    (row) => row.name === "Verify active installer object-storage mirrors",
  );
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
    const result = runWorkflowScript(
      `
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
${step.run}`,
      { BASE: base, DIFF: diff, VERIFY: verify, SHA: sha },
    );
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
  const at = changes.steps.findIndex(
    (step) => step.name === "Verify the staged Playwright fixture mirror",
  );
  assert(at > 0);
  const verify = changes.steps[at];
  const login = changes.steps[at - 1];
  assert.match(login.uses, /^docker\/login-action@[a-f0-9]{40}$/u);
  assert.deepEqual(login.with, {
    registry: "ghcr.io",
    username: "${{ github.actor }}",
    password: "${{ github.token }}",
  });
  assert.equal(login.if, verify.if);
  assert.equal(
    verify.if,
    ciDiffEvents +
      " && (steps.selection.outputs.full != 'false' || steps.selection.outputs.zammad != 'false')",
  );
  assert.equal(verify["continue-on-error"], undefined);
  assert.equal(verify.env.DOCKER_CONFIG, login.env.DOCKER_CONFIG);
  assert.equal(verify.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  for (const [base, manifestStatus, status] of [
    ["HEAD^1", 0, 0],
    ["HEAD^1", 1, 1],
    ["", 0, 1],
  ]) {
    const sha = "a".repeat(40);
    const result = runWorkflowScript(
      `
git() {
  [[ "$*" == 'rev-parse --verify HEAD^1^{commit}' ]] || exit 99
  echo "$SHA"
}
timeout() {
  [[ "$*" == "30s python3 -B scripts/release/installer-mirror-images.py verify-fixture playwright-runtime --base $SHA" ]] || exit 98
  echo inspected
  return "$MANIFEST_STATUS"
}
${verify.run}`,
      { BASE: base, MANIFEST_STATUS: manifestStatus, SHA: sha },
    );
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout.includes("inspected"), Boolean(base));
  }
});

test("hosted fixture images reach every consumer through the workflow environment", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const portalExport =
    'printf \'WASALX_CI_POSTGRES_IMAGE=%s\\nWASALX_CI_REDIS_IMAGE=%s\\n\' "$postgres" "$redis" >> "$GITHUB_ENV"';
  const mailboxExport =
    'echo "WASALX_CI_MAILBOX_IMAGE=$mailbox_image" >> "$GITHUB_ENV"';
  for (const [job, run, exportLine] of [
    [
      jobs["portal-integration"],
      "tests/multitenant-e2e.test.mjs",
      portalExport,
    ],
    [
      jobs["portal-integration"],
      "tests/platform-invitation-e2e.test.mjs",
      portalExport,
    ],
    [
      jobs["platform-operator-e2e"],
      "tests/hosted-platform-operator.mjs",
      portalExport,
    ],
    [jobs["zammad-compatibility"], zammadBrowserSpec, mailboxExport],
  ]) {
    const exportAt = job.steps.findIndex((step) =>
      step.run?.split("\n").includes(exportLine),
    );
    const runAt = job.steps.findIndex((step) => step.run?.includes(run));
    assert.ok(
      exportAt >= 0 && exportAt < runAt,
      run + " must receive the mirrored images before starting",
    );
  }

  for (const path of [
    "tests/multitenant-e2e.test.mjs",
    "tests/support/signed-platform-fixture.mjs",
  ]) {
    const source = await read(path);
    assert.match(
      source,
      /const postgresImage = fixtureImage\(\s*"WASALX_CI_POSTGRES_IMAGE",\s*[^\s),]/u,
      path,
    );
    assert.match(
      source,
      /const redisImage = fixtureImage\(\s*"WASALX_CI_REDIS_IMAGE",\s*[^\s),]/u,
      path,
    );
  }
  const mailbox = await read("tests/zammad-image-browser-compat.test.mjs");
  assert.match(
    mailbox,
    /const mailboxImage = fixtureImage\(\s*"WASALX_CI_MAILBOX_IMAGE",?\s*\);/u,
  );
  assert.match(
    mailbox,
    /prepareMailboxFixture\(\s*directory,\s*\{\s*image:\s*mailboxImage,?\s*\},?\s*\)/u,
  );

  for (const name of [
    "WASALX_CI_POSTGRES_IMAGE",
    "WASALX_CI_REDIS_IMAGE",
    "WASALX_CI_MAILBOX_IMAGE",
  ]) {
    for (const hosted of [{ GITHUB_ACTIONS: "true" }, { CI: "true" }]) {
      assert.throws(() => fixtureImage(name, "local", hosted), {
        message: name + " is required in CI",
      });
      assert.throws(
        () => fixtureImage(name, "local", { ...hosted, [name]: "" }),
        { message: name + " is required in CI" },
      );
      assert.equal(
        fixtureImage(name, "local", { ...hosted, [name]: "mirror" }),
        "mirror",
      );
    }
    assert.equal(fixtureImage(name, "local", {}), "local");
  }
});

test("hosted fixture consumers authenticate to private GHCR packages before pulling", async () => {
  const directory = ".github/workflows";
  const files = (await readdir(join(repository, directory))).filter((file) =>
    /\.ya?ml$/u.test(file),
  );
  const workflows = await Promise.all(
    files.map(async (file) => [file, parse(await read(join(directory, file)))]),
  );

  const nightly = "scripts/release/installer-nightly.sh";
  const keycloak = "scripts/release/test-foundation-keycloak.sh";
  const isNightlyRun = (script) => commands(script).includes("bash " + nightly);
  const usesFixture = (script) =>
    /\binstaller-mirror-images\.py\s+fixture\s/u.test(script) ||
    runsFile(script, keycloak) ||
    isNightlyRun(script);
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
        const login = job.steps
          .slice(0, index)
          .find(
            (candidate) =>
              /^docker\/login-action@[a-f0-9]{40}$/u.test(
                candidate.uses ?? "",
              ) && candidate.with?.registry === "ghcr.io",
          );
        assert.ok(
          login,
          name + " needs pinned GHCR login before the first fixture pull",
        );
        assert.equal(login.with.username, "${{ github.actor }}", name);
        assert.equal(login.with.password, token, name);
        assert.ok(
          login.if === undefined || login.if === step.if,
          name + " login must run with fixture pull",
        );
        assert.equal(login["continue-on-error"], undefined, name);

        if (isNightlyRun(script)) {
          const config = "${{ runner.temp }}/nightly-fixture-docker";
          assert.equal(login.env?.DOCKER_CONFIG, config, name);
          assert.equal(step.env?.DOCKER_CONFIG, config, name);
          assert.equal(step.env.GHCR_FIXTURE_TOKEN, undefined, name);
          const rehearsal = await read(nightly);
          assert.match(
            rehearsal,
            /fixture nightly-registry --pull\)[^]*export DOCKER_CONFIG="\$work\/docker"[^]*phase registry-stage/u,
            name,
          );
          assert.match(
            rehearsal,
            /^stage_registry\(\) \{[\s\S]*?docker image inspect "\$registry_image" >\/dev\/null/mu,
            name,
          );
          assert.doesNotMatch(rehearsal, /\bdocker\s+login\b/u, name);
        }
      }
    }
  }

  for (const name of [
    "ci.yml:images",
    "ci.yml:portal-integration",
    "ci.yml:platform-operator-e2e",
    "scheduled.yml:nightly-install",
    "ci.yml:zammad-compatibility",
    "ci.yml:zammad-database-upgrade",
  ]) {
    assert.ok(consumers.includes(name), name + " fixture pull missing");
  }
  for (const [file, { jobs }] of workflows) {
    for (const [id, job] of Object.entries(jobs)) {
      if (fixtureWorkflows.has(job.uses))
        assert.equal(job.permissions?.packages, "read", file + ":" + id);
    }
  }
});

test("local Docker smoke stages configurator inputs from the working tree", async (t) => {
  const smoke = await read("scripts/test-docker-stack.sh");
  const staging = smoke.match(
    /^ {2}if \[\[ "\$\{GITHUB_ACTIONS:-\}" == true \]\]; then\r?\n[\s\S]*?^ {2}fi$/mu,
  )?.[0];
  assert.ok(staging, "missing configurator staging branches");
  const directory = await mkdtemp(
    join(tmpdir(), "wasalx-configurator-context-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const context = join(directory, "context");
  await mkdir(context);
  const git = (...args) =>
    execFileSync("git", args, { cwd: directory, windowsHide: true });
  git("init", "--quiet");
  await writeFile(join(directory, "tracked"), "index");
  await writeFile(join(directory, "deleted"), "index");
  await writeFile(join(directory, ".gitignore"), "ignored\ncontext/\n");
  git("add", "tracked", "deleted", ".gitignore");
  await writeFile(join(directory, "tracked"), "working tree");
  await writeFile(join(directory, "new source"), "untracked");
  await writeFile(join(directory, "ignored"), "excluded");
  await rm(join(directory, "deleted"));
  const result = runWorkflowScript(
    staging,
    {
      GITHUB_ACTIONS: "",
      configurator_context: context.replaceAll("\\", "/"),
    },
    directory,
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(context)).sort(), [
    ".gitignore",
    "new source",
    "tracked",
  ]);
  assert.equal(
    await readFile(join(context, "tracked"), "utf8"),
    "working tree",
  );
  assert.equal(
    await readFile(join(context, "new source"), "utf8"),
    "untracked",
  );
});

test("CI gates integration and infrastructure and isolates the signed portal suites", async () => {
  const { on, jobs } = parse(await read(".github/workflows/ci.yml"));
  const {
    integration,
    "integration-coverage": coverage,
    "portal-integration": portal,
    "ci-gate": gate,
    "dev-install-dryrun": dryrun,
  } = jobs;
  assert(Object.hasOwn(on, "workflow_dispatch"));
  assert(!Object.hasOwn(on, "merge_group"));
  assert.deepEqual(on.push.branches, ["main"]);
  assert.equal(integration.needs, "changes");
  assert.equal(integration.if, fullSuiteCondition);
  assert.equal(portal.needs, "portal-browser-build");
  assert.match(portal.if, /needs\.portal-browser-build\.result == 'success'/u);
  assert.deepEqual(portal.strategy, {
    "fail-fast": false,
    "max-parallel": 2,
    matrix: { suite: ["tenant", "platform"] },
  });
  const portalTiming = JSON.parse(await read(".github/ci-timings.json")).jobs[
    "portal-integration"
  ];
  assert.equal(
    portal["timeout-minutes"],
    Math.max(3, Math.ceil(portalTiming.p95_minutes * 1.5)),
  );
  assert.equal(portal["continue-on-error"], undefined);
  assert.equal(coverage.needs, "integration");
  assert.deepEqual(integration.strategy, {
    "fail-fast": false,
    "max-parallel": 4,
    matrix: { shard: [1, 2, 3, 4] },
  });
  assert.match(integration.services.postgres.options, /--tmpfs /u);
  assert(
    coverage.steps.some((step) =>
      runsFile(step.run ?? "", "scripts/postgres-scenario-registry.mjs"),
    ),
  );
  assert(
    integration.steps.some((step) =>
      runsFile(
        step.run ?? "",
        "scripts/test-postgres-integration.mjs",
        "--shard",
      ),
    ),
  );
  assert.deepEqual(integration.permissions, {
    contents: "read",
    packages: "read",
  });
  assert.match(
    integration.services.postgres.image,
    /^ghcr\.io\/wasalx\/ci-postgres@sha256:[a-f0-9]{64}$/u,
  );
  assert.deepEqual(integration.services.postgres.credentials, {
    username: "${{ github.actor }}",
    password: "${{ github.token }}",
  });
  const devPreflightFile = "tests/installer-dev-recreatability.test.mjs";
  const smokeScript = "scripts/test-docker-stack.sh";
  const smokeSource = await read(smokeScript);
  assert(runsFile(smokeSource, devPreflightFile));
  assert(
    runsFile(smokeSource, "scripts/dev-install/startup-preflight.test.mjs"),
  );
  const devPreflightSteps = jobs.checks.steps.filter((step) =>
    runsFile(step.run ?? "", smokeScript, "--smoke-model"),
  );
  assert.equal(devPreflightSteps.length, 1);
  assert.equal(
    devPreflightSteps[0].if,
    "matrix.mode == 'unit' && matrix.shard == 1 && steps.self-gate.outputs.run_checks == 'true'",
  );
  assert.match(
    devPreflightSteps[0].env?.WASALX_DEV_COMPOSE_BINARY ?? "",
    /^\/.*\/docker-compose$/u,
  );
  assert(!unitFiles.includes(devPreflightFile));
  assert(
    !portal.steps.some((step) => runsFile(step.run ?? "", devPreflightFile)),
  );
  const shardStep = jobs.checks.steps.find((step) =>
    runsFile(step.run ?? "", "scripts/hosted-ci.mjs", "unit"),
  );
  assert(
    jobs.checks.steps.indexOf(devPreflightSteps[0]) <
      jobs.checks.steps.indexOf(shardStep),
  );
  const platformOnly = "matrix.suite == 'platform'";
  assert.equal(
    portal.steps.find(
      (step) => step.name === "Test container DEV install and recovery",
    )?.if,
    platformOnly,
  );
  assert.equal(
    portal.steps.find((step) =>
      runsFile(step.run ?? "", "tests/installer-preimage.test.mjs"),
    )?.if,
    platformOnly,
  );
  assert(
    dryrun.steps.some(
      (step) =>
        !step.if &&
        runsFile(
          step.run ?? "",
          "scripts/dev-install/test_container_install.py",
        ),
    ),
  );
  assert(
    dryrun.steps.some(
      (step) =>
        !step.if &&
        runsFile(
          step.run ?? "",
          "scripts/dev-install/test-container-sandbox.mjs",
        ),
    ),
  );
  assert(
    dryrun.steps.some(
      (step) =>
        !step.if &&
        runsFile(step.run ?? "", "scripts/dev-install/test_pull_agent.py"),
    ),
  );
  const startupStep = dryrun.steps.find(
    (step) => !step.if && runsFile(step.run ?? "", smokeScript, "--preflight"),
  );
  assert(startupStep);
  const devCompose = dryrun.steps.find(
    (step) => step.name === "Set up pinned DEV Compose",
  );
  assert(devCompose);
  assert(dryrun.steps.indexOf(devCompose) < dryrun.steps.indexOf(startupStep));
  assert.match(
    devCompose.run,
    /WASALX_TEST_COMPOSE=%s\\nWASALX_DEV_COMPOSE_BINARY=%s/u,
  );
  assert.equal(
    portal.steps.find((step) => step.name === devCompose.name)?.run,
    devCompose.run,
  );
  assert.deepEqual(dryrun.needs, ["changes", "infra-validate"]);
  assert.equal(
    jobs.changes.outputs["dev-install"],
    "${{ (steps.selection.outputs.full == 'false' && steps.selection.outputs.dev-install == 'false') && 'false' || 'true' }}",
  );
  assert.equal(
    dryrun.if,
    "${{ !cancelled() && (github.event_name == 'schedule' || " +
      fullDispatch +
      " || (github.event_name == 'pull_request' &&" +
      " (needs.changes.result != 'success' || needs.changes.outputs.dev-install != 'false'))) }}",
  );
  const portalInstall = portal.steps.find((step) => step.id === "pnpm");
  assert.equal(portalInstall?.uses, "./.github/actions/ci-pnpm");
  assert.equal(portalInstall.if, undefined);
  const suiteSteps = portal.steps.filter((step) =>
    step.run?.startsWith("node --test --test-concurrency=1 "),
  );
  assert.deepEqual(
    suiteSteps.map((step) => [step.if, ...words(step.run).slice(3)]),
    [
      ["matrix.suite == 'tenant'", "tests/multitenant-e2e.test.mjs"],
      [
        platformOnly,
        "tests/platform-invitation-e2e.test.mjs",
        "tests/portal-security-headers.test.mjs",
        "tests/rendered-html.test.mjs",
      ],
    ],
  );
  for (const step of suiteSteps) {
    assert.deepEqual(step.env, {
      WASALX_E2E_CONTROL_PORT: "14101",
      WASALX_E2E_PORTAL_PORT: "14102",
    });
    assert.equal(step["continue-on-error"], undefined);
  }
  for (const job of [
    "integration",
    "portal-integration",
    "integration-coverage",
  ])
    assert(gate.needs.includes(job));
  assert(gate.needs.includes("dev-install-dryrun"));
  assert(gate.needs.includes("workflow-lint"));
  assert.deepEqual(on.pull_request.types, [
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
  ]);
  assert(gate.needs.includes("installer-portal"));
  assert.equal(jobs.checks.needs, "changes");
  assert.equal(
    jobs.checks.if,
    "${{ !cancelled() && (github.event_name == 'pull_request' || github.event_name == 'schedule' || " +
      fullDispatch +
      ") }}",
  );
  assert(
    jobs.checks.steps.some((step) => step.id === "self-gate"),
    "checks must self-gate at t=0",
  );
});

test("Zammad build fingerprint tracks resolved image settings and ignores unrelated Compose edits", async () => {
  const source = await read("compose.full.yaml");
  const fingerprint = (text) => zammadBuildFingerprint(zammadBuildConfig(text));
  const base = zammadBuildConfig(source);
  assert.equal(base.dockerfile, "infra/docker/Dockerfile.zammad");
  const unrelated = source.replace(
    "mirror: ghcr.io/wasalx/minio",
    "mirror: ghcr.io/wasalx/fixture",
  );
  assert.notEqual(unrelated, source);
  assert.equal(fingerprint(unrelated), fingerprint(source));
  const stamped = source.replace(
    "COMMIT_SHA: ${COMMIT_SHA:-unknown}",
    "COMMIT_SHA: fixture",
  );
  assert.notEqual(stamped, source);
  assert.equal(fingerprint(stamped), fingerprint(source));
  const image = source.replace(base.image, base.image + "-fixture");
  assert.notEqual(fingerprint(image), fingerprint(source));
  const build = source.replace(
    base.args.ZAMMAD_BASE_IMAGE,
    "example.invalid/zammad@sha256:" + "a".repeat(64),
  );
  assert.notEqual(fingerprint(build), fingerprint(source));
});

test("signing, promotion and nightly workflows use the same Cosign pin", async () => {
  const pinPath = "scripts/release/cosign-pin.json";
  const pin = JSON.parse(await read(pinPath));
  assert.match(pin.version, /^v\d+\.\d+\.\d+$/u);
  assert.match(pin.linuxAmd64Sha256, /^[0-9a-f]{64}$/u);

  const installJobs = {
    "branch-image": ["publish"],
    ci: ["checks"],
    release: ["stg", "prod"],
    scheduled: ["nightly-install", "aliases"],
  };
  const promotionAction = "./.github/actions/release-tag-promotion";
  const promotionSteps = parse(await read(`${promotionAction}/action.yml`)).runs
    .steps;
  for (const [workflow, expectedJobs] of Object.entries(installJobs)) {
    const { jobs } = parse(await read(`.github/workflows/${workflow}.yml`));
    for (const [job, { steps = [] }] of Object.entries(jobs)) {
      const installs = steps
        .flatMap((step) =>
          step.uses === promotionAction ? promotionSteps : [step],
        )
        .filter(
          (step) =>
            step.uses === cosignAction ||
            step.uses?.startsWith("sigstore/cosign-installer@"),
        );
      assert.deepEqual(
        installs.map((step) => step.uses),
        expectedJobs.includes(job) ? [cosignAction] : [],
        `${workflow}/${job}`,
      );
    }
  }

  const { runs } = parse(await read(`${cosignAction}/action.yml`));
  const [version, install, verify] = runs.steps;
  assert.match(
    version.run,
    /jq -er '.version' scripts\/release\/cosign-pin\.json/u,
  );
  assert.equal(
    install.with["cosign-release"],
    "${{ steps.pin.outputs.version }}",
  );
  assert.match(install.uses, /^sigstore\/cosign-installer@[0-9a-f]{40}$/u);
  for (const script of [
    verify.run,
    await read("scripts/release/promote-tag.sh"),
  ]) {
    assert.match(
      script,
      /jq -er '.linuxAmd64Sha256' scripts\/release\/cosign-pin\.json/u,
    );
    assert.match(script, /sha256sum --check --strict/u);
  }
  assert.match(
    await read("scripts/dev-install/pull-verify.mjs"),
    /assert\.equal\(hash\.digest\("hex"\), cosignPin\.linuxAmd64Sha256/u,
  );
});

test("a stalled Cosign download leaves time for the installer to retry", async (t) => {
  // Run 49920052450: one release request hung for 120 s and returned 504. That
  // spent the installer's --retry-max-time, so none of its six retries ran.
  const scale = 15;
  const budget = 120 / scale;
  const { runs } = parse(await read(`${cosignAction}/action.yml`));
  const install = runs.steps.find((step) =>
    step.uses?.startsWith("sigstore/cosign-installer@"),
  );
  const home = await mkdtemp(join(tmpdir(), "ci-cosign-curl-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (install.env?.CURL_HOME) {
    assert.equal(install.env.CURL_HOME, "${{ github.action_path }}");
    const config = await read(`${cosignAction}/.curlrc`);
    await writeFile(
      join(home, ".curlrc"),
      config.replace(
        /^((?:speed-time|connect-timeout) = )(\d+)$/gmu,
        (_, option, seconds) => option + Math.ceil(Number(seconds) / scale),
      ),
    );
  }
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    if (requests > 2) return response.end("cosign");
    const stall = setTimeout(
      () => response.writeHead(504).end(),
      budget * 1_000,
    );
    response.on("close", () => clearTimeout(stall));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const output = join(home, "cosign");
  // The pinned installer's own options, with its times scaled down.
  const { error, stderr } = await new Promise((resolve) => {
    execFile(
      "curl",
      [
        ...["--retry", "6", "--retry-delay", "1", "--retry-all-errors"],
        ...["--retry-max-time", String(budget), "-fsSL"],
        `http://127.0.0.1:${server.address().port}/cosign-linux-amd64`,
        ...["-o", output],
      ],
      {
        env: { ...process.env, CURL_HOME: home, no_proxy: "127.0.0.1" },
        timeout: 30_000,
      },
      (error, _stdout, stderr) => resolve({ error, stderr }),
    );
  });
  assert.ifError(error);
  assert.equal(requests, 3, stderr);
  assert.equal(await readFile(output, "utf8"), "cosign");
});

test("the full image matrix and main publication share pinned build tools", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const branch = parse(await read(".github/workflows/branch-image.yml")).jobs;
  const { images, "ci-gate": gate, publish } = jobs;
  assert(gate.needs.includes("images"));
  assert.deepEqual(images.needs, ["changes"]);
  assert.equal(
    images.if,
    "${{ !cancelled() && (" +
      fullSuiteEvents +
      " || (github.event_name == 'pull_request' && needs.changes.outputs.pr-images == 'true')) && needs.changes.result == 'success' }}",
  );
  assert.equal(
    images.strategy["max-parallel"],
    "${{ github.event_name == 'schedule' && 6 || 8 }}",
  );
  assert.equal(images.strategy["fail-fast"], false);
  const imageBuilder = images.steps.find((step) =>
    step.uses?.startsWith("docker/setup-buildx-action@"),
  );
  const publisherBuilder = branch.publish.steps.find((step) =>
    step.uses?.startsWith("docker/setup-buildx-action@"),
  );
  assert.equal(imageBuilder.uses, publisherBuilder.uses);
  const buildxCache = "./.github/actions/ci-buildx";
  const {
    runs: { steps: buildxSteps },
  } = parse(await read(buildxCache + "/action.yml"));
  const [pin, restore, prepare, save] = buildxSteps;
  assert(pin.run.includes("version=" + publisherBuilder.with.version));
  assert.match(pin.run, /sha256=[a-f0-9]{64}/u);
  assert.match(restore.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/u);
  assert.match(
    restore.with.key,
    /steps\.pin\.outputs\.version.*steps\.pin\.outputs\.sha256/u,
  );
  assert.match(prepare.run, /prepare-buildx-cache\.sh --hosted --install/u);
  assert.match(save.if, /github\.event_name == 'schedule'.*refs\/heads\/main/u);
  assert.deepEqual(save.with, {
    path: restore.with.path,
    key: "${{ steps.buildx-cache.outputs.cache-primary-key }}",
  });
  assert.deepEqual(images.steps[images.steps.indexOf(imageBuilder) - 1], {
    if: imageBuilder.if,
    uses: buildxCache,
  });
  assert(
    parse(await read(".github/workflows/scheduled.yml")).jobs[
      "seed-zammad-cache"
    ].steps.some(
      (step) => step.uses === buildxCache && step.with.seed === "true",
    ),
  );
  const {
    runs: { steps: zammadBuild },
  } = parse(await read(".github/actions/zammad-compat-image/action.yml"));
  const zammadBuilder = zammadBuild.findIndex((step) =>
    step.uses?.startsWith("docker/setup-buildx-action@"),
  );
  assert.deepEqual(zammadBuild[zammadBuilder - 1], {
    uses: buildxCache,
  });
  assert.equal(zammadBuild[zammadBuilder].with.version, undefined);
  assert.equal(imageBuilder.with.version, undefined);
  assert.equal(imageBuilder.with["cache-binary"], false);
  assert.equal(publisherBuilder.with["cache-binary"], false);
  assert.equal(imageBuilder.with.cleanup, false);
  assert.equal(images["continue-on-error"], undefined);
  assert.equal(publish.needs, undefined);
  assert.equal(branch.publish.needs, "queue");
  assert.deepEqual(branch.queue.permissions, {
    actions: "read",
    contents: "read",
    "pull-requests": "read",
  });
  assert.equal(publish.permissions.actions, "read");
  assert.equal(publish.permissions["pull-requests"], "read");
  const build = images.steps.find(
    (step) => step.name === "Build and inspect without publication",
  );
  assert.equal(
    build.run,
    'python3 scripts/release/images-by-digest.py build --ci --cache read --image "$IMAGE" --output "records/$IMAGE.json"',
  );
  assert.equal(
    publish.if,
    "${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'WasalX/wasalx-platform' }}",
  );
  assert.equal(publish.uses, "./.github/workflows/branch-image.yml");
  assert.deepEqual(publish.concurrency, {
    group: "release-${{ github.sha }}",
    "cancel-in-progress": false,
  });
  assert.equal(branch.publish.strategy["max-parallel"], 10);
  assert.equal(branch.manifest.needs, "publish");
  assert.equal(branch.manifest.concurrency, undefined);
  assert.equal(branch.aliases, undefined);
});

test("main checks the rebuilt foundation PostgreSQL image before publishing it", async () => {
  const { publish } = parse(
    await read(".github/workflows/branch-image.yml"),
  ).jobs;
  const { images } = parse(await read(".github/workflows/ci.yml")).jobs;
  const name = "Verify foundation PostgreSQL compatibility";
  const build = publish.steps.findIndex(
    (step) =>
      step.name === "Build with BuildKit cache acceleration and inspect",
  );
  const compatibility = publish.steps.findIndex((step) => step.name === name);
  const push = publish.steps.findIndex(
    (step) =>
      step.name === "Publish, sign, attest and inspect the published digest",
  );
  assert(
    build >= 0 && build < compatibility && compatibility < push,
    "The main build must pass PostgreSQL compatibility before publication",
  );
  const step = publish.steps[compatibility];
  assert.equal(
    step.if,
    "matrix.image == 'foundation-postgres' && steps.image.outputs.pending == 'false'",
  );
  assert.equal(step["continue-on-error"], undefined);
  assert.equal(step.run, images.steps.find((step) => step.name === name).run);
});

test("Prometheus build and publication share one deadline", async (t) => {
  const { publish } = parse(
    await read(".github/workflows/branch-image.yml"),
  ).jobs;
  const build = publish.steps.find(
    (step) =>
      step.name === "Build with BuildKit cache acceleration and inspect",
  );
  const push = publish.steps.find(
    (step) =>
      step.name === "Publish, sign, attest and inspect the published digest",
  );
  const install = publish.steps.findIndex((step) => step.uses === cosignAction);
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
    IMAGE: "production-prometheus",
    HOSTED_KIND: "github-hosted",
    FIXTURE_UPTIME: "100.50",
    GITHUB_ENV: output,
  };
  const initialize = runWorkflowScript(
    mock + publish.steps[0].run,
    env,
    repository,
  );
  assert.equal(initialize.status, 0, initialize.stderr);
  const binding = (await readFile(output, "utf8")).trim();
  assert.equal(binding, "PROMETHEUS_PUBLICATION_DEADLINE=605");
  env.PROMETHEUS_PUBLICATION_DEADLINE = binding.split("=")[1];

  for (const [step, phase, clock, remaining] of [
    [build, "build", "122.00", "483s"],
    [push, "publish", "500.00", "105s"],
  ]) {
    const result = runWorkflowScript(
      mock + step.run,
      { ...env, FIXTURE_UPTIME: clock },
      repository,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split("\n").slice(0, 6), [
      "--verbose",
      "--kill-after=5s",
      remaining,
      "python3",
      "scripts/release/images-by-digest.py",
      phase,
    ]);
  }
  const spent = runWorkflowScript(
    mock + push.run,
    { ...env, FIXTURE_UPTIME: "605.00" },
    repository,
  );
  assert.equal(spent.status, 124, spent.stderr);
  assert.equal(spent.stdout, "");
  assert.match(spent.stderr, /Prometheus publication deadline has expired/u);
  const missing = runWorkflowScript(
    mock + push.run,
    { ...env, PROMETHEUS_PUBLICATION_DEADLINE: "" },
    repository,
  );
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /Prometheus publication deadline is required/u);
  const other = runWorkflowScript(
    'bash scripts/release/with-publication-deadline.sh printf "%s" unchanged',
    { ...env, IMAGE: "control-api" },
    repository,
  );
  assert.equal(other.status, 0, other.stderr);
  assert.equal(other.stdout, "unchanged");
});

test("main publication requires a successful queue or merged PR gate bound to the exact commit", async (t) => {
  const { jobs } = parse(await read(".github/workflows/branch-image.yml"));
  const script = jobs.queue.steps.find((step) => step.id === "source").run;
  const directory = await mkdtemp(join(tmpdir(), "ci-main-publication-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sha = "a".repeat(40);
  const head = "b".repeat(40);
  const repo = "WasalX/wasalx-platform";
  const repoIdentity = { full_name: repo };
  const queueRun = {
    id: 123,
    run_attempt: 2,
    event: "merge_group",
    status: "completed",
    path: ".github/workflows/ci.yml",
    repository: repoIdentity,
    head_repository: repoIdentity,
    head_sha: sha,
    head_branch: "gh-readonly-queue/main/pr-1",
  };
  const pr = {
    number: 1,
    state: "closed",
    draft: false,
    merged_at: "2026-01-01T00:00:00Z",
    merge_commit_sha: sha,
    base: { repo: repoIdentity, ref: "main" },
    head: { repo: repoIdentity, ref: "feature", sha: head },
  };
  const prWorkflow = {
    path: `${repo}/.github/workflows/branch-image.yml@${"c".repeat(40)}`,
    ref: "refs/pull/1/merge",
  };
  const prRun = {
    ...queueRun,
    id: 234,
    run_attempt: 3,
    event: "pull_request",
    head_sha: head,
    head_branch: pr.head.ref,
    referenced_workflows: [prWorkflow],
    pull_requests: [],
  };
  const wrongPrRun = {
    ...prRun,
    referenced_workflows: [{ ...prWorkflow, ref: "refs/pull/2/merge" }],
  };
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
  const otherJobs = Array.from({ length: 100 }, (_, index) => ({
    name: `Build image ${index}`,
  }));
  const queuePassed = `Queue ci-gate passed for ${sha} in run 123 (attempt 2).\n`;
  const prPassed = `PR #1 ci-gate passed for head ${head} merged as ${sha} in run 234 (attempt 3).\n`;
  const successfulPr = { prs: [[pr]], prRuns: [prRun] };
  const queueWithPr = {
    ...successfulPr,
    queueRuns: [queueRun],
    noPrLookup: true,
  };
  const failedGate = { ...gate, conclusion: "failure" };
  const pendingGate = { ...gate, status: "in_progress", conclusion: null };
  const cancelledGate = { ...gate, conclusion: "cancelled" };
  const runList = (runs, count = runs.length) =>
    JSON.stringify({ total_count: count, workflow_runs: runs });
  const jobPages = (pages, count = pages.flat().length) =>
    JSON.stringify(pages.map((jobs) => ({ total_count: count, jobs })));
  let admissionIndex = 0;
  async function runAdmission(overrides, failureEnv = {}) {
    const id = admissionIndex++;
    const caseSummary = join(directory, `summary-${id}.md`).replaceAll(
      "\\",
      "/",
    );
    const caseCallLog = join(directory, `calls-${id}`).replaceAll("\\", "/");
    const {
      queueRuns = [],
      queueJobs = [[gate]],
      prs = [[]],
      prRuns = [],
      prJobs = [[gate]],
      queueRunCount,
      queueJobCount,
      prRunCount,
      prJobCount,
      repository = repo,
      ref = "refs/heads/main",
      event = "push",
    } = overrides;
    await Promise.all([writeFile(caseSummary, ""), writeFile(caseCallLog, "")]);
    const result = await runWorkflowScriptAsync(mock + script, {
      GITHUB_SHA: sha,
      GITHUB_REPOSITORY: repository,
      GITHUB_REF: ref,
      GITHUB_EVENT_NAME: event,
      GITHUB_STEP_SUMMARY: caseSummary,
      PR_HEAD: head,
      QUEUE_RUNS: runList(queueRuns, queueRunCount),
      QUEUE_JOBS: jobPages(queueJobs, queueJobCount),
      PR_PAGES: prs === null ? "" : JSON.stringify(prs),
      PR_RUNS: runList(prRuns, prRunCount),
      PR_JOBS: jobPages(prJobs, prJobCount),
      CALL_LOG: caseCallLog,
      TIMED: "",
      FAILURE_ENDPOINT: "",
      FAKE_BACKOFF_OVERRUN: "0",
      ...failureEnv,
    });
    assert.ifError(result.error);
    return {
      ...result,
      writtenSummary: await readFile(caseSummary, "utf8"),
      calls: (await readFile(caseCallLog, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean),
    };
  }
  const admissionCases = [
    [
      "queue qualifies without a PR lookup",
      { queueRuns: [queueRun], prs: null },
      queuePassed,
    ],
    [
      "queue gate on a later page",
      { queueRuns: [queueRun], queueJobs: [otherJobs, [gate]], prs: null },
      queuePassed,
    ],
    [
      "in-progress queue run with a passing gate",
      { ...queueWithPr, queueRuns: [{ ...queueRun, status: "in_progress" }] },
      queuePassed,
    ],
    [
      "duplicate queue gates across pages",
      { ...queueWithPr, queueJobs: [[gate, ...otherJobs.slice(1)], [gate]] },
    ],
    ["missing queue gate", { ...queueWithPr, queueJobs: [[]] }],
    [
      "queue run of a different commit",
      { queueRuns: [{ ...queueRun, head_sha: head }] },
    ],
    [
      "queue run of a different event",
      { queueRuns: [{ ...queueRun, event: "pull_request" }] },
    ],
    [
      "queue run for a non-main queue",
      {
        queueRuns: [
          { ...queueRun, head_branch: "gh-readonly-queue/other/pr-1" },
        ],
      },
    ],
    ["failed queue gate", { ...queueWithPr, queueJobs: [[failedGate]] }],
    [
      "unfinished queue gate",
      {
        ...queueWithPr,
        queueRuns: [{ ...queueRun, status: "in_progress" }],
        queueJobs: [[pendingGate]],
      },
    ],
    ["cancelled queue gate", { ...queueWithPr, queueJobs: [[cancelledGate]] }],
    [
      "malformed queue branch evidence",
      { ...queueWithPr, queueRuns: [{ ...queueRun, head_branch: null }] },
    ],
    [
      "malformed queue attempt ID",
      { ...queueWithPr, queueRuns: [{ ...queueRun, run_attempt: "2" }] },
    ],
    [
      "duplicate queue run IDs",
      {
        ...queueWithPr,
        queueRuns: [queueRun, { ...queueRun, run_attempt: 3 }],
      },
    ],
    [
      "malformed queue job entry alongside the gate",
      { ...queueWithPr, queueJobs: [[gate, {}]] },
    ],
    ["queue jobs response is incomplete", { ...queueWithPr, queueJobCount: 2 }],
    [
      "queue runs response exceeds its limit",
      { ...queueWithPr, queueRunCount: 101 },
    ],
    ["merged PR qualifies without a queue run", successfulPr, prPassed],
    ["neither path has evidence", {}],
    [
      "PR merged as a different commit",
      { ...successfulPr, prs: [[{ ...pr, merge_commit_sha: head }]] },
    ],
    [
      "PR to a non-main branch",
      { ...successfulPr, prs: [[{ ...pr, base: { ...pr.base, ref: "dev" } }]] },
    ],
    [
      "PR to another repository",
      {
        ...successfulPr,
        prs: [
          [
            {
              ...pr,
              base: { ...pr.base, repo: { full_name: "example/fork" } },
            },
          ],
        ],
      },
    ],
    [
      "closed PR without a merge",
      { ...successfulPr, prs: [[{ ...pr, merged_at: null }]] },
    ],
    [
      "non-closed PR with merge metadata",
      { ...successfulPr, prs: [[{ ...pr, state: "open" }]], invalidPr: true },
    ],
    ["draft PR", { ...successfulPr, prs: [[{ ...pr, draft: true }]] }],
    [
      "PR head repository is null",
      {
        ...successfulPr,
        prs: [[{ ...pr, head: { ...pr.head, repo: null } }]],
        invalidPr: true,
      },
    ],
    [
      "PR head repository name is empty",
      {
        ...successfulPr,
        prs: [[{ ...pr, head: { ...pr.head, repo: { full_name: "" } } }]],
        invalidPr: true,
      },
    ],
    [
      "PR head ref is not a string",
      {
        ...successfulPr,
        prs: [[{ ...pr, head: { ...pr.head, ref: 1 } }]],
        invalidPr: true,
      },
    ],
    [
      "PR number is not numeric in the API",
      { ...successfulPr, prs: [[{ ...pr, number: "1" }]], invalidPr: true },
    ],
    [
      "ambiguous merged PRs across pages",
      { ...successfulPr, prs: [[pr], [{ ...pr, number: 2 }]] },
    ],
    [
      "PR run of a different head",
      { ...successfulPr, prRuns: [{ ...prRun, head_sha: sha }] },
    ],
    [
      "PR run from a different base repository",
      {
        ...successfulPr,
        prRuns: [{ ...prRun, repository: { full_name: "example/fork" } }],
      },
    ],
    [
      "PR run from a different head repository",
      {
        ...successfulPr,
        prRuns: [{ ...prRun, head_repository: { full_name: "example/fork" } }],
      },
    ],
    [
      "PR run from a different head branch",
      {
        ...successfulPr,
        prRuns: [{ ...prRun, head_branch: "another-feature" }],
      },
    ],
    [
      "PR run for the same head on a different PR",
      { ...successfulPr, prRuns: [wrongPrRun] },
    ],
    [
      "newer wrong PR run cannot replace the matching run",
      { ...successfulPr, prRuns: [prRun, { ...wrongPrRun, id: 235 }] },
      prPassed,
    ],
    [
      "PR run lacks reusable workflow evidence",
      {
        ...successfulPr,
        prRuns: [{ ...prRun, referenced_workflows: undefined }],
      },
    ],
    [
      "PR run has malformed reusable workflow evidence",
      {
        ...successfulPr,
        prRuns: [{ ...prRun, referenced_workflows: { 0: prWorkflow } }],
      },
    ],
    [
      "PR run references a noncanonical reusable workflow",
      {
        ...successfulPr,
        prRuns: [
          {
            ...prRun,
            referenced_workflows: [
              {
                ...prWorkflow,
                path: prWorkflow.path.replace(repo, "example/fork"),
              },
            ],
          },
        ],
      },
    ],
    ["PR runs response is incomplete", { ...successfulPr, prRunCount: 101 }],
    ["PR jobs response is incomplete", { ...successfulPr, prJobCount: 2 }],
    [
      "in-progress PR run with a passing gate",
      { ...successfulPr, prRuns: [{ ...prRun, status: "in_progress" }] },
      prPassed,
    ],
    [
      "in-progress PR gate",
      {
        ...successfulPr,
        prRuns: [{ ...prRun, status: "in_progress" }],
        prJobs: [[pendingGate]],
      },
    ],
    [
      "failed latest PR gate with a passing previous attempt",
      { ...successfulPr, prJobs: [[failedGate]] },
    ],
    ["missing PR gate", { ...successfulPr, prJobs: [[]] }],
    ["duplicate PR gates", { ...successfulPr, prJobs: [[gate, gate]] }],
    ["PR lookup fails", { ...successfulPr, prs: null }],
    [
      "non-canonical execution repository",
      { ...successfulPr, repository: "example/fork" },
    ],
    ["non-main push", { ...successfulPr, ref: "refs/heads/dev" }],
    ["non-push event", { ...successfulPr, event: "workflow_dispatch" }],
  ];
  await mapWithConcurrency(
    admissionCases,
    8,
    async ([label, overrides, expected = ""]) => {
      const result = await runAdmission(overrides);
      assert.equal(
        result.status === 0,
        expected !== "",
        `${label}: ${result.stderr}`,
      );
      if (overrides.noPrLookup)
        assert(!result.calls.includes("associated-prs"), label);
      if (overrides.invalidPr)
        assert.match(result.stderr, /Invalid merged main PR metadata/u, label);
      assert.equal(result.writtenSummary, expected, label);
    },
  );

  const serverError = "gh: Server Error (HTTP 502)";
  const transportError =
    'Get "https://api.github.com/example": net/http: TLS handshake timeout';
  const queuePath = ["queue-runs", "queue-jobs"];
  const prPath = ["queue-runs", "associated-prs", "pr-runs", "pr-jobs"];
  const retryBackoffs = [2, 4, 8, 16];
  const queueRetryCalls = (backoffs) => [
    "queue-runs",
    ...backoffs.flatMap((delay) => [`sleep ${delay}`, "queue-runs"]),
  ];
  const transientCases = [
    ["queue-runs", serverError, queueWithPr, queuePath, queuePassed],
    ["queue-jobs", serverError, queueWithPr, queuePath, queuePassed],
    ["associated-prs", serverError, successfulPr, prPath, prPassed],
    ["pr-runs", transportError, successfulPr, prPath, prPassed],
    ["pr-jobs", serverError, successfulPr, prPath, prPassed],
  ];
  await Promise.all(
    transientCases.map(
      async ([endpoint, diagnostic, overrides, path, expected]) => {
        const result = await runAdmission(overrides, {
          FAILURE_ENDPOINT: endpoint,
          FAILURE_STATUS: "1",
          FAILURE_COUNT: "1",
          FAILURE_DIAGNOSTIC: diagnostic,
          FAILURE_BODY: "synthetic failed response body",
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.writtenSummary, expected);
        assert.deepEqual(
          result.calls,
          path.flatMap((call) =>
            call === endpoint ? [call, "sleep 2", call] : [call],
          ),
        );
        assert.doesNotMatch(
          result.stdout + result.stderr,
          /synthetic failed response body|Server Error|api\.github\.com/u,
        );
      },
    ),
  );

  await Promise.all([
    (async () => {
      const result = await runAdmission(queueWithPr, {
        FAILURE_ENDPOINT: "queue-runs",
        FAILURE_STATUS: "1",
        FAILURE_COUNT: "4",
        FAILURE_DIAGNOSTIC: serverError,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.writtenSummary, queuePassed);
      assert.deepEqual(result.calls, [
        ...queueRetryCalls(retryBackoffs),
        "queue-jobs",
      ]);
      assert.match(
        result.stderr,
        /GitHub API attempt 4\/5 failed \(HTTP 502\)/u,
      );
    })(),
    (async () => {
      const result = await runAdmission(queueWithPr, {
        FAILURE_ENDPOINT: "queue-runs",
        FAILURE_STATUS: "124",
        FAILURE_COUNT: "5",
        FAILURE_DIAGNOSTIC: "",
        FAILURE_BODY: "",
        FAKE_BACKOFF_OVERRUN: "69",
      });
      assert.notEqual(result.status, 0);
      assert.equal(result.writtenSummary, "");
      // With 24 seconds left, the 4-second delay and 20-second timeout leave no kill grace.
      assert.deepEqual(result.calls, queueRetryCalls([2]));
      assert.match(
        result.stderr,
        /GitHub API read stopped before the admission deadline/u,
      );
    })(),
    ...[
      ["five consecutive HTTP 502 responses", "1", serverError, retryBackoffs],
      ["exhausted timeouts", "124", "", retryBackoffs],
      [
        "HTTP 403 even with a transport diagnostic",
        "1",
        `gh: Forbidden (HTTP 403)\n${transportError}`,
        [],
      ],
      ["HTTP 404", "1", "gh: Not Found (HTTP 404)", []],
      ["HTTP 302", "1", "gh: Found (HTTP 302)", []],
      ["unknown CLI error", "1", "gh: invalid option", []],
      ["invalid JSON", "0", "", [], "{invalid"],
      ["incomplete JSON evidence", "0", "", [], runList([], 1)],
    ].map(async ([label, status, diagnostic, backoffs, body]) => {
      const result = await runAdmission(queueWithPr, {
        FAILURE_ENDPOINT: "queue-runs",
        FAILURE_STATUS: status,
        FAILURE_COUNT: "5",
        FAILURE_DIAGNOSTIC: diagnostic,
        FAILURE_BODY: body ?? "",
      });
      assert.notEqual(result.status, 0, label);
      assert.equal(result.writtenSummary, "", label);
      assert.deepEqual(result.calls, queueRetryCalls(backoffs), label);
    }),
  ]);
});

test("main alias updates report independently and use the exact successful CI attempt's manifest", async (t) => {
  const workflow = parse(await read(".github/workflows/scheduled.yml"));
  assert.deepEqual(workflow.on.workflow_run, {
    workflows: ["ci"],
    types: ["completed"],
    branches: ["main"],
  });
  const { aliases } = workflow.jobs;
  assert.equal(aliases.needs, undefined);
  assert.match(aliases.if, /github\.event_name == 'workflow_run'/u);
  assert.match(aliases.if, /github\.repository == 'WasalX\/wasalx-platform'/u);
  assert.match(
    aliases.if,
    /github\.event\.workflow_run\.path == '\.github\/workflows\/ci\.yml'/u,
  );
  assert.match(aliases.if, /github\.event\.workflow_run\.event == 'push'/u);
  assert.match(
    aliases.if,
    /github\.event\.workflow_run\.head_branch == 'main'/u,
  );
  assert.match(
    aliases.if,
    /github\.event\.workflow_run\.conclusion == 'success'/u,
  );
  assert.deepEqual(aliases.concurrency, {
    group: "release-main",
    "cancel-in-progress": false,
    queue: "max",
  });
  assert.equal(aliases["continue-on-error"], undefined);
  assert.deepEqual(
    aliases.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
      .with,
    {
      ref: "${{ github.sha }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    },
  );
  const resolve = aliases.steps.find((step) => step.id === "artifact");
  const download = aliases.steps.find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.deepEqual(download.with, {
    "artifact-ids": "${{ steps.artifact.outputs.id }}",
    path: "${{ runner.temp }}/publication",
    "github-token": "${{ github.token }}",
    "run-id": "${{ github.event.workflow_run.id }}",
  });
  const validate = aliases.steps.find((step) => step.id === "publication");
  assert.equal(
    validate.run,
    'python3 scripts/release/advance-main-image-aliases.py --validate-only "$RUNNER_TEMP/publication/images-manifest.json"',
  );
  assert(aliases.steps.indexOf(resolve) < aliases.steps.indexOf(download));
  assert(aliases.steps.indexOf(download) < aliases.steps.indexOf(validate));
  const move = aliases.steps.find(
    (step) => step.name === "Move only fast-forward aliases",
  );
  const result = aliases.steps.find(
    (step) => step.name === "Record alias result identity",
  );
  assert(move);
  assert(result);
  assert.equal(
    move.run,
    'python3 scripts/release/advance-main-image-aliases.py "$RUNNER_TEMP/publication/images-manifest.json"',
  );
  assert.deepEqual(
    aliases.steps
      .slice(aliases.steps.indexOf(validate) + 1)
      .map((step) => step.if),
    Array(5).fill("steps.publication.outputs.ready == 'true'"),
  );
  const install = aliases.steps.findIndex((step) => step.uses === cosignAction);
  assert(
    aliases.steps.indexOf(validate) < install &&
      install < aliases.steps.indexOf(move),
  );
  assert(aliases.steps.indexOf(move) < aliases.steps.indexOf(result));
  assert.equal(aliases.steps.at(-1), result);
  assert.equal(move["continue-on-error"], undefined);
  assert.match(result.run, /record_input_identity image-alias:success/u);

  const { manifest } = parse(
    await read(".github/workflows/branch-image.yml"),
  ).jobs;
  const receiptDownload = manifest.steps.find(
    (step) => step.id === "download-image-published",
  );
  assert.equal(manifest.permissions.actions, "read");
  assert.deepEqual(receiptDownload.env, { GH_TOKEN: "${{ github.token }}" });
  assert.equal(
    receiptDownload.run,
    "python3 scripts/release/images-by-digest.py download-receipts --records records",
  );
  assert.equal(
    manifest.steps[manifest.steps.indexOf(receiptDownload) + 1].run,
    "python3 scripts/release/images-by-digest.py assemble --records records --output images-manifest.json",
  );
  const report = manifest.steps.find((step) => step.id === "complete").run;
  const attest = manifest.steps.find((step) => step.id === "attest-compose");
  const verify = manifest.steps.find(
    (step) => step.name === "Verify the DEV Compose bundle before publication",
  );
  const bind = manifest.steps.find(
    (step) => step.name === "Bind manifest bytes to this publishing attempt",
  );
  const upload = manifest.steps.find(
    (step) => step.with?.name === "images-manifest",
  );
  const proof = manifest.steps.find(
    (step) => step.with?.name === "dev-compose-attestation",
  );
  const attestImages = manifest.steps.find(
    (step) => step.id === "attest-images",
  );
  const verifyImages = manifest.steps.find(
    (step) => step.name === "Verify the image provenance before publication",
  );
  const subjects = manifest.steps[manifest.steps.indexOf(attestImages) - 1].run;
  assert.equal(attestImages.uses, attest.uses);
  assert.deepEqual(attestImages.with, {
    "subject-checksums": "image-subjects.txt",
  });
  assert.equal(
    verifyImages.env.ATTESTATION_BUNDLE,
    "${{ steps.attest-images.outputs.bundle-path }}",
  );
  assert.match(
    verifyImages.run,
    /^verify_image_provenance_bundle images-manifest\.json "\$GITHUB_SHA" "\$ATTESTATION_BUNDLE"$/mu,
  );
  assert(
    manifest.steps.indexOf(attestImages) < manifest.steps.indexOf(verifyImages),
  );
  assert(manifest.steps.indexOf(verifyImages) < manifest.steps.indexOf(upload));
  for (const step of [attestImages, verifyImages]) {
    assert.equal(step.if, undefined);
    assert.equal(step["continue-on-error"], undefined);
  }
  assert.deepEqual(attest.with, { "subject-path": "dev-compose.json" });
  assert.equal(
    verify.env.ATTESTATION_BUNDLE,
    "${{ steps.attest-compose.outputs.bundle-path }}",
  );
  assert.match(
    verify.run,
    /verify_published_subject dev-compose\.json "\$GITHUB_SHA"/u,
  );
  assert(manifest.steps.indexOf(attest) < manifest.steps.indexOf(verify));
  assert.equal(proof.with.path, "dev-compose.sigstore.json");
  assert(manifest.steps.indexOf(verify) < manifest.steps.indexOf(proof));
  assert(manifest.steps.indexOf(proof) < manifest.steps.indexOf(upload));
  assert.equal(upload.with.name, "images-manifest");
  assert.deepEqual(upload.with.path.trim().split("\n"), [
    "images-manifest.json",
    "images-manifest-attempt.json",
    "dev-compose.json",
  ]);
  assert(manifest.steps.indexOf(bind) < manifest.steps.indexOf(upload));
  const directory = await mkdtemp(
    join(tmpdir(), "wasalx-publication-outcome-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const commit = "a".repeat(40);
  const digest = "b".repeat(64);
  await writeFile(
    join(directory, "images-manifest.json"),
    JSON.stringify({
      images: {
        portal: {
          digest: `sha256:${digest}`,
          pullReference: `ghcr.io/wasalx/portal@sha256:${digest}`,
        },
      },
    }),
  );
  const listed = runWorkflowScript(subjects, {}, directory);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(
    await readFile(join(directory, "image-subjects.txt"), "utf8"),
    `${digest}  ghcr.io/wasalx/portal\n`,
  );
  for (const publicationComplete of [true, false]) {
    const summary = join(directory, String(publicationComplete));
    const output = summary + ".output";
    const manifestPath = join(directory, "images-manifest.json");
    const raw = JSON.stringify({ commit, publicationComplete }, null, 2) + "\n";
    await writeFile(manifestPath, raw);
    const compose = JSON.stringify({ model: {} });
    await writeFile(join(directory, "dev-compose.json"), compose);
    const binding = runWorkflowScript(
      bind.run,
      { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2" },
      directory,
    );
    assert.equal(binding.status, 0, binding.stderr);
    assert.equal(await readFile(manifestPath, "utf8"), raw);
    assert.deepEqual(
      JSON.parse(
        await readFile(join(directory, "images-manifest-attempt.json"), "utf8"),
      ),
      {
        runId: "123",
        runAttempt: "2",
        manifestSha256:
          "sha256:" + createHash("sha256").update(raw).digest("hex"),
        composeSha256:
          "sha256:" + createHash("sha256").update(compose).digest("hex"),
      },
    );
    const result = runWorkflowScript(
      report,
      {
        GITHUB_SHA: commit,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
      directory,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      (await readFile(output, "utf8")).trim(),
      `complete=${publicationComplete}`,
    );
    assert.equal(
      (await readFile(summary, "utf8")).trim(),
      `Immutable image publication complete for \`${commit}\`: ${publicationComplete}`,
    );
  }
  const wrongSource = runWorkflowScript(
    report,
    {
      GITHUB_SHA: "b".repeat(40),
      GITHUB_OUTPUT: join(directory, "wrong.output"),
      GITHUB_STEP_SUMMARY: join(directory, "wrong.summary"),
    },
    directory,
  );
  assert.notEqual(wrongSource.status, 0);

  const output = join(directory, "artifact.output");
  const available = { id: 412, name: "images-manifest", expired: false };
  for (const artifacts of [
    [],
    [available],
    [available, { ...available, id: 413 }],
    [{ ...available, expired: true }],
  ]) {
    await writeFile(output, "");
    const result = runWorkflowScript(
      `gh() {
      [[ "$*" == 'api repos/WasalX/wasalx-platform/actions/runs/123/artifacts?name=images-manifest' ]] || return 1
      printf '%s' "$ARTIFACTS"
    }\n${resolve.run}`,
      {
        SOURCE_RUN: "123",
        GITHUB_REPOSITORY: "WasalX/wasalx-platform",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(directory, "artifact.summary"),
        ARTIFACTS: JSON.stringify({ total_count: artifacts.length, artifacts }),
      },
      directory,
    );
    const accepted = artifacts.length === 1 && !artifacts[0].expired;
    assert.equal(result.status, accepted ? 0 : 1, result.stderr);
    assert.equal(await readFile(output, "utf8"), accepted ? "id=412\n" : "");
  }
});

function assertRequiredZammadStep(step) {
  assert(step, "The Zammad check must exist");
  assert(
    !Object.hasOwn(step, "if"),
    "The Zammad check must use the default step condition",
  );
  assert(
    !Object.hasOwn(step, "continue-on-error"),
    "The Zammad check must propagate failures",
  );
}

test("Zammad sidebar harness guard rejects skip and error-suppression directives", () => {
  assert.throws(
    () => assertRequiredZammadStep({ if: "${{ false }}" }),
    /default step condition/u,
  );
  assert.throws(
    () => assertRequiredZammadStep({ "continue-on-error": true }),
    /propagate failures/u,
  );
});

test("Zammad compatibility gates daily CI without duplicating nightly-install", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const scheduled = parse(await read(".github/workflows/scheduled.yml"));
  const shards = jobs["zammad-compatibility"];
  const source = jobs["zammad-source-checks"];
  const upgrade = jobs["zammad-database-upgrade"];
  assert.equal(shards.needs, "changes");
  assert.equal(shards.if, fullSuiteCondition);
  assert.equal(source.needs, "changes");
  assert.equal(source.if, fullSuiteCondition);
  assert.deepEqual(upgrade.needs, ["changes", "zammad-source-checks"]);
  assert(jobs["ci-gate"].needs.includes("zammad-compatibility"));
  assert(jobs["ci-gate"].needs.includes("zammad-source-checks"));
  assert(jobs["ci-gate"].needs.includes("zammad-database-upgrade"));
  assert(scheduled.on.schedule.length > 0);
  assert.equal(scheduled.jobs["zammad-compatibility"], undefined);
  assert.deepEqual(shards.strategy, {
    "fail-fast": false,
    "max-parallel": 3,
    matrix: {
      part: ["browser-1", "browser-2", "native"],
    },
  });
  const zammadCompatSource = await read(zammadBrowserSpec);
  assert(
    zammadCompatSource.includes(
      '["all", "browser", "browser-1", "browser-2", "native", "upgrade"]',
    ),
  );
  assert(zammadCompatSource.includes('compatibilityPart === "browser-1"'));
  assert(zammadCompatSource.includes('compatibilityPart === "browser-2"'));
  assert.deepEqual(upgrade.strategy, { matrix: { part: ["upgrade"] } });
  assert.equal(
    upgrade.if,
    "${{ !cancelled() && " +
      fullSuiteEvents +
      " && needs.zammad-source-checks.result == 'success' }}",
  );
  assert.equal(upgrade["runs-on"], shards["runs-on"]);
  assert.equal(upgrade["continue-on-error"], undefined);
  assert.deepEqual(upgrade.steps, shards.steps);
  const part = shards.steps.find((step) =>
    runsFile(step.run ?? "", zammadBrowserSpec),
  );
  const outbound = source.steps.find((step) =>
    runsFile(step.run ?? "", "tests/outbound-media.test.mjs"),
  );
  assertRequiredZammadStep(part);
  assertRequiredZammadStep(outbound);
  assert.equal(part.env.WASALX_ZAMMAD_COMPATIBILITY_PART, "${{ matrix.part }}");

  for (const [lane, check] of [
    [shards, part],
    [source, outbound],
  ]) {
    assert.equal(lane["runs-on"], "ubuntu-24.04");
    assert.equal(lane.needs, "changes");
    assert.equal(lane.if, fullSuiteCondition);
    assert.equal(lane["continue-on-error"], undefined);
    const steps = lane.steps;
    const pnpm = steps.find(
      (step) => step.id === "pnpm" && step.uses === "./.github/actions/ci-pnpm",
    );
    const build = steps.find(
      (step) =>
        step.uses === "./.github/actions/ci-pnpm" &&
        step.with?.task === "build",
    );
    assertRequiredZammadStep(pnpm);
    assertRequiredZammadStep(build);
    assert(
      steps.indexOf(pnpm) < steps.indexOf(build) &&
        steps.indexOf(build) < steps.indexOf(check),
      "Zammad tests import built workspace packages",
    );
    assert.equal(
      build.with["dependency-key"],
      "${{ steps.pnpm.outputs.dependency-key }}",
    );
  }
  const steps = source.steps;
  const fetch = steps.findIndex((step) =>
    /^pnpm run zammad:fetch$/mu.test(step.run ?? ""),
  );
  const install = steps.findIndex(
    (step) =>
      step["working-directory"] ===
        ".zammad-addon/tests/zammad-sidebar-component" &&
      step.run ===
        'bash "$GITHUB_WORKSPACE/.github/actions/ci-pnpm/bootstrap.sh" >/dev/null\n' +
          "COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile\n",
  );
  const harness = steps.findIndex((step) =>
    runsFile(step.run ?? "", "tests/zammad-sidebar-component-harness.test.mjs"),
  );
  assert(fetch >= 0 && fetch < install && install < harness);
  assertRequiredZammadStep(steps[install]);
  assertRequiredZammadStep(steps[harness]);
  const manifest = JSON.parse(
    await read("infra/docker/full/zammad/typecheck-upstream.json"),
  );
  const dockerfile = (await read("infra/docker/Dockerfile.zammad")).replaceAll(
    "\r\n",
    "\n",
  );
  assert.match(manifest.revision, /^[a-f0-9]{40}$/u);
  assert(
    dockerfile.includes(
      "FROM archive-tools AS typecheck-source\n" +
        "RUN sh /usr/local/bin/fetch-source-archive zammad/zammad " +
        manifest.revision,
    ),
  );
  assert.match(
    dockerfile,
    /[a-f0-9]{64} \/source\/app\/frontend app\/frontend/u,
  );
  assert.match(dockerfile, /^FROM \$\{ZAMMAD_BASE_IMAGE\} AS zammad-base$/mu);
  assert.match(
    dockerfile,
    /^COPY --from=zammad-base \/opt\/zammad\/package\.json \/tmp\/zammad-package\.json$/mu,
  );
  assert.match(
    dockerfile,
    /^COPY --chown=1000:1000 --from=node-toolchain \/usr\/local\/share\/corepack \/usr\/local\/share\/corepack$/mu,
  );
  assert.match(
    dockerfile,
    /^ENV COREPACK_HOME=\/usr\/local\/share\/corepack COREPACK_ENABLE_NETWORK=0$/mu,
  );
  const bootstrap = dockerfile.match(/^RUN <<'PNPM'\n([\s\S]*?)\nPNPM$/mu)?.[1];
  assert(bootstrap?.includes("/tmp/zammad-package.json"));
  const script =
    `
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
  const pinManifest = join(directory, "package.json").replaceAll("\\", "/");
  const version = "11.21.0";
  for (const packageManager of [
    undefined,
    "yarn@1.0.0",
    "pnpm@latest",
    "pnpm@11.21.0+sha512.00",
  ]) {
    await writeFile(pinManifest, JSON.stringify({ packageManager }));
    const rejected = runWorkflowScript(script, {
      PIN_MANIFEST: pinManifest,
      PNPM_VERSION: version,
    });
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(
      rejected.stdout,
      "",
      "Reject the upstream pin before invoking Corepack",
    );
    assert.match(
      rejected.stderr,
      /Zammad packageManager must pin a pnpm release/u,
    );
  }
  const packageManager = `pnpm@${version}+sha512.${"a".repeat(128)}`;
  await writeFile(pinManifest, JSON.stringify({ packageManager }));
  for (const [reported, status] of [
    ["11.21.1", 1],
    [version, 0],
  ]) {
    const result = runWorkflowScript(script, {
      PIN_MANIFEST: pinManifest,
      PNPM_VERSION: reported,
    });
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/u), [
      "enable",
      `install --global ${packageManager}`,
    ]);
  }
  assert.match(dockerfile, /^FROM zammad-base AS package-source$/mu);
  const typecheck = dockerfile
    .split(/^RUN /mu)
    .find((run) => run.includes("pnpm lint:ts"));
  assert(
    dockerfile.includes(
      "COPY --chown=1000:1000 --from=typecheck-source /source/ /tmp/typecheck-upstream/",
    ),
  );
  assert.match(
    typecheck,
    /prepare-zammad-typecheck\.mjs restore \/opt\/zammad \/tmp\/typecheck-upstream\.json \/tmp\/typecheck-upstream [\s\S]+rm -rf \/tmp\/typecheck-upstream[\s\S]+pnpm lint:ts[\s\S]+prepare-zammad-typecheck\.mjs remove/u,
  );
});

test("Zammad browser compatibility prepares Chromium without Ubuntu package downloads", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const steps = jobs["zammad-compatibility"].steps;
  for (const step of steps) {
    assert.doesNotMatch(
      step.run ?? "",
      /\b(?:apt-get|install-deps)\b/u,
      "Zammad Chromium setup must not fetch Ubuntu packages during compatibility runs",
    );
    assert.notEqual(
      step.uses,
      "./.github/actions/ci-chromium",
      "The pinned runtime supplies Chromium itself",
    );
  }

  const prepare = steps.find(
    (step) => step.name === "Prepare pinned Zammad Chromium runtime",
  );
  assert(
    prepare,
    "The browser lane must prepare the pinned Playwright runtime",
  );
  assert.equal(
    prepare.if,
    "matrix.part == 'browser-1' || matrix.part == 'browser-2'",
  );
  assert.equal(prepare["timeout-minutes"], 7);
  assert.equal(prepare["continue-on-error"], undefined);
  const scenario = steps.find((step) =>
    runsFile(step.run ?? "", zammadBrowserSpec),
  );
  assert.equal(
    scenario.run,
    `exec node --experimental-test-isolation=none --test ${zammadBrowserSpec}`,
  );
  assert(steps.indexOf(prepare) < steps.indexOf(scenario));
  assert.equal(
    scenario.env.WASALX_ZAMMAD_PINNED_BROWSER,
    "${{ (matrix.part == 'browser-1' || matrix.part == 'browser-2') && '1' || '' }}",
  );

  const directory = await mkdtemp(join(tmpdir(), "zammad-chromium-prepare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const githubEnv = join(directory, "github-env");
  const { mirror, source } = playwrightFixtureImage();
  const registry = parse(await read("compose.full.yaml"), {
    logLevel: "silent",
  });
  assert.equal(
    source,
    registry["x-ci-fixture-mirrors"]["playwright-runtime"].source,
  );
  await writeFile(
    join(directory, "docker"),
    '#!/usr/bin/env bash\n[[ "$#" == 2 && "$1" == pull && "$2" == "$EXPECTED_MIRROR" ]]\n',
    { mode: 0o700 },
  );
  for (const tool of ["apt", "apt-get", "pnpm", "sudo"]) {
    await writeFile(
      join(directory, tool),
      '#!/usr/bin/env bash\necho "Live package installation is forbidden" >&2\nexit 97\n',
      { mode: 0o700 },
    );
  }
  const env = {
    PATH: directory + delimiter + process.env.PATH,
    GITHUB_ENV: githubEnv,
    EXPECTED_MIRROR: mirror,
  };
  const old = runWorkflowScript(
    "bash -c 'pnpm exec playwright install-deps chromium'",
    env,
    repository,
  );
  assert.equal(old.status, 97);
  assert.match(old.stderr, /Live package installation is forbidden/u);
  const result = runWorkflowScript(prepare.run, env, repository);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(githubEnv, "utf8"),
    `WASALX_CI_PLAYWRIGHT_IMAGE=${mirror}\n`,
  );
});

test("CI accepts new service migrations and refuses changes to base migrations", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const step = jobs.changes.steps.find(
    (row) => row.name === "Require additive service migrations",
  );
  assert.equal(step.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  assert.equal(step.if, ciDiffEvents);
  const directory = await mkdtemp(join(tmpdir(), "migration-diff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true,
    });
  const commit = (message) => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      message,
    );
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
  const run = (BASE) => runWorkflowScript(step.run, { BASE }, directory);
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

test("CI checks service migration numbers against current main and the combined tree", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const step = jobs.changes.steps.find(
    (row) => row.name === "Require contiguous service migration numbers",
  );
  assert.equal(step.env.EVENT, "${{ github.event_name }}");
  assert.equal(step.env.BASE, "${{ steps.selector-base.outputs.sha }}");
  assert.equal(step.if, ciDiffEvents);
  const directory = await mkdtemp(join(tmpdir(), "migration-numbers-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true,
    });
  const commit = (message) => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      message,
    );
  };
  const migration = (name) => `services/example/migrations/${name}.sql`;
  const add = async (path) => {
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
  const run = (EVENT) =>
    runWorkflowScript(step.run, { EVENT, BASE: base }, directory);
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
    assert(
      collision.stderr.includes(
        `${path} and ${landed[index]} both use migration number`,
      ),
    );
  }

  git("mv", proposed[0], migration("0005_proposed"));
  git("mv", proposed[1], migration("0006_followup"));
  commit("leave a gap");
  const gap = run("pull_request");
  assert.equal(gap.status, 1);
  assert.match(
    gap.stderr,
    /0005_proposed\.sql has migration number 0005\. Expected 0004\./u,
  );
  git("mv", migration("0005_proposed"), migration("0004_proposed"));
  git("mv", migration("0006_followup"), migration("0005_followup"));
  commit("close the gap");
  const distinct = run("pull_request");
  assert.equal(distinct.status, 0, distinct.stderr);

  const removedMergeGroup = run("merge_group");
  assert.equal(removedMergeGroup.status, 1);
  assert.match(removedMergeGroup.stderr, /Expected a pull request base\./u);
});
