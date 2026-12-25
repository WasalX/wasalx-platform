import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { recordStructuredLog } from "@wasalx/observability";
import { DatabaseService } from "./database.service.js";
import { IdentityAccountsService } from "./identity-accounts.service.js";

const INTERVAL_MS = 60_000;
/** An event can become visible a little after a later one. */
const OVERLAP_MS = 5 * 60_000;

/**
 * Copies password changes and new authenticator apps, which happen on the
 * identity provider's own screens, into the audit log.
 */
@Injectable()
export class SignInHistoryService implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;

  constructor(
    private readonly database: DatabaseService,
    private readonly accounts: IdentityAccountsService,
  ) {}

  onModuleInit() {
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
    this.active ??= this.record()
      .catch((error: unknown) => {
        recordStructuredLog("error", "sign_in_history.failed", {
          error_code:
            error && typeof error === "object" && "code" in error
              ? String(error.code)
              : "SIGN_IN_HISTORY_FAILED",
        });
      })
      .finally(() => {
        this.active = undefined;
      });
    return this.active;
  }

  async record() {
    const through = await this.database.signInHistoryRecordedThrough();
    const since = through ? through.getTime() - OVERLAP_MS : 0;
    for (let first = 0; ;) {
      const { changes, read } = await this.accounts.changes(since, first);
      if (!read) return;
      await this.database.recordSignInChanges(changes);
      first += read;
    }
  }
}
