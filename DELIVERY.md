# WasalX delivery

Use the [alert response runbook](docs/runbooks/alert-response.md) for runtime incidents and [docs/release.md](docs/release.md) for release acceptance criteria.

## Branching, reviews, and merging

- **Trunk-based PRs:** Open one focused, single-purpose PR from a short-lived branch targeting `main` (target `p50 <= 200`, `p95 <= 1,000` non-generated lines), using the [PR template](.github/pull_request_template.md) with `Closes #N`, `Refs #N`, or `No issue: <reason>`, plus `What`, `Why`, `Test`, and `Changelog`. Sync with `origin/main` before opening and before merge if needed.
- **Draft vs. Ready discipline:** Keep WIP, lower-priority, and new side-feature PRs Draft until ready to merge so they stay on fast selective CI without starving priority runners or reviewers. The `ready_for_review` transition reruns CI, and affected PostgreSQL integration is admitted only for Ready PRs. Do not add manual `full-ci` labels to ordinary PRs, and never use S/M/L/XL size labels or Merge Queue.
- **GitHub-native tracking:** Keep roadmaps, milestones, issues, decisions, and status on GitHub — never commit `ROADMAP.md`, TODO trackers, or status logs into the repo. Use standard `gh` flags (`--milestone`, `kind:*`, and `release:blocker` for stop-the-line P0s only) and built-in GitHub Project workflows (no manual worker Project GraphQL calls or custom governance scripts).
- **Critical reviews (Class 1–6, P0-only):** Non-critical PRs merge on green `ci-gate` with zero review ceremony. The standalone `review-gate` check executes `main`'s trusted [`.github/review-gate.mjs`](.github/review-gate.mjs), validates the PR body metadata and `kind:*` label, detects critical paths, and passes non-critical PRs immediately. Critical PRs keep `review-gate` outside `ci-gate` so `ci-gate` can go green first. One independent full-diff review then posts `VERDICT: GO (<40-char-sha>)` in a PR comment or review for the exact current full 40-character HEAD SHA, which triggers `review-gate-rerun` in [scheduled.yml](.github/workflows/scheduled.yml) to re-run the failed `review-gate` check automatically. GitHub Rulesets can require the `review-gate` check after it has soaked. Exactly one independent full-diff review (preferring a different provider from the author) is required only when a change touches one of the 6 strict classes: (1) production config, deploys, or data; (2) secrets or credentials; (3) real/customer data loss or exposure (migrations, deletes, retention, audit, backups/restore, auth/permissions, PII boundaries) or safety-critical domain rules until E2E covers them; (4) making anything public; (5) production/real-data hosts, VMs, or external access rules; or (6) repo settings, branch protection, CI/deploy/release gates, or weakening tests. Reviews separate blocking `P0-Blocker`s from non-blocking `P1/P2` notes, keep re-checks scope-locked, cap loops at 3 `NO_GO` rounds (or 2 consecutive repeats), and post `VERDICT: GO (<40-char-sha>)` when `review-gate` applies.
- **Merging and native `allow_auto_merge`:** Squash-merge Ready PRs to `main` when `ci-gate` (and any required Class 1–6 review) is green. On Ready PRs where `allow_auto_merge: true`, use native `gh pr merge <N> --auto --squash --match-head-commit <sha>` after open or critical `VERDICT: GO` (disabling auto-merge before pushing new commits outside critical review-gated paths). Never use a `GITHUB_TOKEN` auto-merge bot that suppresses downstream `push` CI/deploy.
- **Broken `main`:** If `main` turns red, follow the [red-main recovery runbook](docs/runbooks/red-main-recovery.md), revert first via a PR, then land a forward fix with regression tests.

## Checks

- [CI](.github/workflows/ci.yml) runs `ci-gate` on every PR, `main` push, scheduled qualification, and manual dispatch.
- The [Docker stack smoke preflight](scripts/test-docker-stack.sh) runs in Unit 1/4 on affected PRs, the daily [main CI schedule](#cicd-tiers), and full manual CI runs.
- [`dev-install-dryrun`](.github/workflows/ci.yml) runs the installer in a disposable container on affected PRs, the daily [main CI schedule](#cicd-tiers), and full manual CI runs.
- [Main image publication](.github/workflows/branch-image.yml) (called by `ci.yml`) publishes and signs candidate image digests on `main` pushes in parallel (`max-parallel: 10`) with BuildKit layer-cache acceleration. It always rebuilds the current source so OCI revision and source-tree labels remain equal to the manifest identity required by DEV admission. On `push` to `main`, [ci.yml](.github/workflows/ci.yml) runs only `publish` and `ci-gate` so non-publication jobs cannot affect its run conclusion.
- [Scheduled rehearsals & maintenance](.github/workflows/scheduled.yml) runs `review-gate-rerun` on trusted PR verdict comments/reviews, `main` push cache warming (`seed-selection`, `seed-caches`, `seed-zammad-cache`), pinned mirror publishing (`mirror-images`), push-time `codeql`, `ui-coverage`, discovery alias updates (`aliases`, triggered by `workflow_run` on completed `ci.yml` `main` pushes), the daily nightly install rehearsal (`17 2 * * *`, plus `v*-rc.*` tags and manual dispatch), quarterly control-plane PostgreSQL recovery rehearsal (`17 4 1 1,4,7,10 *`, plus affected PRs), and weekly cache seeding (`43 3 * * 0`).

### CI/CD tiers

- **PR gate (`ci-gate`):** Runs `changes` ([ci-selection.mjs](scripts/ci-selection.mjs)), `dependency-review` (`ubuntu-slim`), `checks` (Lint, Typecheck, Collection, Unit 1/4–4/4 — gating heavy self-proof steps and Ruby/Zammad setup to affected changes), plus affected `workflow-lint`, `portal-http`, `infra-validate`, `dev-install-dryrun`, `clamav-runtime`, and `images` (for directly modified catalog Dockerfiles).
- **Ready PR database checks:** `postgres-pr-integration` runs affected PostgreSQL scenarios even when structural changes select full PR checks. A new migration and its review sidecar select the core scenarios, including tenant isolation, alongside any additional affected scenarios.
- **Main push:** [ci.yml](.github/workflows/ci.yml) runs only signed image publication (`publish`, `max-parallel: 10`, current-source builds with BuildKit `--cache read-write`) and `ci-gate`. [scheduled.yml](.github/workflows/scheduled.yml) independently runs push-time `codeql`, `ui-coverage`, changed cache warming (`seed-caches`, `seed-zammad-cache`), pinned mirrors (`mirror-images`) when Compose inputs change, and discovery aliases (`aliases`) via `workflow_run` after `ci.yml` succeeds.
- **Full qualification (`43 23 * * *` daily and manual dispatch with `maintenance_only: false`):** Runs all PR checks and self-proofs plus PostgreSQL integration shards, Storybook visual/a11y checks, Portal/Application/Platform Operator/Keycloak E2E, full image matrix, `installer-portal`, inline `zammad-compatibility` / `zammad-source-checks` / `zammad-database-upgrade`, `clamav-runtime`, `codeql`, and `code-scanning-gate`.
- **Maintenance dispatch (`maintenance_only: true`):** Runs only `test-coverage`, on `main`, and `ci-gate`, which requires it to succeed. It never counts as full qualification because `code-scanning-gate` is skipped.

### Source checks

- Run `pnpm run check:changed` for affected local checks, or `pnpm run lint`, `pnpm run typecheck`, and `pnpm test` directly (see [docs/development.md](docs/development.md)).
- [Pre-commit hooks](.pre-commit-config.yaml) check JS/TS, CSS, YAML, Python, Ruby, shell, SQL, Java, FreeMarker, and Dockerfiles.
- The required workflow-lint job scans the four checked-in workflows with the pinned actionlint fork, ShellCheck, and Pyflakes. Embedded shell and Python findings fail the job. The fork remains pinned while upstream actionlint#657 lacks `concurrency.queue` support.
- Keep service migrations additive. Prefer UTC `YYYYMMDDHHMMSS_<slug>.sql` filenames. The full filename identifies each timestamped migration. Migrations in the same second must have distinct slugs and run in filename order. For legacy four-digit filenames, [number migrations consecutively](.github/check-migration-numbers.mjs) from the last legacy number for that service on `main`.
- Record each control API migration's `file`, `sha256`, and boolean `destructive` flag exactly once. Prefer a [review sidecar](scripts/release/migration-reviews/) at `scripts/release/migration-reviews/<filename>.json` (keep the `.sql` extension, yielding `.sql.json`). The [legacy manifest](scripts/release/migration-reviewed.json) remains supported. [Review validation](packages/core/src/migration-format.mjs) rejects duplicate entries across both sources.
- Run upgrades through the [control API migrator](services/control-api/src/migrate.ts). Pending `0296` validates its state check before converting legacy `NEW` requests. The runner first executes the [access request preparation](services/control-api/migrations/20270101030953_prepare_access_request_states.sql) in the same transaction, keeping writes fenced through validation and recording both checksums atomically. Existing `0296` installations record only the preparation receipt. Keep both files in upgrade bundles and retain filename order for digest and ledger comparisons.

## Environments

`staging: none`. `ci` and `dev` are active; `stg` and `prod` are not yet in service.

| Environment | Purpose                                                                             |
| ----------- | ----------------------------------------------------------------------------------- |
| `ci`        | GitHub-hosted runners running PR gates and scheduled full suites on synthetic data. |
| `dev`       | Shared test environment on synthetic data; promotes qualified `main` revisions.     |
| `stg`       | GitHub environment used to publish verified RC digests.                             |
| `prod`      | Reserved for owner-approved live workloads and tenant data.                         |

## Releases and upgrade hygiene

- **Continuous `dev -> stg -> prod` trains:** Milestones are coarse roadmap planning buckets (e.g., `v0.2.0`), never `main`-freezing patch gates. Patch changes ride continuous timed `dev -> stg -> prod` trains (prioritizing `release:blocker` or red `main`, then earliest open Milestone `due_on`, then free flow); named releases (`vMAJOR.MINOR.PATCH-rc.N` and `vMAJOR.MINOR.PATCH`) tag already-verified commits as post-live snapshots.
- **Build-once immutable digest promotion:** Build one deployable artifact per commit and promote it by immutable digest across environments (never rebuild per environment). Inject config and secrets at runtime, enforce container resource limits and health checks, and run zero-downtime deploys with post-deploy smoke checks and rollback on breach. Publishable images are listed in [product-images.json](scripts/release/product-images.json) and promoted by digest in [release.yml](.github/workflows/release.yml) with Cosign/provenance verification (see [docs/runbooks/images-by-digest.md](docs/runbooks/images-by-digest.md)).
- **3-layer upgrade hygiene:** Never rely on release notes alone for user-impacting upgrades:
  1. **Automatic self-healing and fail-closed guards (primary):** Automatically migrate or re-evaluate on upgrade, or fail closed with an inline explanation when pre-upgrade drafts, approvals, workflows, or cached outputs become stale.
  2. **Targeted in-app actionable notices (when operator action is genuinely needed):** Detect affected records automatically and surface a compact, auto-clearing in-app prompt or fix-list item with a 1-click deep link only to affected tenants/records (zero banner fatigue for unaffected users).
  3. **Release notes and in-app "What's New" (backup and audit trail only):** Never treat release-note caveats as the primary safety net.
- Stage an object-storage update by setting the service's `staged` reference in the [full Compose inventory](compose.full.yaml) to its configured fallback image at the new digest, letting the `mirror-images` job in [scheduled.yml](.github/workflows/scheduled.yml) verify and publish it, then switching the active reference in a follow-up PR.

## Deploys

- Unattended DEV promotion ([scripts/dev-install/README.md](scripts/dev-install/README.md)) selects a `main` SHA with published images and a passing full `ci-gate` + `code-scanning-gate`, verifying image provenance and [migration reviews](#source-checks).
- [release.yml](.github/workflows/release.yml) (`workflow_dispatch`) records commit, image digests, and deploy outcomes for `dev`, `stg`, and `prod`. Production deploys require explicit owner approval, a verified restorable backup, and post-deploy health checks.
- Before the first owner-approved production rollout, inspect the effective Traefik v3.8 static and dynamic configuration. Check enabled providers, Gateway API CRDs and routes, CRD references, deprecated `peerCertURI`, provider-specific TLS behavior, oversized BasicAuth values, and path-parameter routes. Record the applicable result on issue [#698](https://github.com/WasalX/wasalx-platform/issues/698). No production host is currently in service, so this check remains an owner-only rollout preflight.
- If Keycloak reaches the help desk over HTTPS at a private address, set `WASALX_KEYCLOAK_PRIVATE_HTTPS_HOSTS` on Keycloak before the upgrade, or its sign-out calls are refused. See [Keycloak prerequisites](docs/runbooks/held-oneshot-prereqs.md).

### First platform owner

Before the install or upgrade, set `PLATFORM_OWNER_EMAIL` (`platformOperatorOidc.ownerEmail` in Helm, `WASALX_FULL_PLATFORM_OWNER_EMAIL` in the full Compose stack) to the operator account that should own the platform. That operator becomes the owner at their next sign-in, if the identity provider has verified the email. The setting is used only while there is no owner, and nobody becomes the owner by signing in first.

On an upgrade, operators with an action in the operator audit history keep what they could do before. Only an owner can give roles or close a workspace. Anyone new waits until an owner gives them a role under Operators. The last owner cannot be removed. If every owner account is lost, a database administrator can clear `platform_owner` from those rows in `platform_operators`, and the operator named in the setting becomes the owner at their next sign-in.

### Reconcile the current DEV deployment

An unattended receipt records history. A successful receipt received on its own has GitHub status `inactive` with description `DEPLOYED`. The DEV manifest check is also read-only with respect to deployments. Reconcile after each verified DEV cutover or recovery to mark the running deployment active.

The receiver uses one list of `deploy:unattended` deployments in `dev` to identify the exact receipt and read latest statuses in one GraphQL request per page of up to 100 deployments. It checks each returned node against the requested deployment and finishes every page before creating a deployment or changing a status. An incomplete response, duplicate identity, or unknown state stops reconciliation. A deployment with no status can be completed after an interrupted write.

For both receipt recording and reconciliation, a stored row that matches the requested receipt ID must also match the deployment SHA, publication run and attempt, and vice versa. A disagreement on any page stops the operation before writes, even if another row matches exactly.

One publication attempt has one image manifest. Each image name must have just one digest, even on the first receipt. Before selecting an outcome, the receiver compares every nonempty image list for that attempt, including the incoming list. It sorts complete references and preserves repeated entries. A different digest, image or count stops recording and reconciliation before any write. Only `GATE_FAILED` may have an empty list when verification has yet to complete. That empty list cannot override other image evidence.

The receiver checks agreement among receipts. It does not import the manifest with a receipt. The sender must compare the candidate's images with the verified manifest before dispatch. The separate DEV manifest job reports digests without creating deployments.

An ordinary replay checks the entire status history of the matching deployment. For `DEPLOYED`, both `success` and `inactive` count as recorded regardless of the description. A failure must name the recorded outcome. Malformed pages, repeated status IDs and contradictory states stop recording. Only a single empty status page permits a recovery write. An ordinary replay cannot retire a verified success.

1. Acquire an exclusive `flock` on the DEV agent's `$STATE_DIRECTORY/tick.lock` and hold it across verification, dispatch and GitHub readback. Use the agent's state directory and keep the locked descriptor open throughout. An overlapping scheduled tick exits before discovery and writes no receipt. Resolve any unfinished install or recovery before proceeding.
2. Leave the installer's configured `lock_file` to the installer. Run its `verify` action on the running candidate directory with `--target dev` and require `DEV_DEPLOY_HEALTHY`. Compare the commit and image digests with the active Compose model and the retained successful record for that cutover. After recovery, use the verified restored build's record. Stop if the running build or publication attempt is ambiguous.
3. Use the verified `DEPLOYED` record from `records/` as `$record`. Set `ref` to its `commit` and `dev_receipt_id` to its `id`. For `dev_receipt`, supply only the JSON emitted by `jq -c '{run, attempt, result, images}' "$record"`. This keeps local record metadata out of the workflow input. Start a fresh [release and deployment workflow](.github/workflows/release.yml) dispatch from `main` with environment `dev` and `dev_current` enabled. The shared DEV queue serializes receipts and cutovers. The receiver retires superseded successes and marks only the verified deployment successful.
4. Before releasing `tick.lock`, check workflow completion, confirm the verified deployment is the sole unattended DEV deployment whose latest status is `success`, and compare its payload with the verified commit and digests. If recording stops partway, reverify under the same lock and send a fresh dispatch. Completed writes are reused. GitHub's rerun action cannot reuse an earlier cutover attestation.

### Production backup and restore evidence

Before first production start, verify automatic backups and prove one restore using [control-plane-backup-restore.md](docs/runbooks/control-plane-backup-restore.md), then rehearse quarterly and record sanitized results here.

### Rollback

- **DEV:** The installer restores the last good build on failure and verifies health.
- **Production:** Redeploy the previous stable release's recorded digests via [release.yml](.github/workflows/release.yml) (restoring the pre-upgrade Redis backup if an incompatible RDB format was written).

## Hotfixes

- **Roll-forward (default):** Land the smallest safe fix on `main`, run full qualification, cut an RC if needed, and promote with owner approval. Use feature flags/kill switches (`@wasalx/core/feature-flags`) for immediate mitigation.
- **Release-branch backport (fallback):** Roll-forward from `main` is the supported path. A release-branch backport is allowed only after an explicit OIDC and manifest policy extension for that branch, because the current signer and DEV manifest verification are pinned to `refs/heads/main`. Before production launch, any backport policy must be reviewed and deployed before the branch is qualified, promoted, and deleted.

## Deviations

| Rule                           | Deviation                                                                                                                                                           | Reason                                                                                                                                                                                                                                     | Review date | Cutover                                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Max 3 workflows per repository | Keep [`.github/workflows/branch-image.yml`](.github/workflows/branch-image.yml) as a temporary 4th workflow alongside `ci.yml`, `scheduled.yml`, and `release.yml`. | The DEV host cryptographically pins Sigstore/Cosign OIDC signer `WasalX/wasalx-platform/.github/workflows/branch-image.yml@refs/heads/main`; `wasalx-ops#80` dual-signer support is merged on `main` but not yet deployed to the DEV host. | 2027-01-15  | Inline `branch-image.yml` into `ci.yml` to reach 3 workflows once the DEV host deploys `wasalx-ops#80` and `scripts/release/installer-hosted-images.mjs` and `scripts/release/images-by-digest.py` expand to dual-signer verification. |
