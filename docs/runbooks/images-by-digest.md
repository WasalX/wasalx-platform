# Published product images

The CI workflow inspects the full 22-image build matrix on both Tier 3
schedules, in manual Tier 3 runs (`workflow_dispatch` with `maintenance_only: false`),
and in the merge-group fallback. The matrix includes
`Dockerfile.production-secret-sidecar` from the
[installer's production override](../../release/installer-images.json).
These jobs use the public source archive, pinned inputs, read-only workflow
permissions, and public GHCR cache layers.

Use `python3 scripts/release/images-by-digest.py matrix --ci --pull-request`
from a PR merge checkout to inspect affected image inputs against its first
parent. A PR path that matches no image input selects no image.

On a push to `main`, CI calls
[branch-image.yml](../../.github/workflows/branch-image.yml). Publication
requires a successful merge-queue `ci-gate` for the exact commit when a matching
queue run exists. With no matching queue run, publication requires a successful
Tier 1 `ci-gate` for the exact head of the PR merged into that main commit.
Each publish job builds and inspects its own image from that commit, exports
GHCR cache layers for heavy images, then publishes, signs, and verifies the
image digest. Publication and DEV admission use the 21 entries in the
[product image catalog](../../scripts/release/product-images.json), including
the DEV `secret-sidecar`. DEV requires a successful publish run and complete
`images-manifest` for the exact commit.

The [shared BuildKit configuration](../../.github/buildkit.toml) resolves
Chainguard base images through the publisher's Amazon ECR Public mirror with
the original registry available as a fallback. BuildKit checks the manifest
against the Dockerfile digest at either endpoint. Hosted image inspection
loads mirrored bases through that same resolver before comparing layers and
configuration. The Keycloak identity job uses the same builder configuration.

The manifest job lists receipts from its own workflow run, downloads each by
immutable artifact ID with the GitHub CLI, and verifies the archive SHA-256
and the single expected regular JSON member before making the complete set
available to assembly. The downloader bounds the archive and decompressed
member sizes. Transient list and download failures get bounded retries with
backoff under one shared deadline inside the workflow step. CLI diagnostics
stay out of the logs because they can contain signed storage URLs. If the
deadline expires or any receipt fails verification, the step fails and
assembly receives no partial set.
[Receipt downloader](../../scripts/release/images-by-digest.py) · [Workflow step](../../.github/workflows/branch-image.yml)

The hosted publisher renders `dev-compose.json` from the same source tree and
verifies its signed provenance bundle before uploading it as `dev-compose-attestation`.
The pull agent verifies the exact Compose bytes against that bundle and the
main publication workflow and commit before preparing a new container candidate.
The signature covers the bundled mount inputs and third-party image pins.
Recovery still reads the retained prepared model and its existing local binding.

The GHCR cache package must be public for anonymous cache hits. The first
publish creates the package and seeds the cache. Check anonymous access before
claiming a warm-cache timing. The build step logs source preparation, live
BuildKit progress, and image inspection. Hosted log timestamps identify the
phase active at a job deadline. Cosign produces the signature and SLSA attestation.
The [registry retry policy](../../scripts/release/image_registry_retry.py)
allows at most three attempts for recognized transient HTTP and network
failures or a registry command deadline. The immutable image push also retries
the exact Docker error "unknown blob" within that same limit, logging each
failed push attempt and its output. The first read-back after the push also
retries Docker's missing-manifest error for the exact published digest with the
same 10 and 20 second backoff, with a 20-second timeout per read.
The Prometheus publication build has seven minutes for all build attempts and
backoff.

For each digest the publisher creates two temporary Sigstore bundles, one
with `cosign sign --upload=false` and one with `cosign attest --no-upload`
for SLSA provenance. Both commands use `--bundle` and keep transparency
logging enabled. The hosted checks parse the flags with the pinned binary
using `--help` on publisher, pin or workflow changes. After each successful command, `cosign attach attestation`
reads the bundle's signed predicate and writes its OCI referrer to the same
digest. The publisher removes the temporary files on success or failure.
A registry retry reuses the file without requesting another certificate or
Rekor entry. A lost registry response can still leave two referrers because
Cosign timestamps each write. A failure before bundle creation succeeds
can still require a fresh signing attempt.

Each bundle has one minute for creation and upload combined. They share a
28-second attempt deadline and one retry after two seconds of backoff.
Only a transient failure with room for a full attempt and cleanup qualifies.
If creation takes five seconds, the upload has the remaining 23 seconds,
including its startup. An upload retry gets a fresh 28 seconds. A retry
spent creating the bundle leaves no retry for its upload.
The publisher supervises the child from fork through exec on the same
deadline. The attempt clock starts when its first executable is ready. If
startup leaves too little time for a full attempt and cleanup, the publisher sends
`SIGKILL` and waits to reap the child within the remaining budget. A normal
exit observed at that cutoff keeps Cosign's status and diagnostic.
Each attempt streams Cosign's standard output and error with a UTC timestamp
on every line and withholds any Actions OIDC response body. At the 28-second
deadline, the publisher sends `SIGQUIT` to a process that is still running so
the Go runtime can print its goroutine stacks. If Cosign is still running after
the available grace of up to one second, the publisher kills it. Diagnostic
grace uses the time left after reserving space for work and cleanup. Reaping
the process, draining its output and writing publisher diagnostics all count
against the command budget. The publisher rechecks the remaining time before
backoff and again at launch. The backoff notice is conditional. A separate
line records whether the retry started or was abandoned.
A normal exit during signal delivery uses Cosign's exit status and full
diagnostic. Retry classification omits the goroutine dump from a timed-out
process. Final signing or attestation errors use the same bounded log path.
If the runner stops reading, the publisher exits with a failure status.
The `Cosign deadline phase` line uses progress markers to narrow down where
Cosign stalled. Before either command prints `Signing artifact`, it may be
fetching or refreshing Sigstore TUF configuration and trust roots, reading
the registry even for a digest reference, or setting up identity tokens or
keys. After that marker, check Fulcio, TSA, Rekor and local bundle output.
A stalled `attach` identifies the registry write for either bundle. The
measured sample before the split is in the
[CI timing sample](../../.github/ci-timings.json) (`image_publication_signing`).
The Prometheus build and publish steps also share a deadline starting
at the first job step. The deadline allows 505 seconds for work and five seconds
for termination, leaving 30 seconds of the nine-minute job cap for runner
startup, receipt upload and cleanup.
Immediately after uploading the Cosign signature and attestation, verification
uses the same backoff for Cosign's `no valid bundles exist in registry`,
`no signatures found`, and `no attestations found` responses. The SLSA read
also backs off when Cosign reports `no matching attestations:` with an empty
reason or lists one or more copies of the exact image-signing predicate.
For example, a lost upload response can leave two signature referrers visible
before provenance appears. Only this post-upload SLSA lookup treats a
signature-only list as incomplete. Mixed or malformed lists and verification
errors stop immediately. Each SLSA read has a 20-second timeout and the
attempts share a 90-second budget within the job deadline.
The publisher requires verified SLSA provenance for the exact image
digest and expected signer before recording a successful publication receipt.
Exhaustion reports the digest, signer, and failed Cosign operation. Other
predicate failures and signer, issuer, authorization, and digest errors stop immediately.
Release tool and infrastructure downloads use curl's standard transient retry
set with a time budget. Image source archives use a full upstream commit, a
single download attempt with a 120-second total deadline, and a SHA-256 check of
the uncompressed tar before extraction. Zammad also checks the restored files
against its existing fixture manifest. Verification failures stop before
the downloaded bytes are used.

Each package is `ghcr.io/wasalx/<image>`, tagged with the full public commit SHA.
Each main commit publishes independently. The [main image aliases job in scheduled.yml](../../.github/workflows/scheduled.yml)
resolves the triggering successful CI run's manifest by immutable artifact ID.
The artifact includes `images-manifest-attempt.json`, which records the producing
run ID, attempt and SHA-256 of the unchanged `images-manifest.json` bytes. The
alias job validates that binding and checks the receipt against the triggering
commit's actual tree and historical image catalog before registry login. A
reassembled manifest may use earlier published image receipts from the same
run. If a later successful attempt reuses the entire earlier manifest, the job
reports `HELD_PRIOR_ATTEMPT` and leaves the aliases alone. A missing binding or
a manifest from a newer attempt fails the alias job before registry access.
The serialized job advances each `main` discovery alias only when the commit
descends from the revision on the current alias. The job summary identifies the source commit,
CI run and attempt. It records advanced and verified aliases, aliases kept at
the expected digest, and skipped moves when the initial revision or ancestry
cannot be determined. When the alias serves a different digest, its revision
label identifies which commit to verify. The job keeps the digest with a notice
only if the commit matches the candidate or is a strict descendant on main and
Cosign verifies both the signature and attestation for that commit. This keeps
the first digest when a rerun publishes different bytes for the same commit.
A registry failure or mismatch without verified provenance fails the alias
workflow. Earlier moves may already have landed when an update fails.
The CI result, exact-SHA tags and manifest receipts retain their publication
outcomes independently of the alias run.
Resolve the alias once, then use only `@sha256:<manifest digest>`.
The `images-manifest` artifact requires one receipt for every matrix row, all
bound to the same commit and tree. When the plan marks both add-on images
pending, the artifact lists 19 published images and two `pending` entries
without digests and sets `publicationComplete` to false. The `images` mapping
describes each published image.

- `digest`: the registry's single-platform manifest digest;
- `configDigest`: the SHA256 of the exact exported image configuration bytes;
- `commit`, `tree`, `platform`, `pullReference` and workflow/run identity;
- the source-archive digest and pre/post-publication inspection receipt.

An image inspection ID is deliberately not used as a config digest. Indexes
are refused; adding platforms requires a per-platform manifest/config mapping.
Digest receipts are build evidence, not application acceptance, native queue
qualification, release approval or deployment proof. Admission must separately
bind the reviewed workflow revision, required CI/queue evidence and approved
source tuple. Partial matrix publication cannot authorize an incomplete release.

## Public visibility and anonymous pulls

Repository visibility does not set package visibility. After first publication,
the package owner must open **WasalX organization → Packages → each published
container packages → Package settings → Danger Zone → Change visibility →
Public**. Confirm this separately for every package. No organization setting is
changed by this workflow. It creates no pull token and requires no registry
credential on a consuming machine.

Before admission, prove an anonymous pull using an empty Docker configuration:

```sh
DOCKER_CONFIG="$(mktemp -d)" docker pull ghcr.io/wasalx/<image>@sha256:<digest>
```

The first signed publication, visibility change, anonymous pull and consuming
runtime verification remain unproven until they actually run. A PR build cannot
prove any of them. Preserve the previous verified manifest/config pair for rollback.

## Signature and provenance

The signing workflows, release promotion and DEV pull verifier use the same
[Cosign version and Linux amd64 SHA-256](../../scripts/release/cosign-pin.json).
The [shared Cosign setup](../../.github/actions/cosign/action.yml) drops a
download that receives almost nothing for 15 seconds, so one stalled request
cannot use up the installer's 120-second retry budget. The checksum still has
to match before anything is signed or verified.
The installer requires this exact certificate identity for hosted admission.

`https://github.com/WasalX/wasalx-platform/.github/workflows/branch-image.yml@refs/heads/main`

The OIDC issuer is `https://token.actions.githubusercontent.com`. Verify both the
signature and `slsaprovenance` attestation for the selected digest, then validate
the predicate's public commit/tree, config digest, workflow SHA and inspection
seal against admission policy. Origin verification alone does not prove source
honesty or release approval. Sigstore verification failure means no admission.

The manifest job also creates one native GitHub build provenance attestation
that covers every digest in `images-manifest.json`. It verifies the bundle's
signer, source commit and exact digest set before uploading the manifest.
RC and stable promotion, the deployment recorder and the DEV agent call
[`attest_release_manifest`](../../scripts/release/image-manifest.sh) before they
admit a manifest. For each exact digest it runs `gh attestation verify` against
GitHub's native attestation and against the Cosign bundle in the registry. Both
must name the main publication workflow, `refs/heads/main` and the manifest's
commit. A missing or mismatched attestation exits 65 and stops the gate. A
transport failure, or a verifier that GitHub CLI could not start, keeps its own
exit status, so the DEV agent can try again.
Commits published before the native attestation was added have none, so these
gates refuse them. An existing release tag keeps the gate from its own commit.

To check one digest by hand:

```sh
gh attestation verify oci://ghcr.io/wasalx/<image>@sha256:<digest> \
  --repo WasalX/wasalx-platform --source-ref refs/heads/main --source-digest <commit> \
  --signer-workflow WasalX/wasalx-platform/.github/workflows/branch-image.yml
```

## Installer hosted-image admission

Staging is not in service under [`staging: none`](../../DELIVERY.md#environments). The staging-specific instructions below apply once `ephemeral` or `persistent` staging is selected.

The optional `admit-hosted` stage admits already loaded images. It never pulls,
loads, builds, replaces or starts a service. Keep the existing local
`preflight -> build -> replace -> smoke` path for local builds.
During image preparation, a confirmed missing image can trigger a candidate build
or a pinned dependency pull. Docker access errors and invalid inspection output
stop the stage. Correct the inspection failure before retrying.

An exited, non-target container with Docker restart policy `no` can be retained
in the replacement preimage even when its Compose hash differs. The private
preimage records both hashes and the suspected Compose reference field families.
Replacement and rollback refuse to target or recreate that container, including
when the drift involves `network_mode` or fields that could not be identified.
A project-wide Compose replacement includes every active service in this check.

After the verify-only gate below passes, run the existing `preflight --capture-preimage` for the exact
candidate/project **without hosted flags**. Retain its private replacement
preimage and rollback tags. Admission requires that existing preimage; capturing
it after overwriting mutable image references loses the original tag custody.
The external preload/transfer procedure remains separately controlled.

Use the release-candidate digest manifest and its asset SHA-256. Choose
`--target dev` for DEV or `--target stg` for staging and pass it with the manifest
and digest on every hosted stage. The DEV handover supplies the manifest and digest.

Before any `docker load` or tag change, run the verify-only gate for the full
catalog. The examples select staging. Substitute `--target dev` on DEV.

```sh
node scripts/release/installer-stages.mjs verify-hosted \
  --env-file /absolute/install.env --project-name <project> --target stg \
  --hosted-images /absolute/evidence/images-manifest.json \
  --hosted-images-sha256 <inventory-file-sha256>
```

This checks that the manifest binds the exact catalog digests attested by the
publication workflow. The gate makes no Docker calls. On nonzero exit, stop
before preloading or changing tags. On success, capture the original preimages
and run the controlled preload.

After preload populates the existing Compose candidate references, run:

```sh
node scripts/release/installer-stages.mjs admit-hosted \
  --env-file /absolute/install.env --project-name <project> --target stg \
  --hosted-images /absolute/evidence/images-manifest.json \
  --hosted-images-sha256 <inventory-file-sha256>
```

Use the same target, manifest and digest for subsequent `replace`, `smoke`,
`release-held`, `rollback-safety` and `rollback` stages. Hosted flags cannot
select `build` or `qualify`. Admission checks the actual loaded configuration
bytes streamed from `docker image save`.
The Engine ID may equal the config digest or manifest digest; it is never used
alone to establish config equality. All images must pass before admission writes
or replacement actions. Source labels remain mandatory.

`hosted-admission-<project>.json` is a distinct `compose-hosted-image-admission`
receipt. Entries are `ADMITTED`, never `BUILT`. It binds the target, inventory
hash, publisher, source, catalog, Compose model/plan, loaded immutable IDs,
and private preimage transaction/hash. Replacement, smoke
and held release validate the bound receipt and compare the currently loaded
image IDs from `docker image inspect` to the admitted IDs before proceeding.
For a held DEV replacement that preserves its activation row, the replacement
postimage records the running Zammad image ID and the version read from Rails.
The stage requires the running container to match the admitted image and the
Rails version to agree with its OCI version label.
Rollback uses the same private custody and original safety fences without
requiring candidate images to remain verifiable. Keep the hosted inventory
present and byte-identical until rollback is no longer needed.
This stage does not qualify live provider behavior, operator acceptance or
production release. Legacy release-bundle, assisted and
historical evidence contracts are unchanged.

### Non-production admission

Admission reads the existing control API migration ledger in a read-only
transaction. The ledger must identify an exact, nonempty prefix of the migrations
in the admitted control API image. Admission checks only later migration files.
The candidate's [reviewed migration ledger](../../scripts/release/migration-reviewed.json)
records each filename, SHA-256, and destructive flag. Admission is held if the
revision is missing or inconsistent, or if a pending file is unlisted, has a
SHA-256 mismatch, or is marked destructive. Replacement rechecks the ledger
before applying changes.
Both targets refuse admission without PostgreSQL and its installed migration ledger.

### Pre-staged registry installs

Run the verify-only gate and transfer the digest manifest as described above.
On the staging host, copy each signed product image and digest-pinned
dependency from the active Compose profiles into the read-only guest registry
without changing its manifest or index bytes. For source digest `sha256:<hex>`,
publish it at `<registry-host>:<port>/staged/<hex>@sha256:<hex>`. The repository
path is keyed by digest so identical manifests need only one staged copy. Keep
any index and its required platform manifests in the registry.

Restrict guest egress to the staging registry. Configure Docker to trust that
registry. For any endpoint other than `localhost:<port>` or `127.0.0.1:<port>`,
include the exact `host:port` in the installer process's
`WASALX_LOCAL_REGISTRY_ALLOWLIST` (comma-separated). Use
`--local-registry <registry-host>:<port>` through preflight, preload, admission,
replacement and smoke. Retain the generated registry Compose overlay beside the
environment file for preimage and rollback checks. Use an environment file unique
to the candidate when its Compose inputs change.

For a [fresh held DEV project](../../scripts/dev-install/README.md#fresh-held-guest-projects),
use the local build path and add `--dev-fresh-held` on replace and smoke. Pass
`--dev-simulator` from preflight through smoke when using the simulator so each
stage uses the same Compose model.

Run `preflight --capture-preimage` with the registry option before preload. Run
`preload-hosted` with the target, manifest, digest and registry option after
capture. It verifies the evidence offline, pulls each exact digest from the
staging registry, and populates the existing product aliases. The installer
rewrites digest-pinned dependency image refs to the staging registry and
validates the loaded registry digests. Replacement uses Compose with pulls and
builds disabled. Pass the registry option with the hosted flags for subsequent
stages that read the Compose model.

The disposable GitHub Actions nightly uses `--target dev --rehearsal-main <sha>`.
It verifies signed bundles with Cosign and an independently provisioned
`--hosted-trusted-root` before its fresh database exists.
The nightly stages the signed product images and pinned dependencies, makes
the registry read-only, blocks public registry access for Docker, and checks the
loaded registry digests and container identity through the existing admission
and smoke stages. It copies the Linux AMD64 manifests plus their original
multi-platform indexes. The smoke stage checks the running Zammad package
against the catalog at the signed image publication's source commit.
Failed smoke checks report a check name or verifier line and a redacted reason.

## Public build inputs and inspection

The add-on build input **`PUBLIC_ADDON_SOURCE`** supplies the source for Zammad and
workspace-configurator. The workflow resolves it from `zammad-addon.json` and
passes JSON with exactly `repository` (an anonymously readable public GitHub
HTTPS repository URL) and `commit` (a full 40-character lowercase commit SHA).
For example, its shape is
`{"repository":"https://github.com/<owner>/<repository>","commit":"<full commit SHA>"}`.
The plan captures the pinned source in the matrix. A malformed value or one
that differs from the pin fails validation. The supplied revision must provide
`zammad-package`, `build/zammad`, Ruby contracts under `tests/`, and `tests/fixtures`,
matching the existing package version/hash in `zammad-addon.json`.
No secret, deploy key or token is supplied to reach the add-on.

The public repository Actions variable **`PUBLIC_CONTACT_EMAIL`** applies only
to the portal build. The owner controls this variable. The workflow does not
modify repository or organization settings. The build receipt and signed
provenance record `contactEmailSha256` as `sha256:<hex>` over the exact UTF-8
input. An unset or empty value records the SHA-256 of the empty string and uses
the portal fallback.
Changing the variable can change the portal digest even when the commit is the
same. The next successful publication of that commit, including a rerun of main
publication, updates `ghcr.io/wasalx/portal:<commit>` to the resulting digest.
Use digest references to retain the previous image for rollback.

The two dependent images carry `LICENSE`, `COPYING` and `THIRD-PARTY-NOTICES`
from that exact source under `/usr/share/licenses/wasalx-zammad-addon/`. The
package version/hash is unchanged; the additional public licence files are
copied separately in the sealed effective Dockerfile.
The inspector checks all three exported file hashes before and after publication.

Build contexts come only from an exact public Git archive. The configurator and
Zammad require anonymous access to the source selected above, using
the existing fetch helper for package/test inputs; the package builder verifies
the expected package hash. Zammad also fetches its pinned add-on inside its
Dockerfile after replacing its original add-on URL/commit with the approved
public tuple in the archived build context. The effective Dockerfile digest and
add-on tuple are recorded in the receipt and attestation. If a configured source
is unavailable anonymously, those builds fail; this workflow supplies no credential
and never publishes private source.

The builder archives with `git -c core.autocrlf=false archive` so host settings
cannot turn LF line endings in the committed source into CRLF in the build context.

Public dependency registries and the reviewed
Dockerfiles remain build inputs. The builder uses the public archive, pinned
inputs and no secret or SSH mounts. Only the main publish lane authenticates
to GHCR to export cache layers and publish images.
Default BuildKit provenance is disabled; the inspected public predicate is
attested explicitly instead.

Cold Wolfi builds use the [shared APK installer](../../infra/docker/full/keycloak/apk-add-with-retry.sh).
It bounds each install attempt and retries once after a short delay on a
temporary fetch error or timeout. Both attempts use the same package
constraints, signature verification and cache-free install. A failed signature
or a pinned version missing from the repository fails at once, because a retry
cannot fix it. Update the pin in that case. Failure logs report the category,
attempt, exit status and APK's own error lines with repository URLs redacted.

The Prometheus build resolves the pinned gRPC module and fetches the command's
dependencies with Go checksum verification before compiling offline. A TLS
handshake timeout during dependency acquisition gets up to two retries after
one and two seconds. A checksum mismatch fails immediately.

The same inspector runs before login/push and after pulling the published digest.
It checks exact labels and environment against public Dockerfile declarations
and the digest-pinned final base, inspects full history and Docker-save config,
verifies every uncompressed layer digest, and scans added layer members/content
for credential material and prohibited configuration paths. Base layers inherit
trust from the pinned public base. Public-source input custody is the primary
privacy boundary; the additional credential scan is not a proof that arbitrary
candidate code or a compromised public dependency cannot disclose information.
Any metadata mismatch, scan finding or mismatch between inspected and published
digests fails publication/admission.
The workflow never connects to or changes a consuming machine.

The content contract admits one publicly distributed demo private key in Cloudflared's
built-in hello-world TLS service, only in `usr/local/bin/cloudflared` for the
`production-cloudflared` image. Its entire PEM content SHA256 is
`17ac4c2ca3deb87202cd2c101d4da9d4f4c0ec3d51a0381729329102b28e61a4`, verified
against `tlsconfig/hello_ca.go` at the public commit pinned in the Dockerfile
for Cloudflared 2026.9.1. Other keys, changed content or a changed source pin
fail closed. No runtime deployment credential is exempted.

Zammad copies `/usr/local` and `/opt/zammad` from its approved public upstream
image. For those copied paths, the inspector resolves only the pinned
`ZAMMAD_BASE_IMAGE`, anonymously streams its OCI layers, verifies the manifest
and every compressed layer digest, and records full PEM hashes at their source
paths. Restricted fixture files additionally require identical whole-file hashes;
directories and links require the same kind and target. Only unchanged public
members at the same copied path are admitted. An
unmatched key, unrelated path, different base pin, invalid manifest or altered
layer fails closed. The receipt seals the resulting public-content map; key
bytes and anonymous registry tokens are never written or logged.
