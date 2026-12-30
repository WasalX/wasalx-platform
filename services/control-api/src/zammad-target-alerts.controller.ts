import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  SetMetadata,
} from "@nestjs/common";
import type { NotificationKind } from "@wasalx/core/notifications";
import { PUBLIC_ROUTE } from "./auth.guard.js";
import { DatabaseService } from "./database.service.js";
import { raiseNotificationOnce, resolveNotification } from "./notifications.js";
import {
  ServiceAuthService,
  type ZammadServiceRequest,
} from "./service-auth.service.js";
import { appendAuditEvent, auditRequestMetadata } from "./audit.js";

const KINDS = {
  DUE_SOON: "reply_target.due_soon",
  MISSED: "reply_target.missed",
} as const satisfies Record<string, NotificationKind>;
const ID = /^[1-9][0-9]{0,15}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

type TargetAlert = {
  action: "RAISE" | "RESOLVE";
  kind: NotificationKind;
  key: string;
  ticketNumber: string;
  users: string[];
};

/**
 * The help desk finds the conversations and says which of its people may read them.
 * This maps those people to current members and stores one alert for each reply target.
 */
@Controller("internal/v1/zammad/target-alerts")
@SetMetadata(PUBLIC_ROUTE, true)
export class ZammadTargetAlertsController {
  constructor(
    private readonly database: DatabaseService,
    private readonly auth: ServiceAuthService,
  ) {}

  @Post()
  @HttpCode(200)
  async receive(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() request?: ZammadServiceRequest,
  ) {
    const { tenantId, instanceId } = await this.auth.verify(
      authorization,
      "zammad:target-alerts",
      request,
    );
    const alerts = targetAlerts(body);
    return this.database.withTenant(tenantId, async (client) => {
      const members = new Map(
        (
          await client.query<{ native_user_id: string; user_id: string }>(
            `SELECT p.native_user_id,p.user_id FROM native_membership_projections p
               JOIN tenant_memberships m ON m.tenant_id=p.tenant_id AND m.user_id=p.user_id
               JOIN tenants t ON t.id=p.tenant_id
              WHERE p.tenant_id=$1 AND p.zammad_instance_id=$2 AND p.native_user_id=ANY($3::text[])
                AND p.sync_state='READY' AND p.revision=p.applied_revision
                AND p.member_state='ACTIVE' AND m.state='ACTIVE' AND m.role=p.role AND p.role<>'auditor'
                AND t.state='ACTIVE'`,
            [
              tenantId,
              instanceId,
              [...new Set(alerts.flatMap(({ users }) => users))],
            ],
          )
        ).rows.map((row) => [row.native_user_id, row.user_id]),
      );
      for (const { action, kind, key, ticketNumber, users } of alerts) {
        if (action === "RESOLVE") {
          await resolveNotification(client, { kind, key });
          continue;
        }
        const userIds = users.flatMap((id) => members.get(id) ?? []);
        if (userIds.length)
          await raiseNotificationOnce(client, {
            kind,
            key,
            userIds,
            params: { ticket: ticketNumber },
          });
      }
      await appendAuditEvent(client, {
        tenantId, actorType: "ZAMMAD_SERVICE", actorId: instanceId, action: "zammad.target_alerts_applied",
        targetType: "zammad_target_alert_batch", targetId: String(request?.id ?? instanceId), requestId: String(request?.id ?? instanceId),
        metadata: auditRequestMetadata(request, "zammad_target_alerts"), previousValue: { alertCount: 0 },
        newValue: { alertCount: alerts.length, raised: alerts.filter(alert => alert.action === "RAISE").length, resolved: alerts.filter(alert => alert.action === "RESOLVE").length },
      });
      return { accepted: alerts.length };
    });
  }
}

function targetAlerts(body: unknown): TargetAlert[] {
  const list = (body as { alerts?: unknown } | null)?.alerts;
  if (!Array.isArray(list) || list.length < 1 || list.length > 100)
    throw new BadRequestException("The alerts are invalid");
  return list.map((value: unknown) => {
    const alert = (value ?? {}) as Record<string, unknown>;
    const { action, kind, ticket_id, due_at, ticket_number, users } = alert;
    const raises = action === "RAISE";
    if (
      (!raises && action !== "RESOLVE") ||
      typeof kind !== "string" ||
      !Object.hasOwn(KINDS, kind) ||
      typeof ticket_id !== "string" ||
      !ID.test(ticket_id) ||
      typeof due_at !== "string" ||
      !INSTANT.test(due_at) ||
      Number.isNaN(Date.parse(due_at)) ||
      (raises &&
        (typeof ticket_number !== "string" ||
          !/^[0-9]{1,32}$/u.test(ticket_number) ||
          !Array.isArray(users) ||
          users.length < 1 ||
          users.length > 500 ||
          !users.every((id) => typeof id === "string" && ID.test(id))))
    )
      throw new BadRequestException("The alerts are invalid");
    return {
      action,
      kind: KINDS[kind as keyof typeof KINDS],
      key: `${ticket_id}:${due_at}`,
      ticketNumber: raises ? (ticket_number as string) : "",
      users: raises ? [...new Set(users as string[])] : [],
    };
  });
}
