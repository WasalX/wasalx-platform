import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { browserReportPath } from "../scripts/release/browser-shards.mjs";
import {
  adminCaptureTitle,
  journeyCapturePaths,
  journeyCaptureProducers,
} from "./e2e/journey-captures.mjs";
import {
  operatorAssertionMessage,
  operatorCaseProgress,
} from "./support/operator-case-progress.mjs";
import { cleanupKeycloakIdentity } from "./support/hosted-keycloak-cleanup.mjs";
import { pollFor } from "./support/poll-for.mjs";
import {
  applicationCapturePart,
  cacheKeySources,
  effectiveConditions,
  expandedSteps,
  fullSuiteCondition,
  read,
  readLocalActions,
  repository,
  runsFile,
  runWorkflowScript,
} from "./hosted-ci-support.mjs";

test("workflow lint requires verified tools, both embedded diagnostics, and clean workflows", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const job = jobs["workflow-lint"];
  const seed = parse(await read(".github/workflows/cache-seed.yml")).jobs[
    "seed-caches"
  ];
  const cache = job.steps.find((step) => step.id === "workflow-tool-cache");
  const prepare = job.steps.find(
    (step) => step.name === "Prepare pinned workflow lint tools",
  );
  const step = job.steps.find(
    (step) => step.name === "Lint workflows with actionlint",
  );
  assert.equal(
    job.if,
    "github.event_name != 'push' && !(github.event_name == 'workflow_dispatch' && inputs.maintenance_only)",
  );
  assert.equal(job["continue-on-error"], undefined);
  assert.equal(step.if, undefined);
  assert.equal(step["continue-on-error"], undefined);
  assert.deepEqual(cache.with, {
    path: "${{ runner.temp }}/workflow-tools",
    key: "workflow-tools-${{ runner.os }}-${{ runner.arch }}-${{ env.ACTIONLINT_SHA256 }}-${{ env.SHELLCHECK_SHA256 }}-${{ env.PYFLAKES_SHA256 }}",
  });
  assert.deepEqual(seed.env, job.env);
  const seedCache = seed.steps.findIndex(
    (step) => step.with?.path === cache.with.path,
  );
  assert(seedCache >= 0);
  assert.match(cache.uses, /^actions\/cache\/restore@[a-f0-9]{40}$/u);
  assert.deepEqual(seed.steps.slice(seedCache, seedCache + 2), [
    cache,
    prepare,
  ]);
  const save = seed.steps[seedCache + 2];
  assert.match(save.uses, /^actions\/cache\/save@[a-f0-9]{40}$/u);
  assert.equal(
    save.if,
    "steps.workflow-tool-cache.outputs.cache-hit != 'true'",
  );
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
  await writeFile(
    join(directory, "tool"),
    [
      "#!/usr/bin/env bash",
      "set -eu",
      'case "${0##*/}" in',
      '  shellcheck) printf "version: %s\\n" "$SHELLCHECK_VERSION" ;;',
      '  pyflakes) printf "%s Python 3.12.3 on Linux\\n" "$PYFLAKES_VERSION" ;;',
      '  python) [[ "$*" == "-m pip --isolated install --disable-pip-version-check --no-index --no-deps "*.whl && -f "$8" ]] ;;',
      "  actionlint)",
      '    if [[ "$1" == -version ]]; then echo "actionlint $ACTIONLINT_VERSION"; exit 0; fi',
      '    [[ "$1" == -shellcheck=*/shellcheck && -x "${1#-shellcheck=}" ]] || exit 99',
      '    [[ "$2" == -pyflakes=*/pyflakes && -x "${2#-pyflakes=}" ]] || exit 99',
      '    if [[ $# == 2 ]]; then exit "$REAL_STATUS"; fi',
      '    [[ $# == 3 && -f "$3" ]] || exit 99',
      '    if [[ "$MISSING" != shellcheck ]]; then echo "SC2086: quoting [shellcheck]"; fi',
      '    if [[ "$MISSING" != pyflakes ]]; then echo "undefined name \'missing_name\' [pyflakes]"; fi',
      '    exit "$FIXTURE_STATUS" ;;',
      "  *) exit 99 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const toolDirectory = join(directory, "workflow-tools");
  const release = "verified lint tool fixture";
  const pinnedTools = job.env;
  const toolFiles = [
    "actionlint.tar.gz",
    "shellcheck.tar.gz",
    pinnedTools.PYFLAKES_URL.split("/").at(-1),
  ];
  const helper = fileURLToPath(
    new URL("../scripts/release/fetch-verified-asset.sh", import.meta.url),
  );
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
    [
      "valid cached tools",
      { DISABLE_NETWORK: "1" },
      0,
      toolFiles.map(() => release),
    ],
    ...toolFiles.map((file, index) => [
      "corrupt cached " + file,
      { DISABLE_NETWORK: "1" },
      2,
      toolFiles.map((_, candidate) =>
        candidate === index ? "corrupt" : release,
      ),
    ]),
    [
      "recover corrupt hit",
      { CLEAN_CORRUPT_RESTORE: prepare.env.CLEAN_CORRUPT_RESTORE },
      0,
      ["corrupt", release, release],
    ],
    [
      "reject corrupt fallback",
      {
        CLEAN_CORRUPT_RESTORE: prepare.env.CLEAN_CORRUPT_RESTORE,
        RELEASE_CONTENTS: "corrupt",
      },
      2,
      ["corrupt", release, release],
    ],
    ["wrong downloaded checksum", { RELEASE_CONTENTS: "corrupt" }, 2],
    ["one expired asset redirect", { ASSET_618: "once" }, 0],
    ["repeated expired asset redirect", { ASSET_618: "always" }, 1],
    ...["ACTIONLINT_URL", "SHELLCHECK_URL", "PYFLAKES_URL"].map((key) => [
      key,
      { FAIL_DOWNLOAD: pinnedTools[key] },
      1,
    ]),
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
      await Promise.all(
        toolFiles.map((file, index) =>
          writeFile(join(toolDirectory, file), cachedFiles[index]),
        ),
      );
    }
    const result = runWorkflowScript(
      mocks + prepare.run + "\n" + step.run,
      {
        ...pinnedTools,
        RUNNER_TEMP: directory.replaceAll("\\", "/"),
        TMPDIR: directory,
        FETCH_HELPER: helper.replaceAll("\\", "/"),
        BIN_MIRROR_BASE: "",
        ACTIONLINT_SHA256: sha256,
        SHELLCHECK_SHA256: sha256,
        PYFLAKES_SHA256: sha256,
        RELEASE_CONTENTS: release,
        DOWNLOAD_BUDGET: "30s",
        FAIL_DOWNLOAD: "",
        DISABLE_NETWORK: "0",
        ASSET_618: "none",
        CHECKSUM_URL: "",
        ACTIONLINT_VERSION: "1.17.1",
        SHELLCHECK_VERSION: "0.11.0",
        PYFLAKES_VERSION: "3.4.0",
        MISSING: "",
        FIXTURE_STATUS: "1",
        REAL_STATUS: "0",
        ...overrides,
      },
      directory,
    );
    assert.ifError(result.error);
    assert.equal(
      result.status,
      expected,
      name + "\n" + result.stdout + result.stderr,
    );
    assert.equal(
      result.stdout.includes("Workflow lint passed with zero findings."),
      expected === 0,
      name,
    );
    if (overrides.CLEAN_CORRUPT_RESTORE) {
      const line = result.stdout
        .split("\n")
        .find((row) => row.startsWith("::warning::"));
      assert.equal(
        JSON.parse(line.slice("::warning::".length)).id,
        "ci.cache_mismatch",
      );
      if (!expected)
        assert.equal(
          await readFile(join(toolDirectory, toolFiles[0]), "utf8"),
          release,
        );
    }
    if (overrides.ASSET_618) {
      assert.equal(
        (await readFile(join(directory, "asset-attempts"), "utf8"))
          .trim()
          .split("\n").length,
        2,
        name,
      );
    }
  }

  const validator = await read("scripts/validate-infra.sh");
  const prepareArchive = validator.match(
    /^prepare_pinned_archive\(\) \{\r?\n[^]*?^\}/mu,
  )?.[0];
  assert.ok(prepareArchive, "missing infrastructure archive preparer");
  for (const [expiry, expected] of [
    ["once", 0],
    ["always", 1],
  ]) {
    const cache = join(directory, "infra-cache-" + expiry);
    const tools = join(directory, "infra-tools-" + expiry);
    await mkdir(cache);
    await mkdir(tools);
    await rm(join(directory, "asset-attempts"), { force: true });
    const result = runWorkflowScript(
      mocks +
        `
source "$FETCH_HELPER"
${prepareArchive}
prepare_pinned_archive "$ARCHIVE_URL" "$CHECKSUM_URL" tool.tar.gz "$ACTIONLINT_SHA256"
`,
      {
        ACTIONLINT_SHA256: sha256,
        RELEASE_CONTENTS: release,
        ASSET_618: expiry,
        DISABLE_NETWORK: "0",
        FAIL_DOWNLOAD: "",
        BIN_MIRROR_BASE: "",
        ARCHIVE_URL: "https://example.test/tool.tar.gz",
        CHECKSUM_URL: "https://example.test/tool.tar.gz.sha256",
        RUNNER_TEMP: directory.replaceAll("\\", "/"),
        FETCH_HELPER: helper.replaceAll("\\", "/"),
        workspace_root: repository.replaceAll("\\", "/").replace(/\/$/u, ""),
        CACHE_DIR: cache.replaceAll("\\", "/"),
        TOOLS_DIR: tools.replaceAll("\\", "/"),
      },
      directory,
    );
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.equal(
      await readFile(join(directory, "asset-attempts"), "utf8"),
      "attempt\nattempt\n",
    );
    if (expected === 0) {
      assert.equal(
        await readFile(join(cache, "tool.tar.gz.sha256"), "utf8"),
        sha256 + "  tool.tar.gz\n",
      );
      assert.equal(await readFile(join(tools, "tool.tar.gz"), "utf8"), release);
    } else {
      assert.match(result.stderr, /could not download upstream checksum/u);
      assert.deepEqual(await readdir(cache), []);
      assert.deepEqual(await readdir(tools), []);
    }
  }
});

test("privacy CI enforces the PR opener rule with redacted output", async (t) => {
  const metadata = parse(await read(".github/workflows/privacy.yml"));
  assert(Object.hasOwn(metadata.on, "workflow_call"));
  assert.deepEqual(metadata.on.pull_request.types, ["edited"]);
  const { steps } = metadata.jobs["privacy-scan"];
  const check = steps.find(
    (step) => step.name === "Require an allowed pull request opener",
  );
  assert(check);
  assert(!steps.some((step) => step.name === "Mask the pull request opener"));
  assert(!steps.some((step) => Object.hasOwn(step.env ?? {}, "PR_OPENER")));
  assert.equal(check.if, "github.event_name == 'pull_request'");
  const defaultList = "tree-publisher[bot],dependabot[bot]";
  assert.equal(
    check.env.PR_OPENER_ALLOWLIST,
    "${{ vars.PR_OPENER_ALLOWLIST || '" + defaultList + "' }}",
  );
  const directory = await mkdtemp(join(tmpdir(), "pr-opener-event-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const eventPath = join(directory, "event.json");
  for (const [login, allowlist, status] of [
    ["tree-publisher[bot]", defaultList, 0],
    ["dependabot[bot]", defaultList, 0],
    [
      "fixture-app[bot]",
      "another-app[bot], fixture-app[bot]\nexample-app[bot]",
      0,
    ],
    ["tree-publisherb", defaultList, 1],
    ["tree-publisher[bot]", "fixture-app[bot]", 1],
    ["", defaultList, 1],
    [undefined, defaultList, 1],
  ]) {
    await writeFile(
      eventPath,
      JSON.stringify({ pull_request: { user: { login } } }),
    );
    const result = runWorkflowScript(check.run, {
      GITHUB_EVENT_PATH: eventPath,
      PR_OPENER_ALLOWLIST: allowlist,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status);
    assert.equal(
      result.stdout.trim(),
      status ? "::error::PR opener allowlist rule failed." : "",
    );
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
  assert.match(
    jobs["dependency-review"].if,
    /github\.event_name == 'pull_request'/u,
  );
  assert.equal(operator.strategy["max-parallel"], 2);
  assert.deepEqual(
    operator.strategy.matrix.locale,
    application.strategy.matrix.locale,
  );
  const operatorRun = operator.steps.find((step) =>
    runsFile(step.run ?? "", "tests/hosted-platform-operator.mjs"),
  );
  const operatorCapture = operator.steps.find(
    (step) => step.id === "journey-captures",
  );
  assert(operatorRun && operatorCapture);
  assert(
    operator.steps.indexOf(operatorRun) <
      operator.steps.indexOf(operatorCapture),
  );
  assert.equal(operatorCapture.if, undefined);
  assert.equal(operatorRun.id, "operator-cases");
  assert.equal(
    operatorRun.env.WASALX_E2E_OPERATOR_FAILURE_DIR,
    "${{ runner.temp }}/platform-operator-failure",
  );
  assert.equal(application.needs, "portal-browser-build");
  assert.equal(
    application.strategy["max-parallel"],
    "${{ github.event_name == 'schedule' && 8 || 12 }}",
  );
  const { locale, suite } = application.strategy.matrix;
  assert.deepEqual(locale, ["en", "ar"]);
  const [{ shard_weights: ownerWeights, timeout_minutes: ownerTimeout }] =
    suite;
  assert.match(ownerWeights, /^[1-9][0-9]*:[1-9][0-9]*:[1-9][0-9]*$/u);
  const nonOwnerSettings = {
    shard_weights: "",
    timeout_minutes: suite[3].timeout_minutes,
  };
  assert.deepEqual(suite, [
    ...[1, 2, 3].map((shard) => ({
      roles: "tenant_owner",
      shard,
      shard_weights: ownerWeights,
      timeout_minutes: ownerTimeout,
    })),
    ...[1, 2, 3].map((shard) => ({
      roles: "tenant_admin,supervisor",
      shard,
      ...nonOwnerSettings,
    })),
    { roles: "agent,auditor", shard: "", ...nonOwnerSettings },
  ]);
  assert.equal(application["runs-on"], "ubuntu-24.04");
  assert.equal(application.concurrency, undefined);
  assert(
    build.steps.some(
      (step) => step.run === "bash .github/build-portal-twice.sh",
    ),
  );
  const run = application.steps.find((step) =>
    runsFile(step.run ?? "", "scripts/run-application-e2e.mjs"),
  );
  assert.deepEqual(run.env, {
    PW_TEST_REPORTER: "${{ github.workspace }}/.github/ci-evidence/native.mjs",
    WASALX_E2E_SKIP_BUILD: "1",
    WASALX_E2E_LOCALES: "${{ matrix.locale }}",
    WASALX_E2E_ROLES: "${{ matrix.suite.roles }}",
    PWTEST_SHARD_WEIGHTS: "${{ matrix.suite.shard_weights }}",
    CI_BROWSER_SHARD: "${{ matrix.suite.shard }}",
  });
  assert.match(run.run, /export WASALX_E2E_SHARD="\$CI_BROWSER_SHARD\/3"/u);
  const download = application.steps.find(
    (step) => step.id === "download-portal-browser",
  );
  const extract = application.steps.find(
    (step) => step.run === "tar -xzf portal-browser.tar.gz",
  );
  assert(
    download && extract,
    "Application shards require the built portal and Chromium",
  );
  assert(
    application.steps.indexOf(download) < application.steps.indexOf(extract),
  );
  assert(application.steps.indexOf(extract) < application.steps.indexOf(run));
  assert.equal(extract.if, undefined);
  assert.equal(extract["continue-on-error"], undefined);
  const upload = build.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  const chromium = jobs.storybook.steps.find(
    (step) => step.uses === "./.github/actions/ci-chromium",
  );
  assert.equal(upload.with.path, "portal-browser.tar.gz");
  assert(
    build.steps.some(
      (step) =>
        step.run ===
        "tar -czf portal-browser.tar.gz dist packages/observability/dist",
    ),
  );
  assert(!build.steps.some((step) => step.uses === chromium.uses));
  for (const job of [portal, application, operator]) {
    assert.deepEqual(job.env, jobs.storybook.env);
    assert.equal(
      job.steps.find((step) =>
        step.uses?.startsWith("actions/download-artifact@"),
      ).with.name,
      upload.with.name,
    );
    const restore = job.steps.findIndex((step) => step.run === extract.run);
    assert(restore >= 0, "Every portal consumer restores the build");
    assert.deepEqual(job.steps[restore + 1], chromium);
  }
});

test("Hosted operator diagnostics retain only allowed step labels and bounded observations", () => {
  const testCase = {
    annotations: [
      { type: "wasalx-operator:authorityStatus", description: "200" },
      { type: "wasalx-operator:authorityStatus", description: "403" },
      { type: "wasalx-operator:lostResponseStatus", description: "502" },
      { type: "wasalx-operator:lostResponseStatus", description: "503" },
      { type: "wasalx-operator:matchedLostResponseConsole", description: "0" },
      { type: "wasalx-operator:checkedCostEffects", description: "64" },
      { type: "wasalx-operator:checkedCostEffects", description: "101" },
      { type: "wasalx-operator:pendingExpectedConsole", description: "1" },
      { type: "wasalx-operator:unexpectedConsole", description: "0" },
      {
        type: "wasalx-operator:unexpectedConsole",
        description: "Raw console message",
      },
      { type: "wasalx-operator:transitionReads", description: "12345" },
      { type: "wasalx-operator:unregistered-count", description: "4" },
    ],
  };
  const completed = { title: "Verify lost transition response", duration: 7 };
  const inFlight = { title: "Check transition console", duration: -1 };
  assert.deepEqual(
    operatorCaseProgress(testCase, {
      steps: [
        completed,
        { title: "Unknown nested step", duration: 2 },
        inFlight,
      ],
    }),
    {
      lastCompletedStep: completed.title,
      terminalStep: inFlight.title,
      observations: {
        authorityStatus: 403,
        lostResponseStatus: 502,
        matchedLostResponseConsole: 0,
        checkedCostEffects: 64,
        pendingExpectedConsole: 1,
        unexpectedConsole: 0,
      },
    },
  );
  const cost = { title: "Select first-page cost effects", duration: -1 };
  assert.equal(
    operatorCaseProgress({}, { steps: [cost] }).terminalStep,
    cost.title,
  );
  assert.equal(
    operatorCaseProgress(
      {},
      {
        steps: [
          completed,
          {
            title: inFlight.title,
            duration: 2,
            error: { message: "Raw details" },
          },
        ],
      },
    ).terminalStep,
    inFlight.title,
  );
});

function requireNativeUpload(step) {
  assert.match(step.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/u);
  assert.equal(step.if, "steps.native.outcome == 'success'");
  assert.equal(step["continue-on-error"], undefined);
  assert.deepEqual(step.with, {
    name: "${{ steps.native.outputs.name }}",
    path: "${{ runner.temp }}/evidence.json",
    "if-no-files-found": "error",
  });
}

// Full-file wall times travel in their own archive, which the base verifier ignores.
function requireWalltimeUpload(step) {
  assert.match(step.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/u);
  assert.equal(step.if, "steps.native.outcome == 'success'");
  assert.equal(step["continue-on-error"], undefined);
  assert.deepEqual(step.with, {
    name: "${{ steps.native.outputs.walltime }}",
    path: "${{ runner.temp }}/walltime.json",
    "if-no-files-found": "error",
  });
}

test("Hosted Keycloak identity job builds the project image and requires the isolated cases", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const job = jobs["keycloak-identity"];
  assert.equal(job.needs, "changes");
  assert.equal(job.if, fullSuiteCondition);
  const run = job.steps.find((step) =>
    runsFile(step.run ?? "", "tests/hosted-keycloak-identity.mjs"),
  );
  assert.match(
    run.run,
    /^docker buildx build --load --file Dockerfile\.foundation-keycloak /u,
  );
  assert(
    run.run.includes(
      "--cache-from type=registry,ref=ghcr.io/wasalx/buildcache:foundation-keycloak",
    ),
  );
  const uploads = job.steps.filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(uploads.length, 3);
  const verify = job.steps.find((step) => step.id === "journey-captures");
  assert(job.steps.indexOf(run) < job.steps.indexOf(verify));
  assert(job.steps.indexOf(verify) < job.steps.indexOf(uploads[0]));
  assert.equal(uploads[0].if, "success()");
  assert.deepEqual(uploads[0].with, {
    name: "application-journey-captures-keycloak-identity.zip",
    path: "${{ steps.journey-captures.outputs.archive }}",
    archive: false,
    "if-no-files-found": "error",
    "retention-days": 7,
  });
  requireNativeUpload(uploads[1]);
  requireWalltimeUpload(uploads[2]);
  const gate = jobs["ci-gate"];
  assert(gate.needs.includes("keycloak-identity"));
});

test("Foundation Keycloak compiles the mail fence offline with a digest-pinned JDK", async () => {
  const recipe = await read("Dockerfile.foundation-keycloak");
  const builder = recipe
    .split(/^FROM /mu)
    .find((stage) => stage.split("\n")[0].endsWith(" AS mail-fence"));
  const imageMatch = builder?.match(
    /^(\S+):21\.[^\s@]+-jdk-alpine@sha256:[a-f0-9]{64} AS mail-fence$/mu,
  );
  assert(
    imageMatch,
    "mail-fence builder must pin a Java 21 LTS alpine JDK by digest",
  );
  assert.deepEqual(
    builder
      .match(/^RUN.*$/gmu)
      ?.map((command) => command.split(" ").slice(0, 2)),
    [["RUN", "--network=none"]],
  );
  const dependabot = parse(await read(".github/dependabot.yml"));
  const docker = dependabot.updates.find(
    (update) => update["package-ecosystem"] === "docker",
  );
  const dependabotName = imageMatch[1].replace(/^[^/]+\.[^/]+\//u, "");
  for (const name of new Set([
    dependabotName,
    dependabotName.replace(/^library\//u, ""),
  ])) {
    assert.deepEqual(
      docker?.ignore?.find((rule) => rule["dependency-name"] === name),
      {
        "dependency-name": name,
        "update-types": ["version-update:semver-major"],
      },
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
      assert.deepEqual(args, [
        "ps",
        "-aq",
        "--filter",
        "name=^/" + container + "$",
      ]);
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
    docker,
    image,
    container,
    callback: { listening: false },
    scratch: "owned-fixtures",
    removeScratch: async () => {
      throw new Error("Fixture removal failed");
    },
  });
  assert.deepEqual(failures, ["container", "fixtures"]);
  assert.equal(tagged, false);
  assert.equal(imageChecks, 2);
  assert.deepEqual(
    await cleanupKeycloakIdentity({
      docker: async () => "",
      image,
      container,
      callback: { listening: false },
    }),
    [],
  );
});

test("Browser capture jobs make only bounded artifact delivery advisory", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const zammad = parse(
    await read(".github/workflows/zammad-compatibility.yml"),
  );
  const nightly = parse(await read(".github/workflows/nightly-install.yml"));
  for (const parent of [jobs, nightly.jobs]) {
    assert.equal(parent["zammad-compatibility"].permissions.actions, "read");
  }

  const cases = [
    [
      jobs["application-e2e"],
      "application-fixtures",
      "application-journey-captures-${{ matrix.locale }}-" +
        applicationCapturePart,
      "application-e2e-${{ matrix.locale }}-${{ matrix.suite.roles }}${{ matrix.suite.shard && format('-shard-{0}', matrix.suite.shard) || '' }}",
      [
        "output/playwright/application*/*/report/**",
        "output/playwright/application*/*/results/**",
      ],
    ],
    [
      jobs["platform-operator-e2e"],
      "operator-cases",
      "application-journey-captures-${{ matrix.locale }}-platform",
      "platform-operator-failure-${{ matrix.locale }}",
      [
        "${{ steps.operator-cases.outputs.diagnostics }}/*-test-failed-*.png",
        "${{ steps.operator-cases.outputs.diagnostics }}/*-trace.zip",
      ],
    ],
    ...[zammad.jobs.compatibility, zammad.jobs["database-upgrade"]].map(
      (job) => [
        job,
        "compatibility-tests",
        "zammad-agent-panel-captures",
        "zammad-compatibility-failure-${{ matrix.part }}",
        [
          "output/zammad-compat/*/native-*-failure.json",
          "output/zammad-compat/*/native-*-failure.png",
          "output/zammad-compat/*/cleanup-diagnostics.json",
        ],
      ],
    ),
  ];

  function assertDeliveryContract(
    job,
    testId,
    captureName,
    diagnosticName,
    diagnosticPaths,
  ) {
    const { steps } = job;
    const uploads = steps.filter((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    assert.equal(
      uploads.length,
      testId === "compatibility-tests" ? 1 : 3,
      "each producer gets one delivery attempt per artifact",
    );
    if (testId !== "compatibility-tests") {
      requireNativeUpload(uploads[1]);
      requireWalltimeUpload(uploads[2]);
    }
    const [upload] = uploads;
    const clock = steps.find((step) => step.id === "evidence-clock");
    const testStep = steps.find((step) => step.id === testId);
    const verifier = steps.find((step) => step.id === "journey-captures");
    const plan = steps.find((step) => step.id === "browser-evidence");
    const report = steps.find(
      (step) => step.name === "Report browser evidence delivery failure",
    );
    const phases = [clock, testStep, verifier, plan, upload, report].map(
      (step) => steps.indexOf(step),
    );
    assert(
      phases.every(
        (position, index) =>
          position >= 0 && (!index || position > phases[index - 1]),
      ),
    );
    assert.equal(job.permissions.actions, "read");
    assert.equal(clock.env.CHECK_RUN_ID, "${{ job.check_run_id }}");
    assert.match(
      clock.run,
      /^timeout --kill-after=1s 5s .*ci-browser-evidence[.]py clock$/u,
    );
    assert.equal(job["continue-on-error"], undefined);
    assert.equal(testStep["continue-on-error"], undefined);
    assert.equal(
      verifier["continue-on-error"],
      undefined,
      "local capture failures must block the job",
    );
    assert.equal(verifier.env.CAPTURE_NAME, captureName);
    assert.match(verifier.run, /ci-browser-evidence[.]py" stage/u);
    const producerRan =
      testId === "operator-cases"
        ? "steps.operator-cases.outputs.diagnostics != ''"
        : "steps." + testId + ".outcome != 'skipped'";
    assert.equal(plan.if, "always() && " + producerRan);
    assert.equal(plan.env.JOB_MINUTES, job["timeout-minutes"]);
    assert.equal(
      plan.env.JOB_STARTED_AT,
      "${{ steps.evidence-clock.outputs.started_at }}",
    );
    assert.equal(plan.env.JOB_STATUS, "${{ job.status }}");
    assert.equal(plan.env.TEST_OUTCOME, "${{ steps." + testId + ".outcome }}");
    assert.equal(
      plan.env.VERIFY_OUTCOME,
      "${{ steps.journey-captures.outcome }}",
    );
    assert.equal(
      plan.env.CAPTURE_ARCHIVE,
      "${{ steps.journey-captures.outputs.archive }}",
    );
    assert.equal(plan.env.DIAGNOSTIC_NAME, diagnosticName);
    assert.deepEqual(
      plan.env.DIAGNOSTIC_PATHS.trim().split("\n"),
      diagnosticPaths,
    );
    assert.equal(plan.run, "python3 -I -B scripts/ci-browser-evidence.py plan");
    assert.equal(upload.id, "upload-browser-evidence");
    assert.equal(
      upload.if,
      "always() && steps.browser-evidence.outputs.path != ''",
    );
    assert.equal(
      upload["timeout-minutes"],
      "${{ fromJSON(steps.browser-evidence.outputs.timeout_minutes) }}",
      "artifact service stalls must end before the job deadline",
    );
    assert.equal(upload["continue-on-error"], true);
    assert.deepEqual(upload.with, {
      name: "${{ steps.browser-evidence.outputs.name }}",
      path: "${{ steps.browser-evidence.outputs.path }}",
      archive: "${{ steps.browser-evidence.outputs.archive }}",
      "if-no-files-found":
        "${{ steps.browser-evidence.outputs.archive == 'true' && 'warn' || 'error' }}",
      "retention-days": 7,
    });
    assert.equal(
      report.if,
      "always() && (steps.upload-browser-evidence.outcome == 'failure' || steps.upload-browser-evidence.outcome == 'cancelled')",
    );
    assert.deepEqual(report.env, {
      TEST_OUTCOME: "${{ steps." + testId + ".outcome }}",
      VERIFY_OUTCOME: "${{ steps.journey-captures.outcome }}",
      EVIDENCE_NAME: "${{ steps.browser-evidence.outputs.name }}",
      UPLOAD_OUTCOME: "${{ steps.upload-browser-evidence.outcome }}",
    });
    assert.equal(
      report.run,
      "python3 -I -B scripts/ci-browser-evidence.py report",
    );
  }

  for (const [job, ...contract] of cases) {
    assertDeliveryContract(job, ...contract);
    const unbounded = structuredClone(job);
    delete unbounded.steps.find(
      (step) => step.id === "upload-browser-evidence",
    )["timeout-minutes"];
    assert.throws(
      () => assertDeliveryContract(unbounded, ...contract),
      /before the job deadline/u,
    );
    const additionalUpload = structuredClone(job);
    additionalUpload.steps.push(
      additionalUpload.steps.find(
        (step) => step.id === "upload-browser-evidence",
      ),
    );
    assert.throws(
      () => assertDeliveryContract(additionalUpload, ...contract),
      /one delivery attempt/u,
    );
  }

  const zammadRun = zammad.jobs.compatibility.steps.find(
    (step) => step.id === "compatibility-tests",
  );
  const zammadStage = zammad.jobs.compatibility.steps.find(
    (step) => step.id === "journey-captures",
  );
  assert.equal(zammadStage.if, "success() && matrix.part == 'browser-2'");
  assert.equal(
    zammadStage.env.WASALX_ZAMMAD_CAPTURE_MANIFEST,
    "${{ runner.temp }}/zammad-agent-panel-paths",
  );
  assert.equal(
    zammadStage.env.WASALX_ZAMMAD_CAPTURE_MANIFEST,
    zammadRun.env.WASALX_ZAMMAD_CAPTURE_MANIFEST,
  );
  assert.match(
    zammadStage.run,
    /stage "\$WASALX_ZAMMAD_CAPTURE_MANIFEST" --require$/u,
  );
});

test("Browser evidence reserves reporting time and uses raw test and verifier outcomes", () => {
  const result = execFileSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-I",
      "-B",
      "-c",
      `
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
`,
    ],
    { cwd: repository, encoding: "utf8", windowsHide: true },
  );
  assert.match(result, /::warning title=Browser evidence delivery failed::/u);
});

test("Browser capture staging fails if a nonempty required file cannot be opened", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "capture-read-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "unreadable.png"), "synthetic capture");
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-I",
      "-B",
      "-c",
      `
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
`,
    ],
    { cwd: directory, windowsHide: true },
  );
});

test("Storybook uploads native IDs and limits diagnostics to failures", async () => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const uploads = jobs.storybook.steps.filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(uploads.length, 3);
  requireNativeUpload(uploads[1]);
  requireWalltimeUpload(uploads[2]);
  const [upload] = uploads;
  assert.equal(upload.if, "failure()");
  assert.equal(upload.with.name, "storybook-audit");
  assert.deepEqual(upload.with.path.trim().split("\n"), [
    "test-results/storybook",
    "output/playwright/design-system",
    "output/playwright/inbox/synthetic",
  ]);
  assert.equal(upload.with["retention-days"], 7);
});

test("Operator log assertion messages omit values and locator details", () => {
  assert.equal(
    operatorAssertionMessage(
      "Error: \x1b[31mexpect(locator).not.toHaveText\x1b[0m(PRIVATE_VALUE) failed\nLocator: PRIVATE_LOCATOR",
    ),
    "expect(locator).not.toHaveText() failed",
  );
  assert.equal(
    operatorAssertionMessage("Unexpected response containing PRIVATE_VALUE"),
    undefined,
  );
});

test("Public child traces omit browser data and preserve failure locations", () => {
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-I",
      "-B",
      "-c",
      `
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
`,
    ],
    { cwd: repository, windowsHide: true },
  );
});

test("Successful owner, administrator, platform and identity fixtures retain every named journey PNG", async (t) => {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const steps = jobs["application-e2e"].steps;
  const journeys = steps.find(
    (step) => step.name === "Test application fixtures",
  );
  const verify = steps.find((step) => step.id === "journey-captures");
  const platformVerify = jobs["platform-operator-e2e"].steps.find(
    (step) => step.id === "journey-captures",
  );
  const zammad = parse(
    await read(".github/workflows/zammad-compatibility.yml"),
  );
  const zammadVerify = zammad.jobs.compatibility.steps.find(
    (step) => step.id === "journey-captures",
  );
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
    assert.equal(
      (await readFile(env.GITHUB_OUTPUT, "utf8")).trim(),
      `archive=${archive}`,
    );
    const members = execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [
        "-I",
        "-B",
        "-c",
        `
import json
import sys
from zipfile import ZipFile

with ZipFile(sys.argv[1]) as archive:
    assert all(archive.read(member) == b"synthetic capture" for member in archive.namelist())
    print(json.dumps(archive.namelist()))
`,
        archive,
      ],
      { encoding: "utf8", windowsHide: true },
    );
    assert.deepEqual(
      JSON.parse(members),
      paths.map((path) => posix.basename(path)),
    );
    await rm(archive);
    await rm(env.GITHUB_OUTPUT);
  }

  const identityVerify = jobs["keycloak-identity"].steps.find(
    (step) => step.id === "journey-captures",
  );
  const identityPaths = ["en", "ar"].flatMap((locale) => {
    const expected = ["signin", "recovery", "error", "otp"].flatMap((state) =>
      ["desktop", "mobile-390"].flatMap((viewport) =>
        ["light", "dark"].map(
          (theme) =>
            `output/playwright/journey-captures/identity-${state}-${viewport}-${theme}-${locale}.png`,
        ),
      ),
    );
    const paths = journeyCapturePaths(locale, "keycloak-identity");
    assert.deepEqual(paths.toSorted(), expected.toSorted());
    const producers = journeyCaptureProducers(locale, "keycloak-identity");
    assert.deepEqual(
      producers.map(({ path }) => path),
      paths,
    );
    const existing = ["tenant-owner", "tenant-admin", "platform"].flatMap(
      (shard) => journeyCaptureProducers(locale, shard).map(({ path }) => path),
    );
    assert.equal(
      new Set([...existing, ...paths]).size,
      existing.length + paths.length,
    );
    return paths;
  });
  assert.equal(new Set(identityPaths).size, 32);
  for (const path of identityPaths) {
    await mkdir(join(directory, posix.dirname(path)), { recursive: true });
    await writeFile(join(directory, path), "synthetic capture");
  }
  const identityEnv = {
    ...captureEnv(
      "all",
      "keycloak-identity",
      join(directory, "identity-output"),
    ),
    ...identityVerify.env,
  };
  const complete = runWorkflowScript(
    identityVerify.run,
    identityEnv,
    directory,
  );
  assert.equal(complete.status, 0, complete.stderr);
  await verifyArchive(identityEnv, identityPaths);
  const missing = identityPaths.at(-1);
  await rm(join(directory, missing));
  const partial = runWorkflowScript(identityVerify.run, identityEnv, directory);
  assert.equal(partial.status, 1, partial.stderr);
  assert(partial.stderr.includes(missing), partial.stderr);
  await assert.rejects(readFile(identityEnv.GITHUB_OUTPUT), { code: "ENOENT" });

  const zammadPaths = ["panel-light.png", "panel-dark.png"];
  for (const path of zammadPaths)
    await writeFile(join(directory, path), "synthetic capture");
  const zammadEnv = {
    ...captureEnv("ar", "zammad", join(directory, "zammad-output")),
    WASALX_ZAMMAD_CAPTURE_MANIFEST: join(directory, "zammad-capture-paths"),
  };
  await writeFile(
    zammadEnv.WASALX_ZAMMAD_CAPTURE_MANIFEST,
    zammadPaths.join("\n") + "\n",
  );
  const zammadArchive = runWorkflowScript(
    zammadVerify.run,
    zammadEnv,
    directory,
  );
  assert.equal(zammadArchive.status, 0, zammadArchive.stderr);
  await verifyArchive(zammadEnv, zammadPaths);
  await writeFile(zammadEnv.WASALX_ZAMMAD_CAPTURE_MANIFEST, "");
  const emptyZammad = runWorkflowScript(zammadVerify.run, zammadEnv, directory);
  assert.equal(emptyZammad.status, 1, emptyZammad.stderr);
  assert.match(emptyZammad.stderr, /Expected at least one browser capture/u);
  await assert.rejects(readFile(zammadEnv.GITHUB_OUTPUT), { code: "ENOENT" });

  for (const locale of ["en", "ar"]) {
    const viewports = ["desktop", "mobile-390"];
    const responsiveShellPaths = ["light", "dark"].flatMap((theme) =>
      [
        `tenant-shell-menu-open-mobile-390-${theme}-${locale}.png`,
        `tenant-shell-collapsed-rail-tablet-820-${theme}-${locale}.png`,
      ].map((name) => `output/playwright/journey-captures/${name}`),
    );
    const allPaths = journeyCapturePaths(locale);
    assert.deepEqual(
      viewports
        .flatMap((viewport) => journeyCapturePaths(locale, viewport))
        .sort(),
      allPaths.sort(),
    );
    assert.equal(new Set(allPaths).size, allPaths.length);
    const platformPaths = [
      "platform-console",
      "platform-stale-write",
      "platform-meta-routing",
    ].flatMap((screen) =>
      viewports.flatMap((viewport) =>
        ["light", "dark"].map(
          (theme) =>
            `output/playwright/journey-captures/${screen}-${viewport}-${theme}-${locale}.png`,
        ),
      ),
    );
    assert(!platformPaths.some((path) => allPaths.includes(path)));
    for (const shard of [...viewports, "platform"]) {
      const paths = journeyCapturePaths(locale, shard);
      assert(paths.length > 1);
      if (shard === "platform")
        assert.deepEqual(paths.toSorted(), platformPaths.toSorted());
      assert.deepEqual(
        paths.filter((path) => responsiveShellPaths.includes(path)).sort(),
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
      await rename(
        join(directory, missing),
        join(directory, missing.replace(/\.png$/u, "-renamed.png")),
      );
      const partial = runWorkflowScript(workflow.run, env, directory);
      assert.equal(partial.status, 1, partial.stderr);
      assert(partial.stderr.includes(missing), partial.stderr);
      await assert.rejects(readFile(output), { code: "ENOENT" });
    }

    const adminScreens = [
      "support-access",
      "support-access-review",
      "support-teams",
      "team-access-members",
      "team-access-invite",
      "team-access-invite-email-rejected",
      "tenant-group-inbox",
      "tenant-rules",
      "tenant-ticket-workflows",
    ];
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
      await writeFile(
        join(directory, report),
        JSON.stringify({ shard, locale, role, status: "passed", cases }),
      );
      const screens =
        project === "desktop" ? desktopAdminScreens : adminScreens;
      const paths = project
        ? ["light", "dark"].flatMap((theme) =>
            screens.map(
              (screen) =>
                `output/playwright/journey-captures/${screen}-${project}-${theme}-${locale}.png`,
            ),
          )
        : [];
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
    [
      "await new Promise(resolve => setTimeout(resolve, 100));",
      "no-restricted-syntax",
    ],
    [
      "await new Promise(resolve => globalThis.setTimeout(() => resolve(), 100));",
      "no-restricted-syntax",
    ],
    [
      "const page = {}; await page['waitForTimeout'](100);",
      "no-restricted-syntax",
    ],
    [
      "import { setTimeout as delay } from 'node:timers/promises'; await delay(100);",
      "no-restricted-imports",
    ],
    [
      "import timers from 'node:timers/promises'; await timers.setTimeout(100);",
      "no-restricted-syntax",
    ],
    [
      "await new Promise((_, reject) => setTimeout(() => reject(Error()), 100));",
      undefined,
    ],
    [
      "await new Promise(resolve => { const socket = {}; socket.setTimeout(100, () => socket.destroy()); resolve(); });",
      undefined,
    ],
    [
      "const t = {}; t.mock.timers.tick(100); await Promise.resolve();",
      undefined,
    ],
  ]) {
    const [{ messages }] = await eslint.lintText(source, {
      filePath: "tests/no-sleep-fixture.mjs",
    });
    assert.deepEqual(
      messages.map((message) => message.ruleId),
      ruleId ? [ruleId] : [],
      source,
    );
  }
});

test("test lint rejects glob strings in Playwright URL assertions", async (t) => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: repository });
  const filePath = "tests/playwright-url-fixture.ts";
  const preamble = 'import { test } from "@playwright/test";\n';
  for (const [expression, rejects] of [
    ['test.expect(page).toHaveURL("**/app")', true],
    ['test.expect(page).not["toHaveURL"]("/app/*")', true],
    ["test.expect(page).toHaveURL(`**/app`)", true],
    ["test.expect(page).toHaveURL(`${page.url()}/app/*`)", true],
    ["test.expect(page).toHaveURL(`**/${page.url()}`)", true],
    ['test.expect(page).toHaveURL(page.url() + "/app/*")', true],
    ["test.expect(page).toHaveURL(page.url() + `/app/*`)", true],
    ['test.expect(page).toHaveURL("/app")', false],
    ["test.expect(page).toHaveURL(/.*app$/u)", false],
    ["test.expect(page).toHaveURL(`${page.url()}/app`)", false],
    ['test.expect(page).toHaveURL(page.url() + "/app")', false],
    ['page.waitForURL("**/app")', false],
  ]) {
    await t.test(expression, async () => {
      const source =
        preamble +
        `test("navigation", async ({ page }) => { await ${expression}; });`;
      const [{ messages }] = await eslint.lintText(source, { filePath });
      assert.deepEqual(
        messages.map(({ ruleId, severity }) => [ruleId, severity]),
        rejects ? [["no-restricted-syntax", 2]] : [],
        expression,
      );
      if (rejects) assert.match(messages[0].message, /waitForURL/u, expression);
    });
  }
});

test("test lint rejects HTML injection APIs in Playwright page evaluation", async (t) => {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: repository });
  const filePath = "tests/playwright-dom-fixture.ts";
  const preamble = 'import { test } from "@playwright/test";\n';
  for (const [expression, rejects] of [
    [
      'page.evaluate(() => { document.body.innerHTML = "<div>Test</div>"; })',
      true,
    ],
    [
      'page.evaluate(function () { document.body["outerHTML"] = "<body>Test</body>"; })',
      true,
    ],
    [
      'mobilePage["evaluate"](() => document.body.insertAdjacentHTML("beforeend", "<div>Test</div>"))',
      true,
    ],
    [
      '({ page }).page.evaluate(() => { document.body.innerHTML = "<div>Test</div>"; })',
      true,
    ],
    [
      '({ mobilePage: page }).mobilePage.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<div>Test</div>"))',
      true,
    ],
    [
      '({ page })["page"].evaluate(() => { document.body["outerHTML"] = "<body>Test</body>"; })',
      true,
    ],
    [
      'page.evaluateHandle(() => { document.body.innerHTML = "<div>Test</div>"; })',
      true,
    ],
    [
      '({ mobilePage: page })["mobilePage"]["evaluateHandle"](() => document.body.insertAdjacentHTML("beforeend", "<div>Test</div>"))',
      true,
    ],
    [
      'page.evaluate(() => document.body.appendChild(document.createElement("div")))',
      false,
    ],
    [
      'page.evaluateHandle(() => document.body.appendChild(document.createElement("div")))',
      false,
    ],
    ["page.evaluate(() => document.body.textContent)", false],
    ['page.locator("body").evaluate(element => element.outerHTML)', false],
    [
      '({ body: page.locator("body") }).body.evaluate(element => element.innerHTML)',
      false,
    ],
  ]) {
    await t.test(expression, async () => {
      const pageBinding = expression.startsWith("mobilePage")
        ? "page: mobilePage"
        : "page";
      const source =
        preamble +
        `test("DOM fixture", async ({ ${pageBinding} }) => { await ${expression}; });`;
      const [{ messages }] = await eslint.lintText(source, { filePath });
      assert.deepEqual(
        messages.map(({ ruleId, severity }) => [ruleId, severity]),
        rejects ? [["no-restricted-syntax", 2]] : [],
        expression,
      );
      if (rejects)
        assert.match(messages[0].message, /appendChild/u, expression);
    });
  }
});

test(
  "a thrown readiness probe fails without being retried",
  { timeout: 2_000 },
  async () => {
    const failure = new Error("service exited early");
    let probes = 0;
    await assert.rejects(
      pollFor(
        () => {
          if (++probes === 1) throw failure;
          return true;
        },
        "service did not become ready",
        10_000,
        1,
      ),
      (error) => error === failure,
    );
    assert.equal(probes, 1);
  },
);

test("source style checks additions, rename destinations, and modified Java, FreeMarker, and Dockerfiles", async (t) => {
  const { env, jobs } = parse(await read(".github/workflows/ci.yml"));
  const step = jobs.checks.steps.find(
    (step) => step.name === "Check source style",
  );
  assert.match(
    jobs.checks.steps[0].with["fetch-depth"],
    /\(github\.event_name == 'pull_request' \|\| matrix\.mode == 'lint'\) && '2' \|\| '1'/u,
  );
  assert.equal(step.if, "matrix.mode == 'lint'");
  assert.equal(
    step.env.STYLE_BASE,
    "${{ github.event_name == 'pull_request' && 'HEAD^1' || ((github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 'HEAD^') }}",
  );
  assert.equal(jobs.checks.needs, undefined);
  const hooks = parse(await read(".pre-commit-config.yaml")).repos.find(
    ({ repo }) => repo === "local",
  ).hooks;
  assert.equal(
    hooks.find(({ id }) => id === "dockerfile-format").files,
    hooks.find(({ id }) => id === "hadolint").files,
  );

  const directory = await mkdtemp(join(tmpdir(), "source-style-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      windowsHide: true,
    });
  const write = async (path, content) => {
    await mkdir(join(directory, posix.dirname(path)), { recursive: true });
    await writeFile(join(directory, path), content);
  };
  const commit = () => {
    git("add", "--all");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--quiet",
      "-m",
      "Fixture",
    );
  };
  git("init", "--quiet");
  git("config", "diff.renames", "true");
  await write(".pre-commit-config.yaml", await read(".pre-commit-config.yaml"));
  await write(
    "scripts/filter-source-files.rb",
    await read("scripts/filter-source-files.rb"),
  );
  await write("existing.ts", "export const version = 1;\n");
  await write("Existing.java", "class Existing {}\n");
  await write("existing.ftl", "<#-- original -->\n");
  await write(
    "original.txt",
    "#!/bin/sh\nprintf 'renamed file with identical contents\\n'\n",
  );
  const modifiedDockerfiles = [
    "Dockerfile",
    "nested/Dockerfile.worker",
    "nested/worker.DOCKERFILE",
  ];
  for (const path of modifiedDockerfiles) await write(path, "FROM scratch\n");
  await write("old-dockerfile.txt", 'FROM scratch\nCMD ["rename"]\n');
  commit();

  const queueBase = git("rev-parse", "HEAD").trim();
  await write("queued.sh", "#!/bin/sh\nexit 0\n");
  commit();

  const selected = [
    "button component.tsx",
    "style.css",
    "worker.py",
    "test.rb",
    "view.sql",
    "deploy.sh",
    "deploy.ash",
    "deploy.dash",
    "deploy.ksh",
    "deploy.mksh",
    "deploy.cbsd",
    "deploy.TCSH",
    "Gemfile",
    "scripts/hosted-ci-baseline.mjs",
    "Added.java",
    "added.ftl",
    "Dockerfile.worker",
    "infra/docker/Dockerfile.zammad",
    "nested/config.yaml",
    "nested/settings.yml",
    "nested/added.dockerfile",
  ];
  for (const path of [
    ...selected,
    "README.md",
    "next-env.d.ts",
    "cloudflare-env.d.ts",
    "services/control-api/migrations/000_fixture.SQL",
  ]) {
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
  for (const path of modifiedDockerfiles)
    await write(path, 'FROM scratch\nCMD ["updated"]\n');
  await rename(join(directory, "original.txt"), join(directory, "renamed.sh"));
  await rename(
    join(directory, "old-dockerfile.txt"),
    join(directory, "nested/Dockerfile.renamed"),
  );
  commit();
  assert.match(
    git("diff", "--name-status", "HEAD^1", "HEAD"),
    /^R100\toriginal\.txt\trenamed\.sh$/mu,
  );

  await write(
    ".git/bin/pipx",
    "#!/usr/bin/env bash\n" +
      'while [[ "$1" != --files && $# -gt 0 ]]; do shift; done\n' +
      'shift || exit 1\nprintf "%s\\0" "$@"\n',
  );
  await chmod(join(directory, ".git/bin/pipx"), 0o755);
  const run = 'export PATH="$PWD/.git/bin:$PATH"\n' + step.run;
  const execute = (STYLE_BASE) =>
    runWorkflowScript(
      run,
      { PRE_COMMIT_VERSION: env.PRE_COMMIT_VERSION, STYLE_BASE },
      directory,
    );
  const result = execute("HEAD^1");
  assert.equal(result.status, 0, result.stderr);
  const expected = [
    ...selected,
    "renamed.sh",
    "Existing.java",
    "existing.ftl",
    ...modifiedDockerfiles,
    "nested/Dockerfile.renamed",
  ];
  assert.deepEqual(
    result.stdout.split("\0").filter(Boolean).sort(),
    expected.sort(),
  );
  const empty = execute("HEAD");
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "");
  assert.equal(execute("invalid-base").status, 128);
  const queue = execute(queueBase);
  assert.equal(queue.status, 0, queue.stderr);
  assert.deepEqual(
    queue.stdout.split("\0").filter(Boolean).sort(),
    [...expected, "queued.sh"].sort(),
  );
  assert.equal(execute("0".repeat(40)).status, 128);
});

test("source hook environments use the same runtime-specific key and save only on main", async (t) => {
  const { env, jobs } = parse(await read(".github/workflows/ci.yml"));
  const seedWorkflow = parse(await read(".github/workflows/cache-seed.yml"));
  // The hook key hashes env.PRE_COMMIT_VERSION, so the seed must run with the same workflow env as Lint.
  assert.deepEqual(seedWorkflow.env, env);
  const actions = await readLocalActions();
  const seedEntries = expandedSteps(
    seedWorkflow.jobs["seed-caches"].steps,
    actions,
  );
  const checkEntries = expandedSteps(jobs.checks.steps, actions);
  const leafSteps = (entries) =>
    entries.filter((entry) => !entry.localCall).map(({ step }) => step);
  const seed = leafSteps(seedEntries);
  const checks = leafSteps(checkEntries);
  const restore = (steps) =>
    steps.find((step) => step.id === "source-hooks-cache");
  const lintRestore = restore(checks);
  const seedRestore = restore(seed);
  const runtime = (entries, restoreStep) =>
    cacheKeySources(
      entries,
      entries.find((entry) => entry.step === restoreStep),
      restoreStep.with.key,
    )[0];
  const lintRuntime = runtime(checkEntries, lintRestore);
  const seedRuntime = runtime(seedEntries, seedRestore);
  assert.match(env.PRE_COMMIT_VERSION, /^\d+\.\d+\.\d+$/u);
  assert.equal(lintRuntime.step.run, seedRuntime.step.run);
  assert.deepEqual(effectiveConditions(lintRuntime), ["matrix.mode == 'lint'"]);
  assert.equal(lintRestore.if, "matrix.mode == 'lint'");
  assert.match(lintRestore.uses, /^actions\/cache\/restore@/u);
  assert.equal(lintRestore.uses, seedRestore.uses);
  assert.deepEqual(lintRestore.with, seedRestore.with);
  assert.equal(
    lintRestore.with.key,
    "pre-commit-v2-${{ runner.os }}-${{ runner.arch }}-${{ steps.source-hook-runtime.outputs.versions }}-${{ env.PRE_COMMIT_VERSION }}-${{ hashFiles('.pre-commit-config.yaml', '.rubocop.yml', '.github/run-source-style-shellcheck.sh', '.github/run-source-style-shfmt.sh', '.github/run-source-style-freemarker.sh', '.github/freemarker-tool.json') }}",
  );
  assert.deepEqual(lintRestore.with.path.trim().split("\n"), [
    "~/.cache/pre-commit",
    ".git/source-hook-pipx",
  ]);
  assert.equal(lintRestore.with["restore-keys"], undefined);
  assert(
    !checks.some(
      (step) =>
        step.uses?.startsWith("actions/cache/save@") &&
        step.with?.path === lintRestore.with.path,
    ),
  );

  const install = seed.find(
    (step) => step.name === "Install source hook environments",
  );
  const save = seed.find(
    (step) =>
      step.with?.path === lintRestore.with.path &&
      step.uses?.startsWith("actions/cache/save@"),
  );
  assert.equal(
    install.if,
    "steps.source-hooks-cache.outputs.cache-hit != 'true'",
  );
  assert.match(
    install.run,
    /pipx run --python python3 .* pre-commit install-hooks/u,
  );
  assert.equal(save.if, install.if);
  const prepareSourceTools = seed.find(
    (step) => step.name === "Prepare pinned source-hook tools",
  );
  assert(
    seed.indexOf(seedRestore) < seed.indexOf(install) &&
      seed.indexOf(install) < seed.indexOf(prepareSourceTools) &&
      seed.indexOf(prepareSourceTools) < seed.indexOf(save),
  );
  assert.match(
    prepareSourceTools.run,
    /safe_load_file\("\.pre-commit-config\.yaml", aliases: true\)/u,
  );
  assert.match(
    prepareSourceTools.run,
    /bash \.github\/run-source-style-java\.sh "\$url" "\$digest" --prefetch/u,
  );
  assert.match(
    prepareSourceTools.run,
    /bash \.github\/run-source-style-shfmt\.sh --prefetch/u,
  );
  assert.match(
    prepareSourceTools.run,
    /bash \.github\/run-source-style-freemarker\.sh --prefetch/u,
  );
  const hookConfig = parse(await read(".pre-commit-config.yaml"));
  const localHooks = hookConfig.repos.find(
    (repo) => repo.repo === "local",
  ).hooks;
  const shfmt = localHooks.find((hook) => hook.id === "shfmt");
  const shellcheck = localHooks.find((hook) => hook.id === "shellcheck");
  assert.match(
    prepareSourceTools.run,
    /bash \.github\/run-source-style-shellcheck\.sh --prefetch/u,
  );
  assert.deepEqual(shellcheck.types, ["shell"]);
  assert.deepEqual(shellcheck.args, ["--"]);
  assert.equal(shellcheck.require_serial, true);
  assert.match(
    await read(".github/run-source-style-shellcheck.sh"),
    /fetch-verified-asset\.sh --cache/u,
  );
  assert.deepEqual(shfmt.args, ["--diff", "--indent", "2"]);
  assert.deepEqual(shfmt.types, ["shell"]);
  assert.deepEqual(shfmt.exclude_types, ["csh", "tcsh", "zsh"]);
  assert.match(
    await read(".github/run-source-style-shfmt.sh"),
    /fetch-verified-asset\.sh --cache/u,
  );
  for (const name of [
    "Check source style",
    "Prove Java, Dockerfile and YAML source hooks",
  ]) {
    assert.equal(
      checks.find((step) => step.name === name).env.PIPX_HOME,
      install.env.PIPX_HOME,
    );
  }
  assert.equal(
    save.with.key,
    "${{ steps.source-hooks-cache.outputs.cache-primary-key }}",
  );

  const directory = await mkdtemp(join(tmpdir(), "source-hook-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output").replaceAll("\\", "/");
  const mocks =
    "node() { echo v24.13.1; }\npython3() { echo 3.12.3; }\nruby() { echo 3.2.3; }\n";
  const result = runWorkflowScript(mocks + lintRuntime.step.run, {
    GITHUB_OUTPUT: output,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    (await readFile(output, "utf8")).trim(),
    "versions=node-v24.13.1-python-3.12.3-ruby-3.2.3",
  );
});

test("source gate settings are critical and pending RuboCop cops are enabled", async () => {
  const path = ".github/critical-paths.json";
  const policy = JSON.parse(await read(path));
  const critical =
    policy.classes["repo-settings-branch-protection-and-release-gates"];
  for (const name of [
    ".pre-commit-config.yaml",
    ".rubocop.yml",
    "eslint.config.*",
    ".gitignore",
    "prettier.config.*",
    "stylelint.config.*",
    ".prettierignore",
    ".stylelintignore",
  ]) {
    assert(critical.includes(name), name);
  }
  assert(
    !critical.includes("package.json"),
    "routine package.json dependency updates are filtered in critical-review.py",
  );
  assert(
    !critical.includes("scripts/test-quarantine.json"),
    "removed quarantine file must not stay in critical-paths.json",
  );
  for (const file of ["AGENTS.md", "DELIVERY.md"])
    assert((await read(file)).includes("(" + path + ")"), file);
  assert.equal(parse(await read(".rubocop.yml")).AllCops.NewCops, "enable");
});

test("the static policy lists release gates and leaves test support classification to the verifier", async () => {
  const { classes } = JSON.parse(await read(".github/critical-paths.json"));
  const releaseGates =
    classes["repo-settings-branch-protection-and-release-gates"];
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
  ])
    assert(
      releaseGates.some((glob) => posix.matchesGlob(path, glob)),
      path,
    );
  for (const path of [
    "scripts/ci-browser-evidence.py",
    "tests/app-first-load-js-budget.json",
    "tests/e2e/journey-captures.mjs",
  ])
    assert(
      !Object.values(classes).some((globs) =>
        globs.some((glob) => posix.matchesGlob(path, glob)),
      ),
      path,
    );
});

test("host review covers production and outside access while DEV credentials stay critical", async () => {
  const { classes } = JSON.parse(await read(".github/critical-paths.json"));
  const hosts = "hosts-networks-and-firewalls";
  const secrets = "secrets-and-credentials";
  const realData = "personal-and-customer-data";
  const releaseGates = "repo-settings-branch-protection-and-release-gates";
  const matches = (path, globs) =>
    globs.some((glob) => posix.matchesGlob(path, glob));

  for (const path of [
    "compose.yaml",
    "compose.full.yaml",
    "infra/helm/wasalx/templates/networkpolicy.yaml",
    "infra/terraform/main.tf",
    "scripts/preflight-production.sh",
    "services/control-api/src/main.ts",
    "services/tenant-provisioner/src/kubernetes.ts",
    "services/workspace-provider/src/kubernetes.ts",
  ])
    assert(matches(path, classes[hosts]), path);

  for (const path of [
    "infra/docker/full/keycloak/wasalx-realm.json",
    "infra/helm/wasalx/Chart.yaml",
  ])
    assert(matches(path, classes.production), path);

  for (const path of [
    "compose.smoke.yaml",
    "infra/helm/wasalx/ci/managed-waha-values.yaml",
    "infra/helm/wasalx/ci/production-secret-sidecar-values.yaml",
    "infra/helm/wasalx/ci/production-values.yaml",
    "infra/terraform/tests/production_plan.tftest.hcl",
  ])
    assert(!Object.values(classes).some((globs) => matches(path, globs)), path);

  for (const [category, paths] of [
    [
      secrets,
      [
        "scripts/dev-install/probe.mjs",
        "scripts/dev-install/templates/dev-deploy.py",
        "scripts/dev-install/templates/pull-agent.py",
        "scripts/dev-install/templates/wasalx-dev-pull.service",
      ],
    ],
    [
      realData,
      [
        "services/control-api/src/privacy.controller.ts",
        "services/control-api/src/database.service.ts",
      ],
    ],
    [
      releaseGates,
      [
        "scripts/dev-install/pull-verify.mjs",
        "scripts/dev-install/templates/dev-deploy.py",
        "scripts/dev-install/templates/pull-agent.py",
      ],
    ],
  ])
    for (const path of paths) {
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
  for (const [, atx, setext] of source.matchAll(
    /^ {0,3}#{1,6}\s+([^\n]+)|^([^\n]+)\n(?:=+|-+)\s*$/gmu,
  )) {
    const slug = (atx ?? setext)
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "")
      .replaceAll(" ", "-");
    let anchor = slug;
    for (let suffix = 1; anchors.has(anchor); suffix++)
      anchor = slug + "-" + suffix;
    anchors.add(anchor);
  }
  for (const [, anchor] of source.matchAll(
    /<a\s+[^>]*(?:name|id)=["']([^"']+)["']/giu,
  ))
    anchors.add(anchor);
  return anchors;
}

async function checkAgentInstructions(source, scripts) {
  assert(
    Buffer.byteLength(source) <= 8_000,
    "Agent instructions exceed 8,000 bytes",
  );
  assert(
    source.includes(codeWins),
    "Agent instructions must say that the code wins",
  );
  for (const [, name] of source.matchAll(/\bpnpm run ([\w:-]+)/gu)) {
    assert(Object.hasOwn(scripts, name), "Unknown package script: " + name);
  }
  for (const pattern of markdownLinks)
    for (const [, angle, plain] of source.matchAll(pattern)) {
      const link = angle ?? plain;
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(link)) continue;
      const target = new URL(link, "https://example.invalid/AGENTS.md");
      const file = join(repository, decodeURIComponent(target.pathname));
      await assert.doesNotReject(stat(file), "Missing link target: " + link);
      if (target.hash) {
        const document =
          target.pathname === "/AGENTS.md"
            ? source
            : await readFile(file, "utf8");
        assert(
          markdownAnchors(document).has(
            decodeURIComponent(target.hash.slice(1)),
          ),
          "Missing link anchor: " + link,
        );
      }
    }
}

test("agent instructions resolve their links, anchors, scripts and size limit", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  await checkAgentInstructions(await read("AGENTS.md"), scripts);
  const clean =
    "# Example\n" +
    codeWins +
    "\n" +
    "[self](#example) [docs](DELIVERY.md#checks) [directory][migrations] `pnpm run lint`\n" +
    "[migrations]: services/control-api/migrations/\n";
  await checkAgentInstructions(clean, scripts);
  for (const [bad, expected] of [
    [clean.replace("DELIVERY.md", "missing.md"), /Missing link target/u],
    [clean.replace("#checks", "#missing"), /Missing link anchor/u],
    [clean.replace("run lint", "run missing"), /Unknown package script/u],
    [clean.replace(codeWins, ""), /code wins/u],
    [clean + "x".repeat(8_000), /8,000 bytes/u],
  ])
    await assert.rejects(checkAgentInstructions(bad, scripts), expected);
});

test("agent instructions use the shared PR body template", async () => {
  const source = await read("AGENTS.md");
  assert.match(
    source,
    /\[PR template\]\(\.github\/pull_request_template\.md\)/u,
  );
  assert.doesNotMatch(
    source,
    /`(?:Closes #n|Refs #n|No issue:|What:|Why:|Test:|Changelog:)/u,
  );
});
