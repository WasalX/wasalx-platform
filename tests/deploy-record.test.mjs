import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const workflowFile = new URL(
  "../.github/workflows/release.yml",
  import.meta.url,
);
const manifestHelper = new URL(
  "../scripts/release/image-manifest.sh",
  import.meta.url,
);
const deliveryFile = new URL("../DELIVERY.md", import.meta.url);

test("DEV reconciliation holds the agent tick lock through readback and leaves the installer lock available", async () => {
  const delivery = await readFile(deliveryFile, "utf8");
  const procedure = delivery
    .split("### Reconcile the current DEV deployment")[1]
    .split("\n### ")[0];
  assert.match(
    procedure,
    /\$STATE_DIRECTORY\/tick\.lock.*verification.*dispatch.*readback/u,
  );
  assert.match(procedure, /installer.*`lock_file`.*`verify`/u);
});

test("deploy records only manifests admitted by the selected environment", async () => {
  const [source, helper] = await Promise.all([
    readFile(workflowFile, "utf8"),
    readFile(manifestHelper, "utf8"),
  ]);
  const workflow = parse(source);
  assert.deepEqual(Object.keys(workflow.on), ["push", "workflow_dispatch"]);
  assert.equal(
    workflow["run-name"].trim(),
    "${{ github.event_name == 'workflow_dispatch' && (inputs.dev_current && format('dev reconciliation {0}', inputs.dev_receipt_id) || inputs.dev_receipt_id && format('dev receipt {0}', inputs.dev_receipt_id) || format('deploy {0}', inputs.environment)) || github.workflow }}",
  );
  const {
    environment,
    ref,
    dev_receipt: devReceipt,
    dev_receipt_id: receiptId,
    dev_current: current,
  } = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), [
    "environment",
    "ref",
    "dev_receipt_id",
    "dev_receipt",
    "dev_current",
  ]);
  assert.equal(current.type, "boolean");
  assert.equal(current.default, false);
  assert.equal(environment.type, "choice");
  assert.equal(environment.required, true);
  assert.deepEqual(environment.options, ["dev", "stg", "prod"]);
  assert.equal(ref.type, "string");
  assert.equal(ref.required, true);
  assert.equal(devReceipt.type, "string");
  assert.equal(devReceipt.required, false);
  assert.equal(receiptId.type, "string");
  assert.equal(receiptId.required, false);

  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.jobs), [
    "stg",
    "stable-preflight",
    "prod",
    "record",
    "record-dev-manifest",
    "record-dev-receipt",
  ]);
  const job = workflow.jobs.record;
  assert.equal(job.environment, "${{ inputs.environment }}");
  assert.equal(
    job.if,
    "${{ github.event_name == 'workflow_dispatch' && inputs.environment != 'dev' && !inputs.dev_receipt_id && !inputs.dev_receipt && !inputs.dev_current }}",
  );
  const devManifest = workflow.jobs["record-dev-manifest"];
  assert.equal(
    devManifest.if,
    "${{ github.event_name == 'workflow_dispatch' && inputs.environment == 'dev' && !inputs.dev_receipt_id && !inputs.dev_receipt && !inputs.dev_current }}",
  );
  assert.equal(devManifest.environment, undefined);
  assert.deepEqual(devManifest.permissions, job.permissions);
  assert.deepEqual(devManifest.steps, job.steps);
  assert.deepEqual(workflow.concurrency, {
    group:
      "${{ github.event_name == 'workflow_dispatch' && format('deploy-{0}', inputs.environment) || format('release-{0}', github.ref) }}",
    "cancel-in-progress": false,
    queue: "max",
  });
  assert.deepEqual(job.permissions, {
    actions: "read",
    attestations: "read",
    contents: "read",
  });
  const receiptJob = workflow.jobs["record-dev-receipt"];
  assert.equal(
    receiptJob.if,
    "${{ github.event_name == 'workflow_dispatch' && (inputs.dev_receipt_id || inputs.dev_receipt || inputs.dev_current) }}",
  );
  assert.equal(receiptJob.environment, undefined);
  assert.equal(receiptJob.concurrency, undefined);
  assert.deepEqual(receiptJob.permissions, {
    actions: "read",
    contents: "read",
    deployments: "write",
  });
  assert.doesNotMatch(source, /\benvironment_url\b/u);

  const [step] = job.steps.filter(({ run }) => run);
  assert.deepEqual(step.env, {
    GH_TOKEN: "${{ github.token }}",
    DEPLOY_ENVIRONMENT: "${{ inputs.environment }}",
    DEPLOY_REF: "${{ inputs.ref }}",
  });
  const receiptStep = receiptJob.steps.find(({ run }) => run);
  assert.deepEqual(receiptStep.env, {
    ...step.env,
    DEV_RECEIPT_ID: "${{ inputs.dev_receipt_id }}",
    DEV_RECEIPT: "${{ inputs.dev_receipt }}",
    DEV_CURRENT: "${{ inputs.dev_current }}",
  });
  assert.doesNotMatch(step.run, /\$\{\{/u);
  assert.doesNotMatch(receiptStep.run, /\$\{\{/u);
  assert.match(
    step.run,
    /dev\)\s+\[\[ "\$DEPLOY_REF" =~ \^\[0-9a-fA-F\]\{40\}\$ \]\]/u,
  );
  assert.match(
    step.run,
    /stg\|prod\)\s+\[\[ "\$DEPLOY_REF" =~ \^v\[A-Za-z0-9_\.-\]\{0,127\}\$ \]\]/u,
  );
  assert.match(
    step.run,
    /if \[\[ "\$DEPLOY_ENVIRONMENT" == stg \]\]; then\s+\[\[ "\$DEPLOY_REF" == v\*-rc\.\* \]\]/u,
  );
  assert.match(
    step.run,
    /else\s+\[\[ "\$\{DEPLOY_REF,,\}" != \*-rc\.\* \]\].*exit 1/u,
  );
  assert.match(
    step.run,
    /\[\[ "\$GITHUB_REF" == "refs\/tags\/\$DEPLOY_REF" \]\]/u,
  );
  assert.match(
    step.run,
    /require_tag_commit "\$GITHUB_REF" "\$commit"\s+gh release download "\$DEPLOY_REF" .*--pattern images-manifest\.json/u,
  );
  assert.match(
    step.run,
    /download_main_image_manifest "\$commit" "\$directory"/u,
  );
  assert.match(helper, /compare\/\$commit\.\.\.main/u);
  assert.match(
    helper,
    /^# WasalX DEV receipt protocol: attempt-outcome\/sorted-images-v1$/mu,
  );
  assert.match(
    helper,
    /--workflow ci\.yml --branch main[^\n]*\n\s*--event push --commit "\$commit" --status success/u,
  );
  assert.match(
    helper,
    /\.name == "publish \/ Image digest manifest" and \.conclusion == "success"/u,
  );
  assert.match(helper, /gh run download "\$run" .*--name images-manifest/u);
  assert.match(
    step.run,
    /select\(\.commit == \$commit\) \| \.images \| to_entries\[\]/u,
  );
  assert.match(step.run, />> "\$GITHUB_STEP_SUMMARY"/u);
});

test("deploy validation executes refusals and records valid manifests", async (t) => {
  const workflow = parse(await readFile(workflowFile, "utf8"));
  const step = workflow.jobs.record.steps.find(
    ({ name }) => name === "Validate ref and record image digests",
  );
  const receiptStep = workflow.jobs["record-dev-receipt"].steps.find(
    ({ run }) => run,
  );
  const directory = await mkdtemp(join(tmpdir(), "wasalx-deploy-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const bash =
    process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const options = {
    cwd: directory,
    env,
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  };
  const git = (...args) => {
    const result = spawnSync("git", args, options);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const release = "v1.2.3";
  const rc = "v1.2.3-rc.1";
  git("init", "--quiet", "--template=");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const commit = git("rev-parse", "HEAD");
  git("tag", release);
  git("tag", rc);
  git("remote", "add", "origin", ".");

  const digest = `sha256:${"a".repeat(64)}`;
  await mkdir(join(directory, "bin"));
  await mkdir(join(directory, "scripts", "release"), { recursive: true });
  await Promise.all([
    copyFile(
      manifestHelper,
      join(directory, "scripts", "release", "image-manifest.sh"),
    ),
    writeFile(join(directory, "validate.sh"), step.run),
    writeFile(join(directory, "receipt.sh"), receiptStep.run),
    writeFile(join(directory, "fixture-env"), 'export PATH="$PWD/bin:$PATH"\n'),
    writeFile(
      join(directory, "manifest.json"),
      JSON.stringify({
        commit,
        publicationComplete: true,
        images: {
          portal: { digest, pullReference: `ghcr.io/wasalx/portal@${digest}` },
        },
      }),
    ),
    writeFile(
      join(directory, "bin", "gh"),
      String.raw`#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> gh-calls
case "$1 $2" in
  'api repos/fixture/deploy-record/compare/${commit}...main') echo identical ;;
  'api repos/fixture/deploy-record/actions/runs/17/attempts/2')
    cat run.json
    ;;
  'api repos/fixture/deploy-record/actions/runs/18/attempts/1')
    cat newer-run.json
    ;;
  'api graphql')
    [[ "$3 $4" == '--input -' ]]
    request=$(cat)
    jq -e '.query | contains("nodes(ids: $ids)") and contains("... on Deployment") and contains("latestStatus")' <<< "$request" >/dev/null
    jq -c '.variables.ids' <<< "$request" >> status-batches.jsonl
    states=$(jq -n 'reduce inputs as $row ({}; .[input_filename] = $row.state)' status-*.json)
    jq --argjson states "$states" '
      .variables.ids | map(
        . as $node | $states["status-" + ltrimstr("node-") + ".json"] as $state
        | {id: $node, latestStatus: (if $state == null then null else {state: ($state | ascii_upcase)} end)}
      ) | {data: {nodes: .}}
      | if .data.nodes[-1].id != "node-41" then .
        elif env.BAD_BATCH == "partial" then .errors = [{message: "incomplete"}]
        elif env.BAD_BATCH == "missing" then del(.data.nodes[-1])
        elif env.BAD_BATCH == "null" then .data.nodes[-1] = null
        elif env.BAD_BATCH == "duplicate" then .data.nodes[-1] = .data.nodes[0]
        elif env.BAD_BATCH == "omitted" then del(.data.nodes[-1].latestStatus)
        elif env.BAD_BATCH == "unknown" then .data.nodes[-1].latestStatus.state = "UNKNOWN"
        else . end
    ' <<< "$request"
    ;;
  'api --method')
    case "$3 $6" in
      'GET repos/fixture/deploy-record/deployments')
        # Complete the newer workflow while the older one is waiting at its lookup.
        if [[ -v OVERLAP_NEWER_RECEIPT && "$GITHUB_RUN_ID" == 32 ]]; then
          DEV_RECEIPT_ID='${commit}-18-1' DEV_RECEIPT="$OVERLAP_NEWER_RECEIPT" \
            GITHUB_RUN_ID=33 GITHUB_STEP_SUMMARY=newer-summary DEV_CURRENT=true GITHUB_RUN_ATTEMPT=1 \
            "$BASH" --noprofile --norc -euo pipefail receipt.sh
        fi
        [[ "$4 $5" == "--paginate --slurp" && "$*" == *"-f environment=dev -f task=deploy:unattended"* ]]
        if [[ "$8" == "environment=dev" ]]; then
          [[ "$*" == *"-f per_page=100"* ]]
        fi
        jq -cs --arg scope "$8" '
          reverse | map({environment: "dev", task: "deploy:unattended", sha: "${commit}"} + .
            + {node_id: ("node-" + (.id | tostring))})
          | if ($scope | startswith("sha=")) and env.INCOMPLETE_SHA == "yes"
            then map(select(.id > 42)) else . end
          | if length == 0 then [[]]
            elif $scope == "environment=dev" and env.DEV_CURRENT == "true" then [range(0; length; 100) as $offset | .[$offset:($offset + 100)]]
            else map([.]) end
          | if $scope == "environment=dev" and env.DUPLICATE_DEPLOYMENT_PAGE == "yes" then . + [.[0]] else . end
          | if $scope == "environment=dev" and env.BAD_BATCH == "scope" then .[-1][-1].task = "other" else . end
        ' deployments.jsonl
        ;;
      'POST -')
        case "$4" in
          'repos/fixture/deploy-record/deployments')
            id=$((41 + $(wc -l < deployments.jsonl)))
            jq -c --argjson id "$id" '. + {id: $id}' >> deployments.jsonl
            printf '{"id":%s,"sha":"%s"}\n' "$id" '${commit}'
            ;;
          'repos/fixture/deploy-record/deployments/'*/statuses)
            id=$(basename "$(dirname "$4")")
            if [[ "$id" == 42 && -v FAIL_CURRENT_STATUS ]]; then
              cat >/dev/null
              exit 1
            fi
            tee "status-$id.json" >> "status-history-$id.jsonl"
            if jq -e '.state == "success" and .auto_inactive' "status-$id.json" >/dev/null; then
              for previous in status-*.json; do
                IFS=- read -r _ previous_id <<< "$(basename "$previous" .json)"
                if ((previous_id < id)) && jq -e '.state == "success"' "$previous" >/dev/null; then
                  printf '%s\n' '{"state":"inactive"}' > "$previous"
                fi
              done
            fi
            ;;
          *) exit 2 ;;
        esac
        ;;
      *) exit 2 ;;
    esac
    ;;
  'api --paginate')
    [[ "$4" =~ ^repos/fixture/deploy-record/deployments/(41|42|43)/statuses$ ]]
    id=$(basename "$(dirname "$4")")
    if [[ -v STATUS_PAGES ]]; then
      printf '%s\n' "$STATUS_PAGES"
    elif [[ -f "status-$id.json" ]]; then
      jq -cs '[.]' "status-$id.json"
    else
      echo '[[]]'
    fi
    ;;
  'api repos/fixture/deploy-record/deployments/'*'/statuses?per_page=1')
    id=$(basename "$(dirname "$2")")
    jq -cs '.' "status-$id.json"
    ;;
  'attestation verify')
    [[ "$3" == 'oci://ghcr.io/wasalx/portal@${digest}' && "$*" == *'--source-digest ${commit}' ]]
    if [[ -v PROVENANCE_ERROR && "$*" == *'/provenance/v1 '* ]]; then
      printf '%s\n' "$PROVENANCE_ERROR" >&2
      exit 1
    fi
    ;;
  'run list') echo 123 ;;
  'run view') echo 1 ;;
  'run download'|'release download')
    while [[ "$1" != --dir ]]; do shift; done
    cp manifest.json "$2/images-manifest.json"
    ;;
  *) echo 'Unexpected gh call' >&2; exit 2 ;;
esac
`,
      { mode: 0o755 },
    ),
  ]);

  const summary = join(directory, "summary");
  const ghCalls = join(directory, "gh-calls");
  const deployments = join(directory, "deployments.jsonl");
  const firstStatus = join(directory, "status-41.json");
  const secondStatus = join(directory, "status-42.json");
  const main = "refs/heads/main";
  const tag = (ref) => `refs/tags/${ref}`;
  const semicolon = "v1;touch semicolon-marker";
  const substitution = "v1$(touch substitution-marker)";
  const image = "ghcr.io/wasalx/portal@" + digest;
  const deployed = { run: 17, attempt: 2, result: "DEPLOYED", images: [image] };
  const greenRun = {
    id: 17,
    run_attempt: 2,
    status: "completed",
    conclusion: "success",
    head_sha: commit,
    head_repository: { full_name: "fixture/deploy-record" },
    head_branch: "main",
    event: "push",
    path: ".github/workflows/ci.yml",
  };
  const scenarios = [
    [
      "prod refuses an RC tag",
      "prod",
      rc,
      tag(rc),
      "Production refuses release candidate tags",
    ],
    [
      "prod refuses an uppercase RC tag",
      "prod",
      "v1.2.3-RC.1",
      tag("v1.2.3-RC.1"),
      "Production refuses release candidate tags",
    ],
    [
      "prod refuses dispatch from main",
      "prod",
      release,
      main,
      "Dispatch from the requested tag",
    ],
    [
      "prod refuses a mismatched dispatch tag",
      "prod",
      release,
      tag(rc),
      "Dispatch from the requested tag",
    ],
    [
      "stg refuses a final release tag",
      "stg",
      release,
      tag(release),
      "Staging requires a release candidate tag",
    ],
    [
      "prod refuses a shell separator in the ref",
      "prod",
      semicolon,
      tag(semicolon),
      "Expected a release tag",
    ],
    [
      "prod refuses command substitution in the ref",
      "prod",
      substitution,
      tag(substitution),
      "Expected a release tag",
    ],
    [
      "dev refuses a non-hex SHA",
      "dev",
      "g".repeat(40),
      main,
      "DEV requires a 40-hex commit SHA",
    ],
    [
      "dev refuses dispatch from a feature branch",
      "dev",
      commit,
      "refs/heads/feature",
      "Dispatch DEV from main",
    ],
    [
      "deploy refuses an empty environment",
      "",
      commit,
      main,
      "Unknown deployment environment",
    ],
    [
      "deploy refuses an unknown environment",
      "qa",
      commit,
      main,
      "Unknown deployment environment",
    ],
    ["dev records a main commit", "dev", commit.toUpperCase(), main],
    ["stg records a release candidate", "stg", rc, tag(rc)],
    ["prod records a final release", "prod", release, tag(release)],
    [
      "dev records an unattended deployment",
      "dev",
      commit,
      main,
      null,
      deployed,
    ],
    [
      "dev records a failed deployment without deactivating the healthy one",
      "dev",
      commit,
      main,
      null,
      { ...deployed, result: "ROLLED_BACK" },
    ],
    [
      "dev refuses a mismatched publication attempt",
      "dev",
      commit,
      main,
      null,
      deployed,
      { ...greenRun, run_attempt: 1 },
      1,
    ],
    [
      "stg refuses an unattended receipt",
      "stg",
      rc,
      tag(rc),
      "Unattended receipts require a dev dispatch from main",
      deployed,
    ],
    [
      "dev refuses an unattended receipt dispatched from a feature branch",
      "dev",
      commit,
      "refs/heads/feature",
      "Unattended receipts require a dev dispatch from main",
      deployed,
    ],
  ];

  for (const [reason, error] of [
    ["missing", "Error: HTTP 404: Not Found"],
    [
      "mismatched",
      `Error: expected SourceRepositoryDigest to be ${commit}, got ${"b".repeat(40)}`,
    ],
  ]) {
    for (const [environment, ref, dispatchRef] of [
      ["dev", commit, main],
      ["stg", rc, tag(rc)],
      ["prod", release, tag(release)],
    ]) {
      await t.test(`${environment} refuses ${reason} provenance`, async () => {
        await writeFile(summary, "");
        const result = spawnSync(
          bash,
          ["--noprofile", "--norc", "-euo", "pipefail", "validate.sh"],
          {
            ...options,
            env: {
              ...env,
              BASH_ENV: "./fixture-env",
              DEPLOY_ENVIRONMENT: environment,
              DEPLOY_REF: ref,
              GITHUB_REF: dispatchRef,
              GITHUB_REPOSITORY: "fixture/deploy-record",
              GITHUB_STEP_SUMMARY: "summary",
              PROVENANCE_ERROR: error,
              RUNNER_TEMP: ".",
            },
          },
        );
        assert.ifError(result.error);
        assert.equal(result.status, 65, result.stdout + result.stderr);
        assert.ok(result.stderr.includes(error), result.stderr);
        assert.equal(await readFile(summary, "utf8"), "");
      });
    }
  }

  for (const [
    name,
    environment,
    ref,
    dispatchRef,
    refusal,
    receipt,
    sourceRun = greenRun,
    status = 0,
  ] of scenarios) {
    await t.test(name, async (scenario) => {
      await Promise.all([
        writeFile(summary, ""),
        writeFile(ghCalls, ""),
        writeFile(deployments, ""),
        writeFile(firstStatus, ""),
        writeFile(secondStatus, ""),
        writeFile(join(directory, "run.json"), JSON.stringify(sourceRun)),
      ]);
      const script = receipt ? "receipt.sh" : "validate.sh";
      const args = ["--noprofile", "--norc", "-euo", "pipefail", script];
      const runOptions = {
        ...options,
        env: {
          ...env,
          BASH_ENV: "./fixture-env",
          DEPLOY_ENVIRONMENT: environment,
          DEPLOY_REF: ref,
          ...(receipt && {
            DEV_RECEIPT_ID: commit + "-17-2",
            DEV_RECEIPT: JSON.stringify(receipt),
          }),
          DEV_CURRENT: "false",
          GITHUB_REF: dispatchRef,
          GITHUB_REPOSITORY: "fixture/deploy-record",
          GITHUB_SERVER_URL: "https://github.example.invalid",
          GITHUB_RUN_ID: "31",
          GITHUB_STEP_SUMMARY: "summary",
          GIT_TRACE: "1",
          GH_TOKEN: "fixture",
          RUNNER_TEMP: ".",
        },
      };
      const result = spawnSync(bash, args, runOptions);
      assert.ifError(result.error);
      const diagnostic = result.stdout + result.stderr;
      const recorded = await readFile(summary, "utf8");
      if (refusal) {
        assert.ok(result.status > 0, diagnostic);
        assert.ok(
          diagnostic.split(/\r?\n/u).includes(`::error::${refusal}`),
          diagnostic,
        );
        assert.equal(await readFile(ghCalls, "utf8"), "");
        assert.doesNotMatch(
          result.stderr,
          /\btrace: /u,
          "Git must not run before refusal",
        );
        assert.equal(recorded, "");
        assert.equal(existsSync(join(directory, "semicolon-marker")), false);
        assert.equal(existsSync(join(directory, "substitution-marker")), false);
      } else {
        assert.equal(result.status, status, diagnostic);
        if (receipt) {
          const calls = await readFile(ghCalls, "utf8");
          assert.match(calls, /actions\/runs\/17\/attempts\/2/u);
          if (status !== 0) {
            assert.doesNotMatch(calls, /\bdeployments\b/u);
            assert.equal(recorded, "");
            return;
          }
          assert.ok(recorded.includes(`dev deployment ${receipt.result}`));
          assert.ok(recorded.includes(image));
          assert.ok(recorded.includes(commit));
          const original = {
            id: 41,
            ref: commit,
            environment: "dev",
            task: "deploy:unattended",
            auto_merge: false,
            required_contexts: [],
            production_environment: false,
            payload: { ...receipt, receipt_id: `${commit}-17-2` },
          };
          assert.deepEqual(
            JSON.parse(await readFile(deployments, "utf8")),
            original,
          );
          const healthy = receipt.result === "DEPLOYED";
          const originalStatus = {
            state: healthy ? "inactive" : "failure",
            description: receipt.result,
            log_url:
              "https://github.example.invalid/fixture/deploy-record/actions/runs/31",
            auto_inactive: false,
          };
          assert.deepEqual(
            JSON.parse(await readFile(firstStatus, "utf8")),
            originalStatus,
          );
          await writeFile(ghCalls, "");
          const replay = spawnSync(bash, args, runOptions);
          assert.ifError(replay.error);
          assert.equal(replay.status, 0, replay.stderr);
          assert.doesNotMatch(
            await readFile(ghCalls, "utf8"),
            /--method POST/u,
          );
          await writeFile(ghCalls, "");
          const conflict = spawnSync(bash, args, {
            ...runOptions,
            env: {
              ...runOptions.env,
              DEV_RECEIPT: JSON.stringify({
                ...receipt,
                images: [image.replace(/a{64}$/u, "b".repeat(64))],
              }),
            },
          });
          assert.ifError(conflict.error);
          assert.ok(conflict.status > 0, conflict.stderr);
          assert.match(conflict.stderr, /conflicting dev deployment receipt/u);
          assert.doesNotMatch(
            await readFile(ghCalls, "utf8"),
            /--method POST/u,
          );
          const replayPages = (pages) =>
            spawnSync(bash, args, {
              ...runOptions,
              env: {
                ...runOptions.env,
                STATUS_PAGES:
                  typeof pages === "string" ? pages : JSON.stringify(pages),
              },
            });
          const badHistories = healthy
            ? [
                ["missing response", ""],
                ["multiple responses", "[[]]\n[[]]"],
                ["no pages", []],
                ["non-array page", [{}]],
                ["oversized page", [Array(101).fill(originalStatus)]],
                ["empty later page", [[originalStatus], []]],
                ["null row", [[null]]],
                ["scalar row", [["success"]]],
                ["missing state", [[{}]]],
                ["unknown state", [[{ state: "other" }]]],
                ["pending state", [[{ state: "pending" }]]],
                ["contradictory failure", [[{ state: "failure" }]]],
                [
                  "invalid description",
                  [[{ state: "success", description: 1 }]],
                ],
                ["invalid status ID", [[{ id: 0, state: "success" }]]],
                ["malformed later row", [[originalStatus], [{}]]],
                [
                  "repeated status ID",
                  [
                    [{ id: 7, ...originalStatus }],
                    [{ id: 7, state: "success" }],
                  ],
                ],
              ]
            : [
                ["success on a rollback", [[{ state: "success" }]]],
                [
                  "conflicting failure outcome",
                  [[{ state: "failure", description: "DEPLOY_FAILED" }]],
                ],
                ["malformed rollback history", [[originalStatus], [{}]]],
              ];
          for (const [label, pages] of badHistories) {
            await scenario.test(
              `rejects ambiguous status history before writing: ${label}`,
              async () => {
                await Promise.all([
                  writeFile(ghCalls, ""),
                  writeFile(summary, ""),
                ]);
                const invalid = replayPages(pages);
                assert.ifError(invalid.error);
                const calls = await readFile(ghCalls, "utf8");
                assert.match(calls, /deployments\/41\/statuses/u);
                assert.doesNotMatch(calls, /--method POST/u);
                assert.ok(invalid.status > 0, invalid.stderr);
                assert.match(
                  invalid.stderr,
                  /invalid DEV deployment status history/u,
                );
                assert.equal(await readFile(summary, "utf8"), "");
              },
            );
          }
          await scenario.test(
            `completes a genuinely statusless ${receipt.result} receipt exactly once`,
            async () => {
              await Promise.all([
                writeFile(ghCalls, ""),
                writeFile(firstStatus, ""),
              ]);
              for (let index = 0; index < 2; index++) {
                const attempt = spawnSync(bash, args, runOptions);
                assert.ifError(attempt.error);
                assert.equal(attempt.status, 0, attempt.stderr);
              }
              const calls = await readFile(ghCalls, "utf8");
              assert.deepEqual(calls.match(/--method POST .+/gu), [
                "--method POST repos/fixture/deploy-record/deployments/41/statuses --input -",
              ]);
              assert.deepEqual(
                JSON.parse(await readFile(firstStatus, "utf8")),
                originalStatus,
              );
            },
          );
          if (healthy) {
            await scenario.test(
              "replays valid status pages across verified cutovers without writing",
              async () => {
                await writeFile(ghCalls, "");
                const attempt = replayPages([
                  [{ state: "inactive", id: 8 }],
                  [{ state: "success", id: 7 }],
                ]);
                assert.ifError(attempt.error);
                assert.equal(attempt.status, 0, attempt.stderr);
                assert.doesNotMatch(
                  await readFile(ghCalls, "utf8"),
                  /--method POST/u,
                );
              },
            );
            const invalidPayloads = [
              [
                "missing outcome",
                { result: undefined },
                /invalid stored dev deployment receipt outcome/u,
              ],
              [
                "unknown outcome",
                { result: "UNRECOGNIZED" },
                /invalid stored dev deployment receipt outcome/u,
              ],
              [
                "wrong run",
                { result: "ROLLED_BACK", run: 18 },
                /invalid stored dev deployment receipt/u,
              ],
              [
                "wrong attempt",
                { result: "ROLLED_BACK", attempt: 1 },
                /invalid stored dev deployment receipt/u,
              ],
              [
                "invalid digest",
                { result: "ROLLED_BACK", images: ["invalid"] },
                /invalid stored dev deployment receipt/u,
              ],
              [
                "two digests for one image",
                {
                  result: "ROLLED_BACK",
                  images: [image, image.replace(/a{64}$/u, "b".repeat(64))],
                },
                /invalid stored dev deployment receipt/u,
              ],
            ];
            for (const [label, changes, diagnostic] of invalidPayloads) {
              for (const hasExactReceipt of [false, true]) {
                const suffix = hasExactReceipt
                  ? " alongside an exact replay"
                  : " before creating a deployment";
                await scenario.test(
                  `rejects stored receipt with ${label}${suffix}`,
                  async () => {
                    const invalid = {
                      id: 40,
                      payload: { ...original.payload, ...changes },
                    };
                    const rows = hasExactReceipt
                      ? [
                          {
                            ...invalid,
                            payload: JSON.stringify(invalid.payload),
                          },
                          original,
                        ]
                      : [invalid];
                    const history =
                      rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
                    await Promise.all([
                      writeFile(deployments, history),
                      writeFile(ghCalls, ""),
                      writeFile(summary, ""),
                      writeFile(firstStatus, JSON.stringify(originalStatus)),
                    ]);
                    const refusal = spawnSync(bash, args, runOptions);
                    assert.ifError(refusal.error);
                    const calls = await readFile(ghCalls, "utf8");
                    assert.match(calls, /--method GET .*\/deployments/u);
                    assert.doesNotMatch(calls, /--method POST/u);
                    assert.ok(refusal.status > 0, refusal.stderr);
                    assert.match(refusal.stderr, diagnostic);
                    assert.equal(await readFile(deployments, "utf8"), history);
                    assert.equal(await readFile(summary, "utf8"), "");
                  },
                );
              }
            }
            for (const samePayload of [true, false]) {
              for (const hasExactReceipt of [false, true]) {
                const kind = samePayload ? "identical" : "conflicting";
                const context = hasExactReceipt
                  ? "alongside an exact replay"
                  : "before a new outcome";
                await scenario.test(
                  `rejects ${kind} duplicate rollbacks ${context}`,
                  async () => {
                    const rollback = {
                      ...original.payload,
                      result: "ROLLED_BACK",
                    };
                    const other = samePayload
                      ? rollback
                      : {
                          ...rollback,
                          images: [image.replace(/a{64}$/u, "b".repeat(64))],
                        };
                    const rows = [
                      { id: 39, payload: rollback },
                      { id: 40, payload: JSON.stringify(other) },
                    ];
                    if (hasExactReceipt) rows.push(original);
                    const history =
                      rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
                    await Promise.all([
                      writeFile(deployments, history),
                      writeFile(ghCalls, ""),
                      writeFile(summary, ""),
                      writeFile(firstStatus, JSON.stringify(originalStatus)),
                    ]);
                    const refusal = spawnSync(bash, args, runOptions);
                    assert.ifError(refusal.error);
                    const calls = await readFile(ghCalls, "utf8");
                    assert.match(calls, /--method GET .*\/deployments/u);
                    assert.doesNotMatch(calls, /--method POST/u);
                    assert.ok(refusal.status > 0, refusal.stderr);
                    assert.match(
                      refusal.stderr,
                      /duplicate stored dev deployment receipt outcome/u,
                    );
                    assert.equal(await readFile(deployments, "utf8"), history);
                  },
                );
              }
            }
          }
          if (receipt.result === "ROLLED_BACK") {
            const legacyImages = ["zammad", "zammad-nginx"].map(
              (name) => `ghcr.io/wasalx/${name}@${digest}`,
            );
            const canonicalImages = [...legacyImages].sort();
            const withImages = (images) =>
              spawnSync(bash, args, {
                ...runOptions,
                env: {
                  ...runOptions.env,
                  DEV_RECEIPT: JSON.stringify({ ...receipt, images }),
                },
              });
            await scenario.test(
              "replays legacy image reference order without writes",
              async () => {
                const legacy = {
                  ...original,
                  payload: { ...original.payload, images: legacyImages },
                };
                const history = JSON.stringify(legacy) + "\n";
                const status = JSON.stringify(originalStatus);
                try {
                  await Promise.all([
                    writeFile(deployments, history),
                    writeFile(ghCalls, ""),
                    writeFile(firstStatus, status),
                  ]);
                  const replay = withImages(canonicalImages);
                  assert.ifError(replay.error);
                  assert.equal(replay.status, 0, replay.stderr);
                  for (const differentImages of [
                    [
                      canonicalImages[0],
                      canonicalImages[1].replace(/a{64}$/u, "b".repeat(64)),
                    ],
                    [
                      canonicalImages[0],
                      canonicalImages[0],
                      canonicalImages[1],
                    ],
                  ]) {
                    const conflict = withImages(differentImages);
                    assert.ifError(conflict.error);
                    assert.ok(conflict.status > 0, conflict.stderr);
                    assert.match(
                      conflict.stderr,
                      /conflicting dev deployment receipt/u,
                    );
                  }
                  assert.doesNotMatch(
                    await readFile(ghCalls, "utf8"),
                    /--method POST/u,
                  );
                  assert.equal(await readFile(deployments, "utf8"), history);
                  assert.equal(await readFile(firstStatus, "utf8"), status);
                } finally {
                  await writeFile(deployments, JSON.stringify(original) + "\n");
                }
              },
            );
            await scenario.test(
              "stores new receipts in complete image reference order",
              async () => {
                try {
                  await Promise.all([
                    writeFile(deployments, ""),
                    writeFile(firstStatus, ""),
                  ]);
                  const fresh = withImages(legacyImages);
                  assert.ifError(fresh.error);
                  assert.equal(fresh.status, 0, fresh.stderr);
                  const stored = JSON.parse(
                    await readFile(deployments, "utf8"),
                  );
                  assert.deepEqual(stored.payload.images, canonicalImages);
                } finally {
                  await Promise.all([
                    writeFile(deployments, JSON.stringify(original) + "\n"),
                    writeFile(firstStatus, JSON.stringify(originalStatus)),
                  ]);
                }
              },
            );
            await scenario.test(
              "records a later DEPLOYED result for the same CI attempt",
              async () => {
                const laterOptions = {
                  ...runOptions,
                  env: {
                    ...runOptions.env,
                    DEV_RECEIPT: JSON.stringify(deployed),
                    GITHUB_RUN_ID: "32",
                  },
                };
                await writeFile(summary, "");
                const later = spawnSync(bash, args, laterOptions);
                assert.ifError(later.error);
                assert.equal(later.status, 0, later.stderr);
                assert.match(
                  await readFile(summary, "utf8"),
                  /dev deployment DEPLOYED[\s\S]*Deployment 42/u,
                );
                const rows = (await readFile(deployments, "utf8"))
                  .trimEnd()
                  .split("\n")
                  .map((row) => JSON.parse(row));
                assert.deepEqual(rows, [
                  original,
                  {
                    ...original,
                    id: 42,
                    payload: { ...original.payload, result: "DEPLOYED" },
                  },
                ]);
                assert.deepEqual(
                  JSON.parse(await readFile(firstStatus, "utf8")),
                  originalStatus,
                );
                assert.deepEqual(
                  JSON.parse(await readFile(secondStatus, "utf8")),
                  {
                    state: "inactive",
                    description: "DEPLOYED",
                    log_url:
                      "https://github.example.invalid/fixture/deploy-record/actions/runs/32",
                    auto_inactive: false,
                  },
                );
                await writeFile(ghCalls, "");
                for (const receiptOptions of [runOptions, laterOptions]) {
                  const duplicate = spawnSync(bash, args, receiptOptions);
                  assert.ifError(duplicate.error);
                  assert.equal(duplicate.status, 0, duplicate.stderr);
                }
                const calls = await readFile(ghCalls, "utf8");
                assert.doesNotMatch(calls, /--method POST/u);
                assert.deepEqual(calls.match(/deployments\/\d+\/statuses/gu), [
                  "deployments/41/statuses",
                  "deployments/42/statuses",
                ]);
              },
            );
            const newer = { ...deployed, run: 18, attempt: 1 };
            const newerOptions = {
              ...runOptions,
              env: {
                ...runOptions.env,
                DEV_RECEIPT_ID: `${commit}-18-1`,
                DEV_RECEIPT: JSON.stringify(newer),
                GITHUB_RUN_ID: "33",
              },
            };
            const markCurrent = (
              { env: receiptEnv, ...receiptOptions },
              extraEnv = {},
            ) =>
              spawnSync(bash, args, {
                ...receiptOptions,
                env: {
                  ...receiptEnv,
                  DEV_CURRENT: "true",
                  GITHUB_RUN_ATTEMPT: "1",
                  ...extraEnv,
                },
              });
            await scenario.test(
              "dispatches only the documented projection of a retained DEV record",
              async () => {
                const retained = {
                  version: 1,
                  id: `${commit}-17-2`,
                  commit,
                  previousCommit: "b".repeat(40),
                  tree: "c".repeat(40),
                  manifestDigest: digest,
                  ...deployed,
                  observedAt: "2026-01-01T00:00:00Z",
                };
                await Promise.all([
                  writeFile(ghCalls, ""),
                  writeFile(deployments, ""),
                  writeFile(firstStatus, ""),
                ]);
                const full = markCurrent(runOptions, {
                  DEV_RECEIPT: JSON.stringify(retained),
                });
                assert.ifError(full.error);
                assert.ok(full.status > 0);
                assert.match(full.stderr, /invalid dev receipt/u);
                assert.equal(await readFile(ghCalls, "utf8"), "");
                const delivery = await readFile(deliveryFile, "utf8");
                const filter = delivery.match(
                  /jq -c '(\{[a-z, ]+\})' "\$record"/u,
                )?.[1];
                assert.ok(filter, "missing retained record projection");
                const projected = spawnSync("jq", ["-c", filter], {
                  ...options,
                  input: JSON.stringify(retained),
                });
                assert.ifError(projected.error);
                assert.equal(projected.status, 0, projected.stderr);
                assert.deepEqual(JSON.parse(projected.stdout), deployed);
                const accepted = markCurrent(runOptions, {
                  DEPLOY_REF: retained.commit,
                  DEV_RECEIPT_ID: retained.id,
                  DEV_RECEIPT: projected.stdout.trim(),
                });
                assert.ifError(accepted.error);
                assert.equal(accepted.status, 0, accepted.stderr);
                assert.deepEqual(
                  JSON.parse(await readFile(deployments, "utf8")).payload,
                  { ...deployed, receipt_id: retained.id },
                );
              },
            );
            for (const interrupted of [false, true]) {
              const name = interrupted
                ? "recovers a partially recorded verified cutover"
                : "keeps one active deployment across verified cutovers";
              await scenario.test(name, async () => {
                const first = {
                  ...runOptions,
                  env: {
                    ...runOptions.env,
                    DEV_RECEIPT: JSON.stringify(deployed),
                  },
                };
                await Promise.all([
                  writeFile(deployments, ""),
                  writeFile(firstStatus, ""),
                  writeFile(secondStatus, ""),
                  writeFile(join(directory, "status-history-41.jsonl"), ""),
                  writeFile(
                    join(directory, "newer-run.json"),
                    JSON.stringify({ ...greenRun, id: 18, run_attempt: 1 }),
                  ),
                ]);
                const current = markCurrent(first);
                assert.ifError(current.error);
                assert.equal(current.status, 0, current.stderr);
                assert.equal(
                  JSON.parse(await readFile(firstStatus, "utf8")).state,
                  "success",
                );
                if (interrupted) {
                  await Promise.all([
                    writeFile(ghCalls, ""),
                    writeFile(summary, ""),
                  ]);
                  const failed = markCurrent(newerOptions, {
                    FAIL_CURRENT_STATUS: "yes",
                  });
                  assert.ifError(failed.error);
                  assert.ok(failed.status > 0, failed.stderr);
                  assert.equal(
                    JSON.parse(await readFile(firstStatus, "utf8")).state,
                    "inactive",
                  );
                  assert.equal(await readFile(secondStatus, "utf8"), "");
                  assert.equal(await readFile(summary, "utf8"), "");
                  const calls = await readFile(ghCalls, "utf8");
                  assert.deepEqual(
                    calls.match(/deployments\/\d+\/statuses --input -/gu),
                    [
                      "deployments/41/statuses --input -",
                      "deployments/42/statuses --input -",
                    ],
                  );
                  await writeFile(ghCalls, "");
                }
                const next = markCurrent(newerOptions);
                assert.ifError(next.error);
                assert.equal(next.status, 0, next.stderr);
                if (interrupted) {
                  const calls = await readFile(ghCalls, "utf8");
                  assert.doesNotMatch(
                    calls,
                    /--method POST .*\/deployments --input/u,
                  );
                  assert.deepEqual(
                    calls.match(/deployments\/\d+\/statuses --input -/gu),
                    ["deployments/42/statuses --input -"],
                  );
                }
                assert.equal(
                  JSON.parse(await readFile(firstStatus, "utf8")).state,
                  "inactive",
                );
                assert.equal(
                  JSON.parse(await readFile(secondStatus, "utf8")).state,
                  "success",
                );
                const statusHistory = (
                  await readFile(
                    join(directory, "status-history-41.jsonl"),
                    "utf8",
                  )
                )
                  .trim()
                  .split("\n")
                  .map((row) => JSON.parse(row));
                assert.deepEqual(
                  statusHistory.map(({ state }) => state),
                  ["success", "inactive"],
                );
                await writeFile(ghCalls, "");
                const replay = markCurrent(newerOptions);
                assert.ifError(replay.error);
                assert.equal(replay.status, 0, replay.stderr);
                assert.doesNotMatch(
                  await readFile(ghCalls, "utf8"),
                  /--method POST/u,
                );
                const restored = markCurrent(first, { GITHUB_RUN_ID: "34" });
                assert.ifError(restored.error);
                assert.equal(restored.status, 0, restored.stderr);
                assert.equal(
                  JSON.parse(await readFile(firstStatus, "utf8")).state,
                  "success",
                );
                assert.equal(
                  JSON.parse(await readFile(secondStatus, "utf8")).state,
                  "inactive",
                );
              });
            }
            await scenario.test(
              "refuses ambiguous deployment pages and a stale cutover dispatch",
              async () => {
                await writeFile(ghCalls, "");
                const ambiguous = markCurrent(newerOptions, {
                  DUPLICATE_DEPLOYMENT_PAGE: "yes",
                });
                assert.ifError(ambiguous.error);
                assert.ok(ambiguous.status > 0, ambiguous.stderr);
                assert.match(
                  ambiguous.stderr,
                  /ambiguous DEV deployment history/u,
                );
                const stale = markCurrent(newerOptions, {
                  GITHUB_RUN_ATTEMPT: "2",
                });
                assert.ifError(stale.error);
                assert.ok(stale.status > 0, stale.stderr);
                assert.match(stale.stderr, /requires a fresh dispatch/u);
                const rollback = markCurrent(runOptions);
                assert.ifError(rollback.error);
                assert.ok(rollback.status > 0, rollback.stderr);
                assert.match(rollback.stderr, /requires a fresh dispatch/u);
                assert.doesNotMatch(
                  await readFile(ghCalls, "utf8"),
                  /--method POST/u,
                );
              },
            );
            const batchLog = join(directory, "status-batches.jsonl");
            const history = Array.from({ length: 102 }, (_, index) => ({
              ...original,
              id: 41 + index,
              payload:
                index === 101
                  ? { ...newer, receipt_id: `${commit}-18-1` }
                  : {
                      ...deployed,
                      run: 100 + index,
                      receipt_id: `${commit}-${100 + index}-2`,
                    },
            }));
            const seedHistory = async (rows) => {
              await Promise.all([
                writeFile(
                  deployments,
                  rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
                ),
                writeFile(ghCalls, ""),
                writeFile(batchLog, ""),
                ...rows.map(({ id }) =>
                  writeFile(
                    join(directory, `status-${id}.json`),
                    JSON.stringify({
                      state: id === 41 || id === 43 ? "success" : "inactive",
                    }),
                  ),
                ),
              ]);
            };
            const submitOutcome = (result, images, current = false) => {
              const options = {
                ...runOptions,
                env: {
                  ...runOptions.env,
                  DEV_RECEIPT: JSON.stringify({ ...receipt, result, images }),
                },
              };
              return current
                ? markCurrent(options)
                : spawnSync(bash, args, options);
            };
            const rejectImageConflict = async (
              rows,
              result,
              images,
              current = false,
            ) => {
              await seedHistory(rows);
              await Promise.all([
                writeFile(firstStatus, JSON.stringify(originalStatus)),
                writeFile(summary, ""),
              ]);
              const before = await readFile(deployments, "utf8");
              const invalid = submitOutcome(result, images, current);
              assert.ifError(invalid.error);
              const calls = await readFile(ghCalls, "utf8");
              assert.match(calls, /--method GET .*\/deployments/u);
              assert.doesNotMatch(calls, /--method POST/u);
              assert.ok(invalid.status > 0, invalid.stderr);
              assert.match(
                invalid.stderr,
                /conflicting dev deployment receipt images/u,
              );
              assert.equal(await readFile(deployments, "utf8"), before);
              assert.equal(await readFile(summary, "utf8"), "");
            };
            const changed = [image.replace(/a{64}$/u, "b".repeat(64))];
            await scenario.test(
              "only a gate failure may omit verified images",
              async () => {
                await Promise.all([
                  writeFile(deployments, ""),
                  writeFile(ghCalls, ""),
                  writeFile(summary, ""),
                ]);
                for (const outcome of [
                  "DEPLOYED",
                  "DEPLOY_FAILED",
                  "ROLLED_BACK",
                  "RECOVERY_REQUIRED",
                ]) {
                  const invalid = submitOutcome(outcome, []);
                  assert.ifError(invalid.error);
                  assert.ok(invalid.status > 0, invalid.stderr);
                  assert.match(invalid.stderr, /invalid dev receipt/u);
                }
                assert.equal(await readFile(ghCalls, "utf8"), "");
                assert.equal(await readFile(summary, "utf8"), "");
              },
            );
            for (const current of [false, true]) {
              const action = current ? "reconciliation" : "ordinary recording";
              await scenario.test(
                `${action} rejects two digests for one image on first receipt`,
                async () => {
                  await Promise.all([
                    writeFile(deployments, ""),
                    writeFile(ghCalls, ""),
                    writeFile(summary, ""),
                  ]);
                  const images = current
                    ? [...changed, image]
                    : [image, ...changed];
                  const invalid = submitOutcome("DEPLOYED", images, current);
                  assert.ifError(invalid.error);
                  assert.ok(invalid.status > 0, invalid.stderr);
                  assert.match(invalid.stderr, /invalid dev receipt/u);
                  assert.equal(await readFile(ghCalls, "utf8"), "");
                  assert.equal(await readFile(deployments, "utf8"), "");
                  assert.equal(await readFile(summary, "utf8"), "");
                },
              );
            }
            for (const current of [false, true]) {
              for (const exact of [false, true]) {
                const action = current
                  ? "reconciliation"
                  : "ordinary recording";
                const context = exact
                  ? "alongside an exact success"
                  : "before a new success";
                await scenario.test(
                  `${action} rejects later-page rollback image conflict ${context}`,
                  async () => {
                    const rows = history.slice(0, current ? 101 : 2);
                    // The newest-first API returns this rollback on the last page.
                    rows[0] = {
                      ...original,
                      payload: exact
                        ? JSON.stringify(original.payload)
                        : original.payload,
                    };
                    if (exact)
                      rows[1] = {
                        ...rows[1],
                        payload: {
                          ...original.payload,
                          result: "DEPLOYED",
                          images: changed,
                        },
                      };
                    await rejectImageConflict(
                      rows,
                      "DEPLOYED",
                      changed,
                      current,
                    );
                  },
                );
              }
            }
            await scenario.test(
              "rejects inconsistent stored images even when the incoming gate has no images",
              async () => {
                const failure = {
                  ...original,
                  id: 42,
                  payload: {
                    ...original.payload,
                    result: "DEPLOY_FAILED",
                    images: changed,
                  },
                };
                await rejectImageConflict(
                  [original, failure],
                  "GATE_FAILED",
                  [],
                );
              },
            );
            await scenario.test(
              "rejects changed image multiplicity across outcomes",
              async () => {
                await rejectImageConflict([original], "RECOVERY_REQUIRED", [
                  image,
                  image,
                ]);
              },
            );
            await scenario.test(
              "rejects a different image name with the same digest across outcomes",
              async () => {
                await rejectImageConflict([original], "DEPLOYED", [
                  legacyImages[0],
                ]);
              },
            );
            await scenario.test(
              "rejects different verified images on a gate failure",
              async () => {
                await rejectImageConflict([original], "GATE_FAILED", changed);
              },
            );
            await scenario.test(
              "accepts an empty gate and reordered equivalent images across rollback and success",
              async () => {
                const rollback = {
                  ...original,
                  payload: { ...original.payload, images: legacyImages },
                };
                await seedHistory([rollback]);
                const thirdStatus = join(directory, "status-43.json");
                await Promise.all([
                  writeFile(firstStatus, JSON.stringify(originalStatus)),
                  writeFile(secondStatus, ""),
                  writeFile(thirdStatus, ""),
                ]);
                const gate = submitOutcome("GATE_FAILED", []);
                assert.ifError(gate.error);
                assert.equal(gate.status, 0, gate.stderr);
                const success = submitOutcome("DEPLOYED", canonicalImages);
                assert.ifError(success.error);
                assert.equal(success.status, 0, success.stderr);
                const current = submitOutcome("DEPLOYED", legacyImages, true);
                assert.ifError(current.error);
                assert.equal(current.status, 0, current.stderr);
                const stored = (await readFile(deployments, "utf8"))
                  .trim()
                  .split("\n")
                  .map((row) => JSON.parse(row).payload);
                assert.deepEqual(stored, [
                  rollback.payload,
                  { ...original.payload, result: "GATE_FAILED", images: [] },
                  {
                    ...original.payload,
                    result: "DEPLOYED",
                    images: canonicalImages,
                  },
                ]);
                assert.deepEqual(
                  JSON.parse(await readFile(firstStatus, "utf8")),
                  originalStatus,
                );
                assert.equal(
                  JSON.parse(await readFile(thirdStatus, "utf8")).state,
                  "success",
                );
                await writeFile(ghCalls, "");
                const replay = submitOutcome("GATE_FAILED", []);
                assert.ifError(replay.error);
                assert.equal(replay.status, 0, replay.stderr);
                assert.doesNotMatch(
                  await readFile(ghCalls, "utf8"),
                  /--method POST/u,
                );
              },
            );
            for (const current of [false, true]) {
              for (const exact of [false, true]) {
                const action = current
                  ? "reconciliation"
                  : "ordinary recording";
                const context = exact
                  ? "alongside an exact match"
                  : "without an exact match";
                const target = history.at(-1).payload;
                for (const [field, change] of [
                  ["receipt ID", { receipt_id: original.payload.receipt_id }],
                  ["attempt", { attempt: 2 }],
                ]) {
                  await scenario.test(
                    `${action} rejects a later-page mismatched ${field} ${context}`,
                    async () => {
                      // The first stored row is on the last page in reverse chronological order.
                      const rows = history.slice(0, current ? 101 : 2);
                      const mismatch = {
                        ...target,
                        ...change,
                        result: exact ? "ROLLED_BACK" : "DEPLOYED",
                      };
                      rows[0] = {
                        ...rows[0],
                        payload: exact ? JSON.stringify(mismatch) : mismatch,
                      };
                      if (exact) rows[1] = { ...rows[1], payload: target };
                      await seedHistory(rows);
                      const invalid = current
                        ? markCurrent(newerOptions)
                        : spawnSync(bash, args, newerOptions);
                      assert.ifError(invalid.error);
                      assert.doesNotMatch(
                        await readFile(ghCalls, "utf8"),
                        /--method POST/u,
                      );
                      assert.ok(invalid.status > 0, invalid.stderr);
                      assert.match(
                        invalid.stderr,
                        /invalid stored dev deployment receipt/u,
                      );
                    },
                  );
                }
              }
            }
            for (const description of [undefined, null, "Verified cutover"]) {
              await scenario.test(
                `ordinary replay preserves reconciled success with description ${description}`,
                async () => {
                  await seedHistory([{ ...history.at(-1), id: 41 }]);
                  const success = JSON.stringify({
                    state: "success",
                    description,
                  });
                  await writeFile(firstStatus, success);
                  const current = markCurrent(newerOptions);
                  assert.ifError(current.error);
                  assert.equal(current.status, 0, current.stderr);
                  const ordinary = spawnSync(bash, args, newerOptions);
                  assert.ifError(ordinary.error);
                  assert.equal(ordinary.status, 0, ordinary.stderr);
                  const calls = await readFile(ghCalls, "utf8");
                  assert.match(calls, /api graphql/u);
                  assert.match(calls, /deployments\/41\/statuses/u);
                  assert.doesNotMatch(calls, /--method POST/u);
                  assert.equal(await readFile(firstStatus, "utf8"), success);
                },
              );
            }
            await scenario.test(
              "recovers a statusless target on a later page when a SHA lookup would omit it",
              async () => {
                const rows = history.slice(0, -1);
                rows[0] = {
                  ...rows[0],
                  payload: JSON.stringify(history.at(-1).payload),
                };
                await seedHistory(rows);
                await writeFile(firstStatus, "");
                const before = await readFile(deployments, "utf8");
                const current = markCurrent(newerOptions, {
                  INCOMPLETE_SHA: "yes",
                });
                assert.ifError(current.error);
                assert.equal(current.status, 0, current.stderr);
                const calls = await readFile(ghCalls, "utf8");
                assert.doesNotMatch(
                  calls,
                  /--method POST .*\/deployments --input/u,
                );
                assert.equal(await readFile(deployments, "utf8"), before);
                assert.equal(
                  JSON.parse(await readFile(firstStatus, "utf8")).state,
                  "success",
                );
                assert.equal(
                  calls.match(/--method GET .*\/deployments /gu)?.length,
                  1,
                );
              },
            );
            for (const result of ["DEPLOYED", "ROLLED_BACK"]) {
              await scenario.test(
                `rejects later-page duplicate ${result} outcomes omitted by a SHA lookup`,
                async () => {
                  const rows = [...history];
                  const duplicate = { ...rows.at(-1).payload, result };
                  rows[0] = { ...rows[0], payload: duplicate };
                  if (result === "ROLLED_BACK")
                    rows[1] = {
                      ...rows[1],
                      payload: JSON.stringify(duplicate),
                    };
                  await seedHistory(rows);
                  const invalid = markCurrent(newerOptions, {
                    INCOMPLETE_SHA: "yes",
                  });
                  assert.ifError(invalid.error);
                  assert.ok(invalid.status > 0, invalid.stderr);
                  assert.match(
                    invalid.stderr,
                    /duplicate stored dev deployment receipt outcome/u,
                  );
                  assert.doesNotMatch(
                    await readFile(ghCalls, "utf8"),
                    /--method POST/u,
                  );
                },
              );
            }
            await scenario.test(
              "refuses an exact receipt attached to a different deployment commit",
              async () => {
                await seedHistory([{ ...history.at(-1), sha: "b".repeat(40) }]);
                const invalid = markCurrent(newerOptions);
                assert.ifError(invalid.error);
                assert.ok(invalid.status > 0, invalid.stderr);
                assert.match(
                  invalid.stderr,
                  /invalid stored dev deployment receipt/u,
                );
                assert.doesNotMatch(
                  await readFile(ghCalls, "utf8"),
                  /--method POST/u,
                );
              },
            );
            await scenario.test(
              "bounds latest status reads by page and retires a later-page success",
              async () => {
                await seedHistory(history);
                const current = markCurrent(newerOptions);
                assert.ifError(current.error);
                assert.equal(current.status, 0, current.stderr);
                const calls = await readFile(ghCalls, "utf8");
                assert.deepEqual(
                  calls.match(/deployments\/\d+\/statuses --input -/gu),
                  [
                    "deployments/43/statuses --input -",
                    "deployments/41/statuses --input -",
                    "deployments/142/statuses --input -",
                  ],
                );
                assert.equal(
                  JSON.parse(await readFile(firstStatus, "utf8")).state,
                  "inactive",
                );
                assert.equal(
                  JSON.parse(
                    await readFile(join(directory, "status-142.json"), "utf8"),
                  ).state,
                  "success",
                );
                assert.equal(
                  calls.match(/statuses\?per_page=1/gu)?.length ?? 0,
                  0,
                );
                const batches = (await readFile(batchLog, "utf8"))
                  .trim()
                  .split("\n")
                  .map((line) => JSON.parse(line));
                const ids = history.map(({ id }) => `node-${id}`).reverse();
                assert.deepEqual(batches, [ids.slice(0, 100), ids.slice(100)]);
                await Promise.all([
                  writeFile(ghCalls, ""),
                  writeFile(batchLog, ""),
                ]);
                const replay = markCurrent(newerOptions);
                assert.ifError(replay.error);
                assert.equal(replay.status, 0, replay.stderr);
                assert.doesNotMatch(
                  await readFile(ghCalls, "utf8"),
                  /--method POST|statuses\?per_page=1/u,
                );
                assert.equal(
                  (await readFile(batchLog, "utf8")).trim().split("\n").length,
                  2,
                );
              },
            );
            for (const fault of [
              "partial",
              "missing",
              "null",
              "duplicate",
              "omitted",
              "unknown",
              "scope",
            ]) {
              await scenario.test(
                `rejects ${fault} deployment batch data before any writes`,
                async () => {
                  await seedHistory(
                    history.slice(0, fault === "partial" ? 101 : 3),
                  );
                  const invalid = markCurrent(newerOptions, {
                    BAD_BATCH: fault,
                  });
                  assert.ifError(invalid.error);
                  assert.ok(invalid.status > 0, invalid.stderr);
                  assert.doesNotMatch(
                    await readFile(ghCalls, "utf8"),
                    /--method POST/u,
                  );
                },
              );
            }
            for (const overlap of [false, true]) {
              const order = overlap
                ? "with overlapping receipt workflows"
                : "after the newer receipt is recorded";
              await scenario.test(
                `preserves the newer success ${order}`,
                async () => {
                  const historicalStatus = join(directory, "status-43.json");
                  await Promise.all([
                    writeFile(deployments, JSON.stringify(original) + "\n"),
                    writeFile(firstStatus, JSON.stringify(originalStatus)),
                    writeFile(secondStatus, ""),
                    writeFile(historicalStatus, ""),
                    writeFile(ghCalls, ""),
                    writeFile(
                      join(directory, "newer-run.json"),
                      JSON.stringify({ ...greenRun, id: 18, run_attempt: 1 }),
                    ),
                  ]);
                  if (!overlap) {
                    const latest = markCurrent(newerOptions);
                    assert.ifError(latest.error);
                    assert.equal(latest.status, 0, latest.stderr);
                  }
                  const historical = spawnSync(bash, args, {
                    ...runOptions,
                    env: {
                      ...runOptions.env,
                      DEV_RECEIPT: JSON.stringify(deployed),
                      GITHUB_RUN_ID: "32",
                      ...(overlap && {
                        OVERLAP_NEWER_RECEIPT: JSON.stringify(newer),
                      }),
                    },
                  });
                  assert.ifError(historical.error);
                  assert.equal(historical.status, 0, historical.stderr);
                  assert.equal(
                    JSON.parse(await readFile(secondStatus, "utf8")).state,
                    "success",
                    "The newer success must stay active",
                  );
                  assert.deepEqual(
                    JSON.parse(await readFile(historicalStatus, "utf8")),
                    {
                      state: "inactive",
                      description: "DEPLOYED",
                      log_url:
                        "https://github.example.invalid/fixture/deploy-record/actions/runs/32",
                      auto_inactive: false,
                    },
                  );
                  const rows = (await readFile(deployments, "utf8"))
                    .trimEnd()
                    .split("\n")
                    .map((row) => JSON.parse(row));
                  assert.deepEqual(
                    rows.map(({ id, payload }) => [
                      id,
                      payload.receipt_id,
                      payload.result,
                    ]),
                    [
                      [41, `${commit}-17-2`, "ROLLED_BACK"],
                      [42, `${commit}-18-1`, "DEPLOYED"],
                      [43, `${commit}-17-2`, "DEPLOYED"],
                    ],
                  );
                  assert.deepEqual(
                    JSON.parse(await readFile(firstStatus, "utf8")),
                    originalStatus,
                  );
                },
              );
            }
          }
          return;
        }
        assert.equal(
          recorded,
          `### Image digests for \`${ref}\` (${environment})\n\nSource commit \`${commit}\`\n\n- \`portal\` \`${digest}\`\n`,
        );
      }
    });
  }
});
