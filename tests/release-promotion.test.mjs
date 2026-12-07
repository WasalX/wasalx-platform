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

test("dev deployment receipts retain exact digests and reject invalid identities and inputs", () => {
  const commit = "a".repeat(40);
  const image = "ghcr.io/wasalx/portal@sha256:" + "b".repeat(64);
  const receipt = { run: 17, attempt: 2, result: "DEPLOYED", images: [image] };
  const invoke = (row, id = commit + "-17-2") =>
    spawnSync(bash, ["--noprofile", "--norc", "-c",
      'source scripts/release/image-manifest.sh; validate_dev_receipt "$FIXTURE_SHA" "$FIXTURE_ID" "$FIXTURE_RECEIPT"',
    ], { encoding: "utf8", env: { ...process.env, FIXTURE_SHA: commit, FIXTURE_ID: id,
      FIXTURE_RECEIPT: JSON.stringify(row) } });
  for (const result of ["DEPLOYED", "ROLLED_BACK", "GATE_FAILED", "DEPLOY_FAILED", "RECOVERY_REQUIRED"]) {
    const row = { ...receipt, result, images: result === "GATE_FAILED" ? [] : [image] };
    const valid = invoke(row);
    assert.equal(valid.status, 0, valid.stderr);
    assert.deepEqual(JSON.parse(valid.stdout), row);
  }
  for (const invalid of [invoke(receipt, commit + "-17-3"), invoke({ ...receipt, images: ["bad\ninput"] }),
    invoke({ ...receipt, images: [] })]) {
    assert.ok(invalid.status > 0, invalid.stderr);
    assert.match(invalid.stderr, /invalid dev receipt/u);
  }
});

test("release promotion uses existing tags and the intended environment protections", async () => {
  const [source, script, helper] = await Promise.all([
    readFile(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"),
    readFile(new URL("../scripts/release/promote-tag.sh", import.meta.url), "utf8"),
    readFile(new URL("../scripts/release/image-manifest.sh", import.meta.url), "utf8"),
  ]);
  const workflow = parse(source);
  assert.deepEqual(workflow.on, { push: { tags: ["v*"] } });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const { jobs } = workflow;
  const preflight = jobs["stable-preflight"];
  assert.deepEqual(Object.keys(jobs).sort(), ["prod", "stable-preflight", "stg"]);
  assert(!Object.hasOwn(preflight, "environment"));
  assert.deepEqual(preflight.permissions, { actions: "read", contents: "read" });
  assert.equal(jobs.prod.needs, "stable-preflight");
  assert(!Object.hasOwn(jobs.stg, "needs"));
  const commands = [script, helper, ...preflight.steps.map(step => step.run ?? "")];
  const promotionPermissions = { actions: "read", contents: "write", packages: "write" };
  assert.deepEqual(jobs.prod.permissions, promotionPermissions);
  assert.deepEqual(jobs.stg.permissions, { ...promotionPermissions, "security-events": "read" });
  for (const name of ["prod", "stg"]) {
    const job = jobs[name];
    assert.equal(job.environment, name);
    assert(job.steps.some(step => step.run === "bash scripts/release/promote-tag.sh"));
    commands.push(...job.steps.map(step => step.run ?? ""));
  }
  const shell = commands.join("\n");
  assert.doesNotMatch(shell, /\bgit\s+(?:tag|push|update-ref)\b|\/git\/refs\b/u);
  const releaseCommands = shell.match(/\bgh release (?:create|new)\b[^\n]*/gu) ?? [];
  assert.equal(releaseCommands.length, 1);
  assert.match(releaseCommands[0], /\s--verify-tag\s/u);
  assert.match(releaseCommands[0], /\s--notes-file "\$notes"\s/u);
  assert.match(script, /^ {2}gh release upload "\$GITHUB_REF_NAME" "\$manifest" --repo "\$GITHUB_REPOSITORY" --clobber$/mu);

  const lines = script.replace(/[ \t]*\\\r?\n[ \t]*/gu, " ").split(/\r?\n/u);
  assert(lines.includes('[[ "$GITHUB_REF_NAME" =~ ^v[A-Za-z0-9_.-]{0,127}$ ]]'));
  assert(lines.includes("source scripts/release/image-manifest.sh"));
  assert(lines.includes('require_tag_commit "$GITHUB_REF" "$commit"'));
  assert(lines.includes('download_main_image_manifest "$commit" "$directory"'));
  assert.match(helper, /--workflow ci\.yml --branch main[^\n]*\n\s*--event push --commit "\$commit" --status success/u);
  assert(lines.includes('  if [[ "$GITHUB_REF_NAME" == v*-rc.* ]]; then flags+=(--prerelease); fi'));
  assert.equal(jobs.stg.if, "${{ github.repository == 'WasalX/wasalx-platform' && contains(github.ref_name, '-rc.') }}");
  assert.equal(jobs.stg.steps[0].run, '[[ "$GITHUB_REF_NAME" == v*-rc.* ]]');
  assert.equal(jobs.prod.if, "${{ !contains(github.ref_name, '-rc.') }}");
  assert.equal(preflight.if, jobs.prod.if);
  assert.match(preflight.steps[0].run, /^\[\[ "\$\{GITHUB_REF_NAME,,\}" != \*-rc\.\* \]\] \|\| \{ [^\n]*; exit 1; \}$/mu);
});

test("workflows and scripts never request GitHub-generated release notes", () => {
  const result = spawnSync("git", ["grep", "-nE", "-e",
    "--generate[-]notes|generate[_-]release[_-]notes[\"']?[[:space:]]*[:=]|releases/generate[-]notes", "--", ".github", "scripts",
  ], { cwd: repository, encoding: "utf8", timeout: 10_000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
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
    commit, publicationComplete: true, images: { portal, "connector-worker": worker },
    author: "Fixture Author", committer: "Fixture Committer",
  };
  const fixture = String.raw`
source scripts/release/image-manifest.sh
manifest=$(mktemp)
trap 'rm -f -- "$manifest"' EXIT
printf '%s' "$FIXTURE_MANIFEST" > "$manifest"
generate_release_notes "$manifest" "$FIXTURE_TAG" "$FIXTURE_COMMIT" "$GITHUB_REPOSITORY"
`;
  const invoke = (data, tag = "v1.2.3-rc.1", identity = {}) =>
    spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", fixture], {
      cwd: repository, encoding: "utf8", timeout: 10_000, windowsHide: true,
      env: { ...process.env, FIXTURE_MANIFEST: JSON.stringify(data), FIXTURE_TAG: tag,
        FIXTURE_COMMIT: commit, GITHUB_REPOSITORY: source, ...identity },
    });

  for (const [tag, kind] of [["v1.2.3-rc.1", "Release candidate"], ["v1.2.3", "Release"]]) {
    const result = invoke(manifest, tag);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, [
      `# ${kind} \`${tag}\``, "", `Source commit \`${commit}\` in \`${source}\`.`, "",
      "## Verified image digests", "", `- \`${worker.pullReference}\``, `- \`${portal.pullReference}\``, "",
    ].join("\n"));
    assert.doesNotMatch(result.stdout.replaceAll("@sha256:", ""), /@|New Contributors|Fixture Author|Fixture Committer/u);
  }

  for (const invalid of [
    invoke({ ...manifest, images: { ...manifest.images, portal: { ...portal, pullReference: `${portal.pullReference}\n@fixture-user` } } }),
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

test("release promotion gates the exact RC commit and verifies the registry's manifest bytes", () => {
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
attest_release_manifest() { [[ "$2" == "$FIXTURE_COMMIT" ]]; }
generate_release_notes() { printf 'Fixture release notes\n'; }
cosign() { :; }
python3() { :; }
jq() {
  case "$2" in
    '.linuxAmd64Sha256') printf 'fixture-pin\n' ;;
    '.images[].pullReference') printf '%s@%s\n' "$FIXTURE_IMAGE" "$FIXTURE_DIGEST" ;;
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
builtin source scripts/release/promote-tag.sh
`;
  const tier3 = `Tier 3 lookup for ${commit}`;
  const changedBytes = `${manifest}\n`;
  const actual = `sha256:${createHash("sha256").update(changedBytes).digest("hex")}`;
  for (const [tag, bytes, tier3Status, status, output] of [
    [rc, manifest, 0, 0, [tier3, "release created"]],
    [rc, manifest, 1, 1, [tier3]],
    [rc, changedBytes, 0, 1, [tier3, `::error::Digest mismatch for ${image}:${rc} (expected ${digest}, got ${actual})`]],
    [stable, manifest, 1, 0, ["release created"]],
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

test("RC promotion requires hosted provenance for every canonical digest", () => {
  const commit = "a".repeat(40);
  const digests = ["sha256:" + "b".repeat(64), "sha256:" + "c".repeat(64)];
  const data = JSON.stringify({ commit, publicationComplete: true, images: Object.fromEntries(
    ["control-api", "portal"].map((image, index) => [image, {
      digest: digests[index], pullReference: "ghcr.io/wasalx/" + image + "@" + digests[index],
    }]),
  ) });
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
  [[ "$*" == "--repo $GITHUB_REPOSITORY --bundle-from-oci --predicate-type https://slsa.dev/provenance/v0.2 --signer-workflow $GITHUB_REPOSITORY/.github/workflows/branch-image.yml --source-ref refs/heads/main --source-digest $FIXTURE_COMMIT" ]] || return 3
  printf '%s\n' "$ref" >&2
  if [[ "$ref" == *"$REJECT_SUFFIX" ]]; then
    printf '%s\n' "$VERIFY_DIAGNOSTIC" >&2
    return "$VERIFY_STATUS"
  fi
}
attest_release_manifest "$manifest" "$FIXTURE_COMMIT"
`;
  const invalid = JSON.parse(data);
  invalid.images.portal.pullReference += "\ninvalid";
  const cases = [
    { manifest: data, diagnostic: "", status: 0, expected: 0 },
    { manifest: data, diagnostic: "no attestations matched the source digest", status: 1, expected: 65 },
    { manifest: data, diagnostic: "error from registry: unexpected status code 502", status: 1, expected: 1 },
    { manifest: data, diagnostic: "GET: dial tcp: i/o timeout", status: 1, expected: 1 },
    { manifest: data, diagnostic: "Get: EOF", status: 1, expected: 1 },
    { manifest: data, diagnostic: "", status: 124, expected: 124 },
    { manifest: JSON.stringify(invalid), diagnostic: "", status: 0, expected: 65 },
  ];
  for (const { manifest, diagnostic, status, expected } of cases) {
    const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", fixture], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 10_000, windowsHide: true,
      env: { ...process.env, GITHUB_REPOSITORY: "WasalX/wasalx-platform", FIXTURE_COMMIT: commit,
        FIXTURE_MANIFEST: manifest, REJECT_SUFFIX: status ? digests[1] : "unmatched",
        VERIFY_DIAGNOSTIC: diagnostic, VERIFY_STATUS: String(status) },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr);
    const refs = result.stderr.trim().split(/\r?\n/u).filter(line => line.startsWith("oci://"));
    if (manifest !== data) {
      assert.deepEqual(refs, []);
      assert.match(result.stderr, /invalid image reference/u);
    } else assert.deepEqual(refs,
      ["oci://ghcr.io/wasalx/control-api@" + digests[0], "oci://ghcr.io/wasalx/portal@" + digests[1]]);
    if (expected) assert.equal(result.stdout, "");
    else assert.deepEqual(JSON.parse(result.stdout).verifiedProvenance, digests);
  }
});

test("stable release preflight requires successful main CI and a published RC for the same commit", async () => {
  const { jobs } = parse(await readFile(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"));
  const name = "Verify main CI and the prior release candidate";
  const step = jobs["stable-preflight"].steps.find(step => step.name === name);
  assert(![...jobs.stg.steps, ...jobs.prod.steps].some(step => step.name === name));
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
    { label: "published RC with an annotated tag", tags: `${stable}\n${candidate}` },
    { label: "no successful main CI push run", ciRun: "", error: missingCI },
    { label: "main CI lookup failed", ciStatus: "1", error: missingCI },
    { label: "no successful RC run", tags: "", error: missing },
    { label: "non-RC tag with a published prerelease", tags: stable, releaseTag: stable, error: missing },
    { label: "tag points to a different commit", tagCommit: "b".repeat(40), error: missing },
    { label: "release is a draft or is not a prerelease", published: "false", error: missing },
    { label: "release lookup failed", releaseStatus: "1", error: missing },
    { label: "run lookup failed", apiStatus: "1", error: "Could not verify successful release candidate workflow runs" },
  ];
  for (const {
    label, tags = candidate, releaseTag = candidate, tagCommit = commit, published = "true",
    ciRun = "123", ciStatus = "0", apiStatus = "0", releaseStatus = "0", error,
  } of scenarios) {
    const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", fixture + step.run], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 10_000, windowsHide: true,
      env: {
        ...process.env, GITHUB_REPOSITORY: "fixture/release", FIXTURE_TAG: releaseTag, FIXTURE_COMMIT: commit,
        FIXTURE_TAGS: tags, FIXTURE_TAG_COMMIT: tagCommit, FIXTURE_PUBLISHED: published,
        FIXTURE_CI_RUN: ciRun, FIXTURE_CI_STATUS: ciStatus, FIXTURE_API_STATUS: apiStatus, FIXTURE_RELEASE_STATUS: releaseStatus,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, error ? 1 : 0, `${label}\n${result.stdout}${result.stderr}`);
    assert.equal(result.stdout.trim(), error ? `::error::${error}` : "", label);
  }
});
