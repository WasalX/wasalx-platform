import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { recordStructuredLog, safeErrorCode } from "@wasalx/observability";
import { PlatformOperationsRepository } from "./platform-operations.repository.js";

const intervalMs = 60_000;

/** Moves closing workspaces to their next step. The database locks each one, so replicas can all run it. */
@Injectable()
export class WorkspaceClosureService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly operations: PlatformOperationsRepository) {}

  onApplicationBootstrap() {
    if (!this.operations.isConfigured()) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.operations.advanceWorkspaceClosures(
        // Off until it is proven on a test cluster: what it deletes cannot be restored.
        process.env.WORKSPACE_STORAGE_REMOVAL_ENABLED === "true",
      );
      if (Number(result.failed) > 0) {
        recordStructuredLog("error", "workspace_closure.step_failed", {
          error_code: String(result.error_code),
        });
      }
    } catch (error) {
      recordStructuredLog("error", "workspace_closure.advance_failed", {
        error_code: safeErrorCode(error),
      });
    } finally {
      this.running = false;
    }
  }
}
