import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { randomInt, randomUUID } from "node:crypto";
import { recordStructuredLog, safeErrorCode } from "@wasalx/observability";
import { appendAuditEvent } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import { IdentityAccountsService } from "./identity-accounts.service.js";

const INTERVAL_MS = 10_000;
const BATCH_SIZE = 25;

type OffboardingTask = {
  id: string;
  tenantId: string;
  subject: string;
  userId: string;
  requestedBy: string;
  requestId: string;
  attempts: number;
  maxAttempts: number;
  fencingToken: number;
};

/** Drains committed membership offboarding intents and reconciles Keycloak. */
@Injectable()
export class IdentityOffboardingService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly leaseId = randomUUID();
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<number>;

  constructor(
    private readonly database: DatabaseService,
    private readonly accounts: IdentityAccountsService,
  ) {}

  onApplicationBootstrap() {
    if (!this.accounts.enabled) return;
    this.timer = setInterval(() => void this.drainOnce(), INTERVAL_MS);
    this.timer.unref?.();
    void this.drainOnce();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  drainOnce() {
    if (this.active) return this.active;
    const running = this.drain();
    const tracked = running.finally(() => {
      if (this.active === tracked) this.active = undefined;
    });
    this.active = tracked;
    return tracked;
  }

  private async drain() {
    if (!this.accounts.enabled) return 0;
    let tasks: OffboardingTask[];
    try {
      tasks = await this.database.claimIdentityOffboardingJobs(
        this.leaseId,
        BATCH_SIZE,
      );
    } catch (error) {
      recordStructuredLog("error", "identity_offboarding.claim_failed", {
        error_code: safeErrorCode(error),
      });
      return 0;
    }
    await Promise.all(tasks.map((task) => this.process(task)));
    return tasks.length;
  }

  private async process(task: OffboardingTask) {
    try {
      await this.database.withTenant(task.tenantId, async (client) => {
        // Membership inserts and administrative removals use the same lock. It
        // stays held while the bounded external call runs, so a re-invite cannot
        // race the final-membership check.
        await client.query("SELECT app.lock_identity_membership_writes($1)", [
          task.subject,
        ]);
        const current = (
          await client.query<{
            state: string;
            lease_id: string | null;
            fencing_token: string | number;
          }>(
            "SELECT state,lease_id,fencing_token FROM identity_offboarding_jobs WHERE id=$1 FOR UPDATE",
            [task.id],
          )
        ).rows[0];
        if (
          !current ||
          current.state !== "RUNNING" ||
          current.lease_id !== this.leaseId ||
          Number(current.fencing_token) !== task.fencingToken
        )
          return;

        const active =
          (
            await client.query<{ active: boolean }>(
              "SELECT EXISTS (SELECT 1 FROM app.resolve_oidc_memberships($1)) AS active",
              [task.subject],
            )
          ).rows[0]?.active === true;
        if (active) {
          await client.query(
            `UPDATE identity_offboarding_jobs
                SET state='CANCELLED',lease_id=NULL,lease_expires_at=NULL,
                    safe_error='The identity became an active workspace member again.',completed_at=now(),updated_at=now()
              WHERE id=$1 AND state='RUNNING' AND lease_id=$2 AND fencing_token=$3`,
            [task.id, this.leaseId, task.fencingToken],
          );
          return;
        }

        await this.accounts.offboard(task.subject);
        const completed = await client.query(
          `UPDATE identity_offboarding_jobs
              SET state='SUCCEEDED',lease_id=NULL,lease_expires_at=NULL,
                  error_code=NULL,safe_error=NULL,completed_at=now(),updated_at=now()
            WHERE id=$1 AND state='RUNNING' AND lease_id=$2 AND fencing_token=$3`,
          [task.id, this.leaseId, task.fencingToken],
        );
        if (completed.rowCount !== 1) return;
        await appendAuditEvent(client, {
          tenantId: task.tenantId,
          actorType: "USER",
          actorId: task.requestedBy,
          action: "account.offboarded",
          targetType: "user",
          targetId: task.userId,
          requestId: task.requestId,
          newValue: { reason: "final_workspace_membership_lost" },
        });
      });
    } catch (error) {
      const classified = classifyFailure(error);
      await this.database
        .failIdentityOffboardingJob(task, this.leaseId, {
          retryable: task.attempts < task.maxAttempts,
          code: classified.code,
          safeError: classified.safeError,
          retryAt: retryTimestamp(task.attempts),
        })
        .catch((persistenceError) => {
          recordStructuredLog(
            "error",
            "identity_offboarding.failure_persistence_failed",
            {
              error_code: safeErrorCode(persistenceError),
            },
          );
        });
    }
  }
}

function classifyFailure(error: unknown) {
  const code =
    safeErrorCode(error)
      .toUpperCase()
      .replace(/[^A-Z0-9_]/gu, "_")
      .slice(0, 100) || "IDENTITY_OFFBOARDING_FAILED";
  return { code, safeError: "Identity offboarding failed temporarily." };
}

function retryTimestamp(attempts: number) {
  const delay = Math.min(300_000, 1_000 * 2 ** Math.min(attempts, 8));
  return new Date(
    Date.now() + delay + randomInt(0, Math.max(1, Math.floor(delay / 4))),
  ).toISOString();
}
