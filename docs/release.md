# WasalX releases

Follow the [release scope and cut rules](../DELIVERY.md#releases) and the
[release branch rule for urgent fixes](../DELIVERY.md#hotfixes). A release
candidate (RC) is a `vX.Y.Z-rc.N` tag on the selected `main` commit. For a fix
allowed after the cut, qualify a new RC on `main`. A stable release is a
`vX.Y.Z` tag on the qualified RC commit once it meets all six criteria below.

1. **Published by CI.** The successful `main` push builds and inspects the
   21 catalog images from the admitted commit, signs them with keyless
   Cosign, and [verifies each digest's SLSA provenance in the registry](runbooks/images-by-digest.md)
   before recording the published digests. One native GitHub build provenance
   attestation covers the complete digest set.
   [`release.yml`](../.github/workflows/release.yml) calls
   [`promote-tag.sh`](../scripts/release/promote-tag.sh) to verify and retag
   those digests without rebuilding them. RC and stable promotion both require
   the native attestation and the Cosign provenance for every digest. The job
   summary linked from the environment's deployment lists the admitted digests.
   Promotion hashes each alias's raw
   registry manifest and checks it against the verified digest before publishing.
2. **Fully tested.** Publication verifies a successful merge-queue `ci-gate`
   for the main commit when a matching queue run exists. With no matching
   queue run, it verifies a successful Tier 1 `ci-gate` for the exact head of
   the PR merged into that main commit. `ci.yml` succeeds on that main push.
   The CI checks include unit tests, type checking, lint, PostgreSQL and
   browser integration, and infrastructure validation for Helm, promtool,
   OpenTofu, migrations, and the secret adapter. Dependency review runs on the
   pull request. RC promotion also requires a successful scheduled or full
   manual Tier 3 run on platform `main` for the exact tag commit. That run attempt must
   have successful `ci-gate` and `code-scanning-gate` jobs for the same SHA.
3. **Clean security state.** This platform repository and its Zammad add-on
   repository each have zero open high or critical CodeQL and Dependabot alerts.
   In full Tier 3 CI, `code-scanning-gate` runs after CodeQL and blocks on any
   open platform alert with high or critical security severity or error rule
   severity. The gate also [checks the pinned add-on](../scripts/release/image-manifest.sh).
   It first queries successful scheduled and manual CI runs on add-on `main`
   for the exact pinned SHA. Only if neither query returns candidates does it
   search the paginated history of successful runs for both events.
   It checks candidates newest first. The run's SHA must be the pin or a
   descendant and must still be on the add-on repository's canonical `main`
   history. Both `ci-gate` and `code-scanning-gate` must pass for that SHA in
   the same Tier 3 run attempt. RC promotion rechecks current platform alerts
   and the pinned add-on qualification. An unavailable or invalid API response
   blocks qualification.
4. **Proven as an RC.** After [RC publication](../.github/workflows/release.yml),
   qualify its exact commit and digests on DEV under the
   [staging mode](../DELIVERY.md#environments). Use the [unattended DEV deployment
   record](../scripts/dev-install/README.md#unattended-dev-deploys) to verify the
   commit, digests, [non-production admission checks](../DELIVERY.md#deploys)
   and deployment outcome. Require passing smoke, the held-service proofs and
   a rollback to the previous release followed by a health check. Record the
   rehearsal with the DEV deployment. Track the
   [per-RC rollback rehearsal gap](https://github.com/WasalX/wasalx-platform/issues/235)
   until that evidence is available. Complete a 24-hour soak with no new blocking
   findings.
5. **Approved through the production gate.** The owner approves each production
   deployment as the `prod` GitHub environment's required reviewer. That
   approval gives GO for the deployment. See [Deploys](../DELIVERY.md#deploys).
6. **Immutable.** GitHub release immutability is enabled and the `v*` tag
   ruleset blocks updates and deletions. Promotion writes [release notes](#release-notes)
   and attaches `images-manifest.json` with the verified digests.

Before requesting `prod` approval, the release workflow checks for a successful,
published RC for the exact commit and a successful `ci.yml` run from that
commit's push to `main`.
The [image publication runbook](runbooks/images-by-digest.md) describes the
independent `:main` discovery alias workflow. Release admission uses the
exact commit's immutable publication and CI evidence.

Unattended DEV promotion is live and uses the exact Tier 3 last known good
revision on `main`. It checks ancestry against the installed commit and requires
both platform gates in the same Tier 3 attempt and a successful main push
publication for the exact candidate SHA. The platform code-scanning gate includes
Tier 3 qualification for the pinned Zammad add-on. DEV holds the last-good
deployment when no newer candidate qualifies. See the
[unattended DEV deployment template](../scripts/dev-install/templates/dev-deploy.py).

Live-provider qualification with real WhatsApp or Meta services and real
customers is a separate milestone that requires the owner's approval for the
paid provider accounts and access it needs. A stable
release proves the platform end to end in its own environments.

### Closed WhatsApp customer-service windows

For direct tickets in human handoff, WasalX checks the 24-hour window against
the last retained customer message. Free-text replies require an open window.
The Zammad template action lists approved templates that the outbound path can
send with positional body parameters. WasalX checks approval and content again
before dispatch and holds the send when signed template safety changes before
admission. Marketing preferences are checked at the same boundary. The ticket
tracks the exact delivery, including after a lost response or tab reload.

An agent can also start a private conversation from an official number with an
approved template. The same checks apply. WasalX reuses the person's case when
one exists, queues the template with the new conversation in one transaction, and
keeps the operation receipt so that a lost response never sends it again.

## Release notes

Promotion renders notes from the release tag, verified source commit and sorted
image digests. **Highlights** lists that release metadata. **Milestone & Full Diff**
links to issues in the version's milestone and compares the new tag with the
highest reachable stable version from a preceding milestone. The first release
links to the source history.

Promotion omits empty sections and keeps contributor details and PR text out of
the release notes. The [release configuration](../.github/release.yml) defines
the label mapping for Added, Fixed, Breaking & Upgrade Notes, and Security.

### Notes for customers

Workspaces read a second, shorter kind of note under **Settings > What's new**.
Operators write it in the platform console under **Releases**, in English and
Arabic, and publish or withdraw it there. The `platform_releases` table is its
only source: a published row shows in every workspace at once, a draft in none,
and only a draft can be deleted. Write the version as in the stable tag without
its `v`, such as `1.4.0`, and publish after that version is installed.

The same place lists the commit of the installed WasalX build
(`WASALX_SOURCE_REVISION`, set when CI builds the control API image) and each
workspace's help desk and add-on versions, the only ones that can differ
between workspaces.

## Nightly installer evidence

Scheduled runs and manual runs without a commit input search up to 50
first-parent commits on `main`. They select the newest commit with green main
push CI and an available publication manifest with zero pending rows. The
fallback window extends 24 hours back from the main tip's commit time, so a
fully published tip stays eligible when main is quiet. A red or incomplete
publication can fall back to an eligible older commit within that window. The
job summary records the selected SHA, publishing run, and number of newer
commits skipped. If the search finds no eligible publication, the rehearsal
fails and reports `BLOCKED`. The installer checks out the selected SHA and
uses that commit's images.
Manual runs with a commit input require the complete publication for that exact
main SHA. RC tag runs require the publication for the commit the tag resolves to.

A failed pull verification or rehearsal logs the failing command, exit code,
and a redacted reason. The diagnostics artifact keeps phase timings and
installer control messages. Before teardown, it also records services still
starting or unhealthy and the exit code of their last health probe, when
available. It retains fixed probe messages and redacts free-form output.
Credentials, raw registry responses, and Compose output stay out of the
artifact. Two reports are exceptions: they keep free-form error text with
credentials and rehearsal secrets removed. One is the container rollback
failure report described below. The other is `<stage>-deadline.log`, the last
20 stderr lines of a stage stopped at its deadline. Hosted admission writes a
fixed line with its start time before each verification step. The artifact
keeps those lines. Only a stage stopped at its deadline names the last step it
reached in its failure reason; any other failure without a reason line keeps
the redacted stderr tail as its reason. These lines change no stage deadline.
A phase whose limit is set from measured runs records those runs in the
[CI timing sample](../.github/ci-timings.json) (`nightly_install_stages`). Its
limit is at most the measured p95 x 1.25, rounded up to a whole minute, and a
test recomputes it from the recorded samples.
The rehearsal verifies that Docker can pull the pinned registry image before
blocking egress, then requires a TCP rejection when Docker pulls the same
digest again. The blocked-egress receipt records that rejection. The block
still lets Docker's userland proxy reach containers on their local bridges, so
loopback-published ports keep working as they do on DEV. The census
requires the observed inventory and rerendered hashes to cover the active
services in the rehearsal's resolved Compose model.

A fresh `wasalx-dev-*` simulator project uses the staged images to check that
Docker created every configured held service and held-only prerequisite
without starting it. The receipt records their stopped state, zero PID and
start timestamp, and the invitation mailer's restart policy and counts.

The container rollback rehearsal prepares two synthetic publications, starts a
disposable stack with three real PostgreSQL databases, and changes a marker in
each database before the candidate fails its health check. It records
`RESTORED` only after the installer rolls back and verifies the previous image
digests, baseline-only markers and passing health. If the rehearsal fails, the
job log and `rollback-failure.log` in the diagnostics artifact show its test
report and the installer's stderr line by line, including Docker, Compose and
psql error text. Only credentials and the rehearsal's generated secrets are
removed. If that redaction fails, the report is deleted rather than published
and the job logs a warning. This is container nightly evidence. The per-RC DEV
deployment record remains part of release acceptance.
