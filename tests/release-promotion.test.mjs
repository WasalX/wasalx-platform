import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const bash =
  process.platform === "win32" && process.env.ProgramFiles
    ? join(process.env.ProgramFiles, "Git", "bin", "bash.exe")
    : "bash";
const repository = fileURLToPath(new URL("../", import.meta.url));

test("Tier 3 promotion requires exact-attempt gate evidence covering the pinned add-on", async (t) => {
  const platformRepo = "WasalX/wasalx-platform";
  const { repository: addonRepo, commit: pinned } = JSON.parse(
    await readFile(join(repository, "zammad-addon.json"), "utf8"),
  );
  const descendant = "a".repeat(40);
  const platform = "b".repeat(40);
  const paginated = "--paginate --slurp ";
  const workflowRuns = (repo, event, sha = "") =>
    `${sha ? paginated : ""}repos/${repo}/actions/workflows/ci.yml/runs?branch=main${sha ? `&head_sha=${sha}` : ""}&event=${event}&status=success&per_page=100`;
  const attemptJobs = (repo, id, attempt) =>
    `${paginated}repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=30`;
  const compare = (base, head) =>
    `repos/${addonRepo}/compare/${base}...${head}?per_page=1`;
  const addonRuns = (event) => workflowRuns(addonRepo, event);
  const alerts = `${paginated}repos/${platformRepo}/code-scanning/alerts?state=open&per_page=100`;
  const pages = (field, ...rows) => [
    { total_count: rows.length, [field]: rows },
  ];
  const run = (repo, event, sha, id, attempt) => ({
    id,
    run_attempt: attempt,
    head_sha: sha,
    head_repository: { full_name: repo },
    head_branch: "main",
    path: ".github/workflows/ci.yml",
    event,
    status: "completed",
    conclusion: "success",
  });
  const gates = (sha) =>
    ["ci-gate", "code-scanning-gate"].map((name) => ({
      name,
      head_sha: sha,
      status: "completed",
      conclusion: "success",
    }));
  const evidence = (status, sha = pinned, jobs = gates(sha)) => ({
    [addonRuns("schedule")]: { workflow_runs: [], total_count: 0 },
    [addonRuns("workflow_dispatch")]: {
      workflow_runs: [run(addonRepo, "workflow_dispatch", sha, 17, 2)],
      total_count: 101,
    },
    [compare(pinned, sha)]: { status },
    [compare(sha, "main")]: { status: "ahead" },
    [attemptJobs(addonRepo, 17, 2)]: pages("jobs", ...jobs),
  });
  const pin = JSON.stringify({ repository: addonRepo, commit: pinned });
  const fixture = String.raw`
source scripts/release/image-manifest.sh
pin_path=$(mktemp)
trap 'rm -f -- "$pin_path"' EXIT
printf '%s\n' "$FIXTURE_PIN" > "$pin_path"
timeout() {
  [[ $1 == --kill-after=1s && $2 == 20s ]] || return 2
  shift 2
  "$@"
}
gh() {
  [[ $1 == api ]] || return 2
  if [[ $# == 4 && $2 == repos/"$GITHUB_REPOSITORY"/compare/*...main && $3 == --jq && $4 == .status ]]; then
    printf 'ahead\n'
    return
  fi
  shift
  endpoint="$*"
  response=$(jq -ce --arg endpoint "$endpoint" '.[$endpoint] // empty' <<< "$FIXTURE_RESPONSES") || {
    lookup=$(sed -E 's/&head_sha=[0-9a-f]{40}//' <<< "$endpoint")
    response=$(jq -ce --arg endpoint "$lookup" '.[$endpoint] // empty' <<< "$FIXTURE_RESPONSES") || {
      lookup=$(sed -E 's/^--paginate --slurp //' <<< "$lookup")
      response=$(jq -ce --arg endpoint "$lookup" '.[$endpoint] // error("unexpected API request")' <<< "$FIXTURE_RESPONSES")
    }
  }
  case "$endpoint" in
    --paginate\ --slurp\ *)
      if jq -e 'type == "array"' <<< "$response" >/dev/null; then
        printf '%s\n' "$response"
      else
        jq -ce '[.]' <<< "$response"
      fi
      ;;
    *)
      printf '%s\n' "$response"
      ;;
  esac
}
`;
  const invoke = (
    responses,
    input = pin,
    command = 'require_addon_tier3_lkgr "$pin_path"',
  ) => {
    const result = spawnSync(
      bash,
      ["--noprofile", "--norc", "-euo", "pipefail", "-c", fixture + command],
      {
        cwd: repository,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: platformRepo,
          FIXTURE_PIN: input,
          FIXTURE_RESPONSES: JSON.stringify(responses),
        },
      },
    );
    assert.ifError(result.error);
    return result;
  };
  const absent = `::error::No successful Tier 3 CI and code-scanning gate covering pinned add-on commit ${pinned} in ${addonRepo}`;

  await t.test("accepts identical and descendant commits", () => {
    for (const [status, sha] of [
      ["identical", pinned],
      ["ahead", descendant],
    ]) {
      const result = invoke(evidence(status, sha));
      assert.equal(result.status, 0, result.stderr);
      for (const detail of [addonRepo, pinned, sha, "run 17", "attempt 2"])
        assert.ok(result.stdout.includes(detail));
    }
  });

  await t.test(
    "rejects commits that do not cover the pin or are outside canonical main",
    () => {
      for (const route of [
        compare(pinned, descendant),
        compare(descendant, "main"),
      ]) {
        for (const status of ["behind", "diverged"]) {
          const result = invoke({
            ...evidence("ahead", descendant),
            [route]: { status },
          });
          assert.equal(result.status, 1, result.stderr);
          assert.ok(result.stderr.includes(absent));
        }
      }
    },
  );

  await t.test(
    "checks the newest candidates first and falls back to earlier evidence",
    () => {
      const responses = {
        ...evidence("identical"),
        [addonRuns("schedule")]: {
          workflow_runs: [run(addonRepo, "schedule", descendant, 18, 1)],
        },
        [compare(pinned, descendant)]: { status: "ahead" },
        [compare(descendant, "main")]: { status: "ahead" },
        [attemptJobs(addonRepo, 18, 1)]: pages("jobs", ...gates(descendant)),
      };
      const newest = invoke(responses);
      assert.equal(newest.status, 0, newest.stderr);
      assert.match(newest.stdout, /run 18 \(attempt 1\)/u);

      const result = invoke({
        ...responses,
        [compare(descendant, "main")]: { status: "diverged" },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /run 17 \(attempt 2\)/u);

      const invalid = invoke({
        ...evidence("identical"),
        [compare(pinned, "main")]: { status: "unknown" },
      });
      assert.equal(invalid.status, 1, invalid.stderr);
      assert.match(invalid.stderr, /Invalid commit comparison/u);
    },
  );

  await t.test(
    "considers candidates beyond the ten newest across both events",
    () => {
      const schedule = (count) => ({
        workflow_runs: Array.from({ length: count }, (_, index) =>
          run(addonRepo, "schedule", descendant, 18 + index, 1),
        ),
      });
      const responses = {
        ...evidence("identical"),
        [compare(pinned, descendant)]: { status: "behind" },
      };
      const admitted = invoke({
        ...responses,
        [addonRuns("schedule")]: schedule(10),
      });
      assert.equal(admitted.status, 0, admitted.stderr);
      assert.match(admitted.stdout, /run 17 \(attempt 2\)/u);
      const passed = invoke({
        ...responses,
        [addonRuns("schedule")]: schedule(9),
      });
      assert.equal(passed.status, 0, passed.stderr);
      assert.match(passed.stdout, /run 17 \(attempt 2\)/u);
    },
  );

  await t.test("rejects invalid run IDs, attempts, and commit SHAs", () => {
    for (const fields of [
      { id: 0 },
      { run_attempt: 1.5 },
      { head_sha: "z".repeat(40) },
    ]) {
      const result = invoke({
        ...evidence("identical"),
        [addonRuns("schedule")]: {
          workflow_runs: [
            { ...run(addonRepo, "schedule", pinned, 18, 1), ...fields },
          ],
        },
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Invalid add-on Tier 3 workflow evidence/u);
    }
  });

  await t.test(
    "rejects missing, failed, or mismatched jobs regardless of another attempt",
    () => {
      for (const other of gates(pinned)) {
        const valid = gates(pinned).filter(({ name }) => name !== other.name);
        for (const jobs of [
          valid,
          [...valid, { ...other, conclusion: "failure" }],
          [...valid, { ...other, head_sha: descendant }],
        ]) {
          const result = invoke({
            ...evidence("identical", pinned, jobs),
            [attemptJobs(addonRepo, 17, 1)]: pages("jobs", ...gates(pinned)),
          });
          assert.equal(result.status, 1, result.stderr);
          assert.ok(result.stderr.includes(absent));
        }
      }
    },
  );

  await t.test(
    "rejects malformed and unexpected pins before querying GitHub",
    () => {
      for (const input of [
        "{",
        "{}",
        `${pin}\n${pin}`,
        JSON.stringify({ repository: addonRepo, commit: "a".repeat(39) }),
        JSON.stringify({ repository: `${addonRepo}\n`, commit: pinned }),
        JSON.stringify({
          repository: "fixture/unexpected-addon",
          commit: pinned,
        }),
      ]) {
        const result = invoke({}, input);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /Invalid Zammad add-on pin/u);
        assert.doesNotMatch(result.stderr, /Tier 3 workflow evidence/u);
      }
    },
  );

  await t.test(
    "RC admission fails after a green platform run and clean platform alerts if the add-on fails",
    () => {
      const responses = {
        ...evidence("identical", pinned, []),
        [workflowRuns(platformRepo, "schedule", platform)]: pages(
          "workflow_runs",
          run(platformRepo, "schedule", platform, 12, 1),
        ),
        [attemptJobs(platformRepo, 12, 1)]: pages("jobs", ...gates(platform)),
        [alerts]: [[]],
      };
      const command = `require_tier3_lkgr ${platform}`;
      const blocked = invoke(responses, pin, command);
      assert.match(blocked.stdout, /0 open blocking code-scanning alerts/u);
      assert.equal(blocked.status, 1, blocked.stderr);
      assert.ok(blocked.stderr.includes(absent));
      const passed = invoke(
        { ...responses, ...evidence("identical") },
        pin,
        command,
      );
      assert.equal(passed.status, 0, passed.stderr);

      const blockedAlert = invoke(
        {
          ...responses,
          [alerts]: [
            [
              {
                number: 1,
                rule: { id: "fixture-rule", security_severity_level: "high" },
              },
            ],
          ],
        },
        pin,
        command,
      );
      assert.equal(blockedAlert.status, 1, blockedAlert.stderr);
      assert.match(
        blockedAlert.stdout,
        /1 open blocking code-scanning alerts/u,
      );
      assert.equal(blockedAlert.stderr, "");
    },
  );
});

test("dev deployment receipts retain exact digests and reject invalid identities and inputs", () => {
  const commit = "a".repeat(40);
  const image = "ghcr.io/wasalx/portal@sha256:" + "b".repeat(64);
  const receipt = { run: 17, attempt: 2, result: "DEPLOYED", images: [image] };
  const invoke = (row, id = commit + "-17-2") =>
    spawnSync(
      bash,
      [
        "--noprofile",
        "--norc",
        "-c",
        'source scripts/release/image-manifest.sh; validate_dev_receipt "$FIXTURE_SHA" "$FIXTURE_ID" "$FIXTURE_RECEIPT"',
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          FIXTURE_SHA: commit,
          FIXTURE_ID: id,
          FIXTURE_RECEIPT: JSON.stringify(row),
        },
      },
    );
  for (const result of [
    "DEPLOYED",
    "ROLLED_BACK",
    "GATE_FAILED",
    "DEPLOY_FAILED",
    "RECOVERY_REQUIRED",
  ]) {
    const row = {
      ...receipt,
      result,
      images: result === "GATE_FAILED" ? [] : [image],
    };
    const valid = invoke(row);
    assert.equal(valid.status, 0, valid.stderr);
    assert.deepEqual(JSON.parse(valid.stdout), row);
  }
  for (const invalid of [
    invoke(receipt, commit + "-17-3"),
    invoke({ ...receipt, images: ["bad\ninput"] }),
    invoke({ ...receipt, images: [] }),
  ]) {
    assert.ok(invalid.status > 0, invalid.stderr);
    assert.match(invalid.stderr, /invalid dev receipt/u);
  }
});

test("release promotion uses existing tags and the intended environment protections", async () => {
  const [source, script, helper, promotionActionSource] = await Promise.all([
    readFile(
      new URL("../.github/workflows/release.yml", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../scripts/release/promote-tag.sh", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../scripts/release/image-manifest.sh", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL(
        "../.github/actions/release-tag-promotion/action.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);
  const workflow = parse(source);
  const promotionAction = parse(promotionActionSource);
  assert.deepEqual(Object.keys(workflow.on).sort(), [
    "push",
    "workflow_dispatch",
  ]);
  assert.deepEqual(workflow.on.push, { tags: ["v*"] });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const { jobs } = workflow;
  const preflight = jobs["stable-preflight"];
  assert.deepEqual(Object.keys(jobs).sort(), [
    "prod",
    "record",
    "record-dev-manifest",
    "record-dev-receipt",
    "stable-preflight",
    "stg",
  ]);
  assert(!Object.hasOwn(preflight, "environment"));
  assert.deepEqual(preflight.permissions, {
    actions: "read",
    contents: "read",
  });
  assert.equal(jobs.prod.needs, "stable-preflight");
  assert(!Object.hasOwn(jobs.stg, "needs"));
  const commands = [
    script,
    helper,
    ...preflight.steps.map((step) => step.run ?? ""),
  ];
  const promotionPermissions = {
    actions: "read",
    attestations: "read",
    contents: "write",
    packages: "write",
  };
  assert.deepEqual(jobs.prod.permissions, promotionPermissions);
  assert.deepEqual(jobs.stg.permissions, {
    ...promotionPermissions,
    "security-events": "read",
  });
  for (const name of ["prod", "stg"]) {
    const job = jobs[name];
    assert.equal(job.environment, name);
    const checkoutIndex = job.steps.findIndex(
      (step) =>
        step.uses ===
        "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    );
    const promotionIndex = job.steps.findIndex(
      (step) => step.uses === "./.github/actions/release-tag-promotion",
    );
    assert.ok(checkoutIndex >= 0, `${name} must run actions/checkout`);
    assert.ok(
      promotionIndex > checkoutIndex,
      `${name} must check out before calling ./.github/actions/release-tag-promotion`,
    );
    assert.deepEqual(job.steps[checkoutIndex].with, {
      "fetch-depth": 0,
      "persist-credentials": false,
    });
    assert.equal(
      job.steps.filter(
        (step) => step.uses === "./.github/actions/release-tag-promotion",
      ).length,
      1,
    );
    commands.push(...job.steps.map((step) => step.run ?? ""));
  }
  assert.deepEqual(
    promotionAction.runs.steps.map(
      (step) => step.uses ?? step.run ?? step.name,
    ),
    [
      "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550",
      "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069",
      "./.github/actions/cosign",
      "bash scripts/release/promote-tag.sh",
    ],
  );
  assert.equal(promotionAction.runs.steps[0].with.registry, "ghcr.io");
  assert.equal(promotionAction.runs.steps[1].with.version, "v0.30.1");
  assert.equal(promotionAction.runs.steps[1].with["cache-binary"], false);
  assert.equal(promotionAction.runs.steps[3].shell, "bash");
  assert.equal(
    promotionAction.runs.steps[3].run,
    "bash scripts/release/promote-tag.sh",
  );
  const shell = commands.join("\n");
  assert.doesNotMatch(
    shell,
    /\bgit\s+(?:tag|push|update-ref)\b|\/git\/refs\b/u,
  );
  const releaseCommands =
    shell.match(/\bgh release (?:create|new)\b[^\n]*/gu) ?? [];
  assert.equal(releaseCommands.length, 1);
  assert.match(releaseCommands[0], /\s--verify-tag\s/u);
  assert.match(releaseCommands[0], /\s--notes-file "\$notes"\s/u);
  assert.doesNotMatch(script, /\bgh release upload\b[^\n]*--clobber\b/u);
  assert.match(
    script,
    /gh release view "\$GITHUB_REF_NAME" --repo "\$GITHUB_REPOSITORY" --json tagName,isDraft,isImmutable,assets/u,
  );
  assert.match(
    script,
    /^ {4}gh release upload "\$GITHUB_REF_NAME" "\$manifest" --repo "\$GITHUB_REPOSITORY"$/mu,
  );

  const lines = script.replace(/[ \t]*\\\r?\n[ \t]*/gu, " ").split(/\r?\n/u);
  assert(
    lines.includes('[[ "$GITHUB_REF_NAME" =~ ^v[A-Za-z0-9_.-]{0,127}$ ]]'),
  );
  assert(lines.includes("source scripts/release/image-manifest.sh"));
  assert(lines.includes('require_tag_commit "$GITHUB_REF" "$commit"'));
  assert(lines.includes('download_main_image_manifest "$commit" "$directory"'));
  assert.match(
    helper,
    /--workflow ci\.yml --branch main[^\n]*\n\s*--event push --commit "\$commit" --status success/u,
  );
  assert(
    lines.includes(
      '  if [[ "$GITHUB_REF_NAME" == v*-rc.* ]]; then flags+=(--prerelease); fi',
    ),
  );
  assert.equal(
    jobs.stg.if,
    "${{ github.event_name == 'push' && github.repository == 'WasalX/wasalx-platform' && contains(github.ref_name, '-rc.') }}",
  );
  assert.equal(jobs.stg.steps[0].run, '[[ "$GITHUB_REF_NAME" == v*-rc.* ]]');
  assert.equal(
    jobs.prod.if,
    "${{ github.event_name == 'push' && !contains(github.ref_name, '-rc.') }}",
  );
  assert.equal(preflight.if, jobs.prod.if);
  assert.match(
    preflight.steps[0].run,
    /^\[\[ "\$\{GITHUB_REF_NAME,,\}" != \*-rc\.\* \]\] \|\| \{ [^\n]*; exit 1; \}$/mu,
  );
  for (const name of ["record", "record-dev-manifest", "record-dev-receipt"]) {
    assert.match(
      jobs[name].if,
      /^\$\{\{ github\.event_name == 'workflow_dispatch' && /u,
      name,
    );
  }
});

test("workflows and scripts never request GitHub-generated release notes", () => {
  const result = spawnSync(
    "git",
    [
      "grep",
      "-nE",
      "-e",
      "--generate[-]notes|generate[_-]release[_-]notes[\"']?[[:space:]]*[:=]|releases/generate[-]notes",
      "--",
      ".github",
      "scripts",
    ],
    { cwd: repository, encoding: "utf8", timeout: 10_000, windowsHide: true },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
});

test("release labels map to the standard optional release note sections", async () => {
  const { changelog } = parse(
    await readFile(new URL("../.github/release.yml", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    changelog.categories.map((section) => section.title),
    ["Security", "Breaking & Upgrade Notes", "Added", "Fixed"],
  );
  assert.deepEqual(changelog.exclude.authors, [
    "dependabot[bot]",
    "renovate[bot]",
  ]);
});

test("release notes are deterministic, contain only release metadata and reject invalid manifests", () => {
  const commit = "a".repeat(40);
  const source = "WasalX/wasalx-platform";
  const image = (name, hex) => {
    const digest = `sha256:${hex.repeat(64)}`;
    return { digest, pullReference: `ghcr.io/wasalx/${name}@${digest}` };
  };
  const portal = image("portal", "b");
  const worker = image("connector-worker", "c");
  const manifest = {
    commit,
    publicationComplete: true,
    images: { portal, "connector-worker": worker },
    author: "Fixture Author",
    committer: "Fixture Committer",
  };
  const fixture = String.raw`
source scripts/release/image-manifest.sh
manifest=$(mktemp)
trap 'rm -f -- "$manifest"' EXIT
printf '%s' "$FIXTURE_MANIFEST" > "$manifest"
git() {
  [[ "$*" == "for-each-ref --merged=$FIXTURE_COMMIT --sort=-version:refname --format=%(refname:lstrip=2) refs/tags/v*" ]] || return 2
  printf '%s\n' "$FIXTURE_TAGS"
}
generate_release_notes "$manifest" "$FIXTURE_TAG" "$FIXTURE_COMMIT" "$GITHUB_REPOSITORY"
`;
  const invoke = (data, tag = "v1.2.3-rc.1", identity = {}) =>
    spawnSync(
      bash,
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", fixture],
      {
        cwd: repository,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        env: {
          ...process.env,
          FIXTURE_MANIFEST: JSON.stringify(data),
          FIXTURE_TAG: tag,
          FIXTURE_COMMIT: commit,
          FIXTURE_TAGS: "",
          GITHUB_REPOSITORY: source,
          GITHUB_SERVER_URL: "https://github.com",
          ...identity,
        },
      },
    );

  for (const [tag, kind] of [
    ["v1.2.3-rc.1", "Release candidate"],
    ["v1.2.3", "Release"],
  ]) {
    const result = invoke(manifest, tag);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      [
        "## Highlights",
        "",
        `${kind} \`${tag}\` from source commit \`${commit}\`.`,
        "",
        "Verified image digests",
        "",
        `- \`${worker.pullReference}\``,
        `- \`${portal.pullReference}\``,
        "",
        "## Milestone & Full Diff",
        "",
        `- [Milestone v1.2.3](https://github.com/${source}/issues?q=milestone%3Av1.2.3)`,
        `- [Source history](https://github.com/${source}/commits/${commit})`,
        "",
      ].join("\n"),
    );
    assert.doesNotMatch(
      result.stdout.replaceAll("@sha256:", ""),
      /@|New Contributors|Fixture Author|Fixture Committer/u,
    );
  }
  for (const tag of ["v1.2.3-rc.1", "v1.2.3"]) {
    const result = invoke(manifest, tag, {
      FIXTURE_TAGS: "v1.2.3-rc.1\nv1.2.3\nv1.2.2-rc.1\nv1.2.1",
    });
    assert.equal(result.status, 0, result.stderr);
    assert(
      result.stdout.includes(
        `- [Full Diff](https://github.com/${source}/compare/v1.2.1...${tag})\n`,
      ),
    );
  }

  for (const invalid of [
    invoke({
      ...manifest,
      images: {
        ...manifest.images,
        portal: {
          ...portal,
          pullReference: `${portal.pullReference}\n@fixture-user`,
        },
      },
    }),
    invoke({ ...manifest, images: { portal: image("portal", "B") } }),
    invoke({ ...manifest, images: { "portal\n": image("portal\n", "b") } }),
    invoke({ ...manifest, images: {} }),
    invoke({ ...manifest, commit: "c".repeat(40) }),
    invoke({ ...manifest, publicationComplete: false }),
    invoke(manifest, "v1.2.3@fixture-user"),
    invoke(manifest, undefined, { GITHUB_REPOSITORY: "WasalX/@fixture-user" }),
    invoke(manifest, undefined, { FIXTURE_COMMIT: "@fixture-user" }),
  ]) {
    assert.ifError(invalid.error);
    assert.ok(invalid.status > 0, invalid.stderr);
    assert.equal(invalid.stdout, "");
  }
});

test("release promotion gates the exact RC commit, provenance and the registry's manifest bytes", () => {
  const image = "registry.example/fixture/worker";
  const rc = "v1.2.3-rc.1";
  const stable = "v1.2.3";
  const commit = "a".repeat(40);
  const manifest =
    '{"schemaVersion":2,"mediaType":"application/vnd.docker.distribution.manifest.v2+json"}';
  const digest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
  const fixture = String.raw`
source() { [[ "$1" == scripts/release/image-manifest.sh ]]; }
git() { [[ "$*" == 'rev-parse HEAD' ]] && printf '%s\n' "$FIXTURE_COMMIT"; }
require_tag_commit() { [[ "$*" == "$GITHUB_REF $FIXTURE_COMMIT" ]]; }
require_tier3_lkgr() {
  [[ "$#" == 1 && "$1" == "$FIXTURE_COMMIT" ]] || return 2
  printf 'Tier 3 lookup for %s\n' "$1"
  return "$FIXTURE_TIER3_STATUS"
}
download_main_image_manifest() { [[ "$1" == "$FIXTURE_COMMIT" && -d "$2" ]]; }
attest_release_manifest() {
  [[ "$1" == "$directory/images-manifest.json" && "$2" == "$FIXTURE_COMMIT" ]] || return 2
  return "$FIXTURE_PROVENANCE_STATUS"
}
generate_release_notes() { printf 'Fixture release notes\n'; }
cosign() { :; }
python3() { :; }
jq() {
  case "$2" in
    '.linuxAmd64Sha256') printf 'fixture-pin\n' ;;
    '.images[].pullReference') printf '%s@%s\n' "$FIXTURE_IMAGE" "$FIXTURE_DIGEST" ;;
    --arg) printf 'admitted %s@%s\n' "$FIXTURE_IMAGE" "$FIXTURE_DIGEST" ;;
    *) return 2 ;;
  esac
}
sha256sum() {
  if [[ "$*" == '--check --strict' ]]; then cat >/dev/null; else command sha256sum "$@"; fi
}
docker() {
  local alias="$FIXTURE_IMAGE:$GITHUB_REF_NAME"
  case "$*" in
    "buildx imagetools create --prefer-index=false --tag $alias $FIXTURE_IMAGE@$FIXTURE_DIGEST") ;;
    "buildx imagetools inspect --format {{.Manifest.Digest}} $alias")
      printf 'Name: %s\nMediaType: application/vnd.docker.distribution.manifest.v2+json\nDigest: %s\n' "$alias" "$FIXTURE_DIGEST"
      ;;
    "buildx imagetools inspect --raw $alias") printf '%s' "$FIXTURE_MANIFEST" ;;
    *) return 2 ;;
  esac
}
gh() {
  case "$1 $2" in
    'release view') printf 'release not found\n'; return 1 ;;
    'release create')
      [[ "$6" == --notes-file && "$7" == "$directory/release-notes.md" && "$(cat -- "$7")" == 'Fixture release notes' ]] || return 2
      if [[ "$GITHUB_REF_NAME" == v*-rc.* ]]; then
        [[ "$8" == --prerelease && "$9" == "$GITHUB_REF_NAME" ]] || return 2
      else
        [[ "$8" == "$GITHUB_REF_NAME" ]] || return 2
      fi
      printf 'release created\n'
      ;;
    *) return 2 ;;
  esac
}
GITHUB_STEP_SUMMARY=$(mktemp)
trap 'cat -- "$GITHUB_STEP_SUMMARY"; rm -f -- "$GITHUB_STEP_SUMMARY"' EXIT
builtin source scripts/release/promote-tag.sh
`;
  const tier3 = `Tier 3 lookup for ${commit}`;
  const changedBytes = `${manifest}\n`;
  const actual = `sha256:${createHash("sha256").update(changedBytes).digest("hex")}`;
  const admitted = `admitted ${image}@${digest}`;
  for (const [
    tag,
    bytes,
    tier3Status,
    status,
    output,
    provenanceStatus = 0,
  ] of [
    [rc, manifest, 0, 0, [tier3, "release created", admitted]],
    [rc, manifest, 1, 1, [tier3]],
    [rc, manifest, 0, 65, [tier3], 65],
    [stable, manifest, 1, 65, [""], 65],
    [
      rc,
      changedBytes,
      0,
      1,
      [
        tier3,
        `::error::Digest mismatch for ${image}:${rc} (expected ${digest}, got ${actual})`,
      ],
    ],
    [stable, manifest, 1, 0, ["release created", admitted]],
  ]) {
    const result = spawnSync(bash, ["--noprofile", "--norc", "-c", fixture], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      env: {
        ...process.env,
        GITHUB_REPOSITORY: "WasalX/wasalx-platform",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: `refs/tags/${tag}`,
        GITHUB_REF_NAME: tag,
        RUNNER_TEMP: "/tmp",
        FIXTURE_COMMIT: commit,
        FIXTURE_TIER3_STATUS: String(tier3Status),
        FIXTURE_PROVENANCE_STATUS: String(provenanceStatus),
        FIXTURE_IMAGE: image,
        FIXTURE_DIGEST: digest,
        FIXTURE_MANIFEST: bytes,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, `${result.stdout}${result.stderr}`);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/u), output);
  }
});

test("release promotion handles existing and immutable releases without --clobber", () => {
  const image = "registry.example/fixture/worker";
  const tag = "v1.2.3-rc.1";
  const commit = "a".repeat(40);
  const imageManifest =
    '{"schemaVersion":2,"mediaType":"application/vnd.docker.distribution.manifest.v2+json"}';
  const imageDigest = `sha256:${createHash("sha256").update(imageManifest).digest("hex")}`;
  const verifiedManifest = JSON.stringify({
    commit,
    publicationComplete: true,
    images: {
      worker: {
        digest: imageDigest,
        pullReference: `${image}@${imageDigest}`,
      },
    },
  });
  const verifiedDigest = `sha256:${createHash("sha256").update(verifiedManifest).digest("hex")}`;
  const mismatchedDigest = `sha256:${"f".repeat(64)}`;

  const fixture = String.raw`
source() { [[ "$1" == scripts/release/image-manifest.sh ]]; }
git() { [[ "$*" == 'rev-parse HEAD' ]] && printf '%s\n' "$FIXTURE_COMMIT"; }
require_tag_commit() { [[ "$*" == "$GITHUB_REF $FIXTURE_COMMIT" ]]; }
require_tier3_lkgr() { :; }
download_main_image_manifest() { [[ "$1" == "$FIXTURE_COMMIT" && -d "$2" ]]; }
attest_release_manifest() { printf '%s' "$FIXTURE_VERIFIED_MANIFEST"; }
cosign() { :; }
python3() { :; }
sha256sum() {
  if [[ "$*" == '--check --strict' ]]; then cat >/dev/null; else command sha256sum "$@"; fi
}
jq() {
  if [[ "$2" == '.linuxAmd64Sha256' ]]; then
    printf 'fixture-pin\n'
  else
    command jq "$@"
  fi
}
docker() {
  local alias="$FIXTURE_IMAGE:$GITHUB_REF_NAME"
  case "$*" in
    "buildx imagetools create --prefer-index=false --tag $alias $FIXTURE_IMAGE@$FIXTURE_DIGEST") ;;
    "buildx imagetools inspect --raw $alias") printf '%s' "$FIXTURE_IMAGE_MANIFEST" ;;
    *) return 2 ;;
  esac
}
gh() {
  case "$1 $2" in
    'release view')
      printf '%s\n' "$FIXTURE_RELEASE_JSON"
      ;;
    'release download')
      local out=""
      shift 2
      while (( $# > 0 )); do
        if [[ "$1" == '--output' ]]; then out=$2; shift 2; else shift; fi
      done
      [[ -n "$out" ]] || return 2
      printf '%s' "$FIXTURE_DOWNLOADED_MANIFEST" > "$out"
      ;;
    'release upload')
      for arg in "$@"; do
        [[ "$arg" != '--clobber' ]] || { printf 'unexpected --clobber\n' >&2; return 9; }
      done
      printf 'uploaded without clobber\n'
      ;;
    *) return 2 ;;
  esac
}
GITHUB_STEP_SUMMARY=$(mktemp)
trap 'rm -f -- "$GITHUB_STEP_SUMMARY"' EXIT
builtin source scripts/release/promote-tag.sh
`;

  const runCase = ({ releaseJson, downloadedManifest = verifiedManifest }) =>
    spawnSync(bash, ["--noprofile", "--norc", "-c", fixture], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      env: {
        ...process.env,
        GITHUB_REPOSITORY: "WasalX/wasalx-platform",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: `refs/tags/${tag}`,
        GITHUB_REF_NAME: tag,
        RUNNER_TEMP: "/tmp",
        FIXTURE_COMMIT: commit,
        FIXTURE_IMAGE: image,
        FIXTURE_DIGEST: imageDigest,
        FIXTURE_IMAGE_MANIFEST: imageManifest,
        FIXTURE_VERIFIED_MANIFEST: verifiedManifest,
        FIXTURE_RELEASE_JSON: JSON.stringify(releaseJson),
        FIXTURE_DOWNLOADED_MANIFEST: downloadedManifest,
      },
    });

  // 1. Existing immutable release with matching digest exits 0 without upload.
  const intact = runCase({
    releaseJson: {
      tagName: tag,
      isDraft: false,
      isImmutable: true,
      assets: [
        {
          name: "images-manifest.json",
          state: "uploaded",
          digest: verifiedDigest,
        },
      ],
    },
  });
  assert.equal(intact.status, 0, `${intact.stdout}${intact.stderr}`);
  assert.match(
    intact.stdout,
    new RegExp(
      `Release ${tag} already contains verified images-manifest\\.json \\(${verifiedDigest}\\)`,
      "u",
    ),
  );
  assert.doesNotMatch(intact.stdout, /uploaded/u);

  // 2. Existing release with mismatched digest fails loud without overwriting.
  const mismatched = runCase({
    releaseJson: {
      tagName: tag,
      isDraft: false,
      isImmutable: true,
      assets: [
        {
          name: "images-manifest.json",
          state: "uploaded",
          digest: mismatchedDigest,
        },
      ],
    },
  });
  assert.equal(
    mismatched.status,
    1,
    `${mismatched.stdout}${mismatched.stderr}`,
  );
  assert.match(mismatched.stderr, /digest mismatch/u);

  // 3. Existing release omitting digest downloads and verifies SHA-256 (match & mismatch).
  const downloadedOk = runCase({
    releaseJson: {
      tagName: tag,
      isDraft: false,
      isImmutable: true,
      assets: [{ name: "images-manifest.json", state: "uploaded" }],
    },
    downloadedManifest: verifiedManifest,
  });
  assert.equal(
    downloadedOk.status,
    0,
    `${downloadedOk.stdout}${downloadedOk.stderr}`,
  );
  assert.match(downloadedOk.stdout, /already contains verified/u);

  const downloadedBad = runCase({
    releaseJson: {
      tagName: tag,
      isDraft: false,
      isImmutable: true,
      assets: [{ name: "images-manifest.json", state: "uploaded" }],
    },
    downloadedManifest: `${verifiedManifest}\n`,
  });
  assert.equal(
    downloadedBad.status,
    1,
    `${downloadedBad.stdout}${downloadedBad.stderr}`,
  );
  assert.match(downloadedBad.stderr, /digest mismatch/u);

  // 4. Immutable release missing images-manifest.json fails loud.
  const immutableMissing = runCase({
    releaseJson: {
      tagName: tag,
      isDraft: false,
      isImmutable: true,
      assets: [],
    },
  });
  assert.equal(
    immutableMissing.status,
    1,
    `${immutableMissing.stdout}${immutableMissing.stderr}`,
  );
  assert.match(
    immutableMissing.stderr,
    /Immutable release .* missing required asset/u,
  );

  // 5. Mutable/draft release missing images-manifest.json uploads without --clobber.
  const mutableMissing = runCase({
    releaseJson: {
      tagName: tag,
      isDraft: true,
      isImmutable: false,
      assets: [],
    },
  });
  assert.equal(
    mutableMissing.status,
    0,
    `${mutableMissing.stdout}${mutableMissing.stderr}`,
  );
  assert.match(mutableMissing.stdout, /uploaded without clobber/u);

  // 6. Incomplete/non-uploaded asset state fails loud.
  const badState = runCase({
    releaseJson: {
      tagName: tag,
      isDraft: false,
      isImmutable: false,
      assets: [
        {
          name: "images-manifest.json",
          state: "starter",
          digest: verifiedDigest,
        },
      ],
    },
  });
  assert.equal(badState.status, 1, `${badState.stdout}${badState.stderr}`);
  assert.match(badState.stderr, /unexpected state starter/u);
});

test("deploy gates require native and Cosign provenance for every canonical digest", () => {
  const commit = "a".repeat(40);
  const digests = ["sha256:" + "b".repeat(64), "sha256:" + "c".repeat(64)];
  const data = JSON.stringify({
    commit,
    publicationComplete: true,
    images: Object.fromEntries(
      ["control-api", "portal"].map((image, index) => [
        image,
        {
          digest: digests[index],
          pullReference: "ghcr.io/wasalx/" + image + "@" + digests[index],
        },
      ]),
    ),
  });
  const fixture = String.raw`
source scripts/release/image-manifest.sh
manifest=$(mktemp)
trap 'rm -f "$manifest"' EXIT
printf '%s' "$FIXTURE_MANIFEST" > "$manifest"
timeout() {
  [[ "$1 $2 $3 $4" == '30s gh attestation verify' ]] || return 2
  shift 4
  local ref=$1
  shift
  local kind identity="--signer-workflow $GITHUB_REPOSITORY/.github/workflows/branch-image.yml --source-ref refs/heads/main --source-digest $FIXTURE_COMMIT"
  case "$*" in
    "--repo $GITHUB_REPOSITORY --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners $identity") kind=native ;;
    "--repo $GITHUB_REPOSITORY --bundle-from-oci --predicate-type https://slsa.dev/provenance/v0.2 $identity") kind=cosign ;;
    *) return 3 ;;
  esac
  printf '%s %s\n' "$kind" "$ref" >&2
  if [[ "$kind $ref" == "$REJECT_KIND "*"$REJECT_SUFFIX" ]]; then
    printf '%s\n' "$VERIFY_DIAGNOSTIC" >&2
    return "$VERIFY_STATUS"
  fi
}
attest_release_manifest "$manifest" "$FIXTURE_COMMIT"
`;
  const invalid = JSON.parse(data);
  invalid.images.portal.pullReference += "\ninvalid";
  // Messages from cli/cli v2.106.0 pkg/cmd/attestation/verification/sigstore.go, as verify.go prints them.
  const chooseVerifier =
    "Error: failed to choose verifier based on provided bundle issuer: ";
  const unavailable = [
    chooseVerifier +
      "public good verifier is not available (initialization may have failed)",
    chooseVerifier +
      "GitHub verifier is not available (initialization may have failed)",
    "error creating Sigstore verifier: no valid Sigstore verifiers could be initialized",
  ];
  const cases = [
    { manifest: data, diagnostic: "", status: 0, expected: 0 },
    {
      manifest: data,
      diagnostic: "no attestations matched the source digest",
      status: 1,
      expected: 65,
    },
    // Missing: GitHub holds no attestation for the digest.
    {
      kind: "native",
      manifest: data,
      diagnostic: `Error: HTTP 404: Not Found (https://api.github.com/repos/WasalX/wasalx-platform/attestations/${digests[1]}?per_page=30)`,
      status: 1,
      expected: 65,
    },
    // Mismatched: the attestation belongs to another source commit.
    {
      kind: "native",
      manifest: data,
      diagnostic: `Error: expected SourceRepositoryDigest to be ${commit}, got ${"d".repeat(40)}`,
      status: 1,
      expected: 65,
    },
    // GitHub CLI reports a bad signature or another signer workflow only by issuer.
    {
      kind: "native",
      manifest: data,
      diagnostic: 'Error: verifying with issuer "sigstore.dev"',
      status: 1,
      expected: 65,
    },
    {
      kind: "native",
      manifest: data,
      diagnostic:
        "Error: expected SourceRepositoryURI to be https://github.com/WasalX/wasalx-platform, got https://github.com/WasalX/other",
      status: 1,
      expected: 65,
    },
    {
      manifest: data,
      diagnostic:
        "Error: no attestations found in the OCI registry. Retry the command without the --bundle-from-oci flag to check GitHub for the attestation",
      status: 1,
      expected: 65,
    },
    // The same wrapper also reports evidence that no configured verifier may trust.
    {
      manifest: data,
      diagnostic: chooseVerifier + "leaf certificate issuer is not recognized",
      status: 1,
      expected: 65,
    },
    // Only a whole line counts, so text quoted inside a rejection cannot make it retryable.
    {
      manifest: data,
      diagnostic: `Error: expected SourceRepositoryRef to be refs/heads/main, got refs/heads/${unavailable[0]}`,
      status: 1,
      expected: 65,
    },
    ...unavailable.flatMap((diagnostic) =>
      ["native", "cosign"].map((kind) => ({
        kind,
        manifest: data,
        diagnostic: "\n" + diagnostic,
        status: 1,
        expected: 1,
      })),
    ),
    {
      kind: "native",
      manifest: data,
      diagnostic: "Error: HTTP 503: Service Unavailable",
      status: 1,
      expected: 1,
    },
    {
      manifest: data,
      diagnostic: "error from registry: unexpected status code 502",
      status: 1,
      expected: 1,
    },
    {
      manifest: data,
      diagnostic: "GET: dial tcp: i/o timeout",
      status: 1,
      expected: 1,
    },
    { manifest: data, diagnostic: "Get: EOF", status: 1, expected: 1 },
    { manifest: data, diagnostic: "", status: 124, expected: 124 },
    {
      manifest: JSON.stringify(invalid),
      diagnostic: "",
      status: 0,
      expected: 65,
    },
  ];
  for (const {
    kind = "cosign",
    manifest,
    diagnostic,
    status,
    expected,
  } of cases) {
    const result = spawnSync(
      bash,
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", fixture],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "WasalX/wasalx-platform",
          FIXTURE_COMMIT: commit,
          FIXTURE_MANIFEST: manifest,
          REJECT_KIND: kind,
          REJECT_SUFFIX: status ? digests[1] : "unmatched",
          VERIFY_DIAGNOSTIC: diagnostic,
          VERIFY_STATUS: String(status),
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr);
    const refs = result.stderr
      .trim()
      .split(/\r?\n/u)
      .filter((line) => / oci:\/\//u.test(line));
    if (manifest !== data) {
      assert.deepEqual(refs, []);
      assert.match(result.stderr, /invalid image reference/u);
    } else {
      const checks = [
        "control-api@" + digests[0],
        "portal@" + digests[1],
      ].flatMap((image) =>
        ["native", "cosign"].map(
          (check) => `${check} oci://ghcr.io/wasalx/${image}`,
        ),
      );
      assert.deepEqual(
        refs,
        status && kind === "native" ? checks.slice(0, 3) : checks,
      );
    }
    if (expected) assert.equal(result.stdout, "");
    else
      assert.deepEqual(JSON.parse(result.stdout).verifiedProvenance, digests);
  }
});

test("publication accepts only an image bundle that covers the exact published digests", () => {
  const commit = "a".repeat(40);
  const image = (name, byte) => {
    const digest = "sha256:" + byte.repeat(64);
    return [
      name,
      { digest, pullReference: `ghcr.io/wasalx/${name}@${digest}` },
    ];
  };
  const published = [image("control-api", "b"), image("portal", "c")];
  const bundle = (images) =>
    JSON.stringify({
      dsseEnvelope: {
        payload: Buffer.from(
          JSON.stringify({
            subject: images.map(([name, { digest }]) => ({
              name: `ghcr.io/wasalx/${name}`,
              digest: { sha256: digest.slice(7) },
            })),
          }),
        ).toString("base64"),
      },
    });
  const fixture = String.raw`
source scripts/release/image-manifest.sh
timeout() {
  local expected="30s gh attestation verify oci://$FIXTURE_REF --repo $GITHUB_REPOSITORY --bundle $directory/bundle.json --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners --signer-workflow $GITHUB_REPOSITORY/.github/workflows/branch-image.yml --source-ref refs/heads/main --source-digest $FIXTURE_COMMIT"
  [[ "$*" == "$expected" ]] || return 3
  if [[ "$VERIFY_STATUS" != 0 ]]; then printf 'Error: verifying with issuer failed\n'; fi
  return "$VERIFY_STATUS"
}
directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
printf '%s' "$FIXTURE_MANIFEST" > "$directory/manifest.json"
printf '%s\n' "$FIXTURE_BUNDLE" > "$directory/bundle.json"
verify_image_provenance_bundle "$directory/manifest.json" "$FIXTURE_COMMIT" "$directory/bundle.json"
`;
  for (const [label, signed, verifyStatus, expected] of [
    ["exact set in any order", bundle([...published].reverse()), 0, 0],
    ["missing digest", bundle(published.slice(0, 1)), 0, 65],
    ["mismatched digest", bundle([published[0], image("portal", "d")]), 0, 65],
    [
      "digest signed for another image",
      bundle([published[0], image("worker", "c")]),
      0,
      65,
    ],
    ["extra digest", bundle([...published, image("worker", "d")]), 0, 65],
    [
      "more than one bundle",
      bundle(published) + "\n" + bundle(published),
      0,
      65,
    ],
    ["unverified signature", bundle(published), 1, 65],
  ]) {
    const result = spawnSync(
      bash,
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", fixture],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "WasalX/wasalx-platform",
          FIXTURE_COMMIT: commit,
          FIXTURE_REF: published[0][1].pullReference,
          FIXTURE_BUNDLE: signed,
          VERIFY_STATUS: String(verifyStatus),
          FIXTURE_MANIFEST: JSON.stringify({
            commit,
            images: Object.fromEntries(published),
          }),
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, expected, `${label}\n${result.stderr}`);
    if (expected && !verifyStatus)
      assert.match(
        result.stderr,
        /does not cover the exact published digests/u,
        label,
      );
  }
});

test("stable release preflight requires successful main CI and a published RC for the same commit", async () => {
  const { jobs } = parse(
    await readFile(
      new URL("../.github/workflows/release.yml", import.meta.url),
      "utf8",
    ),
  );
  const name = "Verify main CI and the prior release candidate";
  const step = jobs["stable-preflight"].steps.find(
    (step) => step.name === name,
  );
  assert(
    ![...jobs.stg.steps, ...jobs.prod.steps].some((step) => step.name === name),
  );
  assert.equal(step.env.GH_TOKEN, "${{ github.token }}");

  const commit = "a".repeat(40);
  const candidate = "v1.2.3-rc.1";
  const stable = "v1.2.3";
  const missing = "No successful published v*-rc.* release for this commit";
  const missingCI = "No verified successful main CI push run for this commit";
  const fixture = String.raw`
git() {
  case "$*" in
    'rev-parse HEAD') printf '%s\n' "$FIXTURE_COMMIT" ;;
    "ls-remote --exit-code origin refs/tags/$FIXTURE_TAG refs/tags/$FIXTURE_TAG^{}")
      printf '%s\trefs/tags/%s^{}\n' "$FIXTURE_TAG_COMMIT" "$FIXTURE_TAG" ;;
    *) return 2 ;;
  esac
}
gh() {
  case "$1 $2" in
    'run list')
      [[ "$*" == "run list --repo $GITHUB_REPOSITORY --workflow ci.yml --branch main --event push --commit $FIXTURE_COMMIT --status success --limit 1 --json databaseId --jq .[0].databaseId // empty" ]] || return 2
      printf '%s\n' "$FIXTURE_CI_RUN"
      return "$FIXTURE_CI_STATUS"
      ;;
    'api --method')
      [[ "$*" == "api --method GET --paginate repos/$GITHUB_REPOSITORY/actions/workflows/release.yml/runs -f event=push -f status=success -f head_sha=$FIXTURE_COMMIT -F per_page=100 --jq .workflow_runs[].head_branch // empty" ]] || return 2
      printf '%s\n' "$FIXTURE_TAGS"
      return "$FIXTURE_API_STATUS"
      ;;
    'release view')
      [[ "$*" == "release view $FIXTURE_TAG --repo $GITHUB_REPOSITORY --json isDraft,isPrerelease --jq .isDraft == false and .isPrerelease == true" ]] || return 2
      printf '%s\n' "$FIXTURE_PUBLISHED"
      return "$FIXTURE_RELEASE_STATUS"
      ;;
    *) return 2 ;;
  esac
}
`;
  const scenarios = [
    {
      label: "published RC with an annotated tag",
      tags: `${stable}\n${candidate}`,
    },
    { label: "no successful main CI push run", ciRun: "", error: missingCI },
    { label: "main CI lookup failed", ciStatus: "1", error: missingCI },
    { label: "no successful RC run", tags: "", error: missing },
    {
      label: "non-RC tag with a published prerelease",
      tags: stable,
      releaseTag: stable,
      error: missing,
    },
    {
      label: "tag points to a different commit",
      tagCommit: "b".repeat(40),
      error: missing,
    },
    {
      label: "release is a draft or is not a prerelease",
      published: "false",
      error: missing,
    },
    { label: "release lookup failed", releaseStatus: "1", error: missing },
    {
      label: "run lookup failed",
      apiStatus: "1",
      error: "Could not verify successful release candidate workflow runs",
    },
  ];
  for (const {
    label,
    tags = candidate,
    releaseTag = candidate,
    tagCommit = commit,
    published = "true",
    ciRun = "123",
    ciStatus = "0",
    apiStatus = "0",
    releaseStatus = "0",
    error,
  } of scenarios) {
    const result = spawnSync(
      bash,
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", fixture + step.run],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "fixture/release",
          FIXTURE_TAG: releaseTag,
          FIXTURE_COMMIT: commit,
          FIXTURE_TAGS: tags,
          FIXTURE_TAG_COMMIT: tagCommit,
          FIXTURE_PUBLISHED: published,
          FIXTURE_CI_RUN: ciRun,
          FIXTURE_CI_STATUS: ciStatus,
          FIXTURE_API_STATUS: apiStatus,
          FIXTURE_RELEASE_STATUS: releaseStatus,
        },
      },
    );
    assert.ifError(result.error);
    assert.equal(
      result.status,
      error ? 1 : 0,
      `${label}\n${result.stdout}${result.stderr}`,
    );
    assert.equal(result.stdout.trim(), error ? `::error::${error}` : "", label);
  }
});
