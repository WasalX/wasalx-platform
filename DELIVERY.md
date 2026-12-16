# WasalX delivery

Follows engineering standard r63.

WasalX Delivery owns CI admission, releases, deployments, rollback, and runtime alerts. WasalX QA owns test and journey evidence. Use the [alert response runbook](docs/runbooks/alert-response.md) for runtime incidents.

## Branching and merging

- Open one ready PR on a short-lived branch targeting `main`. Use a specific imperative title of at most 70 characters, with status tags and dates omitted. Fill out the issue reference, What, Why, Test, and Changelog fields in the [PR template](.github/pull_request_template.md). The [format checker](scripts/pr-format-check.py) runs when a PR opens or changes.
- Squash-merge directly to `main` on green Tier 1 CI. The required status check is `ci-gate`. Update the branch for a real conflict or when branch protection requires it. The cutover and follow-up consolidated PR admission. [CI cutover #1134](https://github.com/WasalX/wasalx-platform/issues/1134) · [CodeQL cutover #1276](https://github.com/WasalX/wasalx-platform/pull/1276)
- **Deterministic pre-gate:** only changes in the six strict [critical classes](.github/critical-paths.json) (production, secrets and credentials, real people's or customer data exposure boundaries, making anything public, production or external-access hosts and firewalls, and repo settings, branch protection, and release gates — including non-dependency `package.json` edits and deleting, skipping, or weakening tests) require one independent full-diff review. Never start a review when the deterministic critical-path check requires no verdict; routine UI, doc, refactor, dependency, and added or strengthened test PRs merge on green required CI alone. The verifier checks manifest contents against the Git blob IDs in the merge-base and head trees, then compares non-dependency keys and values as written, including whitespace within those fields. Routine dependency updates merge on green required CI and `dependency-review`.
- **Bounded review verdicts:** the reviewer returns all findings together and separates `P0-Blocker` (safety, data loss, security or privacy, broken contract or gate, or a real correctness bug) from non-blocking `P1`/`P2` notes; only `P0-Blocker` triggers `NO_GO` and rework. Fix and test each `P0-Blocker` and its class before pushing again. Re-checks after `NO_GO` are scope-locked: they return `NO_GO` only when a listed `P0-Blocker` remains unfixed or lines changed since the reviewed SHA add a real defect, raising no new findings on untouched already-reviewed code. Keep open PRs together, but after 3 `NO_GO` rounds — or 2 consecutive rounds repeating the same blocking defect — stop blind rework loops and escalate once to WasalX Master with a 5-line blocker summary (sticking point, diff/test evidence, and two options).
- **Verdict posting and blob-SHA `GO` carryover:** the project App posts the review as `VERDICT: GO <sha>` or `VERDICT: NO_GO <sha>` using the full reviewed head SHA. The base-branch verifier carries a `GO` forward across pushes when every reviewed critical file has the same Git blob ID and mode at the PR head; never start post-merge or follow-up re-checks when reviewed critical files are byte-identical. The same reviewer re-checks fixes after a `NO_GO` and any changed critical files after a `GO`. A `GO` whose first line names the PR's current head from a reviewer listed in `reviewerAccountIds` automatically re-runs that head's failed `ci-gate` job through the [verdict rerun workflow](.github/workflows/verdict-rerun.yml), when no other job in its latest CI run failed. The workflow logs why it skipped any other verdict comment. A `GO` posted before that run's `ci-gate` job starts needs no rerun, because `ci-gate` reads it when it runs.
- Re-run the failed `ci-gate` by hand only where the workflow skips or fails: a `GO` naming an older head whose critical files match the current head, posted after that head's CI finished; a failed rerun API call; or a `GO` posted after `ci-gate` failed while other jobs in its run were still running. First check that the `GO` names the head, or an older head with matching critical files, and that no other job failed, then trigger one `--failed` re-run of `ci-gate` (`gh run rerun <run-id> --failed`) through the reviewed project GitHub App helper with `actions=write`. When other jobs failed too, fix them instead; their next run runs `ci-gate` again.
- Enable auto-merge when opening PRs that leave workflows untouched. Required CI enforces listed reviews. For workflow edits, wait for a GO on the current head before enabling auto-merge and switch it off again before a later push. Use the reviewed project GitHub App for agent pushes, PRs, and reruns.
- PR label hygiene, conflict marking, preset label sync, and lane policy follow the [PR policy](.github/PR-POLICY.md), calling pinned reusable workflows from `OpsTechs3-Platform/ci-workflows` with repository settings in [`.github/ci-settings.json`](.github/ci-settings.json) and rollout state in [`.github/lane-state.json`](.github/lane-state.json).

## Checks

- The [Docker stack smoke preflight](scripts/test-docker-stack.sh) runs in Unit 1/2 on affected PRs, both [main CI schedules](#cicd-tiers), and full manual CI runs.
- [`dev-install-dryrun`](.github/workflows/ci.yml) runs the installer in a disposable container on affected PRs, both [main CI schedules](#cicd-tiers), and full manual CI runs.
- [Main publication](.github/workflows/branch-image.yml) binds a direct squash merge to the PR whose merge SHA matches the main push. It verifies Tier 1 success for that PR's exact head and merge ref before publishing.
- [Nightly install](.github/workflows/nightly-install.yml) independently rehearses installation and recreation from published images. RC tags trigger a rehearsal for the exact tagged commit. See the [installer evidence rules](docs/release.md#nightly-installer-evidence).
- Nightly container proof delivery is required. The job records the rehearsal and cleanup result before choosing between one proof upload and one diagnostics upload. Both use the existing job deadline.
- The [quarterly restore workflow](.github/workflows/control-plane-restore.yml) tests control-plane PostgreSQL recovery on a disposable runner. Use the [backup and restore runbook](docs/runbooks/control-plane-backup-restore.md#rehearse-recovery) for the separate object-backed rehearsal.
- The [advisory Zammad browser workflow](.github/workflows/zammad-browser-evidence.yml) uses the verified selector and runs the synthetic browser leg on affected PRs. It reports fixture preparation and browser journeys in its own check. Tier 3 and nightly CI run the full [Zammad compatibility workflow](.github/workflows/zammad-compatibility.yml).
- Stage new Playwright fixture pins in the [Compose inventory](compose.full.yaml) on `main` and wait for [mirror publication](.github/workflows/mirror-images.yml) before activating them. Required CI verifies that the active digest is present in the protected base inventory and available through an authenticated registry read.

### CI/CD tiers

**Tier 1, PR gate.** [CI](.github/workflows/ci.yml) always runs `ci-gate` for PRs (merge-queue-free). At `t=0`, it starts `changes` (with sparse checkout), `workflow-lint`, `privacy`, `dependency-review`, always-on whole-workspace `Lint` and `Typecheck`, and self-gating `Unit 1/2`, `Unit 2/2`, and `Collection` legs (which exit immediately after checkout when unaffected on PRs, and overlap Ruby `apt-get` installation with `ci-pnpm` restore when affected). Heavier `portal-http`, `infra-validate`, and `dev-install-dryrun` jobs gate on `changes`. A required job that fails, is cancelled, is missing, or skips unexpectedly fails admission. The [verified diff selector](scripts/ci-selection.mjs) selects affected tests and jobs. Changes under `.github/`, patches, selector code or its tests, package manifests, lockfiles, workspace settings, `.npmrc`, and shared configuration select all applicable Tier 1 checks. Structural changes, unmapped inputs, and unreadable diffs also select the full tier.

**Base-bound plan verification (r63 enforcement).** `ci-gate` downloads the [plan verifier](.github/ci-evidence/verify.py) from the PR base, never from the candidate, and evaluates the run under the base [plan](.github/ci-evidence/plan.json). Every base-plan failure blocks. When a PR changes the plan, the verifier also evaluates the candidate plan on the selector, inventory and invocation files that plan names, gathered separately; a missing file blocks, its failures block too, and the plan differences are listed for the critical-path review, which every plan path requires. A plan change can therefore add a leg that runs, or drop a leg that still runs, but cannot excuse a leg the base plan requires. Only a PR whose base is the last commit without the verifier (`4a24e11f`) runs the candidate copy, and that PR needs manual workflow review. Any API error, or a missing verifier, plan or inventory file, fails the gate. Tier 3 runs use the plan on `main` and must run from `main`. The verifier fails closed when:

- the run, attempt, workflow path, PR head, tested merge parents or any job leg belong to another run, tree or base. Attempts must be positive. On a rerun, a job inherited from an earlier attempt counts only if it succeeded or was skipped;
- a planned job is missing from `ci-gate` needs, or concludes other than the plan requires;
- a planned leg is missing, ran more than once, or did not succeed, or a job that the plans do not name ran (skipped placeholders excepted). On PRs this covers the `checks` legs, including the unit and collection steps that self-gate. In Tier 3 it covers the PostgreSQL, browser, Zammad (`browser-1`, `browser-2`, `native`, `upgrade` and `source-checks`), CodeQL, ClamAV and image legs. The image legs come from the external matrix, which must list exactly the protected [image inventory](scripts/release/product-images.json) plus the CI-only builds;
- the candidate selection skips a lane, the checks or the full plan that the base selector requires on the same tree. `changes` resolves the first parent to a full commit ID, then runs the base copy of the selector in a clean environment before any candidate selection code. It records the base, tested head and selector blob ID. `ci-gate` checks that record's exact fields, an integer schema and a lane map naming exactly the plan's selector lanes (empty only for a full record), against the API. A malformed, partial or unbound record blocks; a missing record requires the full plan;
- a tracked test file has no single execution owner (the unit plan, a named runner, or an executor named in the plan that runs it: a `node` script or `--test` file in a job step's `run:` command or a shell script, or in the argv literals of a `node:child_process` call; comments, step names, `env` or `with` values, messages, `node -e` code and script arguments own nothing, nor does a commented-out unit entry), the unit plan lists a file twice or an untracked file, any base test is deleted, whether a Node test, browser or visual spec, PostgreSQL check, or Python, Ruby or shell suite (a rename keeps its content), a base unit test leaves the unit plan with no new owner, or a changed exclusion hides a test. Collection only imports files, so it never owns one. A unit test may move to a named runner with a reason only under the critical-path review;
- a plan's selector is not the script that the `changes` job's `selection` step runs, or its image inventory has a blank or padded image name;
- the base or candidate critical-path list stops protecting a plan, selector, inventory, timing, reporter or verifier path, or the candidate deletes the plan or the verifier.

The [plan verifier test](tests/hosted-ci-plan-verifier.test.mjs) keeps a passing PR and Tier 3 control beside a deliberately failing fixture for each trigger above, sent to the verifier in one batch as changes to the shared controls. It also derives every leg name from the workflows, independently of the plan, runs the gate step's bootstrap and fail-closed paths, and runs the `changes` steps on a partial PR selection to check the record the verifier receives. The [selection test](scripts/ci-selection.test.mjs) checks that the selector and the verifier agree on every tracked test's owner. It also checks the record's fail-open cases and that the selector imports only Node built-ins, so `changes` can run its base copy. The critical-path review requires a verdict for any changed line in a Playwright configuration, and for removing or renaming one, unless the line differs from the line it replaces only in a lowered retry count outside any string, regex or comment. Retry reductions alone still need no verdict.

**Native execution evidence.** Each applicable unit, unittest, PostgreSQL and Playwright producer uploads one attempt-specific archive. Unit shards record file assignments, native registration events and terminal results. Test IDs include the executing entry file, ancestor titles and definition location so imported tests remain distinct across entries. Nested unit runs do not inherit evidence capture. Python enumerates the loaded suite before running it. PostgreSQL uses the scenario registry. Browser jobs collect an unsharded Playwright list per locale and role, including Arabic RTL, and compare its partition with actual test ends. Only the reviewed role, locale and viewport conditions in `browserApplicability` allow a browser skip. Update the listed source locations when moving these conditions. Missing IDs, duplicate results, filters, collection errors and incomplete execution block admission.

Test jobs produce their own evidence to catch accidental skips, filters and omissions. Critical-path review guards workflow and runner integrity.

The isolated `candidate-gate` runs the candidate verifier with read-only Actions and contents permissions. The protected gate continues to use its base verifier. After installation it independently fetches each archive by API ID, checks its SHA-256 digest, producer time window and run identity, and reconciles the reports. On a failed-jobs rerun a carried green job keeps its original attempt. A rerun producer must supply a new archive. The [QA adoption receipt](https://github.com/WasalX/wasalx-platform/issues/511) remains **HELD** pending protected readback and remaining enforcement work.

**Unit isolation, hang timeouts and full-file wall time (r63).** Each unit test file process loads the [isolation guard](.github/ci-evidence/guard.mjs). It refuses any TCP or TLS connection, including `fetch`, to a host other than loopback, and checks a custom DNS lookup's answers before a socket opens. It reads each connection with Node's own argument normalization and forwards exactly the host it checked: a host that is not an IP literal to Node, such as a bracketed, padded or trailing-dot form, always goes through the checked lookup, and a name other than lowercase `localhost` without a custom lookup is refused. A refused connection fails its file even when the test catches the error. The guard records the file's full wall time from process start, through import, setup and teardown, to exit. Python suites record theirs from import to teardown. Runners that a test starts are neither guarded nor recorded. Each unit test fails at twice the slowest measured unit file (`--test-timeout`, 208 s from the [unit timing profile](scripts/hosted-ci-timings.json)), before the 6-minute unit job limit. Wall times travel in a separate `native-walltime-*` archive, so a base verifier that predates them still reads `evidence.json`. `candidate-gate` requires a finite, non-negative wall time for every assigned unit file and Python suite, and a unit test timeout of at most 5 minutes. It also requires one literal `timeout-minutes` from 1 to 60 on every planned job that runs steps. An expression, alias, zero or missing limit fails. The protected gate applies these checks once this verifier is the base.

**Unit cost and drift (r63).** The [protected budget and gap ledger](.github/ci-evidence/budgets.json) caps each full-file unit measurement at 30 seconds, including new files. The gate compares like workloads against the median of uncached first attempts on successful scheduled main runs. A single observation above the ceiling or a rise exceeding both two seconds and 25% triggers confirmation. The [job timing basis](.github/ci-timings.json) sums the two measured shard p95s for sequential execution. The initial noise margins are provisional pending the [first comparable sample](https://github.com/WasalX/wasalx-platform/issues/511).

After native checks pass, `candidate-gate` requests one independent attempt-one observation in `unit-confirmation`. Both shards run sequentially under the same guard. The protected gate recomputes the decision and checks identical assignments and test IDs, separate jobs and bound archives. Missing proof or two observations above the same limit block. Disagreements create a comparison gap. A verdict-only rerun can inherit a completed skip only when confirmation was unnecessary.

Scheduled main gates publish the verified file times and per-file gaps. Incomparable toolchains, workloads and samples older than 35 days produce a `recent_gap` warning. Fast selections cannot borrow full-suite history. Missing, zero or conflicting baselines stay visible with an owner, tracking issue and a 14-day due date carried from prior main reports. Reviewed entries, including the initial comparison gap, live in the ledger. Both jobs validate the PR head ledger as of workflow creation in UTC. Expired or malformed ledger entries block. A new clean comparison or removal of the file clears its carried gap before expiry is checked. No gap waives a confirmed breach. The QA receipt remains **HELD**.

**Cumulative drift and shard balance (r63).** The [verifier](.github/ci-evidence/verify.py) measures shard wall time from Actions job timestamps, including short suites. It reports each unit, PostgreSQL, browser and locale/role group separately and warns above 1.5 times the mean. The [unit planner](scripts/hosted-ci.mjs) also rejects an imbalanced full two-shard plan before execution. It credits serial setup to the first shard, assigns the longest files first and uses the [measured upper quartile](scripts/hosted-ci-timings.json) for unknown files. Small affected selections can occupy a single shard.

The [reviewed reference](.github/ci-evidence/routes.json) stays fixed across weight refreshes. Supply a protected successful first-attempt full run ID, toolchain fingerprint, file seconds, control file blob IDs and critical unit job seconds. A null reference records the open comparison gap in the [ledger](.github/ci-evidence/budgets.json). The verifier compares full runs with that reference and the previous matching sample. It normalizes by the median change in unchanged controls and flags shared slowdown separately. It compares file work, all removed versus added paths, aggregate work and the slowest unit job against both noise margins. File work measures cumulative cost. Only job timestamps measure elapsed time. Missing or changed controls need a new review.

**Machine reports and synthetic alerts (r63).** Pipe the compliance checker's UTF-8 JSON stdout into `python3 -I -B .github/ci-evidence/verify.py report REPO EXIT`, passing the repository and producer exit code. Version 1 requires one fresh UTC report and one finding per [required rule](.github/ci-evidence/routes.json). The validator preserves additional IDs, declared exceptions, null measurements and known partial breaches. It returns 0 for complete reports without failures, 1 for complete failures and 2 for incomplete or invalid evidence. Diagnostics go to stderr. PR feedback uses unrounded seconds, with breaches at p50 ≥60 or p95 >120.

The synthetic monitor routes monitored warnings, PR breaches and all failures to Delivery, including changed conditions on exit 0. It accepts caller-persisted JSON state and acknowledged synthetic sinks. An independent watchdog checks the heartbeat and outstanding delivery, escalates on the alternate sink and retains unsent alerts. A fresh complete recovery clears the condition so a recurrence alerts again. Healthy checks require no model calls. Every 30 days the rule review counts distinct confirmed defects, escapes and false positives by repository and rule alongside runner minutes and feedback seconds. The [fixtures](tests/hosted-ci-native-evidence.test.mjs) exercise the contract locally. Live sinks and scheduling are outside this change.

**Restored CI outputs (r63).** Main seeds [module and service identities](.github/actions/ci-pnpm/cache.py) with a digest of file paths, modes, bytes and symlink targets bound to the matched cache key. A verified prefix match allows only the existing incremental PR build. A missing or corrupt identity discards restored outputs, emits a structured `ci.cache_mismatch` warning and selects a cold install or forced build. Workflow lint tools use separately pinned SHA-256 values and a clean download on corrupt restore. A bad download fails. Independent full tests continue to run without cached test results.

The [fail-safe selection test](scripts/ci-selection.test.mjs) runs in under one second, reusing the checkout's dependency graph across full-tree path cases alongside synthetic two-parent Git merge fixtures to verify inert docs skip heavy suites, affected modules and transitive dependents run, unknown or unreadable inputs fail open to the full suite, and zero orphan tests with 100% shard coverage hold. Prebuilt toolchains are tracked in [#511](https://github.com/WasalX/wasalx-platform/issues/511). Hosted tests limit `AGENTS.md` size. The total always-loaded instruction byte budget and growth check are tracked in [#1564](https://github.com/WasalX/wasalx-platform/issues/1564).

**Tier 2, main push.** The [fast guard](.github/workflows/main-fast.yml) builds and typechecks services, builds the portal, and checks its HTTP rendering and security headers. A newer push supersedes the previous fast guard. Main `ci-gate` requires successful image publication. [Main CodeQL](.github/workflows/codeql.yml) scans independently.

**Tier 3, scheduled or manual main qualification.** Both [main CI schedules](.github/workflows/ci.yml), `43 */6 * * *` and `43 23 * * *`, run the full suite. Dispatch with `maintenance_only: false` to qualify a selected main commit. This tier runs PostgreSQL and portal integration, application and platform browser journeys, Storybook, Keycloak, Zammad compatibility, ClamAV, the full image matrix with Foundation upgrade and restore rehearsals, and CodeQL with an enforced code-scanning gate. Unit coverage runs independently on the six-hour schedule or a `maintenance_only: true` dispatch. The missing `ci-gate` on maintenance-only dispatches is tracked in [#1563](https://github.com/WasalX/wasalx-platform/issues/1563).

**Cache seeding, outside CI.** The [cache seed workflow](.github/workflows/cache-seed.yml) saves the main caches that PR jobs restore. A cache saved on `main` can be restored by runs of any workflow, so seeding runs apart from CI. A failed or cut-off seed turns its own run red, but never fails the `ci.yml` run that image aliases, releases, Tier 3 qualification and DEV deploys read. The workflow seeds every cache on the `43 */6 * * *` schedule and on a manual dispatch. A main push seeds each cache whose key inputs it changes, such as the lockfile or ESLint configuration, so PR jobs restore a warm cache without waiting for the schedule. `seed-selection` lists those inputs. A test fails when a seeded cache key hashes a pattern `seed-selection` does not list, or reads an unlisted file through `readFileSync`, a module import, a `bash` script or `git ls-files` pathspecs. The one exception is the service build sources, because the fast guard saves that cache on every main push with the same Node version. Tool versions taken from the runner image, such as Python and Ruby in the source-hook key, are left to the schedule backstop.

Hosted CI follows cache readers through nested composite actions. Each reader needs a download after the last reachable checkout that cleans its cache location. Its runner, runtime, key inputs and effective path must match a main writer. The tests compare distinct main and PR revisions. The pnpm store key must hash the files under the actual checkout, match exactly for identical inputs and retain a matching fallback after a lockfile change. The exported store path must survive through restore. Workspace modules require an exact key. The path check accepts only known pnpm install arguments and checks infrastructure tool preparation and use. Service fixtures pass the install step’s dependency output to the build key script and vary the lockfile hash, source layout, content and build settings.

The selector runs at the checkout root so its Git pathspecs cover the same files as the cache keys. Seed tests check the effective working directory, follow the selector’s outputs through each job condition and check checkout, setup, lookup, population and save when earlier caches hit or miss independently. Each workspace consumer needs its installed dependencies and any required add-on files after the last clean. The checks track the pinned checkout, staged sources, package and sidebar dependencies separately for each checkout, including jobs that install directly. The tests apply Actions operator precedence and comparison rules to cache outputs, including the empty string on a miss. The infrastructure restore, preparation and save must stay consecutive so a clean checkout cannot erase the prepared tools. Workflow concurrency checks follow reusable calls with their trigger activity types, PR base branches and input values for each matrix row. The checks resolve embedded expressions for each caller and keep uncertain routes possible. They account for case-insensitive guards against ordered, case-sensitive branch patterns. The advisory PR caller selects only the Zammad browser leg, so Zammad compatibility groups PR runs by number. Main image publication uses a per-run concurrency group because its caller runs only on main pushes.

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
| CI | `unit-confirmation` | 1, 3 | Runs the same isolated unit shards sequentially when the cost decision requires another observation. |
| CI | `candidate-gate` | 1, 3 | Verifies native test evidence in an isolated read-only job. |
| CI | `ci-gate` | 1, 2, 3 | Requires applicable PR checks and review, main publication, or every scheduled or manual Tier 3 suite job. |
| [Zammad browser evidence](.github/workflows/zammad-browser-evidence.yml) | `select-zammad-browser` | 1 | Selects advisory evidence through the verified PR diff. |
| Zammad browser evidence | `zammad-browser` | 1 | Reuses the measured Zammad browser leg and its fixture preparation. |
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
| [Main fast guard](.github/workflows/main-fast.yml) | `build-integration` | 2 | Builds the portal twice, fails if the client output differs, and tests its HTTP rendering, `/app` JS bundle budget and security headers on each main push. |
| Main fast guard | `typecheck` | 2 | Builds the services and runs the TypeScript checks on each main push. |
| [PR hygiene report](.github/workflows/pr-hygiene-report.yml) | `report` | 1 | Calls the pinned shared read-only PR hygiene report workflow on pull requests to report preset label drift without write permissions. |
| [PR hygiene](.github/workflows/pr-hygiene.yml) | `hygiene` | 1 | Calls the pinned shared PR hygiene workflow on main pushes and hourly schedules to mark merge conflicts. |
| [Sync preset labels](.github/workflows/label-sync.yml) | `sync` | 3 | Calls the pinned shared label sync workflow daily and on dispatch to keep preset labels current from the shared catalog without deleting existing repository labels. |
| [Reconcile PR lanes](.github/workflows/lane-writer.yml) | `reconcile` | 1 | Calls the pinned shared lane writer workflow on main pushes, hourly schedules, and manual dispatches to reconcile PR lane labels, run migration steps, and manage serialized lane state. |
| [Promote waiting drafts](.github/workflows/promote.yml) | `promote` | 1 | Calls the pinned shared draft promotion workflow on PR closure, draft conversion, and every 15 minutes to advance waiting drafts when lane slots open without dispatching PR branch CI. |

### Revert-first red main runbook

1. If Tier 2 or Tier 3 fails on `main`, Delivery records the failing job, test, run, and SHA. Bisect from the last green run, including commits whose Tier 2 runs were superseded.
2. Open a revert PR through Tier 1 and aim to land it within 15 minutes.
3. File a bug with the failing run and route it to the owning lead. Verify the affected tier is green on reverted `main`, then land the forward fix with regression coverage.

### Source checks

The [source hooks](.pre-commit-config.yaml) cover supported JavaScript, TypeScript, CSS, YAML, Python, Ruby, shell, SQL, Java, FreeMarker, and Dockerfile changes. Lint checks FreeMarker formatting and directive syntax using the prefetched FreeMarker IntelliSense release. It checks added and modified Dockerfiles with dprint and Hadolint in the same source-style pass. Use `pre-commit run --files <paths>` for the applicable local hooks and see the [development commands](docs/development.md). The infrastructure job validates Compose, Helm, and OpenTofu.

Run `pnpm run check:changed` (with optional `--base <ref>`, `--dry-run`, or `--json`) to inspect and run the affected local Tier 1 checks using the shared [verified diff selector](scripts/ci-selection.mjs). The private pre-push hook runs the deny check. Installing and verifying staged-file checks in pre-commit and wiring affected fast checks into pre-push are tracked in [#1561](https://github.com/WasalX/wasalx-platform/issues/1561).

Prettier formats non-workflow YAML, actionlint checks workflow YAML, and OpenTofu checks HCL formatting and validity. Missing non-workflow YAML and HCL lint, the remaining whole-tree style baselines, and SQLFluff coverage for control API migrations are tracked in [#876](https://github.com/WasalX/wasalx-platform/issues/876).

CI preserves applied service migrations and checks that new SQL migration numbers are consecutive against current `main`. Each control API migration adds its SHA-256 and reviewed destructive flag to the [migration ledger](scripts/release/migration-reviewed.json).

## Hosted runner queue

WasalX uses GitHub-hosted runners. The main CI workflow supersedes older runs for the same PR via per-PR `cancel-in-progress: true`, with no cross-PR concurrency slot throttling (so unrelated PRs never serialize behind each other) and all five `checks` legs allowed in parallel on PRs. Scheduled qualification and main publication use separate groups. The standalone privacy workflow keeps one run per event. Delivery tracks pickup and queue cancellations under [#952](https://github.com/WasalX/wasalx-platform/issues/952).

Use PR checks for branch work. Only Delivery's Tier 3 exception queue may dispatch [CI](.github/workflows/ci.yml) on a branch other than `main`, one run at a time. The exception ends by 2026-12-13T12:00Z. A dispatch uses the selected ref's workflow. Keep older branches on PR checks until they include the extended per-ref queue.

Manual CI runs use [GitHub's extended queue](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) per ref. It keeps up to 100 pending runs behind the active run. A later coverage request or a dispatch on a ref differing only by case can join that queue without replacing a pending full qualification. Coverage alone cannot qualify a commit for DEV. In this workflow, only PR runs cancel earlier revisions.

The [hosted CI guard](tests/hosted-ci.test.mjs) checks that each run, including a branch dispatch, stays below the [runner pool size](scripts/hosted-ci-config.json). It counts matrix legs and reusable workflows and requires `max-parallel` when the matrix size is dynamic.

## Test policy

- WasalX QA owns the journey inventory, test coverage, and failing or flaky test triage. WasalX Delivery owns the [merge gate](#branching-and-merging) and pipeline faults. Use the [red main runbook](#revert-first-red-main-runbook) when trunk fails.
- Register every test with its runner. The [hosted ownership guard](tests/hosted-ci.test.mjs) checks the inventory. The [PostgreSQL scenario registry](scripts/postgres-scenario-registry.mjs) assigns tests to four disposable shards and CI verifies their combined coverage.
- [Application E2E and Platform Operator E2E](.github/workflows/ci.yml) and [Zammad compatibility](.github/workflows/zammad-compatibility.yml) attempt one evidence upload at most per job. Capture verification reads every required screenshot into a checked ZIP before delivery. Failure or cancellation of the tests or capture verifier makes diagnostics eligible. The [delivery budget](scripts/ci-browser-evidence.py) reserves time within the existing job limit to report an upload timeout. Delivery failures and uploads held for insufficient time appear in the warning and summary alongside the raw test and capture verification outcomes. Test and archive verification failures still fail the job.
- The [application browser config](playwright.application.config.ts) uses `@tablet` for 820 px coverage. Add `@tablet-only` for cases exclusive to that viewport. See the [verification guide](docs/verification.md) for synthetic journeys.
- The application config selects the public site in the English and Arabic owner fixture lanes and the Meta transition reviews in the signed-operator lane. Playwright `--list` discovers those cases without fixture files. When running the operator lane, supply the signed storage state and set `WASALX_E2E_REUSE_SERVER=1`. Identity runs require a loopback origin and synthetic credentials, and recovery cases also require the SMTP journal. Execution reports missing prerequisites as errors.
- Never quarantine, skip, retry, or weaken tests to get green. CI's critical-path review covers deleted tests, lost assertions, new skips, and weakened test settings.

## Privacy checks

- Install the private pre-push hook in each agent worktree. Before pushing, scan the outgoing diff, commit text and identities, branch name, and proposed PR title and body. Require the finished marker and zero blocking findings. Use `TZ=UTC` for commit timestamps. Report hit counts only.
- Run the full private deny list in pre-push. Hosted CI checks public patterns.
- Outside contributors can run the [public scanner](scripts/public-privacy.py). The [privacy workflow](.github/workflows/privacy.yml) screens PRs for Tier 1 and independently scans pushes, including the resulting squash commit, and changes to PR and issue text. The PR opener must match `PR_OPENER_ALLOWLIST`, whose default includes the project publishing App and Dependabot.
- The main push scan checks the final squash author and committer. Checking both prospective identities before merge is tracked in [#1572](https://github.com/WasalX/wasalx-platform/issues/1572).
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
- Main publication attests and verifies the DEV Compose model with GitHub artifact attestations. RC promotion also uses GitHub CLI to verify the Cosign provenance bundles stored with the images. Stable promotion verifies image signatures and provenance with Cosign. Work on native GitHub attestations for admitted image digests starts after v0.2.0 ships [#1562](https://github.com/WasalX/wasalx-platform/issues/1562).

## Deploys

**Unattended DEV promotion is live.** The [DEV agent](scripts/dev-install/README.md#unattended-dev-deploys) selects an exact main SHA with successful main image publication and a scheduled or full manual Tier 3 attempt in which both `ci-gate` and `code-scanning-gate` passed. Qualification includes clean platform code scanning and successful Tier 3 and code-scanning checks for the pinned Zammad add-on or a qualified descendant on add-on `main`. DEV holds the last good deployment when no newer candidate qualifies. [Promotion implementation #1280](https://github.com/WasalX/wasalx-platform/issues/1280)

The non-production deploy gate checks build provenance for the admitted digests and verifies pending migrations against the [reviewed ledger](scripts/release/migration-reviewed.json). It refuses a missing entry, a digest mismatch, or a destructive migration. DEV uses synthetic data, so the gate requires no backup. Record the cause and expected fix time within an hour if a deploy is held.

The [deployment workflow](.github/workflows/deploy.yml) records the exact commit, verified digests, and terminal outcome. Failed attempts create a private bug. The owner approves each production deployment through the `prod` environment. Production requires a verified restorable backup, the previous installed state, and post-deployment health checks.

### Production backup and restore evidence

Before the first production start, verify a successful automatic backup and prove one restore using the [backup and restore runbook](docs/runbooks/control-plane-backup-restore.md). Rehearse a restore every quarter after production starts. Record the sanitized scheduled backup receipt, first successful restore, recurring timer readback, and each quarterly restore result under this heading. Keep raw receipts private. [#227](https://github.com/WasalX/wasalx-platform/issues/227)

### Rollback

- **DEV.** The installer restores the last good build after failure and verifies health. Follow the [installer runbook](scripts/dev-install/README.md) if recovery cannot be verified.
- **Production.** Redeploy the previous stable release's recorded digests through the [production deploy gate](#deploys), then record health and the rollback in the deployment. Restore the pre-upgrade Redis backup before starting an older image if a newer Redis has written an incompatible RDB format.

## DEV safety rules

Verify the DEV guard after boot and confirm that held services remain stopped. Preserve the preimage guard's budget. A failed proof stops admission. Preserve the failed proof and use the authorized recovery path.

## Hotfixes

- **Roll-forward from `main` (default fast path):** whenever `main` is shippable (feature flags keep unfinished work off), land the smallest safe fix on `main` through the [merge rules](#branching-and-merging), run Tier 3 immediately on that commit, cut a new RC if needed, and promote through the [production deploy gate](#deploys) with owner approval. Use runtime feature flags (`@wasalx/core/feature-flags`) and kill switches to disable broken features without a rebuild or deploy.
- **Release-branch backport (fallback only):** use a release branch only when `main` cannot safely ship. Open an issue, verify the deployed revision against its shipped tag, backport the smallest safe fix to the release branch via a protected PR, run Tier 3 on the merged release revision, ship through the [production deploy gate](#deploys), and delete the release branch after it ships.

## Security

Use the [security policy](SECURITY.md) for private vulnerability reporting and [release acceptance](docs/release.md) for alert gates. [Dependabot configuration](.github/dependabot.yml) groups updates and holds versions that need coordinated review. Plan compatibility and data migration before upgrading stateful services across a major version.

## Speed and quality gates

The [CI timing sample](.github/ci-timings.json) was refreshed on 2026-12-14 for r60 job timeout caps (`max(3 min, ceil(p95 * 1.5))`) and preserves the 2026-12-08 post-cutover baseline (145 first attempts created from 2026-12-07 00:52Z to 2026-12-08 08:25Z). From run creation to `ci-gate` completion in that post-cutover sample, p50 was **5:33** and p95 was **15:01** (15.0 min). That is down 36% from the pre-cutover **23:24** (23.4 min) but up from the 30-run cutover sample of 2026-12-07 (p50 **4:32**, p95 **10:17**). That sample left out runs cancelled on their first attempt, as this one does, and four runs rerun before its snapshot. Counting those four reruns on their first attempts, as this sample counts reruns, its window has 34 runs with p50 4:33 and the same p95 of 10:17. `ci-gate` passed on 62 first attempts and failed on 83. Runs cancelled on their first attempt are excluded. [Tier 1 cutover #1134](https://github.com/WasalX/wasalx-platform/issues/1134)

Tier 1 targets are runner pickup under 5 seconds, job setup under 15 seconds, and PR feedback and time to mergeable at p50 under 1 minute and p95 at most 2 minutes [#511](https://github.com/WasalX/wasalx-platform/issues/511).

The 2026-12-07 cutover sample also recorded these findings:

- With `max-parallel: 2`, the five `checks` legs arrived in four waves in all 30 runs. Unit 1/2 took 191 s at p95 versus 128 s for Unit 2/2. Unit 2/2 finished last among required dependencies in 19 runs and Collection in 11. PR runs now allow `max-parallel: 4` on `checks`.
- Required jobs took 103 s at p95 to start after job creation and 44 s at p95 from start to the first check. The pickup figure includes slot contention. Each matrix leg repeats its setup.
- Advisory TypeScript comparison finished last in 27 runs. It ran outside `ci-gate` dependencies. Sharing the CI workflow could delay a failed gate rerun after a review verdict. The comparison now runs in [its own workflow](.github/workflows/typescript-comparison.yml).
- Both sampled docs-only PRs ran the source-check matrix and reached the gate in 4:00 and 5:14.

Workflow YAML defines each job limit as one literal integer from the measured p95 of its slowest leg (`max(3 min, ceil(p95 * 1.5))`). The legs of a matrix job share that limit. The portal's [page budgets](DESIGN.md#speed) track operator experience separately from CI timing.

## Deviations

None.
