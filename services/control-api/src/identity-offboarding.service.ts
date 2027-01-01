import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { recordStructuredLog, safeErrorCode } from "@wasalx/observability";
import { DatabaseService } from "./database.service.js";
import {
  IdentityAccountsService,
  type IdentityOutcome,
} from "./identity-accounts.service.js";

const INTERVAL_MS = 15_000;

/** Applies committed identity-offboarding intents and retries remote failures safely. */
@Injectable()
export class IdentityOffboardingService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;

  constructor(
    private readonly database: DatabaseService,
    private readonly accounts: IdentityAccountsService,
  ) {}

  onApplicationBootstrap() {
    if (!this.accounts.enabled) return;
    this.timer = setInterval(() => void this.tick(), INTERVAL_MS);
    this.timer.unref?.();
    void this.tick();
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    await this.active;
  }

  tick() {
    this.active ??= this.drain()
      .catch((error: unknown) => {
        recordStructuredLog("error", "identity_offboarding.failed", {
          error_code: safeErrorCode(error),
        });
      })
      .finally(() => {
        this.active = undefined;
      });
    return this.active;
  }

  wake() {
    if (this.accounts.enabled) void this.tick();
  }

  private async drain() {
    for (const job of await this.database.claimIdentityOffboarding()) {
      try {
        let outcome: IdentityOutcome | undefined;
        const completed = await this.database.withIdentityOffboarding(
          job.subject,
          job.claim_token,
          async (intent, client) => {
            outcome = await this.accounts.offboard(job.subject, intent);
            return this.database.completeIdentityOffboarding(
              job.subject,
              job.claim_token,
              outcome,
              client,
            );
          },
        );
        if (completed && outcome) {
          recordStructuredLog(
            outcome === "UNOWNED" ? "warn" : "info",
            "identity_offboarding.reconciled",
            {
              user_id: job.user_id,
              outcome,
              attempts: job.attempts,
            },
          );
        } else {
          recordStructuredLog("warn", "identity_offboarding.stale_result", {
            reason: "CLAIM_LOST",
          });
        }
      } catch (error) {
        const failure = await this.database.failIdentityOffboarding(
          job.subject,
          job.claim_token,
          safeErrorCode(error),
        );
        if (!failure) {
          recordStructuredLog("warn", "identity_offboarding.stale_result", {
            error_code: safeErrorCode(error),
            reason: "CLAIM_LOST",
          });
          continue;
        }
        const terminal = failure?.state === "FAILED_TERMINAL";
        recordStructuredLog(
          "error",
          terminal
            ? "identity_offboarding.terminal_failure"
            : "identity_offboarding.remote_failed",
          {
            error_code: safeErrorCode(error),
            attempts: failure?.attempts ?? job.attempts,
            max_attempts: failure?.max_attempts ?? job.max_attempts,
            terminal,
            reason: terminal ? "MAX_ATTEMPTS_EXHAUSTED" : "REMOTE_FAILURE",
          },
        );
      }
    }
  }
}
