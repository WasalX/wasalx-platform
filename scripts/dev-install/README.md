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
DEV host. It takes the configured deploy lock, snapshots the three product databases,
validates the full environment and applies the existing hosted migration gate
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
files from `records/` to the App relay in observation order. The relay records
the deployment and opens a private Bug for Delivery on failure.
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
Actions read credential for the manifest and OCI attestation checks. All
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

## Legacy VM installer

The container path does not use the QMP, frozen disk, generation promotion,
guest phase or overlay templates below. The templates and their CI coverage
remain during the transition.

Run the legacy dry-run as CI with `python3 -I -B scripts/dev-install/test_dryrun.py --container`.
It uses the example identity, a disposable Git bundle, and network-disabled dispatcher and guest containers.
The fixture runs the native bind-mount, hostname, and review-origin checks and exercises a hung capture
holding the native stage lock. SSH and Compose calls use recording fakes.
The runner checks for the pinned image before either container starts and fetches it if missing.
The fetch makes at most three time-limited attempts with backoff and reports registry failures separately.
For each container, creation and the attached run share one 120-second deadline.
The log reports Docker phase durations, a bounded list of fixture checkpoints, and the cleanup result.
If creation or the attached run fails, a separate cleanup budget targets the named fixture container.
After a create timeout, cleanup checks for late registration and reports an unconfirmed result
if removal cannot be verified within that budget.

The renderer takes an operator-owned identity file with the fields in
`fixtures/identity.example.json`. Keep the real identity and rendered packet private.

```sh
python3 -I -B scripts/dev-install/render.py --identity "$IDENTITY" --output "$PACKET" \
  --tag "$RUN_TAG" --commit "$COMMIT" --tree "$TREE" --env-sha256 "$ENV_SHA256"
```

The output directory must be fresh. Verify its `SHA256SUMS` against the sealed packet
before invoking its scripts with `python3 -I -B`.

- `dispatch.py` checks the guest hostname over pinned SSH.
- `receive.py` checks out the exact commit and tree from the transferred `signed-<tag>-dev-incoming-source.bundle` in the guest's home.
- `probe.py` takes the native read-only preimage capture using the installed environment.
- `guest-run.py` drives the explicit dev installer stages from the sealed checkout. The packet includes the transfer, guest firewall proof and held-service readback.

The signed runbook owns approval and staging. The DEV host runs the install phases in a
transient system service. See [Start the install on DEV](#start-the-install-on-dev).

The read-only running-stack scan is `node scripts/dev-install/probe.mjs --project-name "$PROJECT" --env-file "$FULL_ENV"`.
Run it as root from the candidate checkout, with the deployed Compose inputs in a separate tree.
Use `--repository` to select the candidate checkout and repeat `--compose-file` to add overlays.
`--held-services` overrides the DEV hold set with a comma-separated list. Nightly passes an empty list.
The scan derives its expected service count from the active services in the rendered Compose model
and checks the exact service inventory before and after scanning. Keep the JSON report private.
The nightly logs only the counts and census result or a sanitized failure.

The dev receiver uses `seal-install.py --main-actions-read <private credential file>`
in place of `--pull-allowed-signers`. Supply the agent's canonical candidate JSON
as `verified.json` and its verified manifest in staging. The receiver binds the
run, attempt, manifest digest, commit and tree to the successful `main` push and
reuses the signed installer packet, source and staging checks. The main seal
records the publication coordinates. For subsequent runs the receiver binds the
packet to the previous commit and current disk in the accepted generation receipt.

### Unattended dev entry

Install the reviewed repository-shaped kit before enabling the agent. Point its
`--driver` at a root-only executable copy of `native-driver.py` from that kit.
Use `wasalx-dev-deploy.service` to run the agent as root. The standard kit lives
at `/opt/wasalx-dev-deploy/platform`, with the reviewed Node distribution under
the same installation root. The config directory is `/etc/wasalx-dev-deploy`.
It holds the private host and guest identities, Actions-read credential, seal
key and pinned signer. Set the unit's `STATE_DIRECTORY` to
`/var/lib/wasalx-dev-deploy` so the driver and agent use the same candidate
directories. The host identity supplies the existing VM, disk, lock, mount and
storage floors. The renderer sets the engine and poweroff paths and calculates
`POWEROFF_SHA` from the rendered poweroff helper. Both checksum lists include the
driver and helpers.

Before using the driver or D1, render the guest tools from the reviewed kit:

```sh
python3 -I -B scripts/dev-install/render.py --guest-tools-identity "$GUEST_IDENTITY" --output "$GUEST_TOOLS_PACKET"
```

Use the `write_files` entries in the sealed `cloud-config.yaml` in the guest's
root provisioning. The executables and validator revisions live under
`/usr/local/lib/wasalx-kit`. Keep that directory and its parents root-owned and
unwritable by the deploy user. The `0440` sudoers drop-in grants only the fixed
snapshot and validation commands. Keep the existing guest grant while the
legacy checkout, guard and install commands still need it.

Provision each reviewed validator revision before a candidate uses it. Keep the
installed kit's validator available through the transition. The driver requests
the exact validator by SHA-256 and holds deploys if those bytes are unavailable.

The driver takes `{prepare|install|recover} <candidate-directory> --target dev`.
Preparation validates the existing dev environment before checkout, image pulls
or the shared native step. It uses the same full environment preflight as the
installer and revalidates if the candidate changes that validator. It repeats
validation before the seal lock and before the agent records active intent.
The installer validates the sealed environment before the native lease and
again before claiming the shared step. The
signed guest checks still verify the environment at action time. The agent
records a failed admission without opening a recovery journal or lease.

Preparation stages the exact main checkout and pulls only its verified product
image digests into the local engine. It saves the attested images for offline
guest load. Set `GHCR_PULL_HOURS_UTC` to the approved daily start and end
hours in the private host identity. Cached digests need no registry access.
Preparation leaves the VM and its services running. Install
verifies the packet with the pinned signer before starting the bounded native
lease. The lease holds the shared dev step lock across the overlay replacement,
held checks, generation promotion and handback.

The resource check requires the lease's 8 GiB memory allowance to be available on
the host. The poweroff helper verifies the QMP peer against the running VM PID
and waits for the guest's shutdown event. The host also requires a clean VM
exit before it freezes or switches a disk.

The agent records `DEV_DEPLOY_HEALTHY` after the promoted generation is accepted
and the lock is handed back. Recovery re-proves the accepted generation if it
exists. Otherwise it re-proves the original drive, guard, held services,
portal and control API and reports `DEV_DEPLOY_RESTORED` or
`DEV_DEPLOY_UNCHANGED`. An unresolved seal, disk, lock or health proof leaves
the deployment held. Preserve the packet and lease journal for recovery.
If the outer tick times out, check the exact native lease and let it finish or
stop before recovery takes the shared lock. Recover the same candidate and
verify handback and the resulting revision and health before resuming ticks.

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

## Signed host packet

Render the host lease budgets directly from raw host receipts. The renderer takes
125% of the longest successful install and discard lease for each phase, then adds
one full TOP hash allowance to discard. Install registration reserves both budgets.
Registration estimates a full hash using the slowest measured seconds per GB and
the current TOP file length in bytes. Only timings emitted around the actual hash
with its byte count qualify. Whole-second budgets round up.

Omit the receipt arguments for the first packet. Until there is a stamped install
PASS, a stamped discard PASS and a full-hash measurement, the packet uses the
reviewed reservations of 13,400 seconds for install and 11,400 seconds for discard.

Register promotion with `register.sh commit "$STATE"`. It creates a new disk
from the stopped overlay, verifies the copy and boots it while the previous disk
is still frozen. The previous disk stays unchanged and is restored if health
fails. Once the new disk passes health, the generation receipt makes it the
baseline and records the retained previous disk. The existing 25,050-second
minimum covers the full hash, generation copy and comparison, and restoration.
The lease must fit before `DISCARD_LIMIT`.

Record the independently checked SHA-256 of each raw receipt in the host identity's
`LEASE_RECEIPT_SHA256S` array, in the order passed below. The renderer checks the
exact receipt bytes against that array before reading their timings. Each lease
start must immediately follow an origin line with the WasalX host digest, TOP
filesystem device and inode, and the UTC capture instant in epoch nanoseconds.

Set the optional `LEASE_RECEIPT_POLICY` object in the private host identity to
enable measured budgets. From the verified packet, run
`python3 -I -B host-maintenance.py timing-origin "$TOP"` on the intended host.
Use its `host_sha256` string, `disk_device` and `disk_inode` integers, and set a positive
`max_age_seconds`. Collect those expected values from the intended host and disk
independently of the timing receipts. Without a policy, or if any requested
receipt is unbound, belongs to another host or disk, is from the future, or is
older than the configured maximum, the renderer uses the documented fallback
leases. Invalid policy fields stop rendering. The sealed host environment
records the policy, input hashes and budget sources.

```sh
python3 -I -B scripts/dev-install/render.py --host-identity "$HOST_IDENTITY" \
  --lease-receipt "$INSTALL_RAW" --lease-receipt "$DISCARD_RAW" \
  --run-id "$RUN_ID" --commit "$COMMIT" --output "$HOST_PACKET"
```

The host identity fields are in `fixtures/host-identity.example.json`. Stage the
rendered host files with the approved guest payload and `DEV-SHA256SUMS`. Keep
the host packet private and separate from the guest packet. Use a root-owned
mode-0700 `DISK_STATE` directory that persists across runs, outside the support
directories.

- The post-create, pre-boot gate requires the immutable flag, exact identity for TOP
  and every backing layer, `qemu-img check` and the pinned backing chain.
  It checks identity before and after the QEMU commands. The TOP hash is recorded
  when a new offline generation is sealed and checked again before a commit.
- When the frozen TOP audit is more than 24 hours old, the next proof hashes TOP
  inline. Discard can continue if that hash matches. A mismatch creates
  `frozen-top.hold`, which blocks restore and further proof attempts until the
  failure is resolved. TOP can run writable after a guarded restore. Its next clean
  shutdown starts a new generation.
- The immutable flag and filesystem identity checks protect against accidental
  changes. Privileged access can forge ctime. The daily audit, commit or recovery
  hash is the only way to detect raw block-device writes to TOP that leave its
  filesystem metadata unchanged.
- The operation journal records intent before clearing immutability. A restarted
  rollback re-proves a parked TOP with its recorded hash or re-proves the running
  TOP drive, guard and held state. If promotion is interrupted before acceptance,
  recovery restores the previous disk. After acceptance, recovery re-proves the
  new disk's health before it reports success.
- Once the previous lease is closed, archive its support directory with
  `host-maintenance.py archive-support "$PREVIOUS_STATE" "$ARCHIVE_ROOT" "$PREVIOUS_RUN_ID" "$TERMINAL_RAW_NAME"`.
  The archive root must already be private and on the same filesystem.

The real-QEMU nightly uses a scratch ext4 filesystem and a boot-sector guard stub.
Use the signed host qualification to measure the live phase budgets.

## Start the install on DEV

Transfer the sealed install bundle to the approved private staging location and
request the unit start through the Servers maintenance entry point. The
workstation performs only those two operations. Servers verifies the approved
seal before starting any packet script and stages the host packet in a
root-owned mode-0700 directory with the guest payload at the packet's `STAGING`
path.

Pass the three required arguments to `run-install.sh`. Use `--admit-only`
before opening the install lease. Admission and the install entry verify the
sealed environment snapshot. The guest uses the same snapshot for preflight
and replacement.

| Argument | Value |
| --- | --- |
| `DEV_UNIT_USER` | The configured unit user. Set it to root. |
| `DEV_INSTALL_BUNDLE` | The absolute path to the verified host packet directory on DEV. |
| `DEV_STEP_LOCK` | The canonical absolute lock marker path from the host identity. It must match the packet. |

Use the existing install lease unit name and limits. Servers derives
`LEASE_PREFIX`, `RUN_ID` and `INSTALL_RUNTIME` from the verified packet using its
`host.env`, `run-id` and `host-maintenance.py lease-runtime install`. Start the
unit on DEV with the configured identity and install lease properties:

```sh
# Root is required to access the sealed packet, freeze the base disk and switch the system VM to its overlay.
/bin/bash "$DEV_INSTALL_BUNDLE/run-install.sh" "$DEV_UNIT_USER" "$DEV_INSTALL_BUNDLE" "$DEV_STEP_LOCK" --admit-only &&
systemd-run --unit="${LEASE_PREFIX}-install-$RUN_ID.service" --uid="$DEV_UNIT_USER" --wait \
  -p RuntimeMaxSec="$INSTALL_RUNTIME" -p TimeoutStopSec=30 -p KillMode=control-group \
  -p CPUQuota=800% -p MemoryMax=8G -p MemorySwapMax=0 -p CPUWeight=10 -p IOWeight=10 \
  -p Nice=19 -p IOSchedulingClass=idle -p UMask=0077 \
  /bin/bash "$DEV_INSTALL_BUNDLE/run-install.sh" "$DEV_UNIT_USER" "$DEV_INSTALL_BUNDLE" "$DEV_STEP_LOCK"
```

The service keeps running if the workstation disconnects. It holds descriptor
7 across the existing guest preflight, overlay cutover and smoke. It then
closes descriptor 7 and uses the lock helper to record and verify handback. A
phase failure stops the service and preserves the run record. A smoke failure
leaves the overlay for the authorized recovery path and runs no build or
deployment again. Before recovery or another attempt, retain the unit journal
and the private run evidence. For timing and archival, retain the service's
message output as the raw install receipt after a successful unit exit and
verified handback. If a phase fails after the overlay is armed, have Servers
resolve the run record through the [DEV step handback](#dev-step-lock) before
registering the authorized rollback with `register.sh rollback "$STATE"`.

### Recover after guest preflight or replacement fails

The signed runner quiesces `control-api` on the booted candidate overlay. A
later failure can leave the API stopped there. Pause deploy ticks and keep the
failed overlay, run record and logs. For unattended installs, use the agent's
native `recover` action. For a manual lease, resolve the recorded handback and
use the rollback entry above. Re-prove the restored generation, guard, held
services, API health and portal before resuming deployments. Keep
`RECOVERY_REQUIRED` held while the active generation or its health is uncertain.

For a failure before cutover, verify the original generation is healthy and
finish the run handback. Preserve the old checkout and staging evidence in
either case. Start a retry with a new approved run ID and a fresh sealed packet
after recovery. Recover the generation as a unit to keep the API and data on
the same version.

### Existing DEV Keycloak

Keep `WASALX_KEYCLOAK_BOOTSTRAP_MODE=preserve-existing` in the existing DEV
project's private Compose environment for every later Compose run. Portal and
Zammad can start the bootstrap as a dependency. In this mode the one-shot
checks the seeded realms, users and clients before updating the public OIDC
clients. It preserves existing user profiles, passwords and TOTP enrollment.
The wrapper also passes the mode to the signed guest runner, which must forward
it to Compose.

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

## DEV step lock

Set `DEV_STEP_LOCK` in the private host identity to the absolute path of the
host-provided marker. WasalX holds an exclusive, nonblocking `flock` on that
path from before the first action until the step exits, including if it is killed.
Lease units, install/discard, overlay actions and host-side guest phases share
this lock. A competing step reports `HOLD_DEV_STEP_BUSY` and exits 75.
After acquiring the lock, a writer records its run ID, step, UTC start time
and lock device and inode in the configured `DEV_STEP_RECORD` file. An
interrupted writer leaves this record in place. A new acquisition reports
`HOLD_DEV_STEP_UNRESOLVED run_id=<run-id>` and exits 75 while the record
remains. Nested phases share the original locked descriptor.

Set `DEV_STEP_RECORD` in the private host identity to an absolute file path
on persistent storage. The default is `$DISK_STATE/dev-step.run`. Use the
same location for all callers and keep it outside the lock marker directory.
Provision the record's parent directory as root-owned mode 0700. The
helper writes the record mode 0600. Recreating the marker directory leaves
the record in place and writer admission held.

The controller run ID is the lowercase SHA-256 of the compact UTF-8 JSON
array `[carrier_sha256, cutover_authority_json_sha256]`. Platform leases use
their existing `YYYYMMDDTHHMMSSZ` run ID.

Use the sealed host helper with the same exported host identity. Open and
lock descriptor 7 in the caller. Keep it open for the entire action:

```sh
exec 7<"$DEV_STEP_LOCK" || exit 75
flock -n -E 75 7 || { echo HOLD_DEV_STEP_BUSY; exit 75; }
bash "$DEV_STEP_HELPER" acquire "$RUN_ID" "$STEP" || exit $?
```

Exit 0 admits the action. Exit 75 reports a named hold. If descriptor 7
is missing, unlocked or points to another file, the helper reports
`HOLD_DEV_STEP_DESCRIPTOR`. The action runs in the caller and keeps its own
exit status.

After the action releases descriptor 7, use
`bash "$DEV_STEP_HELPER" handback "$RUN_ID" "$EVIDENCE_DIR"` to clear the
record. The evidence directory holds four JSON files. Each contains the
same `run_id`.

| File | Additional fields |
| --- | --- |
| `terminal.json` | `status` is `terminal`. |
| `stop.json` | `status` is `stopped` or `no-work`. |
| `handback.json` | `released` is `true`. `lock_device` and `lock_inode` identify the released flock. `record_sha256`, `terminal_sha256` and `stop_sha256` hash the exact run record and evidence bytes. |
| `completion.json` | `handback_sha256` hashes the exact handback record bytes. |

The helper checks the evidence and acquires the same lock independently
before clearing the record. Success prints `DEV_STEP_HANDBACK=PASS` and
exits 0. Missing or invalid handback evidence prints
`HOLD_DEV_STEP_HANDBACK` and exits 75. A terminal marker, owner exit or an
old start time leaves the record in place.

D1 uses the same path. Let `seal-d1.sh` validate the candidate environment
before probing or taking the shared lock.
The host provisions the dedicated root-owned mode-0755 directory and empty
root-owned marker via `tmpfiles.d`. Steps open the marker read-only. Leave it
in place between steps so every probe uses the same inode. Install
`dev-step-lock.sh`, `host-maintenance.py` and `frozen-disk.py` together
from the same sealed host packet. The evidence directory must be a real
directory owned by the helper's effective user, normally root, with mode
0700. The run record and evidence files must be regular files owned by that
user, with a single hard link, no group or other write permission, and at
most 4 KiB each.

| Hold token | Meaning |
| --- | --- |
| `HOLD_DEV_STEP_BUSY` | Another descriptor holds the flock. Handback also reports this while the caller still holds the original descriptor. |
| `HOLD_DEV_STEP_MARKER_DIR` | The marker directory is missing or unset. |
| `HOLD_DEV_STEP_MARKER` | The marker is missing, is unusable, or could not be opened. |
| `HOLD_DEV_STEP_LOCK` | The flock failed for a reason other than contention. |
| `HOLD_DEV_STEP_DESCRIPTOR` | Descriptor 7 is missing or lacks the exclusive flock on the configured marker. |
| `HOLD_DEV_STEP_RECORD` | Admission could not validate the record or its directory, could not persist the record, or found a legacy record next to the lock. |
| `HOLD_DEV_STEP_RUN_ID` | The run ID format is invalid. |
| `HOLD_DEV_STEP_ARGUMENTS` | The command, argument count or step name is invalid. |
| `HOLD_DEV_STEP_CLOCK` | The helper could not read a UTC start time in the required format. |
| `HOLD_DEV_STEP_UNRESOLVED run_id=<run-id>` | An earlier run still owns the durable record. |
| `HOLD_DEV_STEP_HANDBACK` | Handback could not verify the record, evidence or lock identity. |

For a corrupt run record, preserve its bytes and keep writer admission held.
Have the host operator establish the original run ID and marker device and
inode. Restore an independently verified copy of the same claim under the
configured flock, then use the handback command with evidence bound to that
record. When the copy or original lock identity cannot be verified, keep the
hold for coordinated host recovery.

Before switching record locations, complete handback for any outstanding
run with the helper and configuration that created its record. A record
left at the former `$DEV_STEP_LOCK.run` location holds admission in the
new helper. Preserve that record and the original lock for recovery.

When registration fails after writing its reservation, retain the registration
artifacts and inspect the exact transient unit and its logs. Verify terminal
service state and either stop evidence or proof that the unit performed no
work. After observing release on the original lock identity, bind those
receipts to the reservation and use handback. If launching the lease again,
use a new approved run ID so the prior registration artifacts stay available.

The pull report agent and standing services such as the VM and forwards never
take this lock.

## DEV pull report agent

Render the report packet from the reviewed checkout with a private pull identity.

```sh
python3 -I -B scripts/dev-install/render.py --pull-identity "$PULL_IDENTITY" --output "$PACKET"
```

The pull identity supplies these fields.

- `mode` set to `report`.
- `install_dir` for the installed packet and `receipt_key` for the Servers-generated Ed25519 key.

Servers verifies `SHA256SUMS` before installing the root-owned packet and units. The
`wasalx-dev-pull` account needs read access to the installed tools.
Keep `pull-config.json` and the receipt key root-only. Systemd loads them as private
credentials. Keep the account out of the Docker group. The pull agent checks the
release manifest and its complete list of verified product digests.

The timer checks at ten-minute calendar boundaries. D1 owns image blob downloads,
staging and disk admission. D1 starts when prerequisites pass and logs the
reason and observed reading when disk admission or the DEV step lock holds work.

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
ASCII escaping, UTF-8 encoding, and no trailing newline. D1 verifies with namespace
`wasalx-dev-receipt` and principal `wasalx-dev-pull` using its pinned allowed-signers
file. Keep the receipt files in sequence.

The [release workflow](../../.github/workflows/release.yml) verifies every
product image's provenance before publishing the release-candidate manifest.
The pull agent binds the downloaded bytes to the release asset digest and the
commit and tree. DEV uses the [non-production installer checks](../../docs/runbooks/images-by-digest.md#non-production-admission).

### Seal an admitted D1 candidate

After authenticating the VERIFIED receipt and its chain, D1 stages the digest-pinned
images and invokes the installed D1 sealing entry. The report unit keeps its
unprivileged account and configuration.
Install the reviewed kit in a repository-shaped directory under `$KIT`.
Keep `scripts/dev-install/seal-d1.sh`, `scripts/dev-install/seal-install.py`,
`scripts/dev-install/render.py`,
`scripts/dev-install/templates/`, and `scripts/release/compose-stage-config.json`
relative to that root. Use the checkout or archive of the approved revision so
the main-admission verifier and its repository-relative inputs stay together.
The replacement preflight uses up to four concurrent readers and a separate capture budget defined in [the guest runner](templates/guest-run.py). The budget covers the full stage, including the final census and retained proofs. Other probes keep the packet's shared budget.
Refresh the installed kit after any change to `installer-stages.mjs` before unattended deploys resume.
Give the D1 service the existing owner-only guest and host
identity files, the pinned pull allowed-signers file, and a separate owner-only
Ed25519 seal key. D1 supplies its new run ID.
Keep the files and rendered packets in private host storage.

D1 passes a mode-0700 job directory containing:

- `verified.json`, the exact canonical receipt bytes admitted by D1.
- `staging/DEV-SHA256SUMS`, listing the admitted `images-manifest.json` in that directory. The sealer supplies the reviewed transfer and readbacks.
- `original-dropin.conf`, bound to the original guest boot configuration.

Export the canonical DEV step lock path from the host identity. Pass the exact
candidate checkout in a mode-0700 directory and the verified receipt's SHA-256.
The D1 entry authenticates the receipt, validates the environment with the
candidate's validator, and freezes those exact bytes before opening the shared
lock. The unattended entry freezes the environment the same way. The snapshot
is a root-owned mode-0600 file under the guest's root-owned mode-0700
`/var/lib/wasalx-dev-environments` directory. Its name is the digest followed
by `.env`. The seal binds that digest and path without copying environment
values out of the guest. D1 retains the lock on descriptor 7 while the sealer
checks that the previous dev run is resolved.

```sh
bash "$KIT/scripts/dev-install/seal-d1.sh" --job "$JOB" --source "$SOURCE" \
  --guest-identity "$GUEST_IDENTITY" --host-identity "$HOST_IDENTITY" \
  --pull-allowed-signers "$PULL_ALLOWED_SIGNERS" \
  --verified-sha256 "$VERIFIED_SHA256" \
  --run-id "$RUN_ID" --seal-key "$SEAL_KEY" --output "$PACKET"
```

Use a fresh absolute output directory under a mode-0700 parent. The candidate
tree must contain the same render inputs as the installed, approved kit.
The sealer derives the staging path, image manifest digest and guest entry from the admitted inputs. The guest identity pins the active guard unit and the canonical stateless nftables table digest. The host verifies the guard and held services before transferring the sealed checkout. The runner lives in a root-owned directory and is checked against the signed packet before use.

Pass `--guest-image-archive` when the candidate images have to be loaded from
an owner-only Docker archive. Save the attested digest references for
`linux/amd64` without tags. The host and guest both check the archive index,
image manifests, and exact config bytes against the admitted manifest. The
guest accepts the exact config IDs from classic Docker or the attested
manifest IDs from containerd-backed Docker. Dev preload verifies those local
images and the pinned dependencies before assigning candidate tags. Pass the same ordered
`--lease-receipt` arguments as the host renderer if the host identity expects
measured receipts.

The sealer publishes the complete directory together with `seal.json` using a
no-replace rename. It uses canonical JSON and Ed25519 SSHSIG in the
`wasalx-dev-seal` namespace.
The `ot3.wasalx.dev-install-seal/v1` receipt records `STAGED/SEALED`,
binds the exact VERIFIED receipt in `receipt.prev_hash`, and records the
candidate, run ID and raw SHA-256 digests of the guest, host, evidence and
staging checksum lists and of the original drop-in. The host checksum list
also covers the original drop-in. The seal continues the VERIFIED receipt for
this run. B2 keeps its original numbered outbox.

Before native entry, D1 verifies the seal with the pinned
`wasalx-dev-seal` signer, matches the receipt and receiving identity to the
admitted run, and rechecks each receipt-bound checksum list and its members.
It uses `$PACKET/host` as the install bundle and keeps the approved
[install entry and lease](#start-the-install-on-dev) for preflight, cutover
and smoke. An existing packet is preserved for readback. A
`HOLD_DEV_INSTALL_SEAL_PARENT_FSYNC` exit means the signed packet is visible
and its parent directory was not confirmed durable. D1 must reconcile that
packet by readback before proceeding.
