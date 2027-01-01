import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { recordStructuredLog } from "@wasalx/observability";
import { DatabaseService } from "./database.service.js";
import { takeListPage } from "./list-pagination.js";
import { IdentityAccountsService } from "./identity-accounts.service.js";

const INTERVAL_MS = 60_000;
/** An event can become visible a little after a later one. */
const OVERLAP_MS = 5 * 60_000;

export type SignInHistoryEntry = {
  id: string;
  action: string;
  created_at: string;
};

/**
 * Copies portal sign-ins and credential changes from the staff identity provider.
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

  async page(
    tenantId: string,
    userId: string,
    cursor: string | null,
    limit: number,
  ) {
    const rows = await this.database.rows<SignInHistoryEntry>(
      tenantId,
      `WITH history AS NOT MATERIALIZED (
       SELECT id,action,created_at
         FROM audit_events
        WHERE tenant_id=$1 AND actor_type='USER' AND actor_id=$2
          AND (action IN ('account.password_changed','account.authenticator_added',
                          'account.authenticator_removed','account.name_changed',
                          'account.sessions_ended','account.offboarded')
               OR (action='account.signed_in' AND outcome='SUCCESS'
                   AND event_source='identity_provider' AND target_type='user' AND target_id=$2))
       )
       SELECT id,action,created_at FROM history
        WHERE ($3::uuid IS NULL OR (created_at,id)<(
          SELECT created_at,id FROM history WHERE id=$3::uuid
        ))
        ORDER BY created_at DESC,id DESC
        LIMIT $4`,
      [tenantId, userId, cursor, limit + 1],
    );
    const page = takeListPage(rows, limit, (entry) => entry.id);
    return {
      events: page.items.map((entry) => ({
        id: entry.id,
        action: entry.action,
        created_at: new Date(entry.created_at).toISOString(),
      })),
      next_cursor: page.next_cursor,
    };
  }

  async record() {
    const through = await this.database.signInHistoryRecordedThrough();
    const since = through ? Math.max(0, through.getTime() - OVERLAP_MS) : 0;
    for (let first = 0; ;) {
      const { changes, read } = await this.accounts.changes(since, first);
      if (!read) return;
      if (changes.length) await this.database.recordSignInChanges(changes);
      first += read;
    }
  }
}
