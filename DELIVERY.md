# WasalX delivery

Follows engineering standard r53.

WasalX Delivery owns CI admission, releases, deployments, rollback, and runtime alerts. WasalX QA owns test and journey evidence. Use the [alert response runbook](docs/runbooks/alert-response.md) for runtime incidents.

## Branching and merging

- Open one ready PR on a short-lived branch targeting `main`. Use a specific imperative title of at most 70 characters, with status tags and dates omitted. Fill out the issue reference, What, Why, Test, and Changelog fields in the [PR template](.github/pull_request_template.md). The [format checker](scripts/pr-format-check.py) runs when a PR opens or changes.
- Squash-merge directly to `main` on green Tier 1 CI. The required status check is `ci-gate`. Update the branch for a real conflict or when branch protection requires it. The cutover and follow-up consolidated PR admission. [CI cutover #1134](https://github.com/WasalX/wasalx-platform/issues/1134) · [CodeQL cutover #1276](https://github.com/WasalX/wasalx-platform/pull/1276)
- Changes in a [critical class](.github/critical-paths.json), including non-dependency `package.json` changes and weakened test coverage, need one independent full-diff review. Routine dependency updates merge on green required CI and `dependency-review`. The reviewer returns all findings together. Fix and test each finding and its class before pushing again.
- The project App posts the review as `VERDICT: GO <sha>` or `VERDICT: NO_GO <sha>` using the full reviewed head SHA. The base-branch verifier accepts a GO only while the reviewed critical files match the PR head. The same reviewer re-checks fixes after a NO_GO and any changed critical files after a GO. A GO whose first line names the PR's current head from a reviewer listed in `reviewerAccountIds` automatically re-runs that head's failed `ci-gate` job through the [verdict rerun workflow](.github/workflows/verdict-rerun.yml), when no other job in its latest CI run failed. The workflow logs why it skipped any other verdict comment. A GO posted before that run's `ci-gate` job starts needs no rerun, because `ci-gate` reads it when it runs.
- Re-run the failed `ci-gate` by hand only where the workflow skips or fails: a GO naming an older head whose critical files match the current head, posted after that head's CI finished; a failed rerun API call; or a GO posted after `ci-gate` failed while other jobs in its run were still running. First check that the GO names the head, or an older head with matching critical files, and that no other job failed, then re-run only the `ci-gate` job. When other jobs failed too, fix them instead; their next run runs `ci-gate` again.
- Enable auto-merge at opening when workflows are untouched. Required CI enforces listed reviews. For workflow edits, wait for a GO on the current head before enabling auto-merge and switch it off before a later push. Keep revert PRs on manual merge. Use the reviewed project GitHub App for agent pushes, PRs, and reruns.

## Checks

- The [Docker stack smoke preflight](scripts/test-docker-stack.sh) runs in Unit 1/2 on affected PRs, both [main CI schedules](#cicd-tiers), and full manual CI runs.
- [`dev-install-dryrun`](.github/workflows/ci.yml) runs the installer in a disposable container on affected PRs, both [main CI schedules](#cicd-tiers), and full manual CI runs.
- [Main publication](.github/workflows/branch-image.yml) binds a direct squash merge to the PR whose merge SHA matches the main push. It verifies Tier 1 success for that PR's exact head and merge ref before publishing.
- [Nightly install](.github/workflows/nightly-install.yml) independently rehearses installation and recreation from published images. RC tags trigger a rehearsal for the exact tagged commit. See the [installer evidence rules](docs/release.md#nightly-installer-evidence).
- The [quarterly restore workflow](.github/workflows/control-plane-restore.yml) tests control-plane PostgreSQL recovery on a disposable runner. Use the [backup and restore runbook](docs/runbooks/control-plane-backup-restore.md#rehearse-recovery) for the separate object-backed rehearsal.

### CI/CD tiers

**Tier 1, PR gate.** [CI](.github/workflows/ci.yml) always runs `ci-gate` for PRs. It requires workflow lint, PR format, privacy, dependency review, applicable source, portal HTTP, DEV install, and infrastructure checks, and any required review verdict. A required job that fails, is cancelled, is missing, or skips unexpectedly fails admission. The [verified diff selector](scripts/ci-selection.mjs) selects affected tests and jobs. Changes under `.github/`, patches, selector code or its tests, package manifests, lockfiles, workspace settings, `.npmrc`, and shared configuration select all applicable Tier 1 checks. Structural changes, unmapped inputs, and unreadable diffs also select the full tier.

**Tier 2, main push.** The [fast guard](.github/workflows/main-fast.yml) builds and typechecks services, builds the portal, and checks its HTTP rendering and security headers. Each main push gets its own fast guard run for its SHA, in parallel, and a newer push never cancels it. Main `ci-gate` requires successful image publication. [Main CodeQL](.github/workflows/codeql.yml) scans independently.

**Tier 3, scheduled or manual main qualification.** Both [main CI schedules](.github/workflows/ci.yml), `43 */6 * * *` and `43 23 * * *`, run the full suite. Dispatch on `main` with `maintenance_only: false` for qualification. See the [red-main runbook](#revert-first-red-main-runbook) for recovery evidence. This tier runs PostgreSQL and portal integration, application and platform browser journeys, Storybook, Keycloak, Zammad compatibility, ClamAV, the full image matrix with Foundation upgrade and restore rehearsals, and CodeQL with an enforced code-scanning gate. Unit coverage runs independently on the six-hour schedule or a `maintenance_only: true` dispatch. A maintenance-only dispatch has no `ci-gate`.

**Cache seeding, outside CI.** The [cache seed workflow](.github/workflows/cache-seed.yml) saves the main caches that PR and queue jobs restore. A cache saved on `main` can be restored by runs of any workflow, so seeding runs apart from CI. A failed or cut-off seed turns its own run red, but never fails the `ci.yml` run that image aliases, releases, Tier 3 qualification and DEV deploys read. The workflow seeds every cache on the `43 */6 * * *` schedule and on a manual dispatch. A main push seeds each cache whose key inputs it changes, such as the lockfile or ESLint configuration, so PR jobs restore a warm cache without waiting for the schedule. `seed-selection` lists those inputs. A test fails when a seeded cache key hashes a pattern `seed-selection` does not list, or reads an unlisted file through `readFileSync`, a module import, a `bash` script or `git ls-files` pathspecs. The one exception is the service build sources, because the fast guard saves that cache on every main push with the same Node version. Tool versions taken from the runner image, such as Python and Ruby in the source-hook key, are left to the schedule backstop.

| Workflow | Job | Tier | Why |
| --- | --- | --- | --- |
| [CI](.github/workflows/ci.yml) | `changes` | 1, 3 | Selects affected checks on PRs and generates the full catalog in scheduled and manual Tier 3 runs. |
| CI | `workflow-lint` | 1, 3 | Rejects invalid workflows before merge and qualifies the scheduled or dispatched commit. |
| CI | `storybook` | 3 | Runs Chromium accessibility, RTL and visual journeys. |
| CI | `privacy` | 1 | Enforces the privacy result before admission. |
| CI | `dependency-review` | 1 | Reviews dependency changes against the PR base. |
| CI | `dev-install-dryrun` | 1, 3 | Exercises the installer in a disposable container when selected on PRs and in every full Tier 3 run. |
| CI | `checks` | 1, 3 | Checks formatting, lint, type safety and test collection, and runs affected or full unit shards. |
| CI | `integration` | 3 | Runs all PostgreSQL suites across four shards. |
| CI | `portal-http` | 1 | Builds the portal twice, fails if the client output differs, and checks its HTTP rendering, `/app` JS bundle budget, and security headers when selected on PRs. |
| CI | `portal-browser-build` | 3 | Builds the portal artifact used by browser jobs. |
| CI | `portal-integration` | 3 | Exercises the built portal, signed sessions and platform flows. |
| CI | `application-e2e` | 3 | Covers operator journeys across Chromium roles and locales. |
| CI | `platform-operator-e2e` | 3 | Covers platform operator journeys in both locales. |
| CI | `keycloak-identity` | 3 | Exercises Keycloak sign-in, recovery and MFA in a browser. |
| CI | `integration-coverage` | 3 | Verifies all PostgreSQL scenarios ran across the shards. |
| CI | `infra-validate` | 1, 3 | Validates Compose, Helm and OpenTofu when selected on PRs and in every full Tier 3 run. |
| CI | `images` | 3 | Builds the full image matrix and rehearses Foundation upgrades in scheduled and manual Tier 3 runs. |
| CI | `installer-portal` | 3 | Exercises the portal build from the installer archive. |
| CI | `publish` | 2 | Publishes candidate image digests for main. |
| CI | `zammad-compatibility` | 3 | Qualifies the pinned Zammad image and add-on together. |
| CI | `clamav-runtime` | 3 | Runs the scanner startup and refresh rehearsal in scheduled and manual Tier 3 runs. |
| CI | `codeql` | 3 | Runs CodeQL analysis on the scheduled or dispatched Tier 3 commit. |
| CI | `code-scanning-gate` | 3 | Checks open platform code-scanning alerts after CodeQL and verifies Tier 3 CI and code-scanning qualification for the pinned Zammad add-on commit. Blocking alerts or unavailable evidence fail the gate. |
| CI | `test-coverage` | 2, 3 | Reports UI coverage on main pushes and unit coverage on scheduled Tier 3 and maintenance-only dispatches. |
| CI | `ci-gate` | 1, 2, 3 | Requires applicable PR checks and review, main publication, or every scheduled or manual Tier 3 suite job. |
| [Branch image](.github/workflows/branch-image.yml) | `queue` | 2 | Verifies admission for the exact main commit before publication, using the merged PR's Tier 1 gate for direct squash merges. |
| Branch image | `publish` | 2 | Builds, inspects and signs the main image matrix. |
| Branch image | `manifest` | 2 | Records the published image digests for promotion. |
| [Cache seed](.github/workflows/cache-seed.yml) | `seed-selection` | 2, 3 | Selects the cache seeds a main push needs from its changed key inputs. The schedule and dispatches seed every cache. |
| Cache seed | `seed-caches` | 2, 3 | Warms tool and build caches on main pushes that change their key inputs, the six-hour schedule and dispatches. |
| Cache seed | `seed-zammad-cache` | 2, 3 | Warms pinned Zammad image layers on main pushes that change their key inputs, the six-hour schedule and dispatches. |
| [ClamAV runtime](.github/workflows/clamav-runtime.yml) | `clamav-runtime` | 3 | Rehearses scanner startup and refresh against a disposable mirror. |
| [CodeQL](.github/workflows/codeql.yml) | `analyze` | 2, 3 | Scans Actions, Java/Kotlin, JavaScript/TypeScript, Python and Ruby on main pushes and in scheduled and manual Tier 3 CI. |
| [Control-plane restore](.github/workflows/control-plane-restore.yml) | `rehearse` | 3 | Restores a synthetic archive with the full control API schema. |
| [Deploy](.github/workflows/deploy.yml) | `record` | 3 | Records the promotion gate and deploy evidence. |
| Deploy | `record-dev-receipt` | 3 | Binds the DEV receipt to its deployed revision and image digests. |
| [Main image aliases](.github/workflows/main-image-aliases.yml) | `aliases` | 2 | Advances registry aliases from verified main publication. |
| [Mirror images](.github/workflows/mirror-images.yml) | `mirror` | 2 | Prepares pinned upstream objects used by main builds and installers. |
| [Nightly install](.github/workflows/nightly-install.yml) | `nightly-guard` | 3 | Checks whether a recent successful installer run covers the scheduled slot. |
| Nightly install | `zammad-compatibility` | 3 | Runs compatibility in the installer lane. |
| Nightly install | `docker-smoke` | 3 | Validates the live disposable Docker stack. |
| Nightly install | `nightly-install` | 3 | Rehearses installation and recreation using published artifacts. |
| [Privacy](.github/workflows/privacy.yml) | `privacy-scan` | 1 | Screens PRs and keeps independent coverage for repository events. |
| [Release](.github/workflows/release.yml) | `stg` | 3 | Verifies candidate provenance before publishing RC digests. |
| Release | `stable-preflight` | 3 | Resolves and verifies the release candidate for stable promotion. |
| Release | `prod` | 3 | Applies the approved stable promotion gate. |
| [TypeScript comparison](.github/workflows/typescript-comparison.yml) | `select-comparison` | 1 | Selects the advisory comparison from the PR merge diff. A merged or closed PR skips both jobs and cancels its queued comparison through the per-PR run group. |
| TypeScript comparison | `typescript-comparison` | 1 | Checks diagnostics and service output for affected PRs. Failures stay visible in this workflow, and `ci-gate` runs independently. |
| [Zammad compatibility](.github/workflows/zammad-compatibility.yml) | `compatibility` | 3 | Runs the browser and native Rails shards. |
| Zammad compatibility | `source-checks` | 3 | Runs the image contracts and pinned add-on sidebar harness. |
| Zammad compatibility | `database-upgrade` | 3 | Rehearses the database upgrade and pre-upgrade restore with the previous published image, after the source checks. |
| [Main fast guard](.github/workflows/main-fast.yml) | `build-integration` | 2 | Builds the portal twice, fails if the client output differs, and tests its HTTP rendering, `/app` JS bundle budget and security headers in its own run for each main SHA; a newer push never cancels it. |
| Main fast guard | `typecheck` | 2 | Builds the services and runs the TypeScript checks in its own run for each main SHA; a newer push never cancels it. |

### Revert-first red main runbook

Delivery records evidence on the incident Bug and routes it to the owning lead. Use the project
App from outside the checkout for GitHub calls. In these examples, `$repo` is the platform
repository in `owner/name` form and workflow command examples take `-R "$repo"`.

#### Identify the regression

1. Read `gh api "repos/$repo/actions/runs/$run/attempts/$attempt"` and the paginated
   `repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100`. Record the run, attempt,
   workflow, job, step, and conclusion. Use `gh run view --job "$job" --log` to record the failing
   command, source SHA, and any external input it used. Apply the input checks under
   [Verify recovery](#verify-recovery) to the failing run too. Setup failures such as a nightly
   `BLOCKED` publication have no product result. Record the failed prerequisite and its owner.
2. Confirm that the same check exercised both endpoints with verified inputs. Use
   `git merge-base --is-ancestor <green-sha> <failing-sha>` to choose the latest verified green
   ancestor. Run `git bisect start <failing-sha> <green-sha>`, then `git bisect good` or
   `git bisect bad` for each usable result. If a candidate's publication expired or another input
   cannot be recovered, record the SHA and reason and run `git bisect skip`. If Git reports several
   possible first bad commits, record its candidate list and the remaining green-to-red range.
   Leave the culprit unresolved and continue with the owning lead. End with `git bisect reset`.

#### Prepare and merge the revert

1. Read `gh api "repos/$repo/git/ref/heads/main" --jq .object.sha` and reproduce the regression on
   that base, `B`, before opening a revert. If the check passes, record the fixing commit or keep
   investigating an unconfirmed repair. Prepare a one-commit revert PR from `B` and aim to land it
   within 15 minutes through Tier 1. If a verbatim revert removes an existing migration or violates
   a compatibility boundary, keep the migration and revert the code to a compatible state. Add an
   additive corrective migration if needed under the [migration rules](#source-checks). Use the
   same Tier 1, review, base, and recovery checks for this compatible repair.
2. Leave auto-merge off on the revert. Check `gh pr view <pr> --json headRefOid,baseRefName,autoMergeRequest`
   for head `H`, target `main`, and a null auto-merge request. Require `git rev-list --parents -n 1 "$H"`
   to return exactly `H B`. In the passing Tier 1 attempt, verify `event == "pull_request"`,
   `head_sha == H`, and the PR's `head.sha == H` and `base.sha == B` in `pull_requests[]`.
   Require `ci-gate` success and `REVIEW_BASE=B` in its job log. Apply the normal review rules to `H`.
3. Confirm GitHub will enforce that base at merge time. Read `gh api "repos/$repo/rules/branches/main"`.
   Require an active `required_status_checks` rule with `strict_required_status_checks_policy == true`
   and the existing `ci-gate` context and integration. Read its ruleset with
   `gh api "repos/$repo/rulesets/<ruleset-id>"` and verify `enforcement == "active"` and no bypass for
   the merge identity. If the rule or a reviewed readback of its bypass list is unavailable, Delivery
   records a settings blocker and keeps the manual revert unmerged. The App cannot change rulesets.
   To clear the blocker, Delivery owns a separate reviewed settings change for an authorized repo
   admin in **Settings → Rules → Rulesets → main ruleset → Require status checks to pass → Require
   branches to be up to date before merging**. Before relying on it, Delivery records the equivalent
   disposable rule's activation, a stale-base rejection, a tested-base squash, and cleanup. This
   procedure does not pause other PRs or change their auto-merge settings.
4. Read `repos/$repo/git/ref/heads/main` again and require `.object.sha == B`. From `/tmp` run
   `python3 -I "$app_helper" --org WasalX --repo wasalx-platform --permissions contents=write,pull_requests=write,workflows=write gh pr merge <pr> -R "$repo" --squash --match-head-commit "$H"`.
   The workflow grant also applies when arming a workflow-edit PR under the normal merge rules,
   because `--auto --squash` can squash immediately. Delivery verifies the merge or arm result for
   a workflow edit in the disposable rehearsal before relying on that path in an incident.
   Read `gh pr view <pr> --json state,mergeCommit` to confirm `state == "MERGED"` and get
   `mergeCommit.oid`, the squash SHA `S`. Read `gh api "repos/$repo/git/commits/$S"` and verify
   `parents[].sha` contains only `B` and `tree.sha` matches `git rev-parse "$H^{tree}"`. If the base
   moved and GitHub rejected the merge, check the new tip and repeat with a tested head.

#### Verify recovery

1. Require the full affected tier. Use the [job inventory](#cicd-tiers) and attempt API above.
   For jobs checking out their event revision, require the workflow path, branch or tag, event,
   `head_sha == S`, and `conclusion == "success"` on every applicable job. For jobs using other
   inputs, use the checks below. A skip counts only when the workflow's trigger or selection has
   proved the job unnecessary. Record the selection log or inputs and matching workflow condition.
   Missing, failed, cancelled, and unexplained skipped jobs leave recovery open.
   - **Tier 2.** Check both fast guard jobs, main push `ci-gate`, coverage and publication jobs,
     all standalone CodeQL matrix jobs, and image aliases. For cache jobs, compare the seed selection
     log's `seed-caches: seed=` and `seed-zammad-cache: seed=` outputs to the job conclusions.
     For mirroring, compare the paths in `git diff-tree --no-commit-id --name-only -r "$S"` to the
     [mirror trigger](.github/workflows/mirror-images.yml) and require its run when they match.
   - **Tier 3.** Require the full `ci.yml` gate and each standalone qualification relevant to the
     incident, with all their applicable jobs. Delivery's Tier 3 queue dispatches on `main`. For CI,
     use `gh workflow run ci.yml --ref main -f maintenance_only=false` and check the accepted
     attempt's `head_sha`. For the installer, use `gh workflow run nightly-install.yml --ref main
     -f full_nightly=true -f commit="$S"` once the publication is ready. Check the other jobs'
     event SHA separately. If `main` advanced before SHA-driven jobs ran, Delivery records exact
     recovery as unverified and records any fully green newer main SHA as superseding evidence
     after `git merge-base --is-ancestor "$S" <newer-sha>` and the same input checks on that revision.
2. **Installer.** Read the resolver and rehearsal with `gh run view --job "$job" --log`. Compare
   `Installer checkout`'s commit and the rehearsal's `MAIN_SHA` to the intended checkout. For an
   RC tag, also use `gh api "repos/$repo/git/ref/tags/<tag>"` and peel an annotated tag with
   `gh api "repos/$repo/git/tags/<tag-object>"`; its commit must match. Require identical
   `Installer publication` and `Installer rehearsed publication` records, including `commit`,
   `run`, `attempt`, `artifact`, `manifestSha256`, `receiptSha256`, and `imageDigestsSha256`.
   Verify the producer's successful CI push attempt for that commit. Read
   `gh api "repos/$repo/actions/artifacts/<id>/zip"`
   for the recorded artifact. In the archive compare `images-manifest-attempt.json`'s `runId`,
   `runAttempt`, and `manifestSha256` with the recorded values. Verify `receiptSha256` with
   `sha256sum images-manifest-attempt.json` and compare the manifest and sorted digest map hashes
   (`jq -cS '.images | map_values(.digest)' images-manifest.json | sha256sum`). Prefix each
   checksum with `sha256:`. A receipt that cannot be read or matched leaves the result unverified.
3. **Aliases.** Read `SOURCE_SHA`, `SOURCE_RUN`, `SOURCE_ATTEMPT`, and `artifact-ids` in the
   successful alias job log. Read `gh api "repos/$repo/actions/artifacts/<id>"` and check the
   artifact `name`, `workflow_run.id`, and `workflow_run.head_sha` against the `images-manifest`
   source tuple. Download that ID and compare the attempt sidecar's `runId`, `runAttempt`, and
   `manifestSha256` to the source and the raw manifest hash as above. Require the manifest's
   commit to equal `S`, the producer's main push attempt to pass, and both validation and move
   steps to succeed. For each affected alias, the plain `Advanced` or `Kept <alias> at <SHA>`
   result proves the exact manifest digest. A write failure requires `Advanced`, or equivalent hosted disposable
   reproduction of the same write and readback. A signed different digest at the same SHA, a
   skipped write, or a signed newer revision alone supplies no exact-revert proof. For a newer
   revision, check main ancestry and the descendant's own publication, digest, and affected job.
4. **CodeQL.** Independently read `/code-scanning/analyses` and `/code-scanning/alerts` through the
   App helper with `--permissions security_events=read`. Set `ref` to the full analyzed branch ref.
   Read `gh api --paginate --method GET "repos/$repo/code-scanning/alerts" -f ref="$ref" -f state=open`
   and require zero high or critical `rule.security_severity_level` values and zero error
   `rule.severity` values, case-insensitive. Read
   `gh api --paginate --method GET "repos/$repo/code-scanning/analyses" -f ref="$ref" -f tool_name=CodeQL`.
   Compare each required [language](.github/workflows/codeql.yml) with
   `ref`, `commit_sha`, `error == ""` and its matching workflow `analysis_key`. In full CI, check
   that the gate log's ref, SHA, and analysis IDs match the accepted attempt's evidence. If the
   ref advanced, read the gate log and historical analysis rows for that SHA and record fresh
   alert reads as evidence only for the revision they cover. The gate also requires the
   [add-on qualification](docs/release.md) for the pin in `git show "$S:zammad-addon.json"`.
5. Link the attempts and input records on the incident Bug. Finish verifying the affected tier
   before landing the forward fix with regression coverage. The first real recovery exercises
   the live workflow and data paths. Delivery owns that evidence when a red-main incident occurs.

### Source checks

The [source hooks](.pre-commit-config.yaml) cover supported JavaScript, TypeScript, CSS, YAML, Python, Ruby, shell, SQL, Java, and Dockerfile changes. Use `pre-commit run --files <paths>` for the applicable local hooks and see the [development commands](docs/development.md). The infrastructure job validates Compose, Helm, and OpenTofu.

CI preserves applied service migrations and checks that new SQL migration numbers are consecutive against current `main`. Each control API migration adds its SHA-256 and reviewed destructive flag to the [migration ledger](scripts/release/migration-reviewed.json).

## Hosted runner queue

WasalX uses GitHub-hosted runners. The main CI workflow supersedes older runs for the same PR. PR jobs share repository concurrency slots, with four `checks` legs allowed per PR. Scheduled qualification and main publication use separate groups. The standalone privacy workflow keeps one run per event. Delivery tracks pickup and queue cancellations under [#952](https://github.com/WasalX/wasalx-platform/issues/952).

## Test policy

- WasalX QA owns the journey inventory, test coverage, and failing or flaky test triage. WasalX Delivery owns the [merge gate](#branching-and-merging) and pipeline faults. Use the [red main runbook](#revert-first-red-main-runbook) when trunk fails.
- Register every test with its runner. The [hosted ownership guard](tests/hosted-ci.test.mjs) checks the inventory. The [PostgreSQL scenario registry](scripts/postgres-scenario-registry.mjs) assigns tests to four disposable shards and CI verifies their combined coverage.
- The [application browser config](playwright.application.config.ts) uses `@tablet` for 820 px coverage. Add `@tablet-only` for cases exclusive to that viewport. See the [verification guide](docs/verification.md) for synthetic journeys.
- The application config selects the public site in the English and Arabic owner fixture lanes and the Meta transition reviews in the signed-operator lane. Playwright `--list` discovers those cases without fixture files. When running the operator lane, supply the signed storage state and set `WASALX_E2E_REUSE_SERVER=1`. Identity runs require a loopback origin and synthetic credentials, and recovery cases also require the SMTP journal. Execution reports missing prerequisites as errors.
- Never quarantine, skip, retry, or weaken tests to get green. CI's critical-path review covers deleted tests, lost assertions, new skips, and weakened test settings.

## Privacy checks

- Install the private pre-push hook in each agent worktree. Before pushing, scan the outgoing diff, commit text and identities, branch name, and proposed PR title and body. Require the finished marker and zero blocking findings. Use `TZ=UTC` for commit timestamps. Report hit counts only.
- Outside contributors can run the [public scanner](scripts/public-privacy.py). The [privacy workflow](.github/workflows/privacy.yml) screens PRs for Tier 1 and independently scans pushes, including the resulting squash commit, and changes to PR and issue text. The PR opener must match `PR_OPENER_ALLOWLIST`, whose default includes the project publishing App and Dependabot.
- Screen issue and comment text before publication and compare the published body with the screened file. If a leak reaches GitHub, check edit history during cleanup and verify each available revision.

## Environments

`staging: none`. `ci` and `dev` are in service; `dev` runs the [release-candidate checks](docs/release.md).

| Environment | Use and data |
| --- | --- |
| `ci` | GitHub-hosted runners executing Tier 1 PR gates, Tier 2 `main` fast guards, and Tier 3 scheduled full suites on synthetic data. |
| `dev` | Shared test environment for synthetic data scoped to test tenants. Promotes the Tier 3 last known good revision on `main`. |
| `stg` | Configured for synthetic data and currently out of service. The GitHub `stg` environment is used to publish verified RC digests. |
| `prod` | Reserved for authorized live workloads and tenant data. Currently out of service. |

### Runtime

DEV runs the [container installer](scripts/dev-install/README.md#container-installer-configuration). The [production Helm configuration](infra/helm/wasalx/values.yaml) and [Compose definition](compose.yaml) currently describe different service models. Environment configuration supplies runtime settings and secrets. See the [image runbook](docs/runbooks/images-by-digest.md) for digest-based operation.

## Releases

- Cut from a qualified `main` commit and freeze scope at the cut. Safety, privacy, and data-loss fixes may enter after the cut through a new RC. Publish one GitHub Release per milestone, using immutable `vMAJOR.MINOR.PATCH-rc.N` and `vMAJOR.MINOR.PATCH` tags. An authorized org admin creates tags with the publishing App as tagger. Screen the tag message and verify the tagger and peeled target before publishing the ref.
- Keep the publishable image inventory in [`scripts/release/product-images.json`](scripts/release/product-images.json). Main CI builds, inspects, signs, and records the digest of each published image. The [release workflow](.github/workflows/release.yml) promotes the same digests. The [main alias workflow](.github/workflows/main-image-aliases.yml) provides discovery aliases.
- Stage an object-storage update by setting the service's `staged` reference in the [full Compose inventory](compose.full.yaml) to its configured fallback image at the new digest. After the [main mirror job](.github/workflows/mirror-images.yml) verifies that digest, switch the active reference to the verified mirror and clear `staged` in a second PR. CI fixture mirror changes follow the same staged process with an authenticated pull.
- Follow the [release acceptance and note rules](docs/release.md) for RC evidence, stable promotion, and the published manifest.

## Deploys

**Unattended DEV promotion is live.** The [DEV agent](scripts/dev-install/README.md#unattended-dev-deploys) selects an exact main SHA with successful main image publication and a scheduled or full manual Tier 3 attempt in which both `ci-gate` and `code-scanning-gate` passed. Qualification includes clean platform code scanning and successful Tier 3 and code-scanning checks for the pinned Zammad add-on or a qualified descendant on add-on `main`. DEV holds the last good deployment when no newer candidate qualifies. [Promotion implementation #1280](https://github.com/WasalX/wasalx-platform/issues/1280)

The non-production deploy gate checks build provenance for the admitted digests and verifies pending migrations against the [reviewed ledger](scripts/release/migration-reviewed.json). It refuses a missing entry, a digest mismatch, or a destructive migration. DEV uses synthetic data, so the gate requires no backup. Record the cause and expected fix time within an hour if a deploy is held.

The [deployment workflow](.github/workflows/deploy.yml) records the exact commit, verified digests, and terminal outcome. Failed attempts create a private bug. The owner approves each production deployment through the `prod` environment. Production requires a verified restorable backup, the previous installed state, and post-deployment health checks.

### Rollback

- **DEV.** The installer restores the last good build after failure and verifies health. Follow the [installer runbook](scripts/dev-install/README.md) if recovery cannot be verified.
- **Production.** Redeploy the previous stable release's recorded digests through the [production deploy gate](#deploys), then record health and the rollback in the deployment. Restore the pre-upgrade Redis backup before starting an older image if a newer Redis has written an incompatible RDB format.

## DEV safety rules

Verify the DEV guard after boot and confirm that held services remain stopped. Preserve the preimage guard's budget. A failed proof stops admission. Preserve the failed proof and use the authorized recovery path.

## Hotfixes

Use a release branch for an urgent fix to an already released version. Open an issue, land the fix on `main` through the [merge rules](#branching-and-merging), and qualify a new RC on that commit. Ship through the [production deploy gate](#deploys) and delete the release branch after it ships.

## Security

Use the [security policy](SECURITY.md) for private vulnerability reporting and [release acceptance](docs/release.md) for alert gates. [Dependabot configuration](.github/dependabot.yml) groups updates and holds versions that need coordinated review. Plan compatibility and data migration before upgrading stateful services across a major version.

## Speed and quality gates

The [CI timing sample](.github/ci-timings.json) records 145 post-cutover first attempts, created from 2026-12-07 00:52Z to 2026-12-08 08:25Z and measured on 2026-12-08. From run creation to `ci-gate` completion, p50 was **5:33** and p95 was **15:01** (15.0 min). That is down 36% from the pre-cutover **23:24** (23.4 min) but up from the 30-run cutover sample of 2026-12-07 (p50 **4:32**, p95 **10:17**). That sample left out runs cancelled on their first attempt, as this one does, and four runs rerun before its snapshot. Counting those four reruns on their first attempts, as this sample counts reruns, its window has 34 runs with p50 4:33 and the same p95 of 10:17. The Tier 1 targets remain p50 under 1 minute and p95 at most 2 minutes. `ci-gate` passed on 62 first attempts and failed on 83. Runs cancelled on their first attempt are excluded. [Tier 1 cutover #1134](https://github.com/WasalX/wasalx-platform/issues/1134) · [CI speed #511](https://github.com/WasalX/wasalx-platform/issues/511)

The 2026-12-07 cutover sample also recorded these findings:

- With `max-parallel: 2`, the five `checks` legs arrived in four waves in all 30 runs. Unit 1/2 took 191 s at p95 versus 128 s for Unit 2/2. Unit 2/2 finished last among required dependencies in 19 runs and Collection in 11. PR runs now allow `max-parallel: 4` on `checks`.
- Required jobs took 103 s at p95 to start after job creation and 44 s at p95 from start to the first check. The pickup figure includes slot contention. Each matrix leg repeats its setup.
- Advisory TypeScript comparison finished last in 27 runs. It ran outside `ci-gate` dependencies. Sharing the CI workflow could delay a failed gate rerun after a review verdict. The comparison now runs in [its own workflow](.github/workflows/typescript-comparison.yml).
- Both sampled docs-only PRs ran the source-check matrix and reached the gate in 4:00 and 5:14.

The sample preserves existing job-limit evidence. Workflow YAML defines the limits. The portal's [page budgets](DESIGN.md#speed) track operator experience separately from CI timing.

## Deviations

| Rule | Reason | Review date |
| --- | --- | --- |
| Branches, merging and releases: Auto-merge | The [red-main runbook](#revert-first-red-main-runbook) requires a manual merge so Delivery can verify the failing main SHA at merge time. | 2026-12-22 |
| CI/CD: Coalescing Tier 2 concurrency | The [fast guard](#cicd-tiers) keeps a verdict for each main SHA. | 2026-12-22 |
| CI/CD: Private deny list and prospective squash identities in hosted CI | Hosted PR privacy uses public patterns and checks the opener. The private hook checks local identities and the full deny list. The hosted push scan checks the resulting squash commit on main. | 2026-12-14 |
| CI/CD and Project definition files: Measure job durations and cap timeouts from p95 | The [sample](.github/ci-timings.json) covers the main image publication matrix. The code-scanning gate has a fixed two-minute API budget and `portal-http` shares the four-minute portal build cap pending hosted timing evidence. Some measured jobs retain explicit headroom for cold builds, retries on external operations, or slow setup. | 2026-12-14 |
| CI/CD: Local pre-commit and pre-push hooks | The private Git hook runs the deny check. Hosted CI runs the [source checks](#source-checks) until the hook can select and run the corresponding fast checks. | 2026-12-14 |
| CI/CD: Runner pickup under 5 s and job setup under 15 s | Both measures miss their targets in the [post-cutover sample](#speed-and-quality-gates). Track contention and repeated setup with the [CI speed work](https://github.com/WasalX/wasalx-platform/issues/511). | 2026-12-14 |
| CI/CD: PR feedback and time to mergeable at p50 under 1 min and p95 at most 2 min | The post-cutover sample is above budget. See [Speed and quality gates](#speed-and-quality-gates) and [#511](https://github.com/WasalX/wasalx-platform/issues/511). | 2026-12-14 |
| Environments: Artifact attestation and verification | Main publication signs the images and SLSA v0.2 bundles with Cosign. RC promotion verifies those bundles with GitHub CLI. Stable promotion uses Cosign. | 2026-12-14 |
| CI/CD: `ci-gate` runs with `if: always()` and no skip condition | Maintenance-only dispatches report unit coverage without a qualification gate. | 2026-12-14 |
| Security and privacy: Automatic production backups and quarterly restores | Production is out of service. The [backup and restore runbook](docs/runbooks/control-plane-backup-restore.md) covers enablement and the first successful host rehearsal. | 2026-12-21 |
| Design principles: FreeMarker formatter and linter | The Keycloak theme runs in hosted identity checks while compatible tooling for its directives and expressions remains unverified. | 2026-12-21 |
| Design principles: Dockerfile formatter | Hadolint checks Dockerfiles. Formatting still needs compatibility proof for BuildKit flags and multiline commands. | 2026-12-21 |
| Design principles: YAML and HCL linters | Prettier formats non-workflow YAML and actionlint checks workflow YAML. OpenTofu formats and validates HCL. Non-workflow YAML and HCL lint coverage remain open. | 2026-12-21 |
| Principles and practice: Source-style coverage | Existing-file coverage expands with language baselines. Control API migrations remain outside SQLFluff pending hosted grammar coverage. [#876](https://github.com/WasalX/wasalx-platform/issues/876) | 2026-12-14 |
| CI/CD: Sparse selection checkout and prebuilt toolchain images | The selector checks out the repository to compare revisions and guard migrations. Hosted CI installs the pinned toolchain and uses caches. | 2026-12-21 |
| CI/CD: Agent context budget | Hosted tests limit `AGENTS.md` size. Total always-loaded bytes and growth against `main` are pending. | 2026-12-21 |
| Security and privacy: Per-RC rollback rehearsal on DEV | Installer recovery and disposable RC-tagged installer checks exist. Each RC still needs a DEV rollback, health check, and deployment record. [#235](https://github.com/WasalX/wasalx-platform/issues/235) | 2026-12-14 |
