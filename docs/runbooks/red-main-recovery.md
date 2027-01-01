# Red-main recovery

Use this procedure when a required check makes `main` red. Keep the incident Bug open until the
recovery evidence and the forward fix are recorded. The checked-in workflow baseline is four files
`ci.yml`, `scheduled.yml`, `release.yml`, and the temporary `branch-image.yml`. This procedure uses
GitHub's native branch rules and the repository GitHub App. It adds no workflow, hook, label, or
custom admission script.

Set the repository once for the commands below.

```sh
repo=WasalX/wasalx-platform
```

## Identify the failing revision

Record the workflow path, run and attempt IDs, job ID and name, failing step, `head_sha`, and the
SHA actually exercised by that step. Read the run and job from the same attempt. A setup, checkout,
publication, or cancelled step is unavailable evidence and cannot identify a product regression.

```sh
gh api "repos/$repo/actions/runs/$run/attempts/$attempt"
gh api --paginate "repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100"
gh run view -R "$repo" --job "$job" --log
```

Before an installer, image-alias, or CodeQL operation, record the complete input identity from the
producer readback. The checked-in `record_input_identity` helper writes one JSON record to the step
summary and rejects missing workflow, checkout, run, or attempt identities. Include the workflow
definition SHA, executing checkout SHA, subject SHA, job, step, and the exact publication tuple of
run, attempt, artifact ID, manifest digest, and receipt digest. For CodeQL include the full ref,
analysis key, language categories, analysis IDs, alert ref, and before and after ref snapshots.

The CI paths call the helper immediately before installer construction, alias validation, each
CodeQL analysis, and the CodeQL alert gate, and call it again only after a successful result.
Reproduce the same record in a disposable rehearsal with `source scripts/release/image-manifest.sh;
record_input_identity <operation> <artifact-tuple> <manifest> <receipt>` after exporting the workflow
values. A failed record is an unavailable endpoint. Never substitute a later successful run for the
failing record.

Select a verified green ancestor and the failing endpoint. Check ancestry and bisect the same job,
step, and inputs in a disposable checkout. Mark unavailable runs as skipped with their reason.

```sh
git fetch --no-tags origin main
git merge-base --is-ancestor "$green" "$failing"
git bisect start "$failing" "$green"
# Run the same check at each candidate.
git bisect good "$green_candidate"
git bisect bad "$failing_candidate"
git bisect skip "$unavailable_candidate"
git bisect reset
```

A skipped or superseded run does not identify a regression endpoint. If a later commit already
repairs the failure, qualify that descendant separately and do not revert a healthy `main`.

## Prepare the revert

1. Confirm the same regression on the current `main` tip. Create a one-commit revert PR with the
   verified failing tip `B` as its only parent. Keep auto-merge off and run the ordinary PR gate and
   required review for the change.
2. Read back the active protection before relying on a tested-base merge. Record the rule or ruleset
   ID, enforcement, required contexts, any `strict_required_status_checks_policy` value, and bypass
   actors. Do not assume that a strict policy field exists or is enabled. The readback must require
   `ci-gate`, deny bypass for the merge identity, and provide either an active strict up-to-date
   rule or an equivalent live-base check immediately before merge.

   ```sh
   gh api "repos/$repo/rules/branches/main"
   gh api --paginate "repos/$repo/rulesets?includes_parents=true"
   ```

   If the readback is unavailable, `ci-gate` is not required, or the merge identity can bypass the
   protection, leave the revert unmerged.

3. Rehearse the stale-base rejection and a workflow-edit squash in a disposable equivalent with
   required checks in force. Grant `workflows: write` only to a workflow-edit PR. Ordinary reverts
   use the minimum `contents: write,pull_requests: write` merge grant.
4. Handle migrations with the additive migration rule. Never edit, delete, or renumber an applied
   migration. If the regression involves a migration, keep the applied file intact and include a
   forward-compatible code rollback or a new additive migration that restores the required
   behavior. Follow the [migration naming and review rules](../../DELIVERY.md#source-checks)
   and run the migration-number check before qualifying the revert.

## Merge and verify recovery

Read the live base immediately before merging. The PR must target `main`, have auto-merge disabled,
have sole parent `B`, and have passed `ci-gate` against base `B`. If `main` moved, reject the stale
revert, rebuild it from the new base, and requalify it.

```sh
gh api "repos/$repo/git/ref/heads/main" --jq .object.sha
gh pr view "$pr" -R "$repo" --json baseRefName,headRefOid,autoMergeRequest
git rev-list --parents -n 1 "$H"
gh pr checks "$pr" -R "$repo" --required
```

Merge only while the live base is still `B`.

```sh
gh pr merge "$pr" -R "$repo" --squash --match-head-commit "$H"
```

Read back the PR and squash commit. Require a merged state, the squash tree from `H`, and sole
parent `B`. Never force-push or rewrite public history. Run the affected check on the revert squash
SHA and record the exact workflow path, event, branch, `head_sha`, job, step, and input identity.

For installer and alias jobs, match the publication run, attempt, artifact, manifest, receipt, and
digest tuple. For CodeQL, require clean alerts for the exact ref and stable before and after analysis
IDs. A newer push supersedes evidence on an earlier SHA. Preserve the last qualified build until the
existing promotion gates admit the successor.

After recovery is confirmed, link the run and protection readback evidence on the Bug, then land the
forward fix with a regression test. If the revert is superseded or aborted, record the reason and
leave the current `main` state intact.
