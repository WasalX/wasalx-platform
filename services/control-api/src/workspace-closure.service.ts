import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { recordStructuredLog, safeErrorCode } from "@wasalx/observability";
import { companySignInAlias } from "@wasalx/core/company-sign-in";
import { DatabaseError } from "pg";
import { DatabaseService } from "./database.service.js";
import { IdentityProvidersService } from "./identity-providers.service.js";
import { PlatformOperationsRepository } from "./platform-operations.repository.js";

const intervalMs = 60_000;

function closureSqlState(code: unknown) {
  return typeof code === "string" && /^[A-Z0-9]{5}$/u.test(code)
    ? code
    : "UNKNOWN_ERROR";
}

function closureErrorCode(error: unknown) {
  // Provider identifiers can look exactly like a five-character SQLSTATE.
  if (error instanceof DatabaseError) return closureSqlState(error.code);
  const code = safeErrorCode(error);
  switch (code) {
    case "ECONNREFUSED":
    case "ECONNRESET":
    case "ETIMEDOUT":
    case "SERVICE_UNAVAILABLE_EXCEPTION":
    case "IDENTITY_PROVIDER_UNAVAILABLE":
      return code;
    default:
      return "UNKNOWN_ERROR";
  }
}

/** Moves closing workspaces to their next step. The database locks each one, so replicas can all run it. */
@Injectable()
export class WorkspaceClosureService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(
    private readonly operations: PlatformOperationsRepository,
    private readonly database: DatabaseService,
    private readonly providers: IdentityProvidersService,
  ) {}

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
        storageRemovalReady(),
      );
      if (Number(result.failed) > 0) {
        recordStructuredLog("error", "workspace_closure.step_failed", {
          error_code: closureSqlState(result.error_code),
        });
      }
    } catch (error) {
      recordStructuredLog("error", "workspace_closure.advance_failed", {
        error_code: closureErrorCode(error),
      });
    }
    try {
      await this.removeCompanySignIns();
    } catch (error) {
      recordStructuredLog("error", "workspace_closure.sign_in_failed", {
        error_code: closureErrorCode(error),
      });
    } finally {
      this.running = false;
    }
  }

  /** The identity provider goes first, so an interrupted removal is found again. */
  private async removeCompanySignIns() {
    if (!this.providers.enabled) return;
    for (const tenantId of await this.database.closedCompanySignIns()) {
      await this.providers.remove(companySignInAlias(tenantId));
      await this.database.forgetClosedCompanySignIn(tenantId);
    }
  }
}

export function storageRemovalReady(
  environment: NodeJS.ProcessEnv = process.env,
) {
  return (
    environment.WORKSPACE_STORAGE_REMOVAL_ENABLED === "true" &&
    environment.WORKSPACE_STORAGE_REMOVAL_PRODUCTION_READY === "true"
  );
}
