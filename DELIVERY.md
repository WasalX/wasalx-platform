# WasalX delivery

Use the [alert response runbook](docs/runbooks/alert-response.md) for runtime incidents and [docs/release.md](docs/release.md) for release acceptance criteria.

## Branching and merging

- Open one focused PR from a short-lived branch targeting `main`, using the [PR template](.github/pull_request_template.md).
- Squash-merge to `main` when the required `ci-gate` status check is green.
- If `main` turns red, revert first via a PR, then land a forward fix with regression tests.

## Checks

- [CI](.github/workflows/ci.yml) runs `ci-gate` on every PR, `main` push, scheduled qualification, and manual dispatch.
- The [Docker stack smoke preflight](scripts/test-docker-stack.sh) runs in Unit 1/2 on affected PRs, the daily [main CI schedule](#cicd-tiers), and full manual CI runs.
- [`dev-install-dryrun`](.github/workflows/ci.yml) runs the installer in a disposable container on affected PRs, the daily [main CI schedule](#cicd-tiers), and full manual CI runs.
- [Main image publication](.github/workflows/branch-image.yml) publishes and signs candidate image digests on `main` pushes in parallel (`max-parallel: 21`, without cache imports to preserve SLSA hermiticity); [main image aliases](.github/workflows/main-image-aliases.yml) updates discovery aliases.
- [Nightly install](.github/workflows/nightly-install.yml) rehearses installation, Docker smoke, and recreation from published images once daily (`17 2 * * *`) and on RC tags.
- [Control-plane restore](.github/workflows/control-plane-restore.yml) rehearses PostgreSQL recovery quarterly and on affected PRs.
- [Cache seed](.github/workflows/cache-seed.yml) warms CI tool, pnpm, ESLint, service-build, Chromium, and Zammad caches on `main` pushes, a weekly schedule (`43 3 * * 0`), and manual dispatches without blocking `ci.yml`.

### CI/CD tiers

- **PR gate (`ci-gate`):** Runs `changes` ([ci-selection.mjs](scripts/ci-selection.mjs)), `dependency-review` (`ubuntu-slim`), `checks` (Lint, Typecheck, Collection, Unit 1/2, Unit 2/2 — gating heavy self-proof steps and Ruby/Zammad setup to affected changes), plus affected `workflow-lint`, `portal-http`, `infra-validate`, and `dev-install-dryrun`.
- **Main push:** Publishes signed image digests (`publish`, `max-parallel: 21`, cache-free build with `--cache write` export for SLSA hermiticity) and uploads UI coverage (`test-coverage`). [CodeQL](.github/workflows/codeql.yml) scans independently.
- **Full qualification (`43 23 * * *` daily and manual dispatch with `maintenance_only: false`):** Runs all PR checks and self-proofs plus PostgreSQL integration shards, Storybook visual/a11y checks, Portal/Application/Platform Operator/Keycloak E2E, full image matrix, `installer-portal`, `zammad-compatibility`, `clamav-runtime`, `codeql`, and `code-scanning-gate`.

### Source checks

- Run `pnpm run check:changed` for affected local checks, or `pnpm run lint`, `pnpm run typecheck`, and `pnpm test` directly (see [docs/development.md](docs/development.md)).
- [Pre-commit hooks](.pre-commit-config.yaml) check JS/TS, CSS, YAML, Python, Ruby, shell, SQL, Java, FreeMarker, and Dockerfiles.
- Service migrations must be additive and consecutively numbered against `main`, with SHA-256 and destructive flags recorded in [migration-reviewed.json](scripts/release/migration-reviewed.json).

## Environments

`staging: none`. `ci` and `dev` are active; `stg` and `prod` are not yet in service.

| Environment | Purpose                                                                             |
| ----------- | ----------------------------------------------------------------------------------- |
| `ci`        | GitHub-hosted runners running PR gates and scheduled full suites on synthetic data. |
| `dev`       | Shared test environment on synthetic data; promotes qualified `main` revisions.     |
| `stg`       | GitHub environment used to publish verified RC digests.                             |
| `prod`      | Reserved for owner-approved live workloads and tenant data.                         |

## Releases

- Cut from a qualified `main` commit using immutable `vMAJOR.MINOR.PATCH-rc.N` and `vMAJOR.MINOR.PATCH` tags.
- Publishable images are listed in [product-images.json](scripts/release/product-images.json) and promoted by digest in [release.yml](.github/workflows/release.yml) with Cosign/provenance verification (see [docs/runbooks/images-by-digest.md](docs/runbooks/images-by-digest.md)).
- Stage an object-storage update by setting the service's `staged` reference in the [full Compose inventory](compose.full.yaml) to its configured fallback image at the new digest, letting [mirror-images.yml](.github/workflows/mirror-images.yml) verify it, then switching the active reference in a follow-up PR.

## Deploys

- Unattended DEV promotion ([scripts/dev-install/README.md](scripts/dev-install/README.md)) selects a `main` SHA with published images and a passing full `ci-gate` + `code-scanning-gate`, verifying image provenance and [migration-reviewed.json](scripts/release/migration-reviewed.json).
- [deploy.yml](.github/workflows/deploy.yml) records commit, image digests, and deploy outcomes. Production deploys require owner approval, a verified restorable backup, and post-deploy health checks.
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
3. Use the verified `DEPLOYED` record from `records/` as `$record`. Set `ref` to its `commit` and `dev_receipt_id` to its `id`. For `dev_receipt`, supply only the JSON emitted by `jq -c '{run, attempt, result, images}' "$record"`. This keeps local record metadata out of the workflow input. Start a fresh [deployment workflow](.github/workflows/deploy.yml) dispatch from `main` with environment `dev` and `dev_current` enabled. The shared DEV queue serializes receipts and cutovers. The receiver retires superseded successes and marks only the verified deployment successful.
4. Before releasing `tick.lock`, check workflow completion, confirm the verified deployment is the sole unattended DEV deployment whose latest status is `success`, and compare its payload with the verified commit and digests. If recording stops partway, reverify under the same lock and send a fresh dispatch. Completed writes are reused. GitHub's rerun action cannot reuse an earlier cutover attestation.

### Production backup and restore evidence

Before first production start, verify automatic backups and prove one restore using [control-plane-backup-restore.md](docs/runbooks/control-plane-backup-restore.md), then rehearse quarterly and record sanitized results here.

### Rollback

- **DEV:** The installer restores the last good build on failure and verifies health.
- **Production:** Redeploy the previous stable release's recorded digests via [deploy.yml](.github/workflows/deploy.yml) (restoring the pre-upgrade Redis backup if an incompatible RDB format was written).

## Hotfixes

- **Roll-forward (default):** Land the smallest safe fix on `main`, run full qualification, cut an RC if needed, and promote with owner approval. Use feature flags/kill switches (`@wasalx/core/feature-flags`) for immediate mitigation.
- **Release-branch backport (fallback):** Only when `main` cannot safely ship; backport via PR, qualify, promote, and delete the release branch afterward.
