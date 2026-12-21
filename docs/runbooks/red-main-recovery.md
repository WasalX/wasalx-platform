# Red-main recovery

## Confirm the regression

1. Delivery records the failed [Tier 2 or Tier 3 check](../../DELIVERY.md#cicd-tiers) on the incident
   Bug and routes it to the owning lead. Capture the workflow path and definition SHA, run ID and
   attempt, job ID and name, affected step and its actual conclusion, executing checkout SHA and the
   subject SHA. Use `gh api "repos/$repo/actions/runs/$run/attempts/$attempt"` and the paginated
   attempt jobs endpoint under `/jobs?per_page=100`. Use `gh run view -R "$repo" --job "$job_id" --log`
   for the step's log. Use the reviewed App from outside the checkout. Capture the immutable inputs
   the step consumed even when the step fails. A setup failure, cancelled guard, or installer
   blocked before resolving a publication has no usable product result.
2. Verify the failing and last green endpoints exercised the same check. In a disposable checkout,
   choose a verified green ancestor with `git merge-base --is-ancestor` and bisect the full range.
   Include revisions whose Tier 2 guards were superseded. When the check cannot run or its inputs
   are unavailable, use `git bisect skip` and record the reason. If skipped revisions leave several
   possible culprits, record the range and candidate list. End with `git bisect reset`.
3. Reproduce on current `main` before preparing a revert. If a descendant already repaired the
   failure, verify and record recovery on that descendant with its own evidence for the affected
   check and publication.

## Verify saved evidence offline

Define the target in `expected.json` independently of the run being checked. For example, a revert
that fixes installer workflow logic requires that workflow definition from the recovery revision,
even when another revision can install the same images. Record the checkout that executed the
affected step. Nightly may detach to the publication commit after loading its workflow from another
revision. The alias workflow may run at a different revision from the CI publication it consumes.
For a reusable workflow, verify which caller and called definition actually ran before recording
the definition SHA. Retrieve the metadata and logs from trusted readbacks and keep the source links
with the evidence. Establish the source of each saved record before classifying it.

| Record | Required fields |
| --- | --- |
| Both JSON files | `workflow` (repository-relative workflow path), `workflowSha`, `codeSha`, `subjectSha` (full Git SHAs), `job`, and `step`. |
| `observed.json` | `runRecord` from the Actions run-attempt API and `jobRecord` from that attempt's jobs API. The checker takes the outcome from the unique completed step with the expected name. Verify the operation ran before using that result. |
| Installer and alias publication, in both JSON files | `publication` with `run`, `attempt`, `artifact` (positive integer IDs), `manifestSha256`, and `receiptSha256` (hashes prefixed with `sha256:`). Verify the immutable artifact ID against the producing run and attempt before saving the manifest and producing-attempt receipt. Record the validated identity from before the rehearsal or alias operation. A trigger or candidate artifact summary on its own is insufficient. |
| Alias operation | In the target, `alias` has `image` and `operation` (`read` or `write`). In the observation, `alias` has `image`, `revision`, `digest`, and `effect`. Use `failed` for a failed operation on that image, `verified` for a proven exact-digest read, and `advanced` for a verified write of the exact digest. Classify a held or skipped write as unverified. |
| Tier 2 or Tier 3 CodeQL target | `scan` with full branch `ref`, workflow `analysisKey`, and all required language `categories` from the affected workflow at the target definition. |
| Tier 2 or Tier 3 CodeQL observation | `scan` with the actual `alertRef`, complete open `alerts` for that ref, and `before` and `after` snapshots bracketing that read. Each snapshot has `ref`, `commit`, and `analyses` with the original analysis metadata. Capture both snapshots for clean and blocking responses. Today’s branch alerts combined with historical analyses cannot supply this record. |

For a publication, pass the exact downloaded files in this order.

```sh
python3 -I -B scripts/release/check-recovery-evidence.py expected.json observed.json \
  images-manifest.json images-manifest-attempt.json
```

For CodeQL or a source-only check, pass only the two JSON files. Both `failed` and `passed` exit
zero because they are usable observations. A bisect endpoint uses the actual result. Recovery
requires `passed`. `unverified` and `superseded` exit one. A moved ref or changed scan identity
supersedes the captured view. Neither a clean nor a blocking response from that view establishes
the outcome for the old SHA. Preserve the last qualified build and qualify the current eligible SHA
through the existing main-only path. Record independently verified descendants under their own SHAs.

## Revert on the tested base

Aim to land the revert through Tier 1 within 15 minutes. If a mechanical revert would remove an
existing migration or break compatibility, preserve the migration and make a compatible repair
under the same gate. Keep the revert on manual merge. Leave other PRs under the
[ordinary merge rules](../../DELIVERY.md#branching-and-merging).

Before relying on manual revert, Delivery needs the reviewed strict up-to-date rule and an
authorized admin's readback of bypass actors. Check the branch rules for an active
`required_status_checks` rule with `strict_required_status_checks_policy` enabled and the existing
`ci-gate` context and integration. Check the ruleset readback for active enforcement and verify
that the merge identity is subject to the rule. In a disposable equivalent, verify
activation, stale-base rejection, a workflow-edit squash on the tested base, and cleanup with the
required checks in force. Verify workflow-edit arming under the ordinary merge rules in that
rehearsal. If those prerequisites are unavailable, record the blocker and leave the revert unmerged.
Verify protection and arming from those separate readbacks.

Pin the tested base `B` and the one-commit PR head `H`. Check that `B` is the sole parent of `H`,
the PR targets `main` with auto-merge off, and the passing pull-request attempt's metadata binds
head `H` and base `B`. Check the `ci-gate` result and its `REVIEW_BASE` log for `B`.
Apply the independent review rule for critical edits. Read back the live base before using the
reviewed App to run `gh pr merge "$pr" -R "$repo" --squash --match-head-commit "$H"`. Use
`contents=write,pull_requests=write` and add `workflows=write` only for workflow changes. After the merge, verify the reported squash
commit has sole parent `B` and the tree tested on `H`. If the base moved and GitHub rejects the
merge, re-evaluate the failure and test a fresh head.

## Confirm the affected tier

Verify every applicable job in the affected tier on the recovery SHA. Use the attempt's job
records and the [CI inventory](../../DELIVERY.md#cicd-tiers), including any affected standalone
installer, alias, or CodeQL workflow. Accept a skip only when the workflow condition at the proved
revision makes that job inapplicable. A newer push can supersede Tier 2 before it confirms the
revert. Verify the descendant's tier and report it as descendant recovery. For Tier 3, full
qualification must target `main` and the selected run must report the eligible SHA. Match the
installer to the required publication and checkout even when its latest passing run used older images.

Delivery still needs an authorized capture path that emits the complete input identity before each
operation and captures the alert view on both sides of the read. Older attempts may lack this
evidence. A fully observed synthetic check exercises classification only. Live qualification,
the protected merge rehearsal and the independent review are separate prerequisites. Keep the
prior qualified build until the existing promotion gates admit a successor.
