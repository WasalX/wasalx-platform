# DEV install plumbing

## Unattended dev deploys

The scheduled agent selects the [Tier 3 last known good revision on `main`](../../DELIVERY.md#cicd-tiers).
The exact candidate commit needs both a successful main push publication and
passing `ci-gate` and `code-scanning-gate` jobs in the same scheduled or full
manual Tier 3 run attempt. DEV keeps the last healthy build when no newer
candidate qualifies.

It checks the publication job and binds the downloaded digest manifest to the
artifact checksum, exact run attempt, commit and tree. It verifies the same
per-digest provenance policy used for release promotion, then passes the
verified manifest and its checksum to the local installer. A candidate must
descend from the last healthy installed commit.

The container installer runs one full Compose project, `wasalx-dev`, on the
DEV host. It takes its configured `lock_file` for each installer action,
snapshots the three product databases, validates the full environment and
applies the existing hosted migration gate
to the exact candidate. It pins product services to the verified image digests
and uses the repository's Compose files. It checks portal and control API HTTP
health and verifies container identity, digest, state, issuer and secure sign-in before accepting the
candidate.

The agent calls the configured executable as `prepare`, `install`, or
`recover <candidate-dir> --target dev`. Preparation verifies the candidate
source, environment and image inputs before the agent journals an install. It writes the pinned
model to the private candidate directory as `compose.prepared.json`. The directory contains `candidate.json` and
`images-manifest.json`. The installer binds the exact commit, tree and
manifest checksum before executing candidate code or loading images. It uses
stderr for private diagnostics and emits one terminal line on stdout.

| Action | Result | Required evidence |
| --- | --- | --- |
| Install or recover | `DEV_DEPLOY_HEALTHY` | The exact candidate is healthy and is the rollback baseline for the next deploy. |
| Install | `DEV_DEPLOY_GATE_FAILED` | The candidate failed admission and the previous build is healthy. |
| Recover | `DEV_DEPLOY_RESTORED` | The previous build was restored and passed its health check. |
| Recover | `DEV_DEPLOY_UNCHANGED` | The previous build remains in place and passed its health check. |

Each result is written atomically to the private state directory as a
versioned receipt. It includes the source commit, run attempt, any verified
digest references, and the outcome. The custody process passes unacknowledged
files from `records/` to the App relay in observation order. The relay requests
workflow recording and opens a private Bug for Delivery when it processes a failure.

For receipts that reach the [release and deployment workflow](../../.github/workflows/release.yml),
the receiver records each distinct terminal outcome for a CI attempt as a
separate GitHub deployment. A `DEPLOYED` receipt after a `ROLLED_BACK` receipt
preserves both outcomes in the deployment history. Each outcome records the
attempted candidate's images, including on rollback. All nonempty image lists
for the same publication attempt must agree after sorting complete references,
including repeated entries. The receiver rejects two digests for one image
name in any receipt for that attempt. A `GATE_FAILED` receipt can have an empty list
when verification fails before the agent obtains the images.
A replay with the same references in a different order reuses its deployment.
Before selecting by outcome, the receiver checks stored receipts that match
either the receipt ID or the commit, run and attempt. Both identities must
agree. It rejects duplicate deployments for any outcome. An ordinary replay
preserves a verified success even if its description is absent or different.
It fills in a missing status only after validating an empty status history.

Receipt statuses record historical outcomes. Hold the agent's `tick.lock`
through verification, dispatch and readback so an overlapping tick exits
without writing a receipt. The installer acquires its own lock for verification.
Follow the [DEV reconciliation procedure](../../DELIVERY.md#reconcile-the-current-dev-deployment)
to mark the verified running build active in GitHub.

The relay currently matches its cursor and successful workflow run titles by
CI attempt ID. Either match can make it acknowledge a later outcome for that
attempt without dispatching the new receipt. During DEV deploy verification,
compare the recorded outcome and image digests with the installed build.

Interrupted runs recover before discovery resumes. If the previous build's
health cannot be established, the active transaction stays fenced.
After each tick the agent removes candidate work directories and their caches,
keeping the last healthy candidate and the directory needed by any active recovery.

To clear `RECOVERY_REQUIRED`, pause deploy ticks, retain the journal and prove
which exact candidate is installed and healthy. Copy its matching `id` and
`commit` from the retained candidate record. Atomically set `last-good.json`
to `{"id":"<verified candidate id>","commit":"<verified commit>"}` in the agent's
state directory so cleanup keeps that candidate's work. For a baseline that
predates the agent and has no candidate directory, set only its verified
`commit`. Then remove `active.json` and resume ticks. Keep the terminal receipt.

Keep the service, credential configuration and installer command in the
private deployment configuration. The custody process supplies a short-lived
Actions read credential for the manifest, GitHub attestation and OCI attestation
checks. GitHub serves this public repository's attestations without a further grant. All
GitHub writes go through the relay. The local installer receives only the
candidate files.

## Container installer configuration

Point the agent's `--driver` at a private executable wrapper that sets
`WASALX_DEV_CONTAINER_CONFIG` and runs `container-install.py`. Use the installed
kit's Node.js, Python 3.11 or later, and the host PostgreSQL 17 client.

The private JSON configuration uses the following fields. The paths and process
command are placeholders.

```json
{
  "project": "wasalx-dev",
  "project_dir": "/example/project",
  "state_dir": "/example/project/state",
  "env_file": "/example/project/deploy/dev.env",
  "lock_file": "/example/project/state/install.lock",
  "snapshot_dir": "/example/project/snapshots",
  "compose_command": ["/example/bin/sudo", "-n", "/example/bin/project-compose"],
  "baseline_candidate": "/example/project/baseline/<candidate-id>"
}
```

Provision the private paths before starting the agent. The installer's whole-run
lock lives under `state_dir`. The Compose wrapper takes its own lock for each
command. The driver writes the complete pinned model to `deploy/compose.yaml`
and refuses a separate `deploy/compose.digest.yaml`. Its only wrapper commands
are `config`, `pull`, `up -d --wait`, `down`, `ps`, `logs`,
`exec SERVICE health` and `prune-assets CURRENT_KEY PREVIOUS_KEY`. Recovery
keeps the project's named volumes.

When updating the private wrapper, admit `prune-assets` only with two
64-character lowercase hexadecimal keys. Under the wrapper lock, load and
validate the active model as usual. Run the installed kit's
`container-stack.mjs asset-prune-model` with the validated model and the two
keys as JSON on stdin (`model`, `currentKey`, `previousKey`). Pass only its
generated model to the scoped Compose runner with fixed arguments
`run --rm --no-deps -T dev-assets`. Forward the job's stdout and exit status.
The generated job uses the already-pulled seed image, has no network, and
mounts the existing `wasalx-dev_dev-assets` volume. It runs without editing
the active model or restarting its services.

Set the app and identity listener ports with PORTAL_PORT and IDENTITY_PORT.
Give control, Keycloak and Zammad distinct loopback PostgreSQL ports via
WASALX_DEV_POSTGRES_PORT, WASALX_DEV_KEYCLOAK_POSTGRES_PORT and
WASALX_DEV_ZAMMAD_POSTGRES_PORT. Supply the approved WASALX_DEV_CGROUP_PARENT
and WASALX_DEV_KEYCLOAK_BOOTSTRAP_URL in the env file. Quote database
passwords literally for both Compose and the host PostgreSQL tools.

Set `WASALX_DEV_REVIEW_ORIGIN_SUFFIX` to the approved DNS suffix with its
leading dot. `WASALX_DEV_REVIEW_PORTAL_PUBLIC_ORIGIN` and
`WASALX_DEV_REVIEW_IDENTITY_ORIGIN` must be distinct canonical HTTPS origins
under that suffix. Separate tunnel hostnames can both use the default HTTPS
port. Enter those origins without a port, trailing slash, path, query, fragment
or userinfo. Both OIDC issuers and authorization endpoints use the identity
origin, and all callback URLs use the portal origin. Keycloak bootstrap uses
the same portal origin to reconcile the allowed client redirects. Set
`WASALX_DEV_REVIEW_VINEXT_TRUSTED_HOSTS` to the portal hostname for default
HTTPS and `WASALX_DEV_REVIEW_PORTAL_COOKIE_SECURE` to `true`.

The `dev-tunnel` service runs the DEV tunnel connector with no published
ports. Put the tunnel token in the env file as WASALX_DEV_TUNNEL_TOKEN, and
nowhere else. The tunnel's remote routes target `portal:3000`,
`control-api:3001` and `keycloak:8080`. The public webhook preflight waits for
connector readiness and requires the control API's unknown-route response
before WAHA starts. Its logs record the HTTP status and whether the response
matched, or a fixed transport error class, for each attempt. Invitation-mailer
health output names failed readiness checks and includes a fixed, redacted SMTP
failure class when provider verification fails. Capture both before rollback
removes the containers.

### Published Compose model

The publication workflow renders and admits a DEV Compose model for that
candidate. Its dev-compose.json travels with the image manifest and includes
the bytes of former bind inputs, addressed by their checksum. DEV environment
overrides retain each service's Compose mapping or list form. Admission rejects
named properties on service lists because JSON serialization would drop them.
The scoped Compose wrapper seeds those bytes in a project-owned named volume.
Services mount only their read-only, content-addressed subpaths. Every
published DEV service explicitly mounts any image-declared `VOLUME` target via
a named volume or a bounded `tmpfs` mount (including `/var/lib/postgresql/data` on
`psql`-only one-shot jobs) so Docker creates zero anonymous volumes, and
`dev-compose.json` declares only top-level volumes mounted by active DEV
services.

Each published service has a memory and CPU cap. The project cgroup provides
the aggregate limit. Every service has a Compose health check. One-shot jobs
check that their main process is alive while they run. Compose 2.40.3 uses
`service_completed_successfully` during `up -d --wait` to accept their clean
exit. The container sandbox CI test checks the rendered model and exercises
this startup path with that Compose version. It also renders the shared Compose
files with synthetic settings and no DEV overrides, using only `config`. A
second render verifies that Compose rejects an unprovided required setting.

The pull agent checks the publication attempt, source identity, manifest and
Compose checksums. The driver prepares the exact model and writes
compose.prepared.json plus its binding in the candidate directory. Recovery
reads the last-good candidate's prepared model, even after a topology or
asset change. After the new stack passes health and public sign-in checks and
the installer records a healthy cutover, the installer compares the current
and previous seed keys with every `dev-assets` mount in the two bound models.
Pruning proceeds only when both models identify their retained set, both
directories exist, and any active candidate record matches this install.
Each pass removes up to 64 superseded directories with 64-character lowercase
hexadecimal names. Other names, files and volume-root symlinks are kept.
Failed cutovers and rollback leave the asset sets in place. An unavailable
cleanup is reported without changing the healthy result. Later successful
cutovers can remove any remaining superseded sets.

A pre-cutover registry or PostgreSQL connection failure reports
`DEPLOY_FAILED`. The agent allows three attempts per publication, then writes
a terminal receipt for the relay. Counts are persisted by commit, run and run
attempt. If interrupted after journaling a confirmed pre-cutover failure, the
agent resumes recording that failure. An install with an unknown outcome still
goes through recovery. Child diagnostics are private in `state/installer.stderr.log`.

The host validates the applied ledger and pending Git migrations through the
shared admission gate. With the application writers stopped, the host takes
a compressed snapshot of each PostgreSQL database and keeps the two newest
sets. Once candidate startup starts, Keycloak and Zammad can migrate their own
databases. Recovery after a failed cutover restores the complete database set
before starting the previous build.

For first bring-up on fresh storage, use --prepare-only on the pull agent
with the approved current successful commit as its baseline-file value. It
prints the prepared candidate directory name and leaves the stack untouched.
Bring up that model through the scoped wrapper with the initial reviewed
Keycloak bootstrap settings. After returning to preserve-existing, use
verify <candidate-dir> --target dev to prove the running digests, services
and public sign-in redirects. The sign-in check follows the tenant and platform
authorization URLs and requires HTTP 200 from Keycloak for each. Record the
healthy candidate as last-good before enabling unattended updates.

## DEV invitation email

The published model runs the simulation SMTP sink on an internal network shared
with the invitation mailer. The sink uses STARTTLS and authenticated submission,
restricts recipients to the configured test allowlist, and discards accepted mail
without persisting it or forwarding it. The installer prepares a private
deployment's CA file on a project-owned volume and mounts it read-only in the
mailer. `INVITATION_EMAIL_PROVIDER_CA_FILE` points to the absolute path of the
mounted PEM file. The mailer reads it for each SMTP connection, including
readiness verification. Readiness reports `tls_ca_unavailable` if the file is
missing or invalid and checks it again when the readiness cache expires. The
mailer uses the private environment's provider URL and existing SMTP credential
reference.

## Installer dry run

The CI container deployment test is
`python3 -I -B scripts/dev-install/test_container_install.py -v`. It exercises
the real driver and validation with recording Docker, Compose and PostgreSQL
commands.

The read-only running-stack scan is `node scripts/dev-install/probe.mjs --project-name "$PROJECT" --env-file "$FULL_ENV"`.
Run it as root from the candidate checkout, with the deployed Compose inputs in a separate tree.
Use `--repository` to select the candidate checkout and repeat `--compose-file` to add overlays.
`--held-services` overrides the DEV hold set with a comma-separated list. Nightly passes an empty list.
The scan derives its expected service count from the active services in the rendered Compose model
and checks the exact service inventory before and after scanning. Keep the JSON report private.
The nightly logs only the counts and census result or a sanitized failure.

## Fresh held guest projects

Use a new `wasalx-dev-*` project with no existing containers, volumes, or networks.
After native preflight and candidate image preparation, run installer `replace`
with `--drained --dev-fresh-held`, then `smoke` with `--dev-fresh-held`.
The installer creates the DEV hold set and one-shot prerequisites used only by
held services without starting them. Smoke requires every held container to remain
in Docker's `created` state. A failed replacement stays fenced for review.

For a synthetic guest, pass `--dev-simulator` through preflight, image preparation,
replacement, and smoke. It uses the nightly Compose adjustments and puts the WAHA
simulator on the internal connectors network. Use synthetic credentials and private
mail endpoints. The [simulation env generator](../release/generate-simulation-env.py)
supplies the WAHA fixture settings. Set unused host ports in the private env file
before preflight. Keep the smoke receipt `dev-fresh-held-stack-<project>.json` with the guest
evidence.

## Existing DEV Keycloak

Keep `WASALX_KEYCLOAK_BOOTSTRAP_MODE=preserve-existing` in the existing DEV
project's private Compose environment for every later Compose run. Portal and
Zammad can start the bootstrap as a dependency. In this mode the one-shot
checks the seeded realms, users and clients before updating the public OIDC
clients. It preserves existing user profiles, passwords and TOTP enrollment.

Use a finite time limit for creation and execution. Create only the replacement
one-shot with `--no-start --no-deps --no-build --pull never`. Never force-recreate
Keycloak or its database. Resolve the project's running Keycloak container and
run [the pre-start guard](keycloak-bootstrap-prestart.sh) with Bash, passing the
current Keycloak ID and the newly created bootstrap ID. The guard matches the
Keycloak ID to `WASALX_KEYCLOAK_EXPECTED_CONTAINER_ID` and inspects the exact
replacement for `container:<current-keycloak-id>` and preserve mode. If the ID,
network inspection or mode check fails, the runner must exit nonzero before
starting the one-shot and emit no network PASS line. Start only the checked ID
and propagate its actual exit status.

Native preflight and successful install each emit exactly one
`KEYCLOAK_BOOTSTRAP_NETWORK=PASS keycloak=<id> bootstrap=<id>` line with full
Docker container IDs. On install that line attests the replacement checked
before start or the unchanged one-shot when it was reused. Reuse must leave
the one-shot stopped. The wrapper checks the existing binding before installation
and reads back the final binding and exit code. It also checks that reuse kept
the original start time or that recreation used preserve mode.
`BOOTSTRAP_NON_EFFECTS` also checks Keycloak's start time, so a restart that
keeps the same container ID fails. A stale target stops the install before cutover.

## DEV pull report agent

Install [`pull-agent.py`](templates/pull-agent.py) alongside the hardened
[`wasalx-dev-pull.service`](templates/wasalx-dev-pull.service) and
[`wasalx-dev-pull.timer`](templates/wasalx-dev-pull.timer) systemd unit
templates, configured with a private `pull-config.json` (`mode` set to `report`)
and Ed25519 receipt key.

The `wasalx-dev-pull` account needs read access to the installed tools.
Keep `pull-config.json` and the receipt key root-only. Systemd loads them as private
credentials. Keep the account out of the Docker group. The pull agent checks the
release manifest and its complete list of verified product digests.

The timer checks at ten-minute calendar boundaries.

The agent publishes one numbered `<20-digit-seq>.json` file per verified tag in
`handover-outbox` under the unit's `StateDirectory`. The
`ot3.wasalx.d1-handover/v1` receipt identifies the tag, exact commit and tree, release
asset digest and verified image references. Receipts with
`source: b2-verified` require a non-null `release_asset_digest` of the form
`sha256:<64 lowercase hex digits>`. Only operator hand-overs may omit the digest
value by setting it to null.

Image refs are sorted and unique. They contain the 21 verified product digests and
the third-party Compose references at that commit. Each uses
`name@sha256:<64 lowercase hex digits>`. The agent drops Compose tags and Docker Hub
host and `library/` prefixes. Other registry prefixes are retained. Each row
records its origin and its manifest media type when available from an anonymous
registry HEAD.

An outbox containing older receipts that violate this format fails startup. Before
clearing it, archive the whole outbox and coordinate a new sequence with the
consumer. A fresh outbox starts at sequence 1.

The first receipt starts at sequence 1 with a null previous hash. Each subsequent
receipt hashes the entire prior canonical JSON object, including its signature.
The embedded signature is base64 of the armored Ed25519 SSHSIG over canonical JSON
without the signature field. Canonical JSON uses sorted keys, compact separators,
ASCII escaping, UTF-8 encoding, and no trailing newline. Consumers verify with namespace
`wasalx-dev-receipt` and principal `wasalx-dev-pull` using their pinned allowed-signers
file. Keep the receipt files in sequence.

The [release workflow](../../.github/workflows/release.yml) verifies every
product image's native and Cosign provenance before publishing the release-candidate manifest.
The pull agent binds the downloaded bytes to the release asset digest and the
commit and tree. DEV uses the [non-production installer checks](../../docs/runbooks/images-by-digest.md#non-production-admission).
