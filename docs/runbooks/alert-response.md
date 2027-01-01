# Observability runbook

Use the alert's `severity` and `owner` labels to route the incident through WasalX Delivery. The rule files are the source for alert thresholds and hold times. [Compose rules](../../infra/docker/full/prometheus/alerts.yaml) [Helm rules](../../infra/helm/wasalx/files/observability-rules.yaml)

## First response

1. Record the environment, alert name, first firing time in UTC, and deployed commit or release tag. In Prometheus, confirm the alert is firing and check the relevant targets for scrape failures or missing series. The **WasalX Pilot Operations** dashboard shows queue age, latency, delivery exceptions, and infrastructure signals. [Dashboard](../../infra/docker/full/grafana/dashboards/wasalx-pilot.json)
2. Check the affected service through its configured endpoint. Use portal `/api/health`, control API `/health/ready`, and connector worker `/livez` and `/readyz`. A live worker can still be unready. Use its readiness response to identify the failing dependency.
3. Search structured service logs around the alert time by `trace_id` or `request_id` when present. Use the matching sampled trace if available. The shared redactor masks recognized phone fields and phone numbers in free text, including grouped international formats and dotted local numbers. Spaced dates stay visible with ASCII digits, day 01–31, month 01–12, year 1900–2099, single spaces, and no following digit group. Unprefixed 4+7 pairs that start with a nonzero digit and use spaces also stay visible. Keep evidence to system IDs, timestamps, and safe error codes. Review excerpts for sensitive fields before sharing. [Logging and data rules](../../AGENTS.md#data-safety) [Shared redactor](../../packages/observability/src/index.ts)
4. After mitigation, confirm the signal has recovered, the backlog is draining where applicable, and a synthetic journey passes in an authorized environment. If the incident followed a deploy, send the evidence to WasalX Delivery for the environment's [rollback procedure](../../DELIVERY.md#rollback).

## Inbound queue stalled

For `WasalXInboundQueueStalled`, compare inbox age and depth with webhook acceptance and connector readiness. Trace an accepted event through the inbox, worker, and Zammad. Restore the blocked dependency and watch the existing inbox drain. Keep the original event and its deduplication record.

## Outbound queue stalled

For `WasalXOutboundQueueStalled`, compare delivery queue age and depth with worker readiness, provider send errors, and connection state. Check whether jobs are delayed by backoff or blocked on a connection. Restore that dependency and confirm pending deliveries advance. Reconcile any [unknown sends](#unknown-provider-outcome) before retrying.

## Durable work queue stalled

For `WasalXDurableWorkQueueStalled`, break down queue age and depth by `queue`. Compare the affected queue with scheduler heartbeat, worker readiness, and database metrics. Inspect the oldest item's safe state for a blocked lease, scheduled retry, or terminal error. Recover the affected processor and confirm work resumes through its normal lease path.

For `native_projection.failed`, use `projection` to locate the membership or routing worker. The `discovery` phase ends the current pass. The `tenant` phase allows the pass to continue, and `wake` identifies an immediate background operation. After restoring the dependency, confirm eligible work advances on the next scheduled pass and use the existing reconciliation flow for uncertain native effects.

## Inbound latency

For `WasalXInboundLatencySLOBreach`, compare the acceptance-to-Zammad p95 with sample volume and inbox age. Use traces to distinguish inbox wait from ticket or article operation time. Follow [inbound queue stalled](#inbound-queue-stalled) or [Zammad errors](#zammad-errors) based on the slow stage, then confirm p95 recovery under comparable traffic.

## Outbound latency

For `WasalXOutboundLatencySLOBreach`, compare request-to-provider p95 with sample volume and outbox age. Follow a delivery trace to separate queue wait, backoff, and provider call time. Follow [outbound queue stalled](#outbound-queue-stalled) or [provider send errors](#provider-send-errors) based on the slow stage, then confirm p95 recovery under comparable traffic.

## Zammad errors

For `WasalXZammadOperationErrorRateHigh`, check the failing operation and result categories against request volume. Confirm Zammad availability from the connector and look for credential, permission, timeout, or search/storage errors in the matching trace. Verify the affected operation after recovery and check for an existing ticket or article before any replay.

## Provider send errors

For `WasalXProviderSendErrorRateHigh`, group attempts by provider and result and check the affected connections. Check for provider availability, rate limiting, and expired authorization. Let scheduled retries honor backoff for retryable failures. Route ambiguous sends to [unknown provider outcome](#unknown-provider-outcome).

## Worker or session loss

For `WasalXConnectorWorkerMissing`, check that worker instances are running and compare `/livez` with `/readyz`. Check whether readiness probes are reaching the worker because they emit the connector heartbeat. If readiness is healthy and the series is absent, check the application telemetry scrape and collector before restarting workers.

## WAHA worker telemetry missing

For `WasalXWahaWorkerTelemetryMissing`, verify that the connector is ready and that the WAHA registry contains the expected active workers. Check registry probe logs, OTLP export, and Prometheus targets. Confirm worker and engine series reappear after restoring the missing signal.

## WAHA worker unhealthy

For `WasalXWahaWorkerUnhealthy`, use the alert's `worker` and `engine` labels to locate the registry entry. Check recent probe outcomes and the worker's readiness and connectivity from the connector. Restore worker health before any session recovery and use the approved connection lifecycle controls for affected sessions.

## WAHA worker capacity high

For `WasalXWahaWorkerCapacityHigh`, compare active session count with the configured capacity of the labeled worker and check spare capacity on healthy workers for that engine. Escalate to WasalX Delivery for capacity changes. Confirm the assigned session load falls below the alert threshold and existing sessions remain healthy.

When a platform console drain or reactivation loses its response, resubmitting the same values in the open dialog reuses its request key and returns the stored result if the change was applied. A version conflict triggers a worker reload. If that reload fails, reload the page before submitting again.

## Connection action required

For `WasalXConnectionActionRequired`, use the tenant's connection list and safe lifecycle reason to identify the affected connection. Have its authorized administrator complete the requested action and verify the connection returns to `WORKING` before releasing queued work.

## Duplicate spike

For `WasalXDuplicateSuppressionSpike`, compare accepted and duplicate webhook rates and check whether providers are retrying after slow or non-success acknowledgments. Confirm suppression is working by checking that the inbox event produces a single downstream effect. Restore timely acknowledgments and keep the deduplication records.

## Terminal delivery failure

For `WasalXTerminalDeliveryFailure`, open the delivery record using its internal ID and inspect attempt history and the terminal error. Correct the underlying issue or escalate with the safe error code. Use the authorized delivery action only after confirming the recorded outcome permits another send.

## Unknown provider outcome

For `WasalXUnknownProviderOutcome`, compare the delivery attempt with provider receipts or status through authorized tools. Keep the delivery unresolved while evidence is inconclusive. If the provider accepted it, reconcile its status without resending. Use the authorized retry action only when evidence confirms the previous send was not accepted.

## Reauthentication spike

For `WasalXReauthenticationSpike`, compare connection lifecycle events by provider and worker with any recent restart, deploy, or provider incident. If multiple connections share a cause, resolve it before asking administrators to [reauthenticate affected connections](#connection-action-required). Verify they return to service and new reauthentication events subside.

## Authorization anomaly

For `WasalXAuthorizationAnomaly`, correlate denied requests with audit events by time, request ID, and service or role. Check for a permissions or identity configuration regression and escalate suspicious activity through the [security policy](../../SECURITY.md). Keep access controls enforced during triage.

## Provisioning failure

For `WasalXProvisioningTerminalFailure`, identify the failed operation and stage from the provisioner and workspace controller. Check workspace-provider readiness and the relevant operator or dependency. Retain partial resources and send the recorded stage to the provisioning owner for recovery through the normal reconciliation path.

For `NOTION_OAUTH_RECOVERY_PENDING`, refresh the tenant's Connections view and use the integration ID to check its audit and secret cleanup task. A committed activation remains connected. If the callback could not abort an incomplete setup, the scheduled secret cleanup worker retires the aged stage after one hour and retries eligible deletions through its outbox. Keep OAuth codes, state values and secret references out of support records. Reconnect a working connection to the same workspace. Reconnecting a revoked connection creates a fresh binding, which an administrator can select when qualifying its routing source.

## Privacy failure

For `WasalXPrivacyTerminalFailure`, inspect the authorized job and audit history by ID for the failed scope, dependency, and any legal hold. Route to the privacy owner before further action. Preserve job evidence and verify the resulting state through the supported workflow.

`wasalx_privacy_job_total` with `result=lease_lost` records a checked lease mismatch and is metric-only.

## Privacy failure persistence

`WasalXPrivacyFailurePersistenceFailed` alerts on an increase in `wasalx_privacy_job_total` with `result=persistence_failed`. The worker could not confirm the failure-state write. Find the `privacy.failure_persistence_failed` entry and use the tenant ID, privacy job ID and error code to inspect the authorized job. Check database availability and verify stuck work recovers through normal lease expiry and reacquisition. Route the incident to the privacy owner.

## Media quarantine spike

For `WasalXMediaQuarantineSpike`, compare quarantine reason codes with media traffic and scanner or object-storage readiness. Determine whether detection increased or a dependency is failing. Keep quarantined media isolated and confirm scanning and quarantine rates normalize after mitigation.

## Unresolved statement source write

If a statement source write remains unresolved, inspect the admitted attempt in the authorized statement view. Use the existing reconciliation action when terminal storage evidence confirms the outcome. The write fence prevents a second upload from starting while settlement is unresolved.

## Database saturation

For `WasalXDatabasePoolSaturated`, compare waiting, active, and idle connections by pool. Check PostgreSQL readiness, lock and query timings, and recent worker concurrency changes. Restore the bottleneck with the database owner and confirm waiters and affected queues drain.

## Dependency unavailable

For `WasalXDependencyUnavailable`, use the alert's `component` and `dependency` labels to locate the failing readiness check. Check the component's readiness and the dependency from that component's network, then verify both readiness and the gauge return to healthy.

## Search saturation

For `WasalXSearchClusterRed`, confirm Elasticsearch health and inspect unassigned primary shards, node availability, and storage pressure. Follow [search disk low](#search-disk-low) if capacity is the cause. Escalate allocation or recovery decisions to the search owner and confirm primary shards and Zammad search recover.

## Search disk low

For `WasalXSearchDiskLow`, identify the Elasticsearch node and volume with low free space. Compare disk usage with index growth and allocation status. Have the storage owner restore headroom through approved capacity or retention procedures, then verify free space, shard allocation, and query recovery.

## Object storage saturation

For `WasalXObjectStorageLow`, determine whether MinIO usable capacity or the assisted-alpha backing filesystem fired. Identify the affected storage pool or volume and check for recent growth or a degraded node. Use approved capacity or retention procedures and verify free space and object access recover.

## Object storage node offline

For `WasalXObjectStorageNodeOffline`, identify the member reported offline. Check MinIO readiness, cluster quorum, and the member's network and volume health. Restore it through the storage owner's recovery path and verify member health and object access.

## Redis memory high

For `WasalXRedisMemoryHigh`, compare used memory with configured maxmemory and check evictions, rejected writes, and affected client readiness. Identify the workload driving growth and have the Redis owner restore headroom. Keep active session and queue data intact.

## Collector export failure

For `WasalXCollectorExportFailure`, check collector readiness, exporter error logs, queue pressure, and downstream availability. Compare Prometheus target health with the presence of current application metrics and sampled traces. Restore export connectivity and confirm failed-export rates fall and fresh telemetry reaches the backend.

`observability.shutdown.failed` means the Node SDK could not confirm its last telemetry flush. Correlate the event with collector health around process exit.

## Alert delivery verification

After an authorized monitoring update, check that Prometheus loaded the expected rule files. The Helm chart renders a `PrometheusRule` for the standard profile and a ConfigMap for assisted alpha. For assisted alpha, also check that Prometheus loads the ConfigMap's rules file. Set `observability.prometheusRule.runbookBaseUrl` to the published runbook page when overriding the default, and preserve the headings used by the rule links. [Helm values](../../infra/helm/wasalx/values.yaml)

Full Compose and the DEV installer default to `local-operations`, which groups alerts without sending notifications. To deliver firing and resolved alerts, set `ALERTMANAGER_DEFAULT_RECEIVER=platform-webhook` and inject `ALERTMANAGER_WEBHOOK_URL` at runtime. Use an HTTP(S) relay reachable on the internal `observability` network. Use a DNS name or IPv4 address, an optional port, and a URL-encoded path and query. Keep credentials out of the URL and repository. Unknown receivers and missing or malformed webhook settings stop startup.

Recreate Alertmanager after changing settings. The [Compose entrypoint](../../infra/docker/full/alertmanager/start.sh) writes the selected webhook URL to a private temporary file for Alertmanager's native `url_file` setting. Check readiness and confirm the running route with `amtool config routes test --alertmanager.url=http://127.0.0.1:9093 alertname=Startup` inside the container. In an authorized non-production environment, send a synthetic alert through the same route to verify delivery to WasalX Delivery, the runbook link, and recovery. Record the results with the deployment evidence. [Compose receiver](../../infra/docker/full/alertmanager/alertmanager.yaml) [Deployment records](../../DELIVERY.md#deploys)

## Webhook SLO burn rate

Route `WasalXWebhookSLOBurnRateHigh` (`severity=critical`, `owner=platform`) to the platform team through WasalX Delivery. [Verify the configured receiver](#alert-delivery-verification). The alert fires after five minutes of sustained burn across either the 5-minute and 1-hour pair or the 30-minute and 6-hour pair.

Compare the control API's `wasalx_webhook_accepted_total` and `wasalx_webhook_rejected_total` rates by `provider` and `reason`. WAHA reports the specific rejection reason once, falling back to the HTTP status class for unclassified failures. Duplicates are counted separately. Rejected-only traffic means 100% errors and accepted-only traffic means 0%. A missing ratio means no measurable traffic in that window. If traffic is expected, check the collector and scrape target before assuming recovery.

Inspect signature, route and dependency errors for the affected providers. Confirm accepted events resume and neither window pair still meets the burn condition before resolving.

## Ticket operation SLO burn rate

For `WasalXTicketOperationSLOBurnRateHigh`, inspect the ticket-operation result counters and Zammad readiness by operation type. Correlate failures with database saturation, authentication, and recent connector changes. Stop repeated retries when the dependency is unavailable, correct the failing boundary, and verify the short and long windows recover.

## Provider send SLO burn rate

For `WasalXProviderSendSLOBurnRateHigh`, compare failed and succeeded provider-send counters by provider and result code. Reconcile unknown outcomes before retrying and check provider health, credentials, and rate limits. Confirm successful sends and both burn-rate windows recover.

## Prometheus dead man switch

`WasalXPrometheusDeadManSwitch` is expected to fire continuously so the notification path can prove Prometheus is evaluating rules. If the receiver does not observe it, check Prometheus readiness, rule-load errors, Alertmanager connectivity, and the configured receiver. Send a synthetic resolved alert after restoring the path.

## Certificate expiring soon

Route `WasalXCertificateExpiringSoon` to **platform** as a warning. A verified chain has less than 30 days remaining for 15 minutes. Look up the origin privately by `wasalx_tls_scope` (release namespace/name) and `wasalx_tls_target` (configured ID). Check the earliest expiry across the chain, rotate with the owning provider and verify `probe_ssl_earliest_cert_expiry` is beyond 30 days. Keep certificate material and endpoint details out of incident records.

## Certificate probe failed

Route `WasalXCertificateProbeFailed` to **platform** as critical. For five minutes a configured target has had no successful TLS observation. Check the matching scope and target in the `wasalx-tls` job.

1. Confirm `wasalx:tls:expected` is 1 for each configured ID. Missing expectations indicate the PrometheusRule was not selected or evaluated. Check rule health and the dead man switch separately.
2. If `up` is absent, check Probe selection and discovery. For `up=0`, check exporter reachability, module availability and scrape timeout.
3. For absent or zero `probe_success`, check DNS, egress, hostname, chain trust and the HTTPS response. An absent, zero or expired `probe_ssl_earliest_cert_expiry` also fails the observation. Restore the endpoint and confirm `up=1`, `probe_success=1` and a future `wasalx:tls:verified_expiry_seconds` for that ID.

**Opt in on standard Helm only.** Empty targets (default), assisted alpha and Compose have no TLS probes or expectations. Install the Prometheus Operator Probe and PrometheusRule CRDs. Select both resources in `observability.prometheusRule.namespace` using the chart's rule labels. Verify both are evaluated by the same Prometheus instance with visibility of all targets (use an unsharded instance). Supply an internal blackbox exporter reachable only by authorized scrapers. Restrict its egress to approved targets and DNS. The chart does not install the exporter.

Configure the exporter with a verified HTTPS module for origins returning 2xx at the root. Disable redirects so the certificate belongs to the intended endpoint. Supply any required private CA through the exporter's trust store.

```yaml
modules:
  wasalx_tls:
    prober: http
    timeout: 8s
    http:
      fail_if_not_ssl: true
      follow_redirects: false
```

Set Helm values with up to 32 non-sensitive IDs and HTTPS origins only (optional port, no credentials, paths, queries or fragments). The exporter address and origins are visible in cluster configuration and target discovery. Only the ID replaces the URL in the stored instance label. The scrape retains just success and earliest expiry from the exporter.

```yaml
observability:
  enabled: true
  prometheusRule:
    enabled: true
  tlsProbes:
    exporterHost: blackbox.monitoring.svc
    exporterPort: 9115
    module: wasalx_tls
    targets:
      edge: https://edge.example.test
```

## Backup observation missing

Route all three control backup alerts to Platform through WasalX Delivery (`severity=critical`, `owner=platform`). Use the alert's `namespace` and `cronjob`. With monitoring and control backup enabled, Helm declares `wasalx:control_backup:expected` for the release namespace in both rule formats. Compose and releases without scheduled control backups declare no target.

`WasalXBackupObservationMissing` means the target has lacked creation or active-count data for five minutes. Check the CronJob exists, then check the environment's kube-state-metrics scrape, resource filters and permissions. Prometheus must scrape the [CronJob](https://github.com/kubernetes/kube-state-metrics/blob/v2.17.0/internal/store/cronjob.go) and [Job](https://github.com/kubernetes/kube-state-metrics/blob/v2.17.0/internal/store/job.go) collectors for this cluster, preserving the resource `namespace`, `cronjob`, `job_name` and owner labels. Verify `kube_cronjob_created` and `kube_cronjob_status_active` for this target. The exporter omits `kube_cronjob_status_last_schedule_time` and `kube_cronjob_status_last_successful_time` until the corresponding events occur. Confirm both appear after a successful scheduled run.

## Backup observation failed

`WasalXBackupObservationFailed` means a scheduled run ended without verified completion for five minutes. Inspect the CronJob status, Job conditions and the backup process's safe error code. A failed Job alone cannot identify the cause. Check scheduling, staging, database access and object storage. For protection errors inspect versioning, encryption and lifecycle evidence. Preserve artifacts and keep receipts private.

The `control-backup` process checks protection before dumping and after archive readback, then verifies the stored manifest. A successful scheduled Job advances the CronJob success time. An idle schedule newer than that success or a terminal `kube_job_failed{condition="true"}` joined to `kube_job_created` and `kube_job_owner` keeps the failure visible. Retained Jobs and the last two hours of finished attempts cover the next running Job. Confirm a newer scheduled success and its verified receipt before closing. A standalone one-off check cannot establish scheduled recovery.

## Backup stale

`WasalXBackupStale` fires after 15 minutes beyond the 26-hour freshness objective. Compare `wasalx:control_backup:last_success_timestamp_seconds` with UTC now. Before the first success the window starts at CronJob creation. Check for suspension, missed schedules and failed runs. Restore the schedule or failed dependency and prove a fresh manifest and a restorable artifact using the [backup and restore runbook](control-plane-backup-restore.md). A verified Job records protection at backup time only. Continue the separate restore rehearsals.

## Notification delivery failure

`WasalXNotificationDeliveryFailure` watches `wasalx_notification_email_total` for new or increasing `retrying` and `terminal` failures over 15 minutes, with a five-minute hold. Planned deferrals (`email_delivery_deferred`), stale leases and successful sends are excluded. Inspect `reason` and the mailer's `notification_mailer.delivery_finished` logs. After a monitoring gap, confirm the first observed count is recent. Check provider readiness and retry limits, then verify a synthetic delivery without replaying an uncertain send.

## Notification queue stalled

`WasalXNotificationQueueStalled` fires when `wasalx_work_queue_age_seconds{queue="notification_email"}` exceeds 300 seconds for ten minutes. The connector worker samples PostgreSQL even when the mailer is down. Compare `wasalx_queue_depth` for the same queue. Age starts when a pending job or retry becomes due, or when a send lease expires. Check the sampler, mailer readiness, HTTPS notification template and provider latency. Restore normal processing and verify age and depth return to zero. Reconcile expired sends with the provider before any resend.
