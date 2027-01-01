import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  WEBHOOK_ALERT_FAILURES,
  WEBHOOK_LOG_DAYS,
  WEBHOOK_RETRY_SECONDS,
  WEBHOOK_SECRET_PREFIX,
} from "../../../packages/core/src/developer-api.js";
import type { NotificationKind } from "../../../packages/core/src/notifications.js";
import { ResponseLimitError, safeHttpsRequest } from "./bot-action.js";
import type { SecretResolver } from "./secrets.js";

const DRAIN_LIMIT = 100;
const CONCURRENCY = 5;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 65_536;

export type WebhookJob = {
  id: string;
  endpointId: string;
  revision: string;
  probe: boolean;
  eventId: string;
  url: string;
  body: string;
  attempts: number;
};
export type WebhookOutcome = {
  delivered: boolean;
  responseStatus: number | null;
  errorCode: string | null;
  durationMs: number;
};

export class WebhookDeliveryRepository {
  constructor(private readonly pool: Pool) {}

  claim(tenantId: string, leaseId: string, limit = CONCURRENCY) {
    return this.tenant(tenantId, async (client) => {
      // Read leases in a fresh snapshot after locking, including concurrent claims that just committed.
      const locked = await client.query<{ id: string }>(
        `SELECT id FROM webhook_endpoints WHERE tenant_id=$1 AND state='ACTIVE'
          AND (circuit_state='CLOSED' OR circuit_retry_at<=now()) FOR NO KEY UPDATE SKIP LOCKED`, [tenantId]);
      if (!locked.rowCount) return [];
      return (
        await client.query<{
          id: string;
          endpoint_id: string;
          event_id: string;
          url: string;
          body: string;
          attempts: number;
          revision: string;
          probe: boolean;
        }>(
          `WITH eligible AS MATERIALIZED (
          SELECT id,url,circuit_revision AS revision,circuit_state<>'CLOSED' AS probe,
            greatest(1,failure_threshold-consecutive_failures) AS remaining
          FROM webhook_endpoints endpoint WHERE tenant_id=$1 AND id=ANY($4::uuid[])
            AND NOT EXISTS (
              SELECT 1 FROM webhook_deliveries active WHERE active.tenant_id=$1 AND active.endpoint_id=endpoint.id
                AND active.state='SENDING' AND active.lease_expires_at>now()
            )
        ), candidate AS MATERIALIZED (
          SELECT job.id,endpoint.id AS endpoint_id,endpoint.url,endpoint.revision,endpoint.probe
          FROM eligible endpoint CROSS JOIN LATERAL (
            SELECT id,available_at FROM webhook_deliveries
            WHERE tenant_id=$1 AND endpoint_id=endpoint.id AND
              ((state='PENDING' AND available_at<=now()) OR (state='SENDING' AND lease_expires_at<=now()))
            ORDER BY available_at,id LIMIT CASE WHEN endpoint.probe THEN 1 ELSE least($3::integer,endpoint.remaining) END
            FOR UPDATE SKIP LOCKED
          ) job ORDER BY job.available_at,job.id LIMIT $3
        ), probes AS (
          UPDATE webhook_endpoints SET circuit_state='HALF_OPEN',circuit_retry_at=now()+interval '2 minutes'
          WHERE tenant_id=$1 AND id IN (SELECT endpoint_id FROM candidate WHERE probe)
        )
        UPDATE webhook_deliveries delivery SET state='SENDING',attempts=delivery.attempts+1,lease_id=$2,
             lease_expires_at=now()+interval '2 minutes',last_attempt_at=now()
        FROM candidate WHERE delivery.tenant_id=$1 AND delivery.id=candidate.id
        RETURNING delivery.id,delivery.endpoint_id,delivery.event_id,candidate.url,candidate.revision,candidate.probe,
          delivery.payload::text AS body,delivery.attempts`,
          [tenantId, leaseId, limit, locked.rows.map(row => row.id)],
        )
      ).rows.map((row): WebhookJob => ({
        id: row.id,
        endpointId: row.endpoint_id,
        revision: row.revision,
        probe: row.probe,
        eventId: row.event_id,
        url: row.url,
        body: row.body,
        attempts: row.attempts,
      }));
    });
  }

  secretReferences(tenantId: string, endpointId: string) {
    return this.tenant(tenantId, async (client) =>
      (
        await client.query<{ secret_reference: string }>(
          `SELECT secret_reference FROM webhook_signing_secrets
        WHERE tenant_id=$1 AND endpoint_id=$2 AND (expires_at IS NULL OR expires_at>now()) ORDER BY expires_at NULLS FIRST`,
          [tenantId, endpointId],
        )
      ).rows.map((row) => row.secret_reference),
    );
  }

  finish(
    tenantId: string,
    leaseId: string,
    job: WebhookJob,
    outcome: WebhookOutcome,
  ) {
    const retry = outcome.delivered
      ? undefined
      : WEBHOOK_RETRY_SECONDS[job.attempts - 1];
    const state = outcome.delivered
      ? "SUCCEEDED"
      : retry === undefined
        ? "DEAD_LETTER"
        : "PENDING";
    return this.tenant(tenantId, async (client) => {
      // Lock in the same order as replay. A reset or address change fences older health updates.
      const endpoint = (await client.query<{
        failures: number; url: string; revision: string; circuit_state: string; failure_threshold: number;
      }>(`SELECT consecutive_failures AS failures,url,circuit_revision AS revision,circuit_state,failure_threshold
          FROM webhook_endpoints WHERE tenant_id=$1 AND id=$2 FOR NO KEY UPDATE`,
        [tenantId, job.endpointId])).rows[0];
      if (!endpoint) return;
      const saved = await client.query(
        `UPDATE webhook_deliveries SET state=$4,lease_id=NULL,lease_expires_at=NULL,
          available_at=CASE WHEN $4='PENDING' THEN now()+make_interval(secs=>$5) ELSE available_at END,
          dead_lettered_at=CASE WHEN $4='DEAD_LETTER' THEN now() END,
          dead_letter_reason=CASE WHEN $4='DEAD_LETTER' THEN coalesce($7,'MAX_RETRIES_EXHAUSTED') END,
          completed_at=CASE WHEN $4='PENDING' THEN NULL ELSE now() END,response_status=$6,error_code=$7,duration_ms=$8
        WHERE tenant_id=$1 AND id=$2 AND state='SENDING' AND lease_id=$3 AND lease_expires_at>clock_timestamp()`,
        [
          tenantId,
          job.id,
          leaseId,
          state,
          retry ?? 0,
          outcome.responseStatus,
          outcome.errorCode,
          outcome.durationMs,
        ],
      );
      if (saved.rowCount !== 1) return;
      const current = endpoint.revision === job.revision &&
        endpoint.circuit_state === (job.probe ? "HALF_OPEN" : "CLOSED");
      const open = !outcome.delivered && (job.probe || endpoint.failures + 1 >= endpoint.failure_threshold);
      await client.query(
        `UPDATE webhook_endpoints SET
          delivered_count=delivered_count+$3::boolean::integer,failed_count=failed_count+(NOT $3)::integer,
          last_duration_ms=$4,last_success_at=CASE WHEN $3 THEN now() ELSE last_success_at END,
          last_failure_at=CASE WHEN $3 THEN last_failure_at ELSE now() END,
          consecutive_failures=CASE WHEN NOT $5 THEN consecutive_failures WHEN $3 THEN 0 ELSE consecutive_failures+1 END,
          circuit_state=CASE WHEN NOT $5 THEN circuit_state WHEN $6 THEN 'OPEN' ELSE 'CLOSED' END,
          circuit_opened_at=CASE WHEN NOT $5 THEN circuit_opened_at WHEN $6 THEN now() END,
          circuit_retry_at=CASE WHEN NOT $5 THEN circuit_retry_at WHEN $6 THEN now()+make_interval(secs=>circuit_cooldown_seconds) END
        WHERE tenant_id=$1 AND id=$2`,
        [tenantId, job.endpointId, outcome.delivered, outcome.durationMs, current, open],
      );
      if (!current) return;
      // Only the try that reaches the limit alerts staff, so a long outage is one alert.
      if (
        !outcome.delivered &&
        endpoint.failures + 1 === WEBHOOK_ALERT_FAILURES
      )
        await client.query("SELECT app.raise_notification($1,$2,$3::jsonb)", [
          "webhook.failing" satisfies NotificationKind,
          job.endpointId,
          JSON.stringify({ host: new URL(endpoint.url).hostname }),
        ]);
      else if (outcome.delivered && (job.probe || endpoint.failures >= WEBHOOK_ALERT_FAILURES))
        await client.query("SELECT app.resolve_notification($1,$2)", [
          "webhook.failing" satisfies NotificationKind,
          job.endpointId,
        ]);
    });
  }

  purge(tenantId: string) {
    return this.tenant(tenantId, async (client) => {
      await client.query(
        `DELETE FROM webhook_deliveries WHERE tenant_id=$1 AND id IN (
        SELECT id FROM webhook_deliveries WHERE tenant_id=$1 AND completed_at<now()-make_interval(days=>$2) LIMIT 1000)`,
        [tenantId, WEBHOOK_LOG_DAYS],
      );
    });
  }

  private async tenant<T>(
    tenantId: string,
    operation: (client: PoolClient) => Promise<T>,
  ) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenantId,
      ]);
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

export class WebhookSender {
  constructor(
    private readonly repository: Pick<
      WebhookDeliveryRepository,
      "claim" | "secretReferences" | "finish" | "purge"
    >,
    private readonly secrets: SecretResolver,
    /** Resolves the name, refuses any non-public address, connects to the address it checked, and follows no redirect. */
    private readonly request: typeof safeHttpsRequest = safeHttpsRequest,
  ) {}

  async drainTenant(tenantId: string) {
    let sent = 0;
    // Lease only immediately runnable sends. Recheck the circuit after every wave.
    while (sent < DRAIN_LIMIT) {
      const leaseId = randomUUID();
      const jobs = await this.repository.claim(tenantId, leaseId, Math.min(CONCURRENCY, DRAIN_LIMIT - sent));
      if (!jobs.length) break;
      const secrets = new Map<string, Promise<string[]>>();
      await Promise.all(jobs.map(async job => {
        let keys = secrets.get(job.endpointId);
        if (!keys) {
          keys = this.signingSecrets(tenantId, job.endpointId);
          secrets.set(job.endpointId, keys);
        }
        await this.repository.finish(tenantId, leaseId, job, await this.send(job, keys));
      }));
      sent += jobs.length;
    }
    await this.repository.purge(tenantId);
    return { sent };
  }

  private async signingSecrets(tenantId: string, endpointId: string) {
    const references = await this.repository.secretReferences(
      tenantId,
      endpointId,
    );
    if (!references.length)
      throw new Error("Webhook signing secret is missing");
    return Promise.all(
      references.map(async (reference) => {
        const { hmacKey } = await this.secrets.resolve(reference, {
          kind: "webhook-endpoint",
          tenantId,
          endpointId,
        });
        if (!hmacKey?.startsWith(WEBHOOK_SECRET_PREFIX))
          throw new Error("Webhook signing secret is invalid");
        return hmacKey;
      }),
    );
  }

  private async send(
    job: WebhookJob,
    keys: Promise<string[]>,
  ): Promise<WebhookOutcome> {
    const started = Date.now();
    const failed = (
      errorCode: string,
      responseStatus: number | null = null,
    ): WebhookOutcome => ({
      delivered: false,
      responseStatus,
      errorCode,
      durationMs: Date.now() - started,
    });
    let headers: Record<string, string>;
    try {
      const timestamp = Math.floor(started / 1_000);
      headers = {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(job.body)),
        "user-agent": "WasalX-Webhooks/1",
        "webhook-id": job.eventId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": (await keys)
          .map((key) => signWebhook(key, job.eventId, timestamp, job.body))
          .join(" "),
      };
    } catch {
      return failed("SIGNING_UNAVAILABLE");
    }
    try {
      const { status } = await this.request(
        new URL(job.url),
        "POST",
        headers,
        job.body,
        TIMEOUT_MS,
        MAX_RESPONSE_BYTES,
      );
      // The answer's text is never stored: it could hold anything.
      return status >= 200 && status < 300
        ? {
            delivered: true,
            responseStatus: status,
            errorCode: null,
            durationMs: Date.now() - started,
          }
        : failed(
            status >= 300 && status < 400
              ? "REDIRECT_NOT_FOLLOWED"
              : "HTTP_ERROR",
            status >= 100 && status <= 599 ? status : null,
          );
    } catch (error) {
      if (error instanceof ResponseLimitError)
        return failed("RESPONSE_TOO_LARGE");
      if (error instanceof Error && error.name === "AbortError")
        return failed("TIMED_OUT");
      if (error instanceof Error && error.message.includes("public addresses"))
        return failed("ADDRESS_NOT_PUBLIC");
      return failed("CONNECTION_FAILED");
    }
  }
}

/** Standard Webhooks (standardwebhooks.com), so receivers can use its ready-made libraries. */
export function signWebhook(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
) {
  const key = Buffer.from(secret.slice(WEBHOOK_SECRET_PREFIX.length), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}
