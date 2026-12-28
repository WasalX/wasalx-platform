# Red-main recovery

Use this procedure when a required Tier 2 or Tier 3 check makes `main` red. Keep the incident Bug
open until the recovery evidence and the forward fix are recorded. This procedure uses GitHub's
native branch rules and the repository GitHub App. It does not add a workflow, label, hook, or
custom admission script.

Set the repository once for the shell commands below.

```sh
repo=WasalX/wasalx-platform
```

## Identify the failing revision

1. Record the workflow path, workflow run ID and attempt, job ID and name, failing step, `head_sha`,
   and the SHA actually exercised by the step. Read the run and job from the same attempt. A setup,
   checkout, publication, or cancelled step is an unavailable result, not a product failure.

   ```sh
   gh api "repos/$repo/actions/runs/$run/attempts/$attempt"
   gh api --paginate "repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100"
   gh run view -R "$repo" --job "$job" --log
   ```

2. Before an installer, image-alias, or CodeQL operation, record the complete input identity. At a
   minimum this includes the workflow definition SHA, executing checkout SHA, subject SHA, job and
   step, and the exact publication tuple of run, attempt, artifact ID, manifest digest, and receipt
   digest. For CodeQL also record the full ref, analysis key, language categories, analysis IDs,
   alert ref, and the before/after ref snapshots. Capture the identity from the producer readback,
   not from a trigger or a candidate summary.
3. Select a verified green ancestor and a failing endpoint. Check ancestry and bisect the same job,
   step, and inputs in a disposable checkout.

   ```sh
   git fetch --no-tags origin main
   git merge-base --is-ancestor "$green" "$failing"
   git bisect start "$failing" "$green"
   # Run the same check at each candidate, then mark only usable results.
   git bisect good "$green_candidate"
   git bisect bad "$failing_candidate"
   git bisect skip "$unavailable_candidate" # record the reason on the Bug
   git bisect reset
   ```

   A skipped or superseded run does not identify a regression endpoint. If a later commit already
   repairs the failure, qualify that descendant separately and do not revert a healthy `main`.

## Verify evidence and alert inputs

Keep one evidence record per executed revision. Bind every record to the workflow definition SHA,
executing code SHA, subject SHA, and exact artifact tuple. If the same publication is exercised by
different workflow code, save separate records. A descendant used for recovery gets its own record.

For an installer or alias result, verify the producer run and attempt, artifact ID, downloaded
manifest bytes, producing-attempt receipt, and every image digest. For an alias, record the image,
subject revision, digest, and whether the operation failed, verified an existing digest, or advanced
the exact digest. A held, skipped, or ambiguous write remains unverified.

For CodeQL, query the exact ref and keep the analysis rows and open alerts from that ref. Re-read the
ref and analysis IDs after the alert query. If the ref moved, IDs changed, or the read was incomplete,
mark the result superseded. Do not combine today's default-branch alerts with historical analyses.
Preserve the last qualified build and qualify the current eligible SHA through the existing main-only
path. A pinned branch is evidence for the incident and cannot qualify a release or deployment.

## Prepare and merge the revert

1. Confirm the same regression on the current `main` tip. Create a one-commit revert PR with the
   verified failing tip `B` as its only parent. Keep auto-merge off. Run the ordinary PR gate and
   independent review rules for the revert.
2. Before relying on a tested-base merge, an authorized repository administrator reads back the
   active protection. Require an active strict required-status-check rule for `refs/heads/main`,
   the `ci-gate` context and integration, and no bypass actor for the merge identity.

   ```sh
   gh api "repos/$repo/rules/branches/main"
   gh api --paginate "repos/$repo/rulesets?includes_parents=true"
   ```

   Record the rule ID, enforcement, strict setting, required check, and bypass actors on the Bug.
   If the readback is unavailable or permits a bypass, stop and leave the revert unmerged.
3. In a disposable equivalent, rehearse activation and cleanup of the strict rule, rejection of a
   stale-base revert, and a workflow-edit squash on the tested base with required checks in force.
   Arm a workflow-edit PR only through the ordinary merge rules and verify one merge and its
   readback. Grant `workflows: write` only for that workflow edit. Ordinary reverts use the minimum
   `contents: write,pull_requests: write` merge grant.
4. Read the live base immediately before merging. Verify that the PR head `H` has sole parent `B`,
   targets `main`, has auto-merge disabled, and passed `ci-gate` against base `B`.

   ```sh
   gh api "repos/$repo/git/ref/heads/main" --jq .object.sha
   gh pr view "$pr" -R "$repo" --json baseRefName,headRefOid,autoMergeRequest
   git rev-list --parents -n 1 "$H"
   gh pr checks "$pr" -R "$repo" --required
   ```

   Merge only when the live tip is still `B`.

   ```sh
   gh pr merge "$pr" -R "$repo" --squash --match-head-commit "$H"
   ```

   Read back the PR and squash commit. Require a merged state, the squash tree from `H`, and sole
   parent `B`. If the base moved or the response is ambiguous, resolve it from GitHub readbacks and
   restart against a newly tested head. Do not force-push or rewrite public history.

5. Route any proposed per-SHA Tier 2 concurrency change to the Skill Owner with measurements and a
   documented case against the shared cancelling-concurrency rule. Keep that implementation out of
   the incident revert.

## Confirm recovery

Check the affected tier on the revert squash SHA. Require the exact workflow path, event, branch,
`head_sha`, job, step, and input identity in every successful attempt. For Tier 3, require the full
qualification gate and each affected standalone workflow. For installer and alias jobs, match the
publication run, attempt, artifact, manifest, receipt, and digest tuple. For CodeQL, require clean
alerts for the exact ref and stable before/after analysis IDs. A newer push supersedes evidence on
the earlier SHA. Record descendant recovery separately and keep the last qualified build until the
existing promotion gates admit the successor.

After recovery is confirmed, link the run and readback evidence on the Bug, then land the forward fix
with a regression test. If the revert is superseded or aborted, record the reason and leave the
current `main` state intact.
