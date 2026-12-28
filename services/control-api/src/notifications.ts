import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import {
  isNotificationKind,
  notificationKinds,
  type NotificationKind,
  type NotificationParams,
} from "@wasalx/core/notifications";
import {
  recordStructuredLog,
  safeErrorCode,
  safeTenantLogId,
} from "@wasalx/observability";
import type { PoolClient } from "pg";
import { DatabaseService } from "./database.service.js";
import { can, type TenantRole } from "./rbac.js";

export const NOTIFICATION_RETENTION_DAYS = 90;
const EVENT_BATCH = 100;
// Waits of 10, 20, 40, 80, 160 and then 300 seconds. New alerts of a failing workspace wait too,
// so the limit stays at the few minutes an alert may be late.
const FIRST_RETRY_SECONDS = 10;
const LAST_RETRY_SECONDS = 300;

/**
 * Queues an alert inside the caller's tenant transaction, so it exists only if
 * the change does. Raising the same open key again counts on the same alert.
 */
export async function raiseNotification(
  client: PoolClient,
  input: { kind: NotificationKind; key: string; params?: NotificationParams },
) {
  await client.query("SELECT app.raise_notification($1,$2,$3::jsonb)", [
    input.kind,
    input.key,
    JSON.stringify(input.params ?? {}),
  ]);
}

/**
 * Queues an alert for the named members only, and only once for a key, even after it was read or closed.
 * Give a key that names one moment, so the next one is a new alert. Their role must still allow the kind.
 */
export async function raiseNotificationOnce(
  client: PoolClient,
  input: {
    kind: NotificationKind;
    key: string;
    userIds: string[];
    params?: NotificationParams;
  },
) {
  await client.query(
    "SELECT app.raise_notification_once($1,$2,$3::uuid[],$4::jsonb)",
    [input.kind, input.key, input.userIds, JSON.stringify(input.params ?? {})],
  );
}

/** Closes an alert because the problem behind it is over. */
export async function resolveNotification(
  client: PoolClient,
  input: { kind: NotificationKind; key: string },
) {
  await client.query("SELECT app.resolve_notification($1,$2)", [
    input.kind,
    input.key,
  ]);
}

export type NotificationChannels = { inApp: boolean; email: boolean };

export function defaultChannels(
  kind: NotificationKind,
  role: TenantRole,
): NotificationChannels {
  const { emailPermission } = notificationKinds[kind];
  return {
    inApp: true,
    email: emailPermission !== null && can(role, emailPermission),
  };
}

type NotificationEvent = {
  id: string;
  action: "RAISE" | "RESOLVE";
  kind: string;
  dedupe_key: string;
  params: NotificationParams;
  /** Set when only these members may get the alert. */
  user_ids: string[] | null;
};
type Recipient = { userId: string } & NotificationChannels;

/** Turns queued events into one alert per person, and an email where that person wants one. */
@Injectable()
export class NotificationDispatchService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly database: DatabaseService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.drain(), 5_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      for (const tenantId of await this.database.pendingNotificationTenants()) {
        try {
          await this.dispatchTenant(tenantId);
        } catch (error) {
          recordStructuredLog("error", "notifications.dispatch_failed", {
            tenant_id: safeTenantLogId(tenantId),
            error_code: safeErrorCode(error),
          });
          await this.backOff(tenantId);
        }
      }
    } catch (error) {
      recordStructuredLog("error", "notifications.discovery_failed", {
        error_code: safeErrorCode(error),
      });
    } finally {
      this.running = false;
    }
  }

  /** Lets a failed workspace wait longer each time, so the others get their turn. */
  private async backOff(tenantId: string) {
    try {
      await this.database.withTenant(tenantId, (client) =>
        // When two replicas fail on the same workspace, only the first one adds to the wait.
        client.query(
          `INSERT INTO notification_dispatch_retries AS retry (tenant_id,attempts,next_attempt_at)
           VALUES ($1,1,now()+make_interval(secs=>$2::int))
           ON CONFLICT (tenant_id) DO UPDATE SET attempts=retry.attempts+1,
             next_attempt_at=now()+make_interval(secs=>least($3::int,$2::int*2^least(retry.attempts,10)))
           WHERE retry.next_attempt_at<=now()`,
          [tenantId, FIRST_RETRY_SECONDS, LAST_RETRY_SECONDS],
        ),
      );
    } catch (error) {
      recordStructuredLog("error", "notifications.backoff_failed", {
        tenant_id: safeTenantLogId(tenantId),
        error_code: safeErrorCode(error),
      });
    }
  }

  async dispatchTenant(tenantId: string) {
    await this.database.withTenant(tenantId, async (client) => {
      // One replica at a time per tenant keeps a raise ahead of its resolve.
      const lock = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('notifications:'||$1::uuid::text,0)) AS locked",
        [tenantId],
      );
      if (!lock.rows[0]?.locked) return;
      // Success ends the back-off; a failure below rolls this back with the rest.
      await client.query(
        `WITH recovered AS (DELETE FROM notification_dispatch_retries WHERE tenant_id=$1)
         DELETE FROM notifications WHERE tenant_id=$1 AND raised_at < now()-make_interval(days=>$2)`,
        [tenantId, NOTIFICATION_RETENTION_DAYS],
      );
      const events = (
        await client.query<NotificationEvent>(
          "SELECT id,action,kind,dedupe_key,params,user_ids FROM notification_events WHERE tenant_id=$1 ORDER BY id LIMIT $2",
          [tenantId, EVENT_BATCH],
        )
      ).rows;
      if (events.length === 0) return;
      const recipients = await this.loadRecipients(client, tenantId);
      for (const event of events) {
        if (!isNotificationKind(event.kind)) {
          recordStructuredLog("error", "notifications.kind_unknown", {
            event_kind: event.kind,
          });
        } else if (event.action === "RESOLVE") {
          await client.query(
            `UPDATE notifications SET resolved_at=now()
              WHERE tenant_id=$1 AND kind=$2 AND dedupe_key=$3 AND resolved_at IS NULL`,
            [tenantId, event.kind, event.dedupe_key],
          );
        } else {
          const named = event.user_ids && new Set(event.user_ids);
          await this.deliver(
            client,
            tenantId,
            event,
            recipients(event.kind).filter(
              ({ userId }) => !named || named.has(userId),
            ),
          );
        }
      }
      await client.query(
        "DELETE FROM notification_events WHERE tenant_id=$1 AND id=ANY($2::bigint[])",
        [tenantId, events.map((event) => event.id)],
      );
    });
  }

  private async loadRecipients(client: PoolClient, tenantId: string) {
    const members = (
      await client.query<{ user_id: string; role: TenantRole }>(
        "SELECT user_id,role FROM tenant_memberships WHERE tenant_id=$1 AND state='ACTIVE'",
        [tenantId],
      )
    ).rows;
    const saved = new Map(
      (
        await client.query<{
          user_id: string;
          kind: string;
          in_app: boolean;
          email: boolean;
        }>(
          "SELECT user_id,kind,in_app,email FROM notification_preferences WHERE tenant_id=$1",
          [tenantId],
        )
      ).rows.map((row) => [
        `${row.user_id}:${row.kind}`,
        { inApp: row.in_app, email: row.email },
      ]),
    );
    return (kind: NotificationKind): Recipient[] =>
      members
        .filter((member) =>
          can(member.role, notificationKinds[kind].permission),
        )
        .map((member) => ({
          userId: member.user_id,
          ...(saved.get(`${member.user_id}:${kind}`) ??
            defaultChannels(kind, member.role)),
        }))
        .filter((recipient) => recipient.inApp || recipient.email);
  }

  private async deliver(
    client: PoolClient,
    tenantId: string,
    event: NotificationEvent,
    recipients: Recipient[],
  ) {
    if (recipients.length === 0) return;
    const emailRecipients = recipients
      .filter((recipient) => recipient.email)
      .map(({ userId }) => userId);
    // Two minutes let a short outage end without an email. A problem that keeps
    // coming back sends one email an hour at most, however often it is resolved.
    await client.query<{ id: string; user_id: string }>(
      `WITH alerts AS (
           INSERT INTO notifications (tenant_id,user_id,kind,dedupe_key,params,in_app)
           SELECT $1,person.user_id,$2,$3,$4::jsonb,person.in_app
             FROM unnest($5::uuid[],$6::boolean[]) AS person(user_id,in_app)
           ON CONFLICT (tenant_id,user_id,kind,dedupe_key) WHERE resolved_at IS NULL
           DO UPDATE SET params=EXCLUDED.params,in_app=EXCLUDED.in_app,raised_at=now(),read_at=NULL,
             occurrences=CASE WHEN notifications.read_at IS NULL THEN notifications.occurrences+1 ELSE 1 END
           RETURNING id,tenant_id,user_id
         ), email_jobs AS (
           INSERT INTO notification_emails (tenant_id,notification_id,available_at)
           SELECT alert.tenant_id,alert.id,greatest(now()+interval '2 minutes',(
                    SELECT max(email.created_at)+interval '1 hour'
                      FROM notification_emails email
                      JOIN notifications earlier
                        ON earlier.tenant_id=email.tenant_id AND earlier.id=email.notification_id
                     WHERE earlier.tenant_id=alert.tenant_id AND earlier.user_id=alert.user_id
                       AND earlier.kind=$2 AND earlier.dedupe_key=$3
                       AND email.state<>'CANCELLED'))
             FROM alerts alert
            WHERE alert.user_id=ANY($7::uuid[])
           ON CONFLICT DO NOTHING
         )
         SELECT id,user_id FROM alerts`,
      [
        tenantId,
        event.kind,
        event.dedupe_key,
        JSON.stringify(event.params),
        recipients.map((recipient) => recipient.userId),
        recipients.map((recipient) => recipient.inApp),
        emailRecipients,
      ],
    );
  }
}
