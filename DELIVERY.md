# WasalX delivery

Follows engineering standard v1.29.49.

WasalX Delivery owns this document, releases, deploys, rollback, and alerts. See [Test policy](#test-policy) for QA and CI ownership.

Use the [observability runbook](docs/runbooks/alert-response.md) to triage runtime alerts.

## Branching and merging

- Split or finish a PR if it is still a draft 12 hours after its last commit.
- Open PRs from short-lived branches against trunk `main`. Merge, split, or close each PR within two days of its first push. Delete merged branches and branches with no PR after seven days without a push.
- Workers push their own branches and open PRs under the project's agent identity. Start the PR watch in the same step as the push and act on each result in the turn it wakes. When a worker ends before the PR merges, the lead who started the worker takes over and starts the watch. Enable auto-merge when the rules below allow it.
- Critical changes get one independent full-diff review. All other changes merge on required CI without review. The reviewer reports all findings together. Fix every finding and every other instance of the same defect in the affected scope before pushing again.
- Record the review through the project's GitHub App as one `VERDICT: GO <sha>` or `VERDICT: NO_GO <sha>` comment line naming the full 40-character head SHA reviewed. Use GitHub's CI, merge and release records as evidence. Keep separate evidence for deploy-gate audit and build provenance.
- On pull requests and in the merge queue, `ci-gate` reads the base commit's [critical-path configuration](.github/critical-paths.json) and verifier. For listed changes, the newest verdict from a configured identity must be a GO and every listed path in the PR diff must match at the PR head and the reviewed commit. The same reviewer re-checks a push that changes a listed file after a GO and any fix after a NO_GO, then posts a new verdict. After posting the verdict, the reviewer reruns the failed `ci-gate` job on the same head so it reads the new comment. Tests verify fixes for review findings.
- Before asking for review, check authorization and idempotency, regression coverage for the whole defect class, lint and API contracts, and measured CI timeouts.
- Queue a green PR within one hour of `ci-gate` passing. Ruleset 27439829 allows the queue to take the branch as it is. Update from `main` only for a real conflict.
- Every change to `package.json` needs a verdict, including dependency bumps. A lockfile-only update needs a review only if it falls in a critical class.
- The App that opens and pushes PRs also posts verdicts, and the engineering standard's Reviews section sets out the upgrade to a dedicated reviewer App with `statuses: write` that posts [`review-verdict` commit statuses](https://docs.github.com/en/rest/commits/statuses#create-a-commit-status) on reviewed SHAs.
- Use the manual exact-head GO check before enabling auto-merge on a PR that changes workflow files, including the initial gate installation. GitHub runs the proposed workflow YAML. Before a later push to one of these PRs, disable auto-merge and remove it from the queue if queued. For other PRs, required CI enforces verdicts on listed paths.
- GitHub's protected merge queue orders merges to `main` and squash-merges only after the exact combined tree passes. Lanes push and open PRs independently through the App. Keep pushes and PR creation free of a project publisher, inbox or admission lock. Never force-push or rewrite history.
- Before enabling auto-merge in any project repo, read its `main` branch rules. If they require no check, never use `--auto`, because GitHub merges at once. Merge by hand only after the change's checks pass on its head.
- Run agent pushes, PR operations, merges, reruns, and issue and board writes only through the project's reviewed GitHub App helper. Never print its installation token. For settings steps the App cannot perform, see "The owner: super-critical items only" in the private delivery-orchestration skill.

## Checks

- The main-push Test coverage job publishes two job summaries and artifacts: a [static UI screen map](scripts/ui-coverage.mjs) and Node.js V8 line and branch coverage for the existing unit suite. The UI denominator is tracked app page routes. The map counts attributable Playwright visits by role and viewport, with no control or manual-walk inventory. Unit coverage measures loaded files under `app/` and `services/`, including service JavaScript compiled for the tests. The job is independent of publication and the merge gate. Its initial timeout uses the sum of the two full-unit shard p95s plus the usual margin until the job has its own timing sample.

- The [Docker stack smoke preflight](scripts/test-docker-stack.sh) runs in Unit 1/2 for pull requests, merge groups and manual full CI. Docker Compose renders the DEV and smoke overlays. The smoke preflight checks PostgreSQL settings, host port isolation, the image catalog and synthetic cases for HTTP and stack verification. The [full nightly workflow](.github/workflows/nightly-install.yml) also builds the smoke images, starts a disposable stack and verifies its live responses, database and image identities.

- The [ClamAV runtime workflow](.github/workflows/clamav-runtime.yml) runs on PRs when scanner inputs change. It uses the full-profile image and resource settings with a disposable mirror of signed databases. Two empty-volume starts and two daemon refreshes must validate their downloads and serve a clean scan. The job logs the loaded revisions, time to scan readiness, cgroup memory peaks, and OOM counters.

- The [Storybook job](.github/workflows/ci.yml) is required by `ci-gate` on manual CI runs and on PRs and merge groups that touch UI or Storybook inputs or have an unverifiable diff. It builds the static story index, audits every story with axe's WCAG 2.2 AA rules in Chromium, and fails on accessibility violations or render errors. It checks light and dark themes in English and Arabic (RTL). Product stories use both translations, and English design reference copy keeps its language in RTL layouts. The same job checks the built story index and runs the synthetic inbox, groups, administration, service access, and privacy journeys. The same run compares seven English design system screenshots and four Arabic RTL stories in both light and dark (Foundation Light Tokens, Theme Parity, Platform operations, and Privacy targets) against [committed Linux baselines](tests/visual/__screenshots__/linux/) and fails if a comparison exceeds its tolerance or a baseline is missing. Generate intentional baseline updates on the hosted Linux runner with the same Playwright configuration and commit the resulting PNGs. A failed job retains the Storybook report, available screenshots and pixel differences, and sanitized Playwright action traces from failed synthetic child browsers for seven days. Child traces retain action timing and test source locations. They omit network records, browser state, action arguments, screenshots, and source contents.

- PRs run lint, typecheck, test collection, both affected unit shards, and dependency review. [The unit selector](scripts/affected-unit-tests.mjs) follows relative imports from each test and includes tests with uncertain dependencies. A missing diff, an unmapped changed module, or changes to configuration, dependency inputs, workflows, shared fixtures, or the tracked file layout select the full inventory. On a PR, PostgreSQL and portal integration use the [shared selector](.github/workflows/ci.yml) for control API, database fixtures, tenant sessions, OIDC and browser readiness inputs. They also run when CI cannot verify the diff. Otherwise, both first run in the merge queue. CI selects infrastructure and image jobs by their inputs. Affected PR image builds use `max-parallel: 8` and must pass `ci-gate`. A PR path that matches no image input selects no image. A shared build input, an unresolved diff, or an unsupported Dockerfile context selects the full catalog. Edits confined to unshared DEV installer dry-run steps leave PR image selection to the Docker inputs. Workflow anchors, image job definitions and shared configuration retain the full-catalog fallback.
- The [Zammad compatibility job](.github/workflows/zammad-compatibility.yml) exercises closed-window template sends from the installed Zammad composer in English and Arabic. It checks approved inventory filtering, payment responsibility, replay, and the displayed delivery state from a simulated-provider receipt. The job retains synthetic fixture failure summaries, screenshots and cleanup diagnostics for seven days.
- Passing Zammad compatibility runs retain the synthetic `zammad-agent-panel-captures` artifact for seven days. It covers the direct Meta ticket's three customer-service window states and template action, and the group ticket panel with its linked-message control. Filenames identify the viewport, theme and locale. The group ticket context has no direct customer-service window or template action. The add-on panel displays conversation ownership status, while reassignment happens in Zammad's native ticket form.

- The required application browser job tests the English and Arabic fixture journeys in a matrix of tenant role groups and locales. It runs on affected PRs, in the merge queue, and on manual CI runs. Each locale uses three Playwright shards for the administrator and supervisor suites. The hosted inventory check compares their combined case list with the unsplit suites. The shards and portal integration use the same portal build and Chromium from that workflow run. Failed or cancelled application shards collect available Playwright reports and test results for seven days. A failed Team pass-through in the linked-account observation journey also writes socket reuse, fixture request and response, and server lifecycle events to the job log. The diagnostic uses timestamps and numeric IDs and omits request headers and response bodies. The [workflow](.github/workflows/ci.yml) lists the inputs that select this job on a PR.
- The desktop and mobile-tablet owner fixture shards verify the PNGs assigned to them in the [capture manifest](tests/e2e/journey-captures.mjs). The desktop shards also capture the open phone menu and the collapsed sidebar rail. The resulting `application-journey-captures-<locale>-<part>` archives are retained for seven days. The workspace captures use the workspace theme control, and the editors are captured from the top of the page with a fresh browser context for each theme. The public invitation dark captures preview the route’s dark tokens in the test.
- The administrator and supervisor shards use the same manifest to verify the Support access, Support teams, and Team & access PNGs assigned to each shard by the tenant administrator's Playwright report. A passing shard with captures retains the named PNGs for seven days in `application-journey-captures-<locale>-tenant-admin-<shard>`.
- The signed-in platform operator shards use a disposable signed OIDC provider, PostgreSQL, Redis, the control API, and the shared portal build. They verify an authenticated tenant read before running the registered operator specs in English and Arabic on desktop and mobile. The cases mock cost, transition, and Meta deletion review endpoints. CI requires every selected case to execute successfully and reports status and timing without retaining session material. The platform operator shards verify the named `platform-console` and `platform-stale-write` PNGs and retain them for seven days in `application-journey-captures-<locale>-platform`, with session material excluded from the archive.
- The Keycloak identity job uses the pinned project image, a disposable loopback realm and synthetic identities. It requires the English and Arabic journeys through the native recovery page and MFA, plus sign-in with JavaScript disabled. CI records case results and cleanup without retaining credentials, browser data, or raw reports.
- The pnpm cache action and TypeScript comparison use the same [Corepack bootstrap](.github/actions/ci-pnpm/bootstrap.sh). It reads the manager pin through Corepack and gives shim setup, manager installation, and store lookup separate deadlines. A failed command reports its operation and exit status. The bootstrap publishes the store location only when the lookup returns one absolute path.
- Both unit shards run the full inventory in the merge queue and on manual CI runs.
- The DEV Compose preflight runs before the first unit shard's worker pool. CI invokes the runner's Compose binary directly, removing Docker CLI plugin discovery from the render. The local test command uses `docker compose`. If either render fails or reaches its 10-second deadline, the test logs the launch time, elapsed time, output byte counts, and debug output. The Linux direct-binary path also records Go initialization and scheduler output and the runner's CPU and I/O stall time around the render.
- Portal integration isolates signed tenant sessions from the platform invitation, security header, and rendered HTML suites in two required shards with five minutes each. Each shard uses the GitHub runner queue, verifies the full frozen pnpm install, builds clean service prerequisites, and downloads the same run's portal and Chromium artifact. The platform shard runs the installer preimage fixture and carries the installer checks required on full runs. Preimage failures report the Compose exit status or spawn error, elapsed time, and stderr byte count and digest. The log includes only recognized Docker wording from stderr.
- The DEV Compose preflight and native installer preimage tests check binary readiness with a single Compose version command per invocation path in each test process. The readiness check has a separate 30-second deadline and reports failures with redacted stderr. Each native render retains its 10-second deadline.
- Unit setup stages the fixtures from the [pinned Zammad add-on](zammad-addon.json) and builds its package with `pnpm run zammad:package`. The staging command checks the required source files in the pinned checkout. The hosted and local unit runners check the staged fixtures and built package before running tests and fail with the missing paths if setup is incomplete.
- The `merge_group` run covers the full CI suite, including PostgreSQL and portal/browser integration, and accounts for every image in the catalog with `max-parallel: 21`. Storybook, infrastructure validation, Zammad compatibility, and the separate installer portal build use the combined diff against the queue event's base commit. They run when their inputs change or the diff cannot be verified. `ci-gate` requires the `installer-portal` job when selected on a PR or merge group. `ci-gate` is the only required status check. Code scanning for high and critical findings is a separate ruleset requirement.
- On PRs, merge groups, and manual runs, `ci-gate` runs even when a dependency fails. A failed or cancelled required job fails the gate. Only jobs explicitly excluded by the workflow's event or path selection may be skipped. The advisory PR image results job stops when the workflow is cancelled and still reports failed builds in active runs.
- On a push to main, CI verifies the successful merge-queue `ci-gate` for the exact commit and tree before building, inspecting, and signing the published images. The queue gate requires lint to pass. See the [release criteria](docs/release.md).
- [Zammad compatibility](.github/workflows/zammad-compatibility.yml) builds the image pinned in [the full Compose profile](compose.full.yaml) and runs the browser and Rails upgrade and rollback tests. The browser and native Rails shards build their workspace prerequisites and provision separate disposable Compose projects. The browser shard runs the operator journeys and panel captures. The Rails shard rehearses the database upgrade and pre-upgrade restore with the previous published image and runs the ownership-changing native workspace, race and mailbox checks. Both verify the candidate image identity. A parallel source-checks job builds the workspace for the outbound-media contracts and also runs the pinned add-on sidebar harness. All three jobs must pass when compatibility is selected. The [image build](infra/docker/Dockerfile.zammad) verifies the corrected resolver in the upstream base and final bundle, installs the digest-pinned OpenSSL headers offline through Chainguard's signed repository index, checks that plain Ruby and Bundler load OpenSSL against the shipped libraries, stages a commit-pinned upstream checkout for typechecking and verifies each restored file against the [fixture manifest](infra/docker/full/zammad/typecheck-upstream.json). It gates manual CI runs, and runs on the nightly installer schedule. PRs and merge groups run it when its inputs change or CI cannot verify the diff. A change to the calling CI workflow also selects Zammad compatibility in the merge queue. Merge groups compare the entire candidate against the base SHA from the queue event.
- The advisory [TypeScript comparison job](.github/workflows/ci.yml) runs on PRs when its inputs change or CI cannot verify the diff. It compares TypeScript 5 and 7 diagnostics, compiler time, and service output on the PR candidate and its main baseline. If the candidate's service output differs between compilers, it runs the unit suite on TypeScript 7 output.
- The [nightly installer workflow](.github/workflows/nightly-install.yml) schedules four opportunities a day to run the install and recreation rehearsal, QEMU frozen-disk discard, and Zammad compatibility. A scheduled trigger records a skip if a full nightly started on `main` within the previous 19 hours and was not cancelled. If GitHub run history is unavailable, the full suite runs. To keep the gap within 26 hours when the schedule is delayed, dispatch the workflow on `main` with `full_nightly: true`. A standard manual dispatch runs the rehearsal and QEMU, and an RC tag push runs the rehearsal. The workflow reports independently of `ci-gate`. See the [publication and evidence rules](docs/release.md#nightly-installer-evidence). On PRs that change its inputs, [`dev-install-dryrun`](.github/workflows/ci.yml) exercises the DEV installer in a disposable container and is required by `ci-gate`.
- The main-push cache jobs seed pnpm dependencies, service build outputs, ESLint results, source hook environments, Playwright Chromium, and Zammad BuildKit layers without gating publication. The Zammad browser and Rails jobs restore image and gem layers from the main seed and build an image bound to their own commit and tree. On a source hook cache miss, it installs pre-commit and the hook environments and fetches the pinned Java jars, ShellCheck, and shfmt before saving. These source hooks verify each tool against its source pin on use. Pull requests and merge groups use the same source hook key and only restore. That key includes the runner platform, Node, Python, Ruby, the pre-commit version, and the hook configuration. Storybook, the portal browser consumers, and Keycloak identity use full Chromium. Zammad browser compatibility uses the headless shell. The [Chromium action](.github/actions/ci-chromium/action.yml) verifies the source-pinned SHA-256 of each browser and FFmpeg archive before extracting it on both cache hits and downloads. Only main pushes save verified archives. The portal browser build shares the portal and observability build outputs through a workflow artifact. Each browser shard uses the Chromium action to install the pinned browser and FFmpeg from the main-seeded cache. The [pnpm cache action](.github/actions/ci-pnpm/action.yml) restores dependency and service build caches. A workspace dependency cache miss clears partial module directories before the frozen install. PostgreSQL integration and portal integration always force clean service builds.
- Run CI on free GitHub-hosted runners. Cancel older CI runs only for the same PR. Privacy scans never cancel, because each run screens only its own event's text and commits. Keep workflow permissions read-only at the top level, grant writes per job, and pin actions by full commit SHA. Prohibit `pull_request_target`. Fork PRs receive no secrets.
- Review job time limits monthly. Raise a limit when GitHub verifies a job was cut off at its limit or a successful run takes more than 80 percent of the limit. Take the greater of the measured p95 and the slowest verified success, add 25 percent, and round up to a whole minute. For a verified cut-off, also include the old limit in that maximum. Keep limits for jobs with fewer than five samples unless run evidence meets one of those conditions. Record the evidence in the PR and preserve all existing limits as floors. See the [CI timing sample](.github/ci-timings.json) and [current coverage](#deviations).
- The PR and merge-group Unit shards also apply that margin to the cold-install estimate in the timing sample. A changed lockfile can miss the dependency cache and require a full install before the shard starts.
- The installer portal job retains a four-minute cold-archive floor. The cold archive estimate is 167 seconds, combining 133 seconds to the Vinext build banner in the timed-out merge-group run and a 34-second p95 from that banner to completion in five successful cold merge-group builds on the same Vite version. The usual 25 percent margin rounds up to four minutes. [CI timing sample](.github/ci-timings.json) · [Timed-out job](https://github.com/WasalX/wasalx-platform/actions/runs/46732854609/job/142948886319)
- Artifact downloads in every workflow use the measured step p95 plus 25 percent, rounded up to at least one minute. A failed download gets one retry with the same limit. A second failure fails the job. The job cap also covers both attempts plus the measured p95 of the rest of the job. The [CI timing sample](.github/ci-timings.json) records the measurements.
- The [workflow lint job](.github/workflows/ci.yml) restores the main-push cache for the pinned actionlint and ShellCheck archives and Pyflakes wheel. It verifies SHA-256 on hits and downloads, then checks all three tool versions. Lint and infrastructure validation restore the main-push cache for pinned infrastructure tools and verify their SHA-256 before use. Image checks and Zammad compatibility also restore and verify the pinned Buildx binary before creating their builders. These versioned asset downloads run on cache misses with bounded network retries and backoff. Workflow lint and infrastructure validation bound tool preparation within their job limits. Workflow lint uses the pinned actionlint fork for GitHub's `concurrency.queue` syntax while [upstream support](https://github.com/rhysd/actionlint/issues/657) is pending. On each qualification run, a negative fixture verifies that actionlint reports both a ShellCheck finding in an embedded shell `run` step and a Pyflakes finding in an embedded Python `run` step. The job then requires zero findings across all workflows. ShellCheck covers supported shell `run` steps and Pyflakes covers `run` steps with the Python shell. Scripts invoked by a step and Python inside shell heredocs are outside this coverage. `ci-gate` requires the job to pass.

### CI/CD tiers

Each row gives a job's destination in the [three-tier migration](https://github.com/WasalX/wasalx-platform/issues/1134). Existing triggers and requirements continue during the transition. Tier 1 governs PR admission, Tier 2 checks and builds main, and Tier 3 qualifies main for promotion. Jobs that prepare or consume promotion evidence are listed alongside their tier.

| Workflow | Job | Tier | Why |
| --- | --- | --- | --- |
| [CI](.github/workflows/ci.yml) | `changes` | 1 | Selects affected checks and guards applied migrations. |
| CI | `workflow-lint` | 1 | Rejects invalid workflow changes before merge. |
| CI | `storybook` | 3 | Runs Chromium accessibility, RTL and visual journeys. |
| CI | `privacy` | 1 | Enforces the privacy result before admission. |
| CI | `dependency-review` | 1 | Reviews dependency changes against the PR base. |
| CI | `dev-install-dryrun` | 3 | Exercises the installer in a disposable container. |
| CI | `typescript-comparison` | 1 | Compares diagnostics and service output for affected PRs. |
| CI | `checks` | 1 | Runs source checks and the affected unit shards. |
| CI | `full-unit` | 3 | Runs the complete unit inventory. |
| CI | `seed-caches` | 2 | Warms shared tool and build caches from main. |
| CI | `seed-zammad-cache` | 2 | Warms image layers from the canonical Zammad source. |
| CI | `integration` | 3 | Runs all PostgreSQL suites across four shards. |
| CI | `portal-browser-build` | 3 | Builds the portal artifact used by browser jobs. |
| CI | `portal-integration` | 3 | Exercises the built portal, signed sessions and platform flows. |
| CI | `application-e2e` | 3 | Covers operator journeys across Chromium roles and locales. |
| CI | `platform-operator-e2e` | 3 | Covers platform operator journeys in both locales. |
| CI | `keycloak-identity` | 3 | Exercises Keycloak sign-in, recovery and MFA in a browser. |
| CI | `integration-coverage` | 3 | Verifies all PostgreSQL scenarios ran across the shards. |
| CI | `infra-validate` | 1 | Validates affected Compose, Helm and OpenTofu configuration. |
| CI | `images` | 3 | Builds the full image matrix and rehearses Foundation upgrades. |
| CI | `pr-images` | 1 | Checks the affected image build before admission. |
| CI | `pr-image-results` | 1 | Reports the result of affected PR image builds. |
| CI | `installer-portal` | 3 | Exercises the portal build from the installer archive. |
| CI | `publish` | 2 | Publishes candidate image digests for main. |
| CI | `zammad-compatibility` | 3 | Qualifies the pinned Zammad image and add-on together. |
| CI | `test-coverage` | 2 | Reports source and UI coverage from main. |
| CI | `ci-gate` | 1 | Requires successful selected checks and any applicable verdict. |
| [Branch image](.github/workflows/branch-image.yml) | `queue` | 2 | Binds main publication to the exact admitted tree during migration. |
| Branch image | `publish` | 2 | Builds, inspects and signs the main image matrix. |
| Branch image | `manifest` | 2 | Records the published image digests for promotion. |
| [ClamAV runtime](.github/workflows/clamav-runtime.yml) | `clamav-runtime` | 3 | Rehearses scanner startup and refresh against a disposable mirror. |
| [CodeQL](.github/workflows/codeql.yml) | `analyze` | 3 | Scans Actions, Java/Kotlin, JavaScript/TypeScript, Python and Ruby. |
| [Deploy](.github/workflows/deploy.yml) | `record` | 3 | Records the promotion gate and deploy evidence. |
| Deploy | `record-dev-receipt` | 3 | Binds the DEV receipt to its deployed revision and image digests. |
| [Main image aliases](.github/workflows/main-image-aliases.yml) | `aliases` | 2 | Advances registry aliases from verified main publication. |
| [Mirror images](.github/workflows/mirror-images.yml) | `mirror` | 2 | Prepares pinned upstream objects used by main builds and installers. |
| [Nightly install](.github/workflows/nightly-install.yml) | `nightly-guard` | 3 | Admits the previous installer cadence during the transition. |
| Nightly install | `zammad-compatibility` | 3 | Runs compatibility in the installer lane. |
| Nightly install | `docker-smoke` | 3 | Validates the live disposable Docker stack. |
| Nightly install | `frozen-disk-qemu` | 3 | Rehearses immutable disk handling in QEMU. |
| Nightly install | `nightly-install` | 3 | Rehearses installation and recreation using published artifacts. |
| [Privacy](.github/workflows/privacy.yml) | `privacy-scan` | 1 | Screens PRs and keeps independent coverage for repository events. |
| [Release](.github/workflows/release.yml) | `stg` | 3 | Verifies candidate provenance for staging promotion. |
| Release | `stable-preflight` | 3 | Resolves and verifies the release candidate for stable promotion. |
| Release | `prod` | 3 | Applies the approved stable promotion gate. |
| [Zammad compatibility](.github/workflows/zammad-compatibility.yml) | `compatibility` | 3 | Runs the browser and Rails upgrade and restore matrix. |
| Zammad compatibility | `source-checks` | 3 | Runs the image contracts and pinned add-on sidebar harness. |

The [CI timing sample](.github/ci-timings.json) records PR feedback p95 at 23.4 minutes, above the two-minute target.

### Red main runbook

1. Delivery captures the failing job, test and SHA. Bisect from the last green run to the failing SHA, including commits whose Tier 2 runs were superseded.
2. Open a revert PR for the breaking commit and use the Tier 1 gate. Aim to land the revert within 15 minutes.
3. File a Bug for the owning lead with the failing test and run link. Verify the affected tier goes green on the reverted main revision, then land the forward fix with regression coverage. No quarantine, known-failure entry or retry of the unchanged failure.

### Source checks

Pull requests and merge groups may add service migrations. CI rejects edits, renames, and deletions of migrations already in the base. The hosted unit suite checks the root agent instructions for broken relative links and anchors, missing package scripts, the code-wins rule, and the size limit.

The lint job keeps the full ESLint check and runs the [source hooks](.pre-commit-config.yaml) on eligible additions, rename destinations, and edits to existing Java files. Its filter covers shell suffixes such as `.sh`, `.bash`, `.dash` and `.ksh`, and executable scripts with a recognized shebang. Prettier checks JavaScript, TypeScript, CSS, and YAML. Stylelint lints CSS, Ruff formats and lints Python, RuboCop checks Ruby layout and lint rules, ShellCheck and shfmt check shell scripts, and SQLFluff checks PostgreSQL syntax, style, and layout. Google Java Format and [Checkstyle](.github/checkstyle.xml) check Java. Hadolint lints Dockerfiles. The workflow lint job runs actionlint on GitHub Actions YAML.

The infrastructure job runs `tofu fmt -check -recursive`, `tofu validate`, and the infrastructure tests. OpenTofu validation checks syntax, types, and internal consistency. It leaves lint rules such as unused declarations uncovered.

Run `pre-commit run --files <paths>` for the same source hooks locally. The Java hooks require JDK 21 or newer, and Hadolint uses Docker. Use `pnpm run format <paths>` for YAML, `ruff format <paths>` for Python, `shfmt -w -i 2 <paths>` for shell, or `pre-commit run ruby-format --hook-stage manual --files <paths>` for Ruby. Use `pre-commit run sql-format --hook-stage manual --files <paths>` on new SQL outside control API migrations. Applied migrations are immutable.

## Hosted runner queue

Platform jobs wait in GitHub Actions' hosted-runner queue. GitHub's account concurrency limit controls how many jobs run at once. Delivery tracks runner pickup and merge-group completion against the check response deadline. Shared Resources monitors the hosted-runner share. [GitHub Actions limits](https://docs.github.com/en/actions/reference/limits) · [Runner capacity decision #952](https://github.com/WasalX/wasalx-platform/issues/952#issuecomment-7373015044)

A newer run supersedes an older run of the same pull request and workflow. Push, merge-group, scheduled and ordinary dispatch runs use separate workflow groups. The privacy workflow uses a unique group for each run so every event is screened. Publication serializes by commit, and main image alias updates serialize registry writes. Deploy serializes by environment or receipt, and release by tag through stable preflight and promotion. The nightly guard serializes full-nightly admission before checking recent runs. [GitHub concurrency rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)

[CodeQL](.github/workflows/codeql.yml) uses the default query suite on PRs, main pushes, and a weekly schedule. A PR can change its own CodeQL workflow, so changes under [`.github/**`](.github/critical-paths.json) require an exact-head reviewer GO. The [job timing sample](.github/ci-timings.json) records CodeQL's initial budget from the managed scan durations.

The merge queue builds one group at a time and has a 180-minute check response deadline under the [CI/CD deviation](#deviations). The daily Delivery check records elapsed time from merge-group run creation to ci-gate completion. [Runner-work reduction #511](https://github.com/WasalX/wasalx-platform/issues/511)

## Test policy

- The [application Playwright config](playwright.application.config.ts) selects the journeys that run at 820 px. Mark tablet coverage on each journey with `@tablet`.

- Fix each defect at its root cause, and show the cause with evidence (a reproduction, log, trace, or measurement) in its issue or PR. Don't work around it: no one-off special cases, suppressed errors, skipped checks, allowlist entries for real defects, raised retries or timeouts, or manual steps in place of a fix. If the root fix is blocked, name the blocker and wait on it. Rolling back to the last good release during an incident is not a workaround.
- Code that takes untrusted or varied input, such as parsers, limits, boundaries, and time zones, gets property and edge-case tests. Each bug that reached `main` adds its failing case as a regression test.
- Fix a failing test or the defect it found. Keep required checks and lint rules in place. CI must pass on its first attempt without skipping tests or widening timeouts. File a flaky test as a High-priority bug and fix it or revert the change that introduced it. For a failure seen only on one PR against a clean `main` history, require repeat data or a mechanism independent of the PR before calling it flaky, and add assertion messages that identify the cause.
- WasalX QA owns tests at every layer, the end-to-end journey catalogue, samples and fixtures, coverage, failing and flaky tests, and nightly suite results. File a red nightly run as a bug the same day with the run linked. QA runs the pre-release sweep. WasalX Delivery owns the [merge gate](#branching-and-merging), pipeline faults, and [CI speed](#checks).
- Revert the offending change if `main` or the merge queue stays red for 30 minutes. Replacements must preserve the original regression coverage. A test file that only detects changes may be removed after two weeks of evidence. Keep authorization, privacy, migration, and concurrency tests.
- [test-quarantine.json](scripts/test-quarantine.json) stays empty. A real defect never gets an allowlist, quarantine or known-failure row, not even for a release date. Fix its root cause, or hold the work on its named, escalated blocker. The hosted unit reporter still labels any row it finds, and the row keeps its failing result.
- Every test file belongs to a named runner. Keep runner ownership and the coverage inventory current. The [ownership guard](tests/hosted-ci.test.mjs) detects gaps and stale entries.
- The critical review gate flags deleted or renamed test files, removed tests or assertions, new or changed skip, only, or todo markers, Python runtime skips and changes to their guards, and Playwright skip, fixme and fail calls or new method references. It also flags added or increased retries and lowered explicit test timeouts. A test file with a missing or incomplete GitHub patch also requires review. The gate uses the full Python file at the PR head to recover guards from `if` statements, early returns through `if` and `elif` branches, conditional expressions, and short-circuit logic. You can name replacement coverage in the PR description to help the reviewer.
- Use a controlled clock for elapsed-time tests and wait for observable service readiness or browser events. Test lint rejects fixed-delay promises and browser sleeps. Fail-fast deadlines can bound a wait.
- The [source endpoint guard](tests/source-endpoint-literals.test.mjs) runs in the required unit checks. Keep endpoints in configuration. When a source literal is required, record its exact value, path, and reason in the [allowlist](tests/source-endpoint-allowlist.json). The guard scans tracked source, with exemptions for configuration, generated files, tests, comments, reserved addresses and names, hostless URLs, and namespace identifiers.
- [The integration scenario registry](scripts/postgres-scenario-registry.mjs) assigns each PostgreSQL scenario to one of four shards. Each shard uses a disposable database. CI requires one report per shard and fails on unknown, missing, or duplicate scenarios.
- Use local services and mocks in tests. Use disposable data and test credentials.

## Privacy checks

Outside contributors run `python scripts/public-privacy.py` and rely on the [public privacy workflow](.github/workflows/privacy.yml) for hosted checks. Private worktree setup must install Git's `pre-push` hook for each agent lane. Git invokes it on App-authenticated pushes. Each lane runs it independently in its own worktree, with a target under 9 seconds.

The hook screens the outgoing commits, diff and branch names with the private deny check. An incomplete or blocked check stops the push with a clear, redacted reason. Require a finished deny scan with zero blocking findings and report counts only. Screen PR titles, bodies and public issue text before sending them to GitHub.

Run Git with `TZ=UTC` so every new commit carries `+0000` author and committer dates. The private pre-push check refuses commits with any other offset in either date.

The [public privacy workflow](.github/workflows/privacy.yml) scans newly introduced commit text, paths, added lines, and PR and issue titles and bodies with generic patterns. The scan runs on branch pushes, PRs, and the merge queue. `ci-gate` fails if the scan fails on a PR or in the queue. Main receives only commits whose exact tree the queue scanned, so main pushes are not rescanned. PR title or body edits trigger the privacy workflow by itself. Issue findings appear in Actions after publication. Findings show a location, line, and rule, and redact paths that match a rule.

The leak sweep scans current text and edit revisions. When cleaning a leak from an issue, PR or comment, also delete every revision that contains it. The fix is done when the deny check passes on every revision available through GraphQL `userContentEdits`.

The PR run requires an allowed opener. The repository Actions variable `PR_OPENER_ALLOWLIST` accepts comma- or whitespace-separated logins and defaults to the publishing App and `dependabot[bot]`. The merge-queue run skips the opener check because the PR run covers it.

The byte-line scan exempts PNGs directly in the Linux visual baseline directory when the committed blob has valid chunk framing and checksums and contains only the allowed non-text chunk types. The scan still checks baseline paths. An invalid baseline produces a `binary-png` finding and remains subject to the byte-line scan. See the [public scanner](scripts/public-privacy.py).

## Environments

`staging: none`. DEV is the only environment in service and receives the [release-candidate checks](docs/release.md).

| Environment | Use and data |
| --- | --- |
| `dev` | Every green `main` build, unattended, no backup. Shared test environment. Use only synthetic data and keep it scoped to test tenants. |
| `stg` | Configured for synthetic data only. Not in service. |
| `prod` | Reserved for live workloads with authorized tenant data. Not in service yet. |

The pipeline has no staging deployment step. The [release workflow](.github/workflows/release.yml) uses the `stg` GitHub environment to publish verified RC digests. The [deploy workflow](.github/workflows/deploy.yml) records deployment evidence.

### Runtime

Run application environments as containers on the host. Deploy the same CI-built artifacts by digest from one Compose definition with the same services, versions and health checks. Supply environment-specific configuration and mount secrets at run time. Keep application containers stateless, with data in databases or named SSD volumes. Give each container a health check and CPU and memory limits, and cap the environment as a whole through a systemd slice and Compose `cgroup_parent`. Set both limits in private environment configuration from measured peaks with headroom. The sum of environment caps fits within the host's capacity. Use the last good digests and a database snapshot for rollback. Use private access by default and publish ports or endpoints only with owner approval.

The DEV runtime move ([#166](https://github.com/WasalX/wasalx-platform/issues/166), container installer in [#951](https://github.com/WasalX/wasalx-platform/pull/951)) covers the remaining differences. The [legacy VM path](#dev-safety-rules) still uses QEMU frozen disks and disk generations for recovery. The current [Compose files](compose.yaml) and [production Helm configuration](infra/helm/wasalx/values.yaml) define different service models. The Compose configuration still passes some credentials through container environment variables, publishes host ports by default, and lacks a complete set of container and environment limits.

## Releases

- Keep the production OpenTelemetry collector and Alertmanager source versions in sync with their image tags in [full Compose](compose.full.yaml). When either tag changes, resolve it to its upstream Git commit and update the Dockerfile, the recorded commit in the [image publication contract tests](tests/test_images_by_digest.py), and the versioned build inputs, including the Alertmanager UI release asset and checksum. For the collector, verify that the root and `cmd/builder` tags resolve to the same commit. Offline CI compares the pins with the recorded resolutions and cannot detect an upstream tag moving after it was recorded.
- The production collector image build validates the [full Compose collector configuration](infra/docker/full/otel/collector.yaml) with the compiled binary and networking disabled. Config-only changes select the image build, which fails if the config names a component the binary lacks.
- [Foundation Keycloak](Dockerfile.foundation-keycloak) uses a digest-pinned upstream distribution. The [CI image lane](.github/workflows/ci.yml) checks the packaged server and admin CLI libraries, exercises authenticated administration and realm bootstrap, and rehearses an upgrade and pre-upgrade backup restore against the published release candidate with disposable PostgreSQL.
- The Zammad Redis production image tracks a Chainguard digest. The image build runs `redis-server --version` and requires the same major and minor as the `zammad-redis` image tag in [full Compose](compose.full.yaml). Plan a compatible Compose pin and data upgrade before accepting a digest from a different Redis series.
- The [image publication workflow](.github/workflows/branch-image.yml) builds and publishes images for each qualified `main` commit with `max-parallel: 21` and records manifest completeness in the CI run summary. The [main image aliases workflow](.github/workflows/main-image-aliases.yml) uses that CI run's manifest after a successful push run. See the [image publication runbook](docs/runbooks/images-by-digest.md) for retry and alias outcomes.
- Full Compose and DEV pull MinIO and its client by digest from the public WasalX GHCR mirrors. The nightly rehearsal stages those same digests.
- Stage an object-storage update by setting the service's `staged` reference in the [full Compose inventory](compose.full.yaml) to its configured fallback image at the new digest. After the PR merges, the [image mirror workflow](.github/workflows/mirror-images.yml) copies and verifies that digest. In a second PR, set the service's `image` to its WasalX mirror at the staged digest and clear `staged`. PR and merge-queue CI require a changed digest to be staged on the base and verify the active mirror anonymously.
- Rename a mirror or retire an inventory row in the same PR as the corresponding CI script change, with a critical-path review.
- A protected `main` push that touches a [mirror workflow trigger path](.github/workflows/mirror-images.yml) republishes deleted or broken mirrors. If a missing active mirror blocks CI, rerun a retained `main` mirror job for that digest.
- Cut releases from qualified commits on `main`. Freeze scope at the cut. Only safety, privacy or data-loss fixes enter that release after the cut. Other changes go into the next release.
- Publish one GitHub Release per release milestone. Cut immutable, annotated `vMAJOR.MINOR.PATCH-rc.N` and `vMAJOR.MINOR.PATCH` tags using the identity authorized by the release tag ruleset. Promote the same image digests across environments. PR builds never publish release images.
- The App cannot create tags (ruleset release-tags-create). An org admin creates each release tag through an approved settings step, with the tagger set to tree-publisher[bot] and its no-reply address, never a personal identity. Deny-check the tag message first, verify the target commit, and read back the tagger and the peeled target before creating the ref.
- Follow the [release criteria and nightly installer evidence rules](docs/release.md) for digest promotion, installer rehearsals, and stable release.

## Deploys

The non-production deploy gate has two checks. DEV holds only synthetic data.

1. Verify build provenance with `gh attestation verify` for each image digest to be deployed.
2. Check migrations above the target environment's current revision against the [reviewed migration ledger](scripts/release/migration-reviewed.json). Admission refuses a pending file that is unlisted, has a different SHA-256, or is marked destructive.

Each control API migration PR adds its ledger entry with the file's SHA-256. The critical-path reviewer attests the destructive flag. Destructive means the migration drops, truncates or deletes rows, or irreversibly rewrites existing values. CI checks that each file has exactly one matching entry and that every entry names an existing file.

A passing deploy needs no backup, restore proof, full review list, or production-style packet. If a deploy is held, post the cause and expected fix time within the hour.

- The custody process gives dev a short-lived Actions read credential and passes unacknowledged receipt files to the App relay in observation order. The relay opens a private Bug for failed attempts and dispatches the [recording workflow](.github/workflows/deploy.yml) to create the GitHub `dev` deployment with the exact commit, verified digests, and terminal status.
- The owner is the `prod` environment's required reviewer and approves each production deployment there. Only that approval gives GO to release a deployment to production.
- The [dev deployment agent](scripts/dev-install/README.md#unattended-dev-deploys) checks for the newest green main publication and deploys it through the local installer. It records the exact commit, image digests, and terminal outcome for each attempt.
- Before changing production state, verify the backup is restorable and retain the previous installed state. Run health checks after replacement and record health and recovery evidence for production.

### Rollback

- A Redis minor upgrade can raise the on-disk RDB format. An older Redis image cannot read data written in the newer format. In production, restore a pre-upgrade Redis backup before starting the older image.
- **dev** — The agent asks the local installer to restore the last good build on failure and requires a healthy readback before it continues. Use the [installer runbook](scripts/dev-install/README.md) to resolve an unverified recovery.
- **Production** — Redeploy the digests in `images-manifest.json` from the last good stable release through the production deploy gate. The `prod` dispatch waits for the `prod` reviewer's approval. Run the health checks and retain the result with the deployment record. Record the rollback with the [`deploy.yml`](.github/workflows/deploy.yml) `workflow_dispatch`. See the [release procedure](docs/release.md). Staging is not in service.

  ```bash
  gh workflow run deploy.yml --ref "$tag" -f environment=prod -f ref="$tag"
  ```

  Set `tag` to the last good stable tag. Agents use the reviewed GitHub App helper for the dispatch.

## DEV safety rules

- Prove the guard after every boot before proceeding. Verify that held services remain stopped. Use the [guest runner's capture-specific guard](scripts/dev-install/templates/guest-run.py) for replacement preimages and retain the shared budget for other probes.
- Hold the frozen-disk lock, verify the immutable flag and exact disk identity, and check the backing chain and disk integrity. Compute a full hash for each new base version, before committing a change to the base, and daily while frozen.
- Stop on any failed proof. Preserve the evidence and use the authorized recovery path before admitting another attempt.

## Hotfixes

Use a release branch only for an urgent fix to an already released version. Open an issue and follow the [merge rules](#branching-and-merging) for the PR to `main`. Cut a new RC tag on the qualified `main` commit and validate it. Ship the stable fix through the [production deploy gate](#deploys) and delete the release branch after it ships.

## Security

- Maintain Dependabot alerts, CodeQL, secret scanning with push protection, and private vulnerability reporting. Report vulnerabilities through the [security policy](SECURITY.md) and handle sensitive alerts privately.
- Group Dependabot updates using [.github/dependabot.yml](.github/dependabot.yml). The workspace configurator image uses the same root pnpm lockfile as the npm update group. Hold stateful major upgrades for PostgreSQL, Elasticsearch, and Jaeger for a planned compatibility and data migration review. Apply the additional version holds in the configuration.
- [Foundation PostgreSQL](Dockerfile.foundation-postgres) pins its PostgreSQL 18 and collation packages separately from the Wolfi base digest so Dependabot can update the base. Its [CI image lane](.github/workflows/ci.yml) checks the PostgreSQL major, compares image contents, opens a volume initialized by the previous image, and verifies collation versions, index integrity, dump/restore and fresh initialization. The index checks cover Latin, Arabic and mixed-script labels under libc and ICU collations. The fixture also checks that amcheck rejects a deliberately misordered index in the disposable restored database. The [main image publisher](.github/workflows/branch-image.yml) runs the same compatibility fixture on its rebuilt image before publishing it.
- Keep deploy secrets in the environment that uses them. Assign a rotation owner, rotate exposed credentials immediately, and rotate GitHub App private keys annually.
- Follow the high and critical alert release criteria in [docs/release.md](docs/release.md).

## Speed and quality gates

Measure the latest 150 first-attempt PR runs from GitHub Actions timestamps. Split job time into waiting, setup before the first lint or test step, and execution. Track time to mergeable across all required checks, including code scanning. Record trends and misses on the private project board.

For job timeout samples, use successful first attempts from main pushes, merge groups, pull requests, and manual CI runs where the job applies. Calculate the nearest-rank p95 from job start and completion timestamps. Use the higher of the pooled p95 and the p95 of any event with at least five observations. For a matrix job, calculate the p95 for each leg and use the highest to set one timeout for all legs.

| Measure | Target and response |
| --- | --- |
| PR push to `ci-gate` completion | p50 under 1 minute, p95 under 2 minutes. Report misses and whether affected-image or integration work was selected. See the [CI timing sample](.github/ci-timings.json). |
| Merge-group creation to `ci-gate` completion | Median at most 8 minutes. Track the tail and confirm the run covers the full image catalog. |
| Job pickup from creation to start | At most 60 seconds. Report longer waits and distinguish runner pickup from workflow dependency time. See the [CI timing sample](.github/ci-timings.json). |
| Job setup before the first lint or test step | Under 15 seconds. Report misses against the [CI timing sample](.github/ci-timings.json). |
| First-attempt green | Track the fraction of eligible exact heads and merge groups green on attempt one. Investigate each failure and retain it in the count. |
| CI cost | Zero. Changes that would incur charges require owner approval. |
| Portal page budgets | The page budgets in [DESIGN.md](DESIGN.md#speed): `/app` first-load JavaScript, LCP, INP and CLS. Misses become board items. |

Keep each PR to one reviewable change. In the daily Delivery check, report p50 and p95 changed lines across the last 100 merged PRs per repository, excluding files marked `linguist-generated`. Keep p95 at or below 1,000 changed lines. If a PR exceeds 1,000 changed lines, explain in its description why it cannot be split. CI warns when a PR exceeds 1,000 changed lines.

The `portal-integration` job enforces the `/app` JavaScript budget. Keep the other performance targets independent of the merge result and address misses through the board.

## Deviations

WasalX Delivery records deviations. A deviation that relaxes a rule protecting secrets, personal data, or private identifiers is decided by the WasalX Master after one independent review.

| Rule | Reason | Review date |
| --- | --- | --- |
| Protected merge: GitHub merge queue | The existing queue is the approved transition while WasalX lands and verifies all three tiers, including PR privacy coverage. Delivery removes it through a reviewed settings change with readback in [step 6 of #1134](https://github.com/WasalX/wasalx-platform/issues/1134). | #1134 step 6 |
| CI/CD: CI privacy check on every push and in the queue | Hosted CI uses generic public patterns. The full deny list and commit identity checks stay in the private pre-push check. | 2026-12-14 |
| CI/CD and Project definition files: Measure job durations and cap timeouts from p95 | The [timing sample](.github/ci-timings.json) covers every CI job, including the main image publication matrix. Increases add 25 percent to the greater of the measured p95 and the slowest verified success, with the old limit included for a verified cut-off. The p95-based limits cut off normal runs during the period of slow runner pickup. [Runner pickup #952](https://github.com/WasalX/wasalx-platform/issues/952) and [Job limits #1019](https://github.com/WasalX/wasalx-platform/issues/1019). Portal integration uses the archived unsplit measurements until a refreshed timing sample includes separate observed durations for both legs. The review gate bounds each GitHub API read, including one retry with backoff, inside the verifier's existing deadline. The Lint cap covers lockfile cache misses and slow shared dependency setup. The DEV dry-run cap covers registry retries and measured sandbox work. Job caps reserve both artifact download attempts where needed. Zammad build jobs retain a separate cold-build allowance based on the 7.2.3 upgrade. Zammad publication has its own cap based on the measured main-push jobs. | 2026-12-11 |
| CI/CD: Local pre-commit and pre-push hooks | The private Git hook runs the deny check. Hosted CI runs the [source checks](#source-checks) until the hook runs the applicable fast checks using the same rules and file selection. | 2026-12-14 |
| CI/CD: Runner pickup under 5 s | The pickup interval includes matrix scheduling delays. The working target is 60 seconds. | 2026-12-10 |
| CI/CD: Job setup under 15 s | Setup for PostgreSQL and platform operator jobs exceeds the target. | 2026-12-10 |
| CI/CD: PR feedback for `ci.yml` (p50 < 1 min and p95 < 2 min) | Affected image builds, integration, Zammad compatibility and application browser jobs can extend the critical path. | 2026-12-10 |
| CI/CD: Time to mergeable (p50 < 1 min and p95 < 2 min) | `ci-gate` is the only required check and waits for the same affected jobs as PR feedback. The 150 first attempts sampled on 2026-12-01 took p50 11.9 min and p95 25.4 min. [Tracking issue #511](https://github.com/WasalX/wasalx-platform/issues/511) | 2026-12-10 |
| CI/CD: Merge-group creation to ci-gate median at most 8 minutes | The seven-day median was 1,074 s. Merge groups run the full suite (see the full-suite row below) and build the full image catalog. [Tracking issue #511](https://github.com/WasalX/wasalx-platform/issues/511) | 2026-12-10 |
| CI/CD: Merge-queue check response deadline | Slow runner pickup pushed three clean groups to 69, 80, and 126 minutes. Healthy groups take 9 to 26 minutes. Restore the 60-minute deadline at the first of these events. Over 24 hours, runner pickup p95 falls below 10 minutes and successful-group p95 falls below 45 minutes. Any group runs past 180 minutes. Issue #952 closes. Delivery reviews the deadline, by the date in this table. The root fixes remain open for runner pickup and the PR CI cap. [Decision and rollback record #952](https://github.com/WasalX/wasalx-platform/issues/952#issuecomment-7392087975) and [PR CI cap #1085](https://github.com/WasalX/wasalx-platform/pull/1085) | 2026-12-10 |
| Environments: Attest artifacts with `actions/attest-build-provenance` and verify with `gh attestation verify` | Main publication signs images and SLSA v0.2 bundles with Cosign. Release-candidate promotion verifies those bundles with GitHub CLI. Stable promotion uses Cosign. | 2026-12-14 |
| CI/CD: Run the full suite on main and merge groups | Main pushes publish images and seed caches. The queue qualifies the source tree before it reaches main. | 2026-12-14 |
| CI/CD: `ci-gate` runs `if: always()` with no skip condition | `ci-gate` skips `push` runs on main. Those runs only publish images and seed caches (see the row above). Pull requests and the merge queue always run the gate. A failed publish job still fails the main run. | 2026-12-14 |
| Security and privacy: Automatic production backups and quarterly restore tests | There is no production data yet. The [control-plane backup and restore runbook](docs/runbooks/control-plane-backup-restore.md) covers enabling backups, installing the quarterly timer, and recording the first successful host rehearsal. | 2026-12-14 |
| Design principles: FreeMarker formatter and linter | The Keycloak theme is exercised in the hosted identity job. The available FreeMarker editor formatters lack a verified CI formatter and lint pair for the theme's directives and expressions. | 2026-12-14 |
| Design principles: Dockerfile formatter | Hadolint checks Dockerfiles. A formatter still needs compatibility proof for the BuildKit flags and multiline commands used by the image builds. | 2026-12-14 |
| Design principles: Non-workflow YAML linter | Prettier checks YAML formatting. actionlint covers GitHub Actions workflows, leaving Compose and other YAML configuration without lint coverage. | 2026-12-14 |
| Design principles: HCL linter | OpenTofu checks canonical formatting and validates configuration. A dedicated lint pass adds a separate plugin runtime to the capped infrastructure job and needs a timing and rule baseline. | 2026-12-14 |
| Principles and practice: Source-style coverage | Edits to existing files in other languages enter the gate as their formatting and lint baselines land. Control API migrations remain outside SQLFluff until hosted coverage proves the PostgreSQL dialect parses them. [Tracking issue #233](https://github.com/WasalX/wasalx-platform/issues/233) | 2026-12-14 |
| CI/CD: Nightly full test suite on `main` at no cost | Only the installer rehearsal runs nightly. Main pushes do not rerun the test suite (see the full-suite row above). | 2026-12-14 |
| Security and privacy: Rollback rehearsal on dev for every release candidate | The DEV installer recovers on failure, and the RC-tagged installer rehearsal runs on a disposable runner. DEV still needs a deploy, rollback and health rehearsal with a deployment record for each RC. [Tracking issue #235](https://github.com/WasalX/wasalx-platform/issues/235) | 2026-12-14 |
