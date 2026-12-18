# Control-plane backup and restore

The [Helm backup job](../../infra/helm/wasalx/templates/control-plane-backup.yaml) writes versioned PostgreSQL custom archives and integrity manifests to the configured encrypted S3-compatible bucket. The [quarterly restore timer](../../scripts/dr/wasalx-control-plane-restore.timer) uses that bucket to rehearse recovery into a disposable database. Start with an isolated deployment and synthetic data.

The Compose DEV installer takes local snapshots for deploy rollback. Scheduled object-backed DEV backups are tracked in [#227](https://github.com/WasalX/wasalx-platform/issues/227).

## Verify the backup

1. Deploy through the approved environment gate with `controlPlaneBackup.enabled=true`. Use the release's digest-pinned workspace-configurator image and the backup values from the [chart](../../infra/helm/wasalx/values.yaml). The production Terraform configuration already enables the job. Use encrypted staging storage, a versioned bucket with the configured lifecycle and encryption, and explicit egress to the database and bucket. Keep credentials in the environment's secret store.
2. Configure a dedicated database backup login with read access to the control-plane database, including rows covered by forced row-level security. Scope backup storage credentials to the environment's control-plane backup prefix and the bucket protection checks. Keep production and rehearsal sources in separate buckets.
3. Confirm the CronJob is active, check its schedule and time zone, and verify no backup job is running before starting a one-off. On the approved Kubernetes context and namespace, create and inspect a uniquely named job.

   ```bash
   job="wasalx-control-backup-check-$(date -u +%Y%m%d%H%M%S)"
   kubectl --context "$context" --namespace "$namespace" get cronjob wasalx-control-backup
   kubectl --context "$context" --namespace "$namespace" create job "$job" --from=cronjob/wasalx-control-backup
   kubectl --context "$context" --namespace "$namespace" wait --for=condition=complete --timeout=55m "job/$job"
   kubectl --context "$context" --namespace "$namespace" logs "job/$job"
   ```

4. Retain the successful job receipt privately. Verify that it reports `SUCCEEDED` and `readback_verified: true`, with an object version for both the archive and the manifest. Record sanitized evidence of one successful scheduled run under [Production backup and restore evidence](../../DELIVERY.md#production-backup-and-restore-evidence).

## Rehearse recovery

The [quarterly CI rehearsal](../../.github/workflows/control-plane-restore.yml) applies the full control API migration set to a disposable source database and restores its archive into a second, network-isolated PostgreSQL container on a GitHub-hosted runner. It also runs for pull requests that change the rehearsal. The CI result covers archive verification, schema and forced row-level security checks, and removal of the disposable restore target. Record the first object-backed DEV restore and the host timer readback using the steps below.

1. On the approved isolated Linux recovery host, stage the reviewed checkout, Node.js 22.23.4 or newer (see [package.json](../../package.json)), util-linux `flock` and AWS CLI v2. Pre-pull the [pinned PostgreSQL image](../../scripts/dr/rehearse-postgres-restore.mjs) into the Docker engine at `/run/docker.sock`. Use encrypted storage for the service cache and Docker data. Create the dedicated `wasalx-restore` account with access to that Docker engine. For client-envelope backups, install `age` and `age-keygen` and make the matching identity file readable only to the restore account.
2. Set `BACKUP_S3_BUCKET`, `BACKUP_S3_ENDPOINT` and `BACKUP_S3_REGION` in the service's root-owned environment file at `/etc/wasalx/control-plane-restore.env`. Set `BACKUP_AGE_IDENTITY` to the protected identity file path for client-envelope backups. Configure the AWS CLI credential chain on the host for the service account. Grant read-only listing for the control-plane prefix, reads for manifests and reads for versioned archives, with KMS decryption where required. Configure the trusted CA for private S3 endpoints.
3. Have the Shared Resources Lead confirm any previous drill has stopped and stage the matching units and scripts together. If the reviewed checkout or Node.js lives at a different path, set the service's `WorkingDirectory` or `ExecStart` in a host drop-in. Verify the loaded unit and run the first drill before activating the timer.

   ```bash
   sudo install -m 0644 scripts/dr/wasalx-control-plane-restore.{service,timer} /etc/systemd/system/
   sudo systemd-analyze verify /etc/systemd/system/wasalx-control-plane-restore.{service,timer}
   sudo systemctl daemon-reload
   systemctl cat wasalx-control-plane-restore.service
   sudo systemctl start wasalx-control-plane-restore.service
   sudo systemctl show wasalx-control-plane-restore.service -p Result -p ExecMainStatus -p ExecMainStartTimestamp -p ExecMainExitTimestamp
   sudo journalctl -u wasalx-control-plane-restore.service -n 20 --no-pager
   ```

4. Match the journal's backup ID, manifest version and archive version to the backup receipt. Retain the evidence JSON path printed by the service and verify that it reports `PASSED`, the matching manifest and archive digests, the restored schema checks, and a destroyed, network-isolated target. Capture its SHA-256, UTC start and finish, and restore duration. After Delivery accepts that evidence and authorizes the recurring run, enable the timer and read back its state and next firing. Record the sanitized first successful rehearsal, timer readback, and each quarterly result under [Production backup and restore evidence](../../DELIVERY.md#production-backup-and-restore-evidence). Route a failed service or a missed quarterly run to Delivery.

   ```bash
   sudo systemctl enable --now wasalx-control-plane-restore.timer
   systemctl is-enabled wasalx-control-plane-restore.timer
   systemctl list-timers --all wasalx-control-plane-restore.timer
   ```

The service selects the last manifest key in lexicographic order. The [backup writer](../../services/workspace-configurator/src/backup-runtime.ts) prefixes each filename with the backup's UTC start timestamp, so keep the original object names. The selected manifest must be within the [backup freshness objective](../../scripts/dr/contracts.mjs). The service verifies the artifact version and digest before starting PostgreSQL.

The service and direct runner use the same host-local lock and Docker socket. Run either entrypoint as `wasalx-restore`, with the unit's private state and cache directories provisioned at their standard locations. Leave the lock file in place. A concurrent invocation fails without touching the active drill. Each drill persists its ownership record before allocating Docker resources. It verifies the container's UUID, name, purpose, full ID and data mount, then removes the container and its labeled PostgreSQL volume by their exact identities. Cleanup checks that both are gone. The service also removes that drill's scratch directory. Cleanup must finish before a successful receipt can be written.

An interrupted drill or failed cleanup leaves a pending ownership record in the private state directory and blocks new drills. Check the journal and the pending record, confirm the old drill and its Docker commands have stopped, then run the scoped recovery as `wasalx-restore` from the reviewed checkout using the recorded drill UUID.

```bash
node scripts/dr/rehearse-postgres-restore.mjs --cleanup-interrupted "$rehearsal_id"
```

Recovery uses the same lock and refuses a stale UUID, a malformed record, or ambiguous ownership. If volume allocation or container creation was interrupted before the resource was observed, an empty inventory leaves the drill pending because the engine may still register it. Recover the scoped resource when it appears. When the recorded container is already gone, recovery can still verify and remove its recorded volume. If ownership or creation cannot be resolved, escalate to Delivery and Servers with the record intact. Keep archive contents, identities, host paths and raw logs in private custody.

## Assemble the disaster recovery readiness report

From the reviewed checkout, use [the readiness CLI](../../scripts/dr/check-readiness.mjs) to assemble the report from the target environment's evidence. Collect fresh PostgreSQL point-in-time recovery (PITR) and object protection evidence from the live environment using the [evidence contracts](../../scripts/dr/contracts.mjs). Set `evidence_dir` to a private directory containing the JSON files shown below, including `active-tenants.json` with a `tenantIds` array of active tenant UUIDs. Put the backup manifests and restore rehearsal evidence for the control plane and active tenants in the two indicated directories as `.json` files.

```bash
node scripts/dr/check-readiness.mjs \
  --pitr-evidence "$evidence_dir/pitr.json" \
  --object-protection-evidence "$evidence_dir/object-protection.json" \
  --active-tenants "$evidence_dir/active-tenants.json" \
  --backup-manifests "$evidence_dir/backup-manifests" \
  --restore-evidence "$evidence_dir/restore-evidence" \
  --stage pilot \
  --output "$evidence_dir/readiness.json"
```

The default stage is `pilot`. Use `--stage commercial` to apply the commercial restore rehearsal freshness objective. The CLI prints JSON to standard output and optionally writes a copy to a new file when `--output` is supplied. Treat the check as passed only when it exits zero and reports `READY`. Exit code `2` means `BLOCKED`. Review the report's `issues` before rerunning. Keep the evidence and report private.
