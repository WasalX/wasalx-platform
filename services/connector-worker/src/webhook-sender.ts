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

const BATCH_SIZE = 20;
const MAX_BATCHES = 5;
const CONCURRENCY = 5;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 65_536;

export type WebhookJob = {
  id: string;
  endpointId: string;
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

  /** Skipping locked rows lets workers share a workspace; the lease outlasts the slowest batch. */
  claim(tenantId: string, leaseId: string) {
    return this.tenant(tenantId, async (client) =>
      (
        await client.query<{
          id: string;
          endpoint_id: string;
          event_id: string;
          url: string;
          body: string;
          attempts: number;
        }>(
          `WITH candidate AS (
        SELECT delivery.id,endpoint.url FROM webhook_deliveries delivery
          JOIN webhook_endpoints endpoint ON endpoint.tenant_id=delivery.tenant_id AND endpoint.id=delivery.endpoint_id AND endpoint.state='ACTIVE'
         WHERE delivery.tenant_id=$1 AND ((delivery.state='PENDING' AND delivery.available_at<=now())
           OR (delivery.state='SENDING' AND delivery.lease_expires_at<now()))
         ORDER BY delivery.available_at,delivery.id LIMIT $3 FOR UPDATE OF delivery SKIP LOCKED)
      UPDATE webhook_deliveries delivery SET state='SENDING',attempts=delivery.attempts+1,lease_id=$2,
             lease_expires_at=now()+interval '2 minutes',last_attempt_at=now()
        FROM candidate WHERE delivery.tenant_id=$1 AND delivery.id=candidate.id
      RETURNING delivery.id,delivery.endpoint_id,delivery.event_id,candidate.url,delivery.payload::text AS body,delivery.attempts`,
          [tenantId, leaseId, BATCH_SIZE],
        )
      ).rows.map((row): WebhookJob => ({
        id: row.id,
        endpointId: row.endpoint_id,
        eventId: row.event_id,
        url: row.url,
        body: row.body,
        attempts: row.attempts,
      })),
    );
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
        ? "FAILED"
        : "PENDING";
    return this.tenant(tenantId, async (client) => {
      const saved = await client.query(
        `UPDATE webhook_deliveries SET state=$4,lease_id=NULL,lease_expires_at=NULL,
          available_at=CASE WHEN $4='PENDING' THEN now()+make_interval(secs=>$5) ELSE available_at END,
          completed_at=CASE WHEN $4='PENDING' THEN NULL ELSE now() END,response_status=$6,error_code=$7,duration_ms=$8
        WHERE tenant_id=$1 AND id=$2 AND state='SENDING' AND lease_id=$3`,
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
      const endpoint = (
        await client.query<{ failures: number; url: string }>(
          "SELECT consecutive_failures AS failures,url FROM webhook_endpoints WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [tenantId, job.endpointId],
        )
      ).rows[0];
      if (!endpoint) return;
      await client.query(
        outcome.delivered
          ? "UPDATE webhook_endpoints SET consecutive_failures=0,last_success_at=now() WHERE tenant_id=$1 AND id=$2"
          : "UPDATE webhook_endpoints SET consecutive_failures=consecutive_failures+1,last_failure_at=now() WHERE tenant_id=$1 AND id=$2",
        [tenantId, job.endpointId],
      );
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
      else if (outcome.delivered && endpoint.failures >= WEBHOOK_ALERT_FAILURES)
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
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const leaseId = randomUUID();
      const jobs = await this.repository.claim(tenantId, leaseId);
      const secrets = new Map<string, Promise<string[]>>();
      const queue = [...jobs];
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          for (let job = queue.shift(); job; job = queue.shift()) {
            let keys = secrets.get(job.endpointId);
            if (!keys)
              secrets.set(
                job.endpointId,
                (keys = this.signingSecrets(tenantId, job.endpointId)),
              );
            await this.repository.finish(
              tenantId,
              leaseId,
              job,
              await this.send(job, keys),
            );
          }
        }),
      );
      sent += jobs.length;
      if (jobs.length < BATCH_SIZE) break;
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
