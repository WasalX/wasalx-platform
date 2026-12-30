import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import {
  isNotificationKind,
  notificationKinds,
  notificationText,
  type NotificationKind,
  type NotificationKindDefinition,
  type NotificationParams,
} from "@wasalx/core/notifications";
import { isUUID } from "class-validator";
import { appendAudit, auditRequestMetadata } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import { listCursor, listLimit, takeListPage } from "./list-pagination.js";
import { defaultChannels } from "./notifications.js";
import { Requires } from "./permission.guard.js";
import { can } from "./rbac.js";
import type { AuthenticatedRequest } from "./types.js";

type NotificationRow = {
  id: string;
  kind: NotificationKind;
  dedupe_key: string;
  params: NotificationParams;
  occurrences: number;
  raised_at: Date;
  read_at: Date | null;
  resolved_at: Date | null;
};
type NotificationPageRow = Omit<NotificationRow, "id"> & {
  id: string | null;
  unread_count: number;
};
type PreferenceRow = { kind: string; in_app: boolean; email: boolean };

/** Every query is limited to the signed-in person, on top of the tenant policy. */
@Controller("v1/notifications")
@Requires("notification:own")
export class NotificationsController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async list(
    @Req() { principal }: AuthenticatedRequest,
    @Query() query: { cursor?: unknown; limit?: unknown } = {},
  ) {
    const limit = listLimit(query.limit);
    const cursor = listCursor(query.cursor);
    // A person whose role changed no longer sees alerts for screens they lost.
    const kinds = this.allowedKinds(principal.role);
    return this.database.withTenant(principal.tenantId, async (client) => {
      // The page and its badge use the same tenant and permission scope. Keep both reads in one
      // statement so a busy notifications poll does not occupy a second pool slot or transaction
      // round trip. The LEFT JOIN preserves a badge-only row when the requested page is empty.
      const result = await client.query<NotificationPageRow>(
        `WITH page AS MATERIALIZED (
           SELECT id,kind,dedupe_key,params,occurrences,raised_at,read_at,resolved_at
             FROM notifications
            WHERE tenant_id=$1 AND user_id=$2 AND in_app AND kind=ANY($3::text[])
              AND ($4::uuid IS NULL OR (raised_at,id)<(
                SELECT raised_at,id FROM notifications WHERE tenant_id=$1 AND user_id=$2 AND id=$4::uuid))
            ORDER BY raised_at DESC,id DESC LIMIT $5
         ), unread AS MATERIALIZED (
           SELECT count(*)::integer AS count FROM notifications
            WHERE tenant_id=$1 AND user_id=$2 AND in_app AND kind=ANY($3::text[])
              AND read_at IS NULL AND resolved_at IS NULL
         )
         SELECT page.id,page.kind,page.dedupe_key,page.params,page.occurrences,page.raised_at,page.read_at,page.resolved_at,
                unread.count AS unread_count
           FROM unread LEFT JOIN page ON true
          ORDER BY page.raised_at DESC NULLS LAST,page.id DESC NULLS LAST`,
        [principal.tenantId, principal.userId, kinds, cursor, limit + 1],
      );
      const unread = result.rows[0]?.unread_count ?? 0;
      const rows = result.rows.filter(
        (row): row is NotificationPageRow & { id: string } => row.id !== null,
      );
      const page = takeListPage(rows, limit, (row) => row.id);
      return {
        ...page,
        items: page.items.map(presentNotification),
        unread,
      };
    });
  }

  /** Marks the given alerts read, or every alert up to and including one that the person saw. */
  @Post("read")
  @HttpCode(200)
  async read(
    @Req() request: AuthenticatedRequest,
    @Body() body: { ids?: unknown; throughId?: unknown },
  ) {
    const { principal } = request;
    const { ids, throughId } = body ?? {};
    if (
      throughId !== undefined
        ? ids !== undefined || !isUUID(throughId)
        : !isIdList(ids)
    )
      throw new BadRequestException("Give either ids or throughId");
    const updated = await this.database.withTenant(
      principal.tenantId,
      async client => {
        const result = await client.query<{ id: string }>(throughId === undefined
        ? `UPDATE notifications SET read_at=now()
            WHERE tenant_id=$1 AND user_id=$2 AND read_at IS NULL AND id=ANY($3::uuid[]) RETURNING id`
        : `UPDATE notifications SET read_at=now()
            WHERE tenant_id=$1 AND user_id=$2 AND read_at IS NULL AND (raised_at,id)<=(
              SELECT raised_at,id FROM notifications WHERE tenant_id=$1 AND user_id=$2 AND id=$3::uuid) RETURNING id`,
        [principal.tenantId, principal.userId, throughId ?? ids]);
        await appendAudit(client, principal, {
          action: "notification.read", targetType: "notification", targetId: String(throughId ?? "batch"),
          requestId: String(request.id), metadata: auditRequestMetadata(request, "notifications"),
          previousValue: { readAt: null, selector: throughId ?? "ids" }, newValue: { readAt: "set", count: result.rowCount },
        });
        return result.rows;
      },
    );
    return { updated: updated.length };
  }

  @Get("preferences")
  async preferences(@Req() { principal }: AuthenticatedRequest) {
    const saved = new Map(
      (
        await this.database.rows<PreferenceRow>(
          principal.tenantId,
          "SELECT kind,in_app,email FROM notification_preferences WHERE tenant_id=$1 AND user_id=$2",
          [principal.tenantId, principal.userId],
        )
      ).map((row) => [row.kind, { inApp: row.in_app, email: row.email }]),
    );
    return this.allowedKinds(principal.role).map((kind) => ({
      kind,
      category: notificationKinds[kind].category,
      label: notificationKinds[kind].label,
      ...(saved.get(kind) ?? defaultChannels(kind, principal.role)),
    }));
  }

  @Put("preferences")
  async updatePreference(
    @Req() request: AuthenticatedRequest,
    @Body() body: { kind?: unknown; inApp?: unknown; email?: unknown },
  ) {
    const { principal } = request;
    const { kind, inApp, email } = body ?? {};
    if (
      !isNotificationKind(kind) ||
      !this.allowedKinds(principal.role).includes(kind) ||
      typeof inApp !== "boolean" ||
      typeof email !== "boolean"
    )
      throw new BadRequestException("The alert preference is invalid");
    return this.database.withTenant(principal.tenantId, async (client) => {
      const previous = (
        await client.query<PreferenceRow>(
          "SELECT kind,in_app,email FROM notification_preferences WHERE tenant_id=$1 AND user_id=$2 AND kind=$3",
          [principal.tenantId, principal.userId, kind],
        )
      ).rows[0];
      const before = previous
        ? { inApp: previous.in_app, email: previous.email }
        : defaultChannels(kind, principal.role);
      if (before.inApp !== inApp || before.email !== email) {
        await client.query(
          `INSERT INTO notification_preferences (tenant_id,user_id,kind,in_app,email) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (tenant_id,user_id,kind)
           DO UPDATE SET in_app=EXCLUDED.in_app,email=EXCLUDED.email,updated_at=now()`,
          [principal.tenantId, principal.userId, kind, inApp, email],
        );
        await appendAudit(client, principal, {
          action: "notification.preference_updated",
          targetType: "user",
          targetId: principal.userId,
          requestId: String(request.id),
          previousValue: { kind, ...before },
          newValue: { kind, inApp, email },
        });
      }
      return { kind, inApp, email };
    });
  }

  private allowedKinds(role: AuthenticatedRequest["principal"]["role"]) {
    return (Object.keys(notificationKinds) as NotificationKind[]).filter(
      (kind) => can(role, notificationKinds[kind].permission),
    );
  }
}

/** The text comes ready in both languages, so a new kind needs no portal change. */
function presentNotification({
  kind,
  dedupe_key,
  params,
  ...row
}: NotificationRow) {
  const { category, view, tab, target }: NotificationKindDefinition =
    notificationKinds[kind];
  return {
    ...row,
    kind,
    category,
    view,
    target:
      tab || target
        ? {
            ...(tab ? { tab } : {}),
            ...(target
              ? { [target]: target === "ticket" ? params.ticket : dedupe_key }
              : {}),
          }
        : null,
    text: {
      en: notificationText(kind, "en", params, row.occurrences),
      ar: notificationText(kind, "ar", params, row.occurrences),
    },
  };
}

function isIdList(value: unknown) {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 200 &&
    value.every((id) => isUUID(id))
  );
}
