import type { ProviderGateway } from "./kubernetes.js";
import type { ProviderStore } from "./repository.js";
import { ProviderError, type ProviderRequest, type ProviderResponse } from "./types.js";
import { observeDuration, recordMetric, recordStructuredLog, safeErrorCode, withSpan } from "@wasalx/observability";

export class WorkspaceProviderService {
  private replayTimer?: ReturnType<typeof setInterval>;
  private replaying?: Promise<number>;
  constructor(private readonly store: ProviderStore, private readonly gateway: ProviderGateway) {}

  startRollbackReplay(intervalMs = 10_000, claimLimit = 5) {
    if (this.replayTimer) return;
    if (!Number.isInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 60_000) throw new Error("Invalid rollback replay interval");
    if (!Number.isInteger(claimLimit) || claimLimit < 1 || claimLimit > 25) throw new Error("Invalid rollback replay claim limit");
    const tick = () => {
      if (this.replaying) return;
      void this.replayRollbackOnce(claimLimit).catch(error => {
        recordStructuredLog("error", "workspace_provider.replay_failed", { error_code: safeErrorCode(error) });
      });
    };
    this.replayTimer = setInterval(tick, intervalMs);
    this.replayTimer.unref?.();
    tick();
  }

  stopRollbackReplay() {
    if (this.replayTimer) clearInterval(this.replayTimer);
    this.replayTimer = undefined;
  }

  async replayRollbackOnce(claimLimit = 5) {
    if (this.replaying) return this.replaying;
    this.replaying = this.replayRollback(claimLimit).finally(() => { this.replaying = undefined; });
    return this.replaying;
  }

  private async replayRollback(claimLimit: number) {
    const tasks = await this.store.claimRollbackPending(claimLimit);
    for (const task of tasks) {
      try {
        // Keep the tenant fence lock while the destructive provider call runs.
        // A newer operation can therefore supersede this replay without an
        // older rollback deleting its resources afterward.
        const rolledBack = await this.store.rollbackIfAuthoritative(
          task.input,
          task.claimToken,
          () => this.gateway.rollback(task.input),
        );
        if (!rolledBack) continue;
      } catch (error) {
        const code = error instanceof ProviderError ? error.code : "ROLLBACK_UNAVAILABLE";
        try {
          await this.store.failRollback(task.input, task.claimToken, code);
        } catch (failure) {
          // A newer fence or an expired lease owns recovery now.
          if (!(failure instanceof ProviderError && failure.code === "CLAIM_LOST")) throw failure;
        }
      }
    }
    return tasks.length;
  }

  async execute(input: ProviderRequest): Promise<ProviderResponse> {
    const startedAt = Date.now();
    return withSpan("workspace_provider.provision", {
      attributes: { "wasalx.component": "workspace_provider", "wasalx.operation": input.action },
    }, async () => {
      let result = "failed";
      try {
        const claim = await this.store.claim(input);
        if (claim.kind === "REPLAY") {
          result = "replayed";
          return claim.response;
        }
        try {
          const evidence = await this.gateway.reconcile(input);
          const response: ProviderResponse = {
            status: "READY", tenant_id: input.tenant_id, action: input.action,
            fencing_token: input.fencing_token, idempotency_key: input.idempotency_key, evidence,
          };
          await this.store.complete(input, claim.token, response);
          result = "succeeded";
          return response;
        } catch (error) {
          const failure = error instanceof ProviderError
            ? error
            : new ProviderError(503, "PROVIDER_UNAVAILABLE", "The workspace provider is temporarily unavailable.", true);
          if (failure.retryable) await this.store.release(input, claim.token, failure.code);
          else {
            await this.store.fail(input, claim.token, failure.code, true);
            try { await this.store.rollbackIfAuthoritative(input, claim.token, () => this.gateway.rollback(input)); }
            catch (error) { recordStructuredLog("error", "workspace_provider.rollback_failed", { error_code: safeErrorCode(error) }); }
          }
          throw failure;
        }
      } finally {
        recordMetric("wasalx_provisioning_operations_total", 1, { component: "workspace_provider", operation: input.action, result });
        observeDuration("wasalx_provisioning_duration_seconds", startedAt, { component: "workspace_provider", operation: input.action, result });
      }
    });
  }

  async ready() {
    const [database, providerControlPlane] = await Promise.all([this.store.ready(), this.gateway.ready()]);
    return { ready: database && providerControlPlane, database, providerControlPlane };
  }
}
