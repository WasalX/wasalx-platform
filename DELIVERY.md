# WasalX delivery

Follows engineering standard v1.29.18.

WasalX Delivery owns this document, releases, deploys, rollback, and alerts. See [Test policy](#test-policy) for QA and CI ownership.

Use the [observability runbook](docs/runbooks/alert-response.md) to triage runtime alerts.

## Branching and merging

- Open PRs from short-lived branches against trunk `main`. Merge, split, or close each PR within two days of its first push. Delete merged branches and branches with no PR after seven days without a push.
- Workers push their own branches and open ready PRs under the project's agent identity, with auto-merge on (see the critical PR rule below). The queue squashes and requires every PR in a group to pass.
- Critical changes get one independent full-diff review. The deciding reviewer posts a comment line `VERDICT: GO <sha>` or `VERDICT: NO_GO <sha>` through the project's GitHub App, with the full 40-character head SHA reviewed.
- On pull requests and in the merge queue, `ci-gate` reads the base commit's [critical-path configuration](.github/critical-paths.json) and verifier. For listed changes, the newest verdict from a configured identity must be a GO and every listed path in the PR diff must match at the PR head and the reviewed commit. The same reviewer re-checks a push that changes a listed file after a GO and any fix after a NO_GO, then posts a new verdict. After posting the verdict, the reviewer reruns the failed `ci-gate` job on the same head so it reads the new comment. Tests verify fixes for review findings.
- If `main` moves after a PR run starts, push a new commit or update the PR branch so `ci-gate` runs with the current base SHA.
- Every change to `package.json` needs a verdict, including dependency bumps. A lockfile-only update needs a review only if it falls in a critical class.
- The App that opens and pushes PRs also posts verdicts, and the engineering standard's Reviews section sets out the upgrade to a dedicated reviewer App with `statuses: write` that posts [`review-verdict` commit statuses](https://docs.github.com/en/rest/commits/statuses#create-a-commit-status) on reviewed SHAs.
- Use the manual exact-head GO check before enabling auto-merge on a PR that changes workflow files, including the initial gate installation. GitHub runs the proposed workflow YAML. Before a later push to one of these PRs, disable auto-merge and remove it from the queue if queued. For other PRs, required CI enforces verdicts on listed paths.
- Update `main` only through the protected queue, which qualifies the exact combined tree. Never force-push or rewrite history.
- Run agent pushes, PR operations, merges, reruns, and issue and board writes only through the project's reviewed GitHub App helper. Never print its installation token. For settings steps the App cannot perform, see "The owner: super-critical items only" in the private delivery-orchestration skill.

## Checks

- The [ClamAV runtime workflow](.github/workflows/clamav-runtime.yml) runs on PRs when scanner inputs change. It uses the full-profile image and resource settings with a disposable mirror of signed databases. Two empty-volume starts and two daemon refreshes must validate their downloads and serve a clean scan. The job logs the loaded revisions, time to scan readiness, cgroup memory peaks, and OOM counters.

- The [Storybook job](.github/workflows/ci.yml) is required by `ci-gate` on manual CI runs and on PRs and merge groups that touch UI or Storybook inputs or have an unverifiable diff. It builds the static story index, audits every story with axe's WCAG 2.2 AA rules in Chromium, and fails on accessibility violations or render errors. It checks light and dark themes in English and Arabic (RTL). Product stories use both translations, and English design reference copy keeps its language in RTL layouts. The same job checks the built story index and runs the synthetic inbox, groups, administration, service access, and privacy journeys. The same run compares seven English design system screenshots and four Arabic RTL stories in both light and dark (Foundation Light Tokens, Theme Parity, Platform operations, and Privacy targets) against [committed Linux baselines](tests/visual/__screenshots__/linux/) and fails if a comparison exceeds its tolerance or a baseline is missing. Generate intentional baseline updates on the hosted Linux runner with the same Playwright configuration and commit the resulting PNGs. A failed job retains the Storybook report, available screenshots and pixel differences, and sanitized Playwright action traces from failed synthetic child browsers for seven days. Child traces retain action timing and test source locations. They omit network records, browser state, action arguments, screenshots, and source contents.

- PRs run lint, typecheck, test collection, both affected unit shards, and dependency review. [The unit selector](scripts/affected-unit-tests.mjs) follows relative imports from each test and includes tests with uncertain dependencies. A missing diff, an unmapped changed module, or changes to configuration, dependency inputs, workflows, shared fixtures, or the tracked file layout select the full inventory. On a PR, PostgreSQL and portal integration use the [shared selector](.github/workflows/ci.yml) for control API, database fixtures, tenant sessions, OIDC and browser readiness inputs. They also run when CI cannot verify the diff. Otherwise, both first run in the merge queue. CI selects infrastructure and image jobs by their inputs. Affected PR image builds use `max-parallel: 8` and must pass `ci-gate`. A PR path that matches no image input selects no image. A shared build input, an unresolved diff, or an unsupported Dockerfile context selects the full catalog.
- The [Zammad compatibility job](.github/workflows/zammad-compatibility.yml) exercises closed-window template sends from the installed Zammad composer in English and Arabic. It checks approved inventory filtering, payment responsibility, replay, and the displayed delivery state from a simulated-provider receipt. The job retains synthetic fixture failure summaries, screenshots and cleanup diagnostics for seven days.
- Passing Zammad compatibility runs retain the synthetic `zammad-agent-panel-captures` artifact for seven days. It covers the direct Meta ticket's three customer-service window states and template action, and the group ticket panel with its linked-message control. Filenames identify the viewport, theme and locale. The group ticket context has no direct customer-service window or template action. The add-on panel displays conversation ownership status, while reassignment happens in Zammad's native ticket form.

- The required application browser job tests the English and Arabic fixture journeys in a matrix of tenant role groups and locales. It runs on affected PRs, in the merge queue, and on manual CI runs. Each locale uses three Playwright shards for the administrator and supervisor suites. The hosted inventory check compares their combined case list with the unsplit suites. The shards and portal integration use the same portal build and Chromium from that workflow run. Failed or cancelled application shards collect available Playwright reports and test results for seven days. A failed Team pass-through in the linked-account observation journey also writes socket reuse, fixture request and response, and server lifecycle events to the job log. The diagnostic uses timestamps and numeric IDs and omits request headers and response bodies. The [workflow](.github/workflows/ci.yml) lists the inputs that select this job on a PR.
- The desktop and mobile-tablet owner fixture shards verify the PNGs assigned to them in the [capture manifest](tests/e2e/journey-captures.mjs). The desktop shards also capture the open phone menu and the collapsed sidebar rail. The resulting `application-journey-captures-<locale>-<part>` archives are retained for seven days. The workspace captures use the workspace theme control, and the editors are captured from the top of the page with a fresh browser context for each theme. The public invitation dark captures preview the route’s dark tokens in the test.
- The administrator and supervisor shards use the same manifest to verify the Support access, Support teams, and Team & access PNGs assigned to each shard by the tenant administrator's Playwright report. A passing shard with captures retains the named PNGs for seven days in `application-journey-captures-<locale>-tenant-admin-<shard>`.
- The signed-in platform operator shards use a disposable signed OIDC provider, PostgreSQL, Redis, the control API, and the shared portal build. They verify an authenticated tenant read before running the registered operator specs in English and Arabic on desktop and mobile. The cases mock cost, transition, and Meta deletion review endpoints. CI requires every selected case to execute successfully and reports status and timing without retaining session material. The platform operator shards verify the named `platform-console` and `platform-stale-write` PNGs and retain them for seven days in `application-journey-captures-<locale>-platform`, with session material excluded from the archive.
- The Keycloak identity job uses the pinned project image, a disposable loopback realm and synthetic identities. It requires the English and Arabic journeys through the native recovery page and MFA, plus sign-in with JavaScript disabled. CI records case results and cleanup without retaining credentials, browser data, or raw reports.
- Both unit shards run the full inventory in the merge queue and on manual CI runs.
- The DEV Compose preflight runs before the first unit shard's worker pool. CI invokes the runner's Compose binary directly, removing Docker CLI plugin discovery from the render. The local test command uses `docker compose`. If either render fails or reaches its 10-second deadline, the test logs the launch time, elapsed time, output byte counts, and debug output. The Linux direct-binary path also records Go initialization and scheduler output and the runner's CPU and I/O stall time around the render.
- Unit setup stages the fixtures from the [pinned Zammad add-on](zammad-addon.json) and builds its package with `pnpm run zammad:package`. The staging command checks the required source files in the pinned checkout. The hosted and local unit runners check the staged fixtures and built package before running tests and fail with the missing paths if setup is incomplete.
- The `merge_group` run covers the full CI suite, including PostgreSQL and portal/browser integration, and accounts for every image in the catalog with `max-parallel: 21`. Storybook, infrastructure validation, Zammad compatibility, and the separate installer portal build use the combined diff against the queue event's base commit. They run when their inputs change or the diff cannot be verified. `ci-gate` requires the `installer-portal` job when selected on a PR or merge group. `ci-gate` is the only required status check. Code scanning for high and critical findings is a separate ruleset requirement.
- On PRs, merge groups, and manual runs, `ci-gate` runs even when a dependency fails. A failed or cancelled required job fails the gate. Only jobs explicitly excluded by the workflow's event or path selection may be skipped.
- On a push to main, CI verifies the successful merge-queue `ci-gate` for the exact commit and tree before building, inspecting, and signing the published images. The queue gate requires lint to pass. See the [release criteria](docs/release.md).
- [Zammad compatibility](.github/workflows/zammad-compatibility.yml) builds the image pinned in [the full Compose profile](compose.full.yaml) and runs the browser and Rails upgrade and rollback tests. The browser and native Rails shards build their workspace prerequisites and provision separate disposable Compose projects. The browser shard runs the operator journeys and panel captures. The Rails shard rehearses the database upgrade and pre-upgrade restore with the previous published image and runs the ownership-changing native workspace, race and mailbox checks. Both verify the candidate image identity. A parallel source-checks job builds the workspace for the outbound-media contracts and also runs the pinned add-on sidebar harness. All three jobs must pass when compatibility is selected. The [image build](infra/docker/Dockerfile.zammad) verifies the corrected resolver in the upstream base and final bundle, checks that plain Ruby and Bundler load OpenSSL against the shipped libraries, stages a commit-pinned upstream checkout for typechecking and verifies each restored file against the [fixture manifest](infra/docker/full/zammad/typecheck-upstream.json). It gates manual CI runs, and runs on the nightly installer schedule. PRs and merge groups run it when its inputs change or CI cannot verify the diff. A change to the calling CI workflow also selects Zammad compatibility in the merge queue. Merge groups compare the entire candidate against the base SHA from the queue event.
- The advisory [TypeScript comparison job](.github/workflows/ci.yml) runs on PRs when its inputs change or CI cannot verify the diff. It compares TypeScript 5 and 7 diagnostics, compiler time, and service output on the PR candidate and its main baseline. If the candidate's service output differs between compilers, it runs the unit suite on TypeScript 7 output.
- The QEMU frozen-disk discard runs nightly at 02:17 UTC and on manual dispatch. The full install and recreation rehearsal also runs when an RC tag is pushed. The [nightly installer workflow](.github/workflows/nightly-install.yml) reports independently of `ci-gate`. See the [publication and evidence rules](docs/release.md#nightly-installer-evidence). On PRs that change its inputs, [`dev-install-dryrun`](.github/workflows/ci.yml) exercises the DEV installer in a disposable container and is required by `ci-gate`.
- The main-push cache jobs seed pnpm dependencies, service build outputs, ESLint results, source hook environments, Playwright Chromium, and Zammad BuildKit layers without gating publication. The Zammad browser and Rails jobs restore image and gem layers from the main seed and build an image bound to their own commit and tree. On a source hook cache miss, it installs the environments before saving them. Pull requests and merge groups use the same source hook key and only restore. That key includes the runner platform, Node, Python, Ruby, the pre-commit version, and the hook configuration. Storybook, the portal browser build, and Keycloak identity restore Chromium using the runner OS and architecture and the installed Playwright version. They download Chromium on a cache miss. Pull requests and merge groups only restore the Chromium key seeded by the main-push job. The [pnpm cache action](.github/actions/ci-pnpm/action.yml) restores dependency and service build caches. A workspace dependency cache miss clears partial module directories before the frozen install. PostgreSQL integration and portal integration always force clean service builds.
- Run CI on free GitHub-hosted runners. Cancel older CI runs only for the same PR. Privacy scans never cancel, because each run screens only its own event's text and commits. Keep workflow permissions read-only at the top level, grant writes per job, and pin actions by full commit SHA. Prohibit `pull_request_target`. Fork PRs receive no secrets.
- Set job time limits from the measured p95 plus 25 percent, rounded up to a whole minute. Review limits monthly. A higher limit needs new measurements in a separate PR. See the [CI timing sample](.github/ci-timings.json) and [current coverage](#deviations).
- Artifact downloads in every workflow use the measured step p95 plus 25 percent, rounded up to at least one minute. A failed download gets one retry with the same limit. A second failure fails the job. The job cap also covers both attempts plus the measured p95 of the rest of the job. The [CI timing sample](.github/ci-timings.json) records the measurements.
- The [workflow lint job](.github/workflows/ci.yml) verifies the pinned actionlint and ShellCheck archives and the Pyflakes wheel by SHA-256, then checks all three tool versions. It uses the pinned actionlint fork for GitHub's `concurrency.queue` syntax while [upstream support](https://github.com/rhysd/actionlint/issues/657) is pending. On each qualification run, a negative fixture verifies that actionlint reports both a ShellCheck finding in an embedded shell `run` step and a Pyflakes finding in an embedded Python `run` step. The job then requires zero findings across all workflows. ShellCheck covers supported shell `run` steps and Pyflakes covers `run` steps with the Python shell. Scripts invoked by a step and Python inside shell heredocs are outside this coverage. `ci-gate` requires the job to pass.

### Source checks

Pull requests and merge groups may add service migrations. CI rejects edits, renames, and deletions of migrations already in the base. The hosted unit suite checks the root agent instructions for broken relative links and anchors, missing package scripts, the code-wins rule, and the size limit.

The lint job keeps the full ESLint check and runs the [source hooks](.pre-commit-config.yaml) on eligible additions and rename destinations. Its filter covers shell suffixes such as `.sh`, `.bash`, `.dash` and `.ksh`, and executable scripts with a recognized shebang. Prettier checks JavaScript, TypeScript, CSS, and YAML. Stylelint lints CSS, Ruff formats and lints Python, RuboCop checks Ruby layout and lint rules, ShellCheck and shfmt check shell scripts, and SQLFluff checks PostgreSQL syntax, style, and layout. Google Java Format and [Checkstyle](.github/checkstyle.xml) check Java. Hadolint lints Dockerfiles. The workflow lint job runs actionlint on GitHub Actions YAML.

The infrastructure job runs `tofu fmt -check -recursive`, `tofu validate`, and the infrastructure tests. OpenTofu validation checks syntax, types, and internal consistency. It leaves lint rules such as unused declarations uncovered.

Run `pre-commit run --files <paths>` for the same source hooks locally. The Java hooks require JDK 21 or newer, and Hadolint uses Docker. Use `pnpm run format <paths>` for YAML, `ruff format <paths>` for Python, `shfmt -w -i 2 <paths>` for shell, or `pre-commit run ruby-format --hook-stage manual --files <paths>` for Ruby. Use `pre-commit run sql-format --hook-stage manual --files <paths>` on new SQL outside control API migrations. Applied migrations are immutable.

## Test policy

- The [application Playwright config](playwright.application.config.ts) selects the journeys that run at 820 px. Mark tablet coverage on each journey with `@tablet`.

- Fix each defect at its root cause, and show the cause with evidence (a reproduction, log, trace, or measurement) in its issue or PR. Don't work around it: no one-off special cases, suppressed errors, skipped checks, allowlist entries for real defects, raised retries or timeouts, or manual steps in place of a fix. If the root fix is blocked, name the blocker and wait on it. Rolling back to the last good release during an incident is not a workaround.
- Code that takes untrusted or varied input, such as parsers, limits, boundaries, and time zones, gets property and edge-case tests. Each bug that reached `main` adds its failing case as a regression test.
- Fix a failing test or the defect it found. Keep required checks and lint rules in place. CI must pass on its first attempt without skipping tests or widening timeouts. File a flaky test as a High-priority bug and fix it or revert the change that introduced it.
- WasalX QA owns tests at every layer, the end-to-end journey catalogue, samples and fixtures, coverage, failing and flaky tests, and nightly suite results. File a red nightly run as a bug the same day with the run linked. QA runs the pre-release sweep. WasalX Delivery owns the [merge gate](#branching-and-merging), pipeline faults, and [CI speed](#checks).
- Revert the offending change if `main` or the merge queue stays red for 30 minutes. Replacements must preserve the original regression coverage. A test file that only detects changes may be removed after two weeks of evidence. Keep authorization, privacy, migration, and concurrency tests.
- Record known Node unit-test failures in [test-quarantine.json](scripts/test-quarantine.json) with the runner file path, exact test name, owner, and UTC expiry date (`expiresOn`, `YYYY-MM-DD`). The hosted unit reporter labels matching failures and keeps their failing result. A row expires at midnight UTC on its expiry date and fails the unit check.
- Every test file belongs to a named runner. Keep runner ownership and the coverage inventory current. The [ownership guard](tests/hosted-ci.test.mjs) detects gaps and stale entries.
- The critical review gate flags deleted or renamed test files, removed tests or assertions, new or changed skip, only, or todo markers, Python `self.skipTest` calls, Playwright `fixme` and `fail` calls, added or increased retries, and lowered explicit test timeouts. A test file with a missing or incomplete GitHub patch also requires review. You can name replacement coverage in the PR description to help the reviewer.
- Use a controlled clock for elapsed-time tests and wait for observable service readiness or browser events. Test lint rejects fixed-delay promises and browser sleeps. Fail-fast deadlines can bound a wait.
- The [source endpoint guard](tests/source-endpoint-literals.test.mjs) runs in the required unit checks. Keep endpoints in configuration. When a source literal is required, record its exact value, path, and reason in the [allowlist](tests/source-endpoint-allowlist.json). The guard scans tracked source, with exemptions for configuration, generated files, tests, comments, reserved addresses and names, hostless URLs, and namespace identifiers.
- [The integration scenario registry](scripts/postgres-scenario-registry.mjs) assigns each PostgreSQL scenario to one of four shards. Each shard uses a disposable database. CI requires one report per shard and fails on unknown, missing, or duplicate scenarios.
- Use local services and mocks in tests. Use disposable data and test credentials.

## Privacy checks

Outside contributors run `python scripts/public-privacy.py` and rely on the [public privacy workflow](.github/workflows/privacy.yml) for hosted checks. Project agents also run the private check before every push on the diff, commits, branch name, PR title and body, and any public issue text. Require zero blocking findings and a finished scan. Report counts only.

The [public privacy workflow](.github/workflows/privacy.yml) scans newly introduced commit text, paths, added lines, and PR and issue titles and bodies with generic patterns. The scan runs on branch pushes, PRs, and the merge queue. `ci-gate` fails if the scan fails on a PR or in the queue. Main receives only commits whose exact tree the queue scanned, so main pushes are not rescanned. PR title or body edits trigger the privacy workflow by itself. Issue findings appear in Actions after publication. Findings show a location, line, and rule, and redact paths that match a rule.

The PR run requires an allowed opener. The repository Actions variable `PR_OPENER_ALLOWLIST` accepts comma- or whitespace-separated logins and defaults to the publishing App and `dependabot[bot]`. The merge-queue run skips the opener check because the PR run covers it.

The byte-line scan exempts PNGs directly in the Linux visual baseline directory when the committed blob has valid chunk framing and checksums and contains only the allowed non-text chunk types. The scan still checks baseline paths. An invalid baseline produces a `binary-png` finding and remains subject to the byte-line scan. See the [public scanner](scripts/public-privacy.py).

## Environments

| Environment | Use and data |
| --- | --- |
| `dev` | Shared test environment. Use only synthetic data and keep it scoped to test tenants. |
| `stg` | Release rehearsal with synthetic data only. Not yet in service. |
| `prod` | Live workloads with authorized tenant data. Not yet in service. |

## Releases

- Keep the production OpenTelemetry collector and Alertmanager source versions in sync with their image tags in [full Compose](compose.full.yaml). When either tag changes, resolve it to its upstream Git commit and update the Dockerfile, the recorded commit in the [image publication contract tests](tests/test_images_by_digest.py), and the versioned build inputs, including the Alertmanager UI release asset and checksum. For the collector, verify that the root and `cmd/builder` tags resolve to the same commit. Offline CI compares the pins with the recorded resolutions and cannot detect an upstream tag moving after it was recorded.
- The production collector image build validates the [full Compose collector configuration](infra/docker/full/otel/collector.yaml) with the compiled binary and networking disabled. Config-only changes select the image build, which fails if the config names a component the binary lacks.
- [Foundation Keycloak](Dockerfile.foundation-keycloak) uses a digest-pinned upstream distribution. The [CI image lane](.github/workflows/ci.yml) checks the packaged server and admin CLI libraries, exercises authenticated administration and realm bootstrap, and rehearses an upgrade and pre-upgrade backup restore against the published release candidate with disposable PostgreSQL.
- The Zammad Redis production image tracks a Chainguard digest. The image build runs `redis-server --version` and requires the same major and minor as the `zammad-redis` image tag in [full Compose](compose.full.yaml). Plan a compatible Compose pin and data upgrade before accepting a digest from a different Redis series.
- The [image publication workflow](.github/workflows/branch-image.yml) builds and publishes images for each qualified `main` commit with `max-parallel: 21` and records manifest completeness in the CI run summary. The [main image aliases workflow](.github/workflows/main-image-aliases.yml) uses that CI run's manifest after a successful push run. See the [image publication runbook](docs/runbooks/images-by-digest.md) for retry and alias outcomes.
- Stage an object-storage update by setting the service's `staged` reference in the [full Compose inventory](compose.full.yaml). After the PR merges, the [image mirror workflow](.github/workflows/mirror-images.yml) publishes that exact digest and verifies it by digest. In a second PR, move the staged reference to the service's `image` field and clear `staged`. PR and merge-queue CI require the new reference to be staged on the base and verify the active mirror anonymously. The nightly rehearsal stages dependencies from those same mirror digests.
- Rename a mirror or retire an inventory row in the same PR as the corresponding CI script change, with a critical-path review.
- A protected `main` push that touches a [mirror workflow trigger path](.github/workflows/mirror-images.yml) republishes deleted or broken mirrors. If a missing active mirror blocks CI, rerun a retained `main` mirror job for that digest.
- Publish one GitHub Release per release milestone. Cut immutable, annotated `vMAJOR.MINOR.PATCH-rc.N` and `vMAJOR.MINOR.PATCH` tags using the identity authorized by the release tag ruleset. Promote the same image digests across environments. PR builds never publish release images.
- Follow the [release criteria and nightly installer evidence rules](docs/release.md) for digest promotion, installer rehearsals, and stable release.

## Deploys

The `dev` and `stg` deploy gate has two checks. Both environments hold only synthetic data.

1. Verify build provenance with `gh attestation verify` for each image digest to be deployed.
2. Check migrations above the target environment's current revision against the [reviewed migration ledger](scripts/release/migration-reviewed.json). Admission refuses a pending file that is unlisted, has a different SHA-256, or is marked destructive.

Each control API migration PR adds its ledger entry with the file's SHA-256. The critical-path reviewer attests the destructive flag. CI checks that each file has exactly one matching entry and that every entry names an existing file.

A passing deploy needs no backup, restore proof, full review list, or production-style packet. If a deploy is held, post the cause and expected fix time within the hour.

- GitHub keeps environment deployment records. The recording workflow writes the source commit, image digests, and any DEV receipt code to the Actions run summary. See the [deployment recording workflow](.github/workflows/deploy.yml).
- The owner is the `prod` environment's required reviewer and approves each production deployment there. Only that approval gives GO to release a deployment to production.
- The Servers lead runs the host steps, including the planned stager and relay outside this repo.
- The `dev` GitHub environment accepts deployments only from `main`. The DEV relay records a receipt only by dispatching the workflow with dispatch ref `main`, environment `dev`, and a 40-hex SHA for a `main` commit. The relay authenticates exclusively through the project's reviewed GitHub App helper. Dispatches accept only the fixed receipt-code vocabulary defined in [deploy.yml](.github/workflows/deploy.yml).
- Before changing production state, verify the backup is restorable and retain the previous installed state. Run health checks after replacement and record health and recovery evidence for production.
- On DEV, install on an overlay over the frozen base. Start the [transient install unit](scripts/dev-install/README.md#start-the-install-on-dev) through Servers.
- Use the installer's native preflight for DEV configuration changes and check host health after replacement.

### Rollback

- A Redis minor upgrade can raise the on-disk RDB format. An older Redis image cannot read data written in the newer format. In production, restore a pre-upgrade Redis backup before starting the older image.
- **DEV** — Run the authorized overlay discard from the [DEV installer runbook](scripts/dev-install/README.md). Verify the restored base is healthy and preserve the rollback receipt.
- **Staging and production** — Redeploy the digests in `images-manifest.json` from the last good release for that environment through its deploy gate. A `prod` dispatch waits for the `prod` reviewer's approval. Use a release candidate tag for `stg` and a stable tag for `prod`. Record the rollback with the [`deploy.yml`](.github/workflows/deploy.yml) `workflow_dispatch`. Set `environment` to `stg` or `prod` and use the same last good tag for the dispatch ref and the `ref` input. Omit the DEV-only receipt code. Run the health checks. For production, retain the result with the deployment record. See the [release procedure](docs/release.md).

  ```bash
  gh workflow run deploy.yml --ref "$tag" -f environment="$environment" -f ref="$tag"
  ```

  Set `tag` to the last good tag and `environment` to the target. Agents use the reviewed GitHub App helper for the dispatch.

## DEV safety rules

- Prove the guard after every boot before proceeding. Verify that held services remain stopped. Keep the preimage guard at 60 seconds.
- Hold the frozen-disk lock, verify the immutable flag and exact disk identity, and check the backing chain and disk integrity. Compute a full hash for each new base version, before committing a change to the base, and daily while frozen.
- Stop on any failed proof. Preserve the evidence and use the authorized recovery path before admitting another attempt.

## Hotfixes

Open an issue and follow the [merge rules](#branching-and-merging) for the PR to `main`. Cut an RC tag for the tested fix and validate it. Ship the stable fix through the [production deploy gate](#deploys).

## Security

- Maintain Dependabot alerts, CodeQL, secret scanning with push protection, and private vulnerability reporting. Report vulnerabilities through the [security policy](SECURITY.md) and handle sensitive alerts privately.
- Group Dependabot updates using [.github/dependabot.yml](.github/dependabot.yml). The workspace configurator image uses the same root pnpm lockfile as the npm update group. Hold stateful major upgrades for PostgreSQL, Elasticsearch, and Jaeger for a planned compatibility and data migration review. Apply the additional version holds in the configuration.
- [Foundation PostgreSQL](Dockerfile.foundation-postgres) pins its PostgreSQL 18 and collation packages separately from the Wolfi base digest so Dependabot can update the base. Its [CI image lane](.github/workflows/ci.yml) checks the PostgreSQL major, compares image contents, opens a volume initialized by the previous image, and verifies collation versions, index integrity, dump/restore and fresh initialization. The [main image publisher](.github/workflows/branch-image.yml) runs the same compatibility fixture on its rebuilt image before publishing it.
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

In the daily Delivery check, report p50 and p95 changed lines across the last 100 merged PRs per repository. Exclude files marked `linguist-generated`.

The `portal-integration` job enforces the `/app` JavaScript budget. Keep the other performance targets independent of the merge result and address misses through the board.

## Deviations

WasalX Delivery records deviations. A deviation that relaxes a rule protecting secrets, personal data, or private identifiers is decided by the WasalX Master after one independent review.

| Rule | Reason | Review date |
| --- | --- | --- |
| CI/CD: CI privacy check on every push and in the queue | Hosted CI uses generic public patterns. The full deny list and commit identity checks stay in the private pre-push check. | 2026-12-14 |
| CI/CD and Project definition files: Measure job durations and cap timeouts from p95 | The [timing sample](.github/ci-timings.json) covers every CI job and its matrix legs, including the main image publication matrix. The five-minute review gate covers two bounded shell API calls and ten verifier calls on the merge-queue path. Job caps reserve both artifact download attempts where needed. Zammad build jobs retain a separate cold-build allowance based on the 7.2.3 upgrade. Zammad publication has its own cap based on the measured main-push jobs. | 2026-12-14 |
| CI/CD: Local pre-commit and pre-push hooks | Agents run the checks in their push workflow. | 2026-12-14 |
| CI/CD: Runner pickup under 5 s | The pickup interval includes matrix scheduling delays. The working target is 60 seconds. | 2026-12-10 |
| CI/CD: Job setup under 15 s | Setup for PostgreSQL and platform operator jobs exceeds the target. | 2026-12-10 |
| CI/CD: PR feedback for `ci.yml` (p50 < 1 min and p95 < 2 min) | Affected image builds, integration, Zammad compatibility and application browser jobs can extend the critical path. | 2026-12-10 |
| Environments: Attest artifacts with `actions/attest-build-provenance` and verify with `gh attestation verify` | Main publication signs images and SLSA v0.2 bundles with Cosign. Release-candidate promotion verifies those bundles with GitHub CLI. Stable promotion uses Cosign. | 2026-12-14 |
| CI/CD: Run the full suite on main and merge groups | Main pushes publish images and seed caches. The queue qualifies the source tree before it reaches main. | 2026-12-14 |
| CI/CD: Hosted CI coverage for [Docker stack smoke](scripts/test-docker-stack.sh) | On 2026-11-30, the external Node preflight's assertions and fixtures were still unavailable. Retirement requires a repository-owned copy of those assertions and synthetic fixtures. [Hosted smoke overlay validation #559](https://github.com/WasalX/wasalx-platform/issues/559) and [exception tracking #376](https://github.com/WasalX/wasalx-platform/issues/376). | 2026-12-03 |
| CI/CD: `ci-gate` runs `if: always()` with no skip condition | `ci-gate` skips `push` runs on main. Those runs only publish images and seed caches (see the row above). Pull requests and the merge queue always run the gate. A failed publish job still fails the main run. | 2026-12-14 |
| Security and privacy: Automatic production backups and quarterly restore tests | There is no production data yet. The [control-plane backup and restore runbook](docs/runbooks/control-plane-backup-restore.md) covers enabling backups, installing the quarterly timer, and recording the first successful host rehearsal. | 2026-12-14 |
| Design principles: FreeMarker formatter and linter | The Keycloak theme is exercised in the hosted identity job. The available FreeMarker editor formatters lack a verified CI formatter and lint pair for the theme's directives and expressions. | 2026-12-14 |
| Design principles: Dockerfile formatter | Hadolint checks Dockerfiles. A formatter still needs compatibility proof for the BuildKit flags and multiline commands used by the image builds. | 2026-12-14 |
| Design principles: Non-workflow YAML linter | Prettier checks YAML formatting. actionlint covers GitHub Actions workflows, leaving Compose and other YAML configuration without lint coverage. | 2026-12-14 |
| Design principles: HCL linter | OpenTofu checks canonical formatting and validates configuration. A dedicated lint pass adds a separate plugin runtime to the capped infrastructure job and needs a timing and rule baseline. | 2026-12-14 |
| Principles and practice: Source-style coverage | Modifications to existing files enter the source-style gate after the baseline format lands following the `v0.1.0-rc.1` tag. Control API migrations remain outside SQLFluff until hosted coverage proves the PostgreSQL dialect parses them. [Tracking issue #233](https://github.com/WasalX/wasalx-platform/issues/233) | 2026-12-14 |
| CI/CD: Nightly full test suite on `main` at no cost | Only the installer rehearsal runs nightly. Main pushes do not rerun the test suite (see the full-suite row above). | 2026-12-14 |
| Security and privacy: Staging rollback rehearsal for every release candidate | Staging is not in service. Once it is, rehearse recovery using the [rollback procedure](#rollback) outside the deploy gate. | 2026-12-14 |
