# WasalX releases

A release candidate (RC) is a `vX.Y.Z-rc.N` tag used to qualify a commit from
`main`. A stable release is a `vX.Y.Z` tag on that commit once it meets all six
criteria below.

1. **Published by CI.** The successful `main` push builds and inspects the
   21 catalog images from the queue-qualified commit, signs them with keyless
   Cosign, and records their digests.
   [`release.yml`](../.github/workflows/release.yml) calls
   [`promote-tag.sh`](../scripts/release/promote-tag.sh) to verify and retag
   those digests without rebuilding them. Promotion hashes each alias's raw
   registry manifest and checks it against the verified digest before publishing.
2. **Fully tested.** The merge queue passes `ci-gate` for the exact commit
   admitted to `main`, and `ci.yml` succeeds on that main push. The CI checks
   include unit tests, type checking, lint, PostgreSQL and browser integration,
   and infrastructure validation for Helm, promtool, OpenTofu, migrations, and
   the secret adapter. Dependency review runs on the pull request.
3. **Clean security state.** This platform repository and its Zammad add-on
   repository each have zero open high or critical CodeQL and Dependabot alerts.
4. **Proven as an RC.** When [staging is enabled](../.github/release-environments.json),
   `release.yml` promotes the RC in the `stg` GitHub environment. Deploy its
   digests to staging using the [non-production
   admission checks](runbooks/images-by-digest.md#non-production-admission),
   including the [reviewed migration ledger](../DELIVERY.md#deploys) for pending
   migrations. Use [`deploy.yml`](../.github/workflows/deploy.yml) to record the
   staging tag and the [unattended dev deployment record](../scripts/dev-install/README.md#unattended-dev-deploys)
   for the same commit and digests. Require passing smoke, the held-service
   proofs, and verified rollback. Complete a 24-hour soak with no new blocking
   findings. While staging is off, RC publication still verifies and promotes
   the same digests. The workflow records that it skipped staging. Use the
   exact healthy unattended dev deployment record for production admission.
5. **Approved through the production gate.** The owner approves each production
   deployment as the `prod` GitHub environment's required reviewer. That
   approval gives GO for the deployment. See [Deploys](../DELIVERY.md#deploys).
6. **Immutable.** GitHub release immutability is enabled and the `v*` tag
   ruleset blocks updates and deletions. Release notes must list the image
   digests. The release workflow attaches `images-manifest.json` with the
   verified digests.

Stable tag publication checks for a successful, published RC for the exact
commit and a successful `ci.yml` run from that commit's push to `main`. The
production deployment has its own required approval for the published release.
The [image publication runbook](runbooks/images-by-digest.md) describes the
independent `:main` discovery alias workflow. Release admission uses the
exact commit's immutable publication and CI evidence.

Live-provider qualification with real WhatsApp or Meta services and real
customers is a separate milestone that requires the owner's approval for the
paid provider accounts and access it needs. A stable
release proves the platform end to end in its own environments.

## Production host deployment

From the reviewed App context, dispatch
`gh workflow run production-deploy.yml --ref "$tag"` with the published stable
tag. The workflow verifies the release asset checksum, tag commit, complete
image catalog, provenance and successful unattended dev record. The owner
approves its `prod` job in GitHub. A successful workflow authorizes the host to
apply the release. The authorization job leaves the deployment record to the
host, which records the deployment and rollback outcomes.

Supply the production kit with private configuration and a short-lived GitHub
credential with read access to Actions, contents and deployments. Run the
reviewed kit from outside the disk being replaced. Set `state_dir` to an existing private directory on that
same durable control side of the disk boundary. The config also specifies
`disk_id`, the GitHub account ID for `reviewer_id`, `step_timeout_seconds`, and
`steps` as named absolute command argument arrays. The kit passes each step one
JSON object on stdin. Commands complete synchronously before returning and
leave no background writes. Keep command diagnostics in the private host log.

| Step | Input and result |
| --- | --- |
| `health` | Empty object for the baseline, or expected `commit` and `images` for a readback. Succeed only when the VM's services are healthy. Return the observed `commit` and exact digest references in `images`. |
| `snapshot` | Requested `id` and `disk`. Capture a consistent copy of the VM disk including all persistent production data. Return `id`, `disk` and the copy's `sha256`. An invocation for the same ID safely resumes or refuses without overwriting a completed snapshot. |
| `verify` | Snapshot identity and checksum. Independently inspect the source identity and saved bytes. Return the verified `id`, `disk` and `sha256`, or fail. |
| `replace` | `tag` and the admitted `manifest`. Apply only the manifest's digest-pinned build. |
| `restore` | The verified snapshot identity and checksum. Restore the disk and start the previous release. The same request can be resumed after interruption. |
| `delete` | Snapshot identity and checksum. Delete only that identified snapshot. Succeed if it was already deleted. |

Apply from the private control host with
`python3 -I -B scripts/release/production-deploy.py --config "$config" apply "$run_id"`.
Use the completed first attempt of the approved workflow. The host reads the
owner's approval from GitHub, repeats the release and dev admission checks, and
verifies a new snapshot before replacement. A failed replacement or health
check restores the verified disk and checks the previous release. For manual
or interrupted recovery, run
`python3 -I -B scripts/release/production-deploy.py --config "$config" rollback`.
Capture the terminal output in the private deployment record.

For the approved rehearsal, keep the VM isolated from customer writes until
rollback is verified. Start with a healthy baseline and write a unique
synthetic marker into persistent VM data. Apply the approved release and record
the verified snapshot identity and candidate health. Change the synthetic
marker, run `rollback`, then read back the original marker through the
application and verify the baseline commit, digest set and health. Keep the
sanitized result with the authorization run and confirm monitoring and alerts
through the tunnel.

### Closed WhatsApp customer-service windows

For direct tickets in human handoff, WasalX checks the 24-hour window against
the last retained customer message. Free-text replies require an open window.
The Zammad template action lists approved templates that the outbound path can
send with positional body parameters. WasalX checks approval and content again
before dispatch and holds the send when signed template safety changes before
admission. Marketing preferences are checked at the same boundary. The ticket
tracks the exact delivery, including after a lost response or tab reload.

## Nightly installer evidence

Scheduled runs and manual runs without a commit input take a bounded walk of
`main` and select the newest commit from the last 24 hours with green push CI
and a publication manifest with zero pending rows. The job summary records the
selected SHA, publishing run, and number of newer commits skipped. If the
search finds no eligible publication, the rehearsal fails and reports `BLOCKED`.
The installer checks out the selected SHA and uses that commit's images.
Manual runs with a commit input require the complete publication for that exact
main SHA. RC tag runs require the publication for the commit the tag resolves to.

A failed pull verification or rehearsal logs the failing command, exit code,
and a redacted reason. The diagnostics artifact keeps phase timings and
installer control messages. Raw registry responses, credentials, and Compose
output stay out of the artifact.
The rehearsal verifies that Docker can pull the pinned registry image before
blocking egress, then requires a TCP rejection when Docker pulls the same
digest again. The blocked-egress receipt records that rejection. The census
requires the observed inventory and rerendered hashes to cover the active
services in the rehearsal's resolved Compose model.
