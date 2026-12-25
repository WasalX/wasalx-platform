"use client";
import { tenantRoles } from "../../lib/tenant-permissions.ts";
import { useI18n } from "../I18nProvider";

/** Only an owner can hand out the owner role. */
export function RoleOptions({ role }: { role: string }) {
  const { t } = useI18n();
  return tenantRoles
    .filter((option) => option !== "tenant_owner" || role === "tenant_owner")
    .map((option) => (
      <option key={option} value={option}>
        {t(`tenant.role.${option}`)}
      </option>
    ));
}
