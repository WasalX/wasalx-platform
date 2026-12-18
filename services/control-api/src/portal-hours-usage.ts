import { ConflictException } from "@nestjs/common";
import type { DatabaseService } from "./database.service.js";
import { can } from "./rbac.js";
import type { Principal } from "./types.js";

// Managed WhatsApp groups name help-desk hours and targets by ID, which the help desk itself cannot see.
const COLUMNS = {
  HOURS: { column: "business_hours_calendar_id", key: "hours_id" },
  TARGET: { column: "sla_policy_id", key: "target_id" },
} as const;

function area(operation: string) {
  return COLUMNS[operation.split("_", 1)[0] as keyof typeof COLUMNS];
}

export async function refuseGroupSetupDeletion(
  database: DatabaseService,
  tenantId: string,
  operation: string,
  input: Record<string, unknown>,
) {
  if (operation !== "HOURS_DELETE" && operation !== "TARGET_DELETE") return;
  const { column, key } = area(operation);
  const [row] = await database.rows<{ used: boolean }>(
    tenantId,
    `SELECT EXISTS(SELECT 1 FROM group_bindings WHERE tenant_id=$1 AND ${column}=$2) AS used`,
    [tenantId, String(input[key] ?? "")],
  );
  if (row?.used)
    throw new ConflictException({
      code: "SETUP_IN_USE",
      message: "A WhatsApp group uses this. Change the group first.",
    });
}

export async function withGroupSetupUsage(
  database: DatabaseService,
  principal: Principal,
  operation: string,
  result: unknown,
) {
  if (operation !== "HOURS_LIST" && operation !== "TARGET_LIST") return result;
  const list = result as {
    items: { id: string; used_by?: number }[];
    can_manage: boolean;
  };
  const { column } = area(operation);
  const rows = await database.rows<{ id: string; used: number }>(
    principal.tenantId,
    `SELECT ${column} AS id,count(*)::int AS used FROM group_bindings
      WHERE tenant_id=$1 AND ${column}=ANY($2::text[]) GROUP BY ${column}`,
    [principal.tenantId, list.items.map((item) => item.id)],
  );
  const used = new Map(rows.map((row) => [row.id, row.used]));
  return {
    ...list,
    // Native administrators include workspace admins; only settings:write may change these.
    can_manage:
      list.can_manage === true && can(principal.role, "settings:write"),
    items: list.items.map((item) => ({
      ...item,
      used_by: (item.used_by ?? 0) + (used.get(item.id) ?? 0),
    })),
  };
}
