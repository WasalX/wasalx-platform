import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import timers from "node:timers/promises";
import { backoffMs } from "@wasalx/core/delivery";
import { recordStructuredLog } from "@wasalx/observability";
import { CaseWorkspaceHealthConfig } from "./case-workspace-health.config.js";
import { DatabaseService } from "./database.service.js";
import { ZammadServiceSecretService } from "./zammad-service-secret.service.js";

const pollIntervalMs = 5_000;
const pageSize = 16;
const probeBudgetMs = 30_000;
const requestTimeoutMs = 6_000;
const maxAttempts = 3;
const maxResponseBytes = 1_048_576;

type Instance = { tenant_id: string; instance_id: string };
type Lease = {
  base_url: string;
  service_secret_reference: string;
  lease_expires_at: Date;
};

@Injectable()
export class CaseWorkspaceHealthWorker
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly shutdown = new AbortController();
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: ZammadServiceSecretService,
    private readonly config: CaseWorkspaceHealthConfig,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.drain(), pollIntervalMs);
    this.timer.unref();
    void this.drain();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.shutdown.abort();
  }

  async drain() {
    if (this.running || this.shutdown.signal.aborted) return;
    this.running = true;
    const requestId = randomUUID();
    try {
      let cursor: string | null = null;
      while (!this.shutdown.signal.aborted) {
        const instances: Instance[] = await this.database.dueZammadHealthChecks(
          cursor,
          this.config.intervalSeconds,
          pageSize,
        );
        await Promise.all(
          instances.map((instance) => this.checkInstance(instance)),
        );
        if (instances.length < pageSize) break;
        cursor = instances.at(-1)!.tenant_id;
      }
    } catch {
      recordStructuredLog("error", "case_workspace_health.discovery_failed", {
        request_id: requestId,
      });
    } finally {
      this.running = false;
    }
  }

  async checkInstance(instance: Instance) {
    const leaseId = randomUUID();
    const fields = {
      request_id: leaseId,
      tenant_id: instance.tenant_id,
      instance_id: instance.instance_id,
    };
    if (this.shutdown.signal.aborted) return;
    try {
      const [lease] = await this.database.rows<Lease>(
        instance.tenant_id,
        "SELECT * FROM app.claim_zammad_health_check($1,$2,$3)",
        [instance.instance_id, leaseId, this.config.intervalSeconds],
      );
      if (!lease || this.shutdown.signal.aborted) return;
      const healthy = await this.probe(instance, lease);
      if (this.shutdown.signal.aborted) return;
      const [result] = await this.database.rows<{ completed: boolean }>(
        instance.tenant_id,
        "SELECT app.complete_zammad_health_check($1,$2,$3) AS completed",
        [instance.instance_id, leaseId, healthy],
      );
      if (!result?.completed) {
        recordStructuredLog(
          "warn",
          "case_workspace_health.completion_rejected",
          fields,
        );
      } else if (!healthy) {
        recordStructuredLog(
          "warn",
          "case_workspace_health.check_failed",
          fields,
        );
      }
    } catch {
      recordStructuredLog(
        "error",
        "case_workspace_health.persistence_failed",
        fields,
      );
    }
  }

  private async probe(instance: Instance, lease: Lease) {
    const deadline = Math.min(
      lease.lease_expires_at.getTime(),
      Date.now() + probeBudgetMs,
    );
    const signal = AbortSignal.any([
      this.shutdown.signal,
      AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    ]);
    try {
      const baseUrl = new URL(lease.base_url);
      if (
        baseUrl.username ||
        baseUrl.password ||
        (baseUrl.protocol !== "https:" &&
          (baseUrl.protocol !== "http:" ||
            process.env.NODE_ENV === "production"))
      ) {
        return false;
      }
      if (Date.now() >= deadline) return false;
      signal.throwIfAborted();
      const target = new URL("/api/v1/wasalx/service/readiness", baseUrl);
      const token = await this.secrets.resolveApiToken(
        lease.service_secret_reference,
        {
          tenantId: instance.tenant_id,
          instanceId: instance.instance_id,
        },
        signal,
      );
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (Date.now() >= deadline || signal.aborted) return false;
        const requestSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(requestTimeoutMs),
        ]);
        const result = await requestReadiness(
          target,
          token,
          instance,
          requestSignal,
        );
        if (result !== "retry")
          return (
            result === "healthy" &&
            !requestSignal.aborted &&
            Date.now() < deadline
          );
        if (attempt < maxAttempts)
          await timers.setTimeout(backoffMs(attempt), undefined, { signal });
      }
    } catch {
      // Secret resolution and the overall probe deadline fail closed.
      return false;
    }
    return false;
  }
}

async function requestReadiness(
  target: URL,
  token: string,
  instance: Instance,
  signal: AbortSignal,
) {
  let response: Response;
  try {
    response = await fetch(target, {
      headers: {
        authorization: `Token token=${token}`,
        accept: "application/json",
      },
      redirect: "error",
      signal,
    });
  } catch {
    return "retry";
  }
  if (
    response.status !== 200 ||
    !response.body ||
    Number(response.headers.get("content-length")) > maxResponseBytes
  ) {
    void response.body?.cancel().catch(() => undefined);
    return response.status >= 500 ||
      response.status === 408 ||
      response.status === 429
      ? "retry"
      : "unhealthy";
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) return "unhealthy";
      body += decoder.decode(value, { stream: true });
    }
    const proof = JSON.parse(body + decoder.decode()) as {
      tenant_id?: unknown;
      instance_id?: unknown;
      package?: { state?: unknown };
    } | null;
    return proof?.tenant_id === instance.tenant_id &&
      proof.instance_id === instance.instance_id &&
      proof.package?.state === "installed"
      ? "healthy"
      : "unhealthy";
  } catch {
    return signal.aborted ? "retry" : "unhealthy";
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}
