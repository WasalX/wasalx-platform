"use client";

import { formatPastRelativeTime } from "../lib/i18n/format";
import { caseWorkspaceHealth, type DashboardData } from "./dashboard-data";
import { Tag } from "./design-system/kit";
import { useI18n, useRelativeClock } from "./I18nProvider";

/** What to say when the help desk's last good check is too old to trust; null while it is recent or has failed. */
export function useHelpDeskNotChecked(health: DashboardData["health"]) {
  const { locale, t } = useI18n();
  const now = useRelativeClock();
  const { state, checkedAt } = caseWorkspaceHealth(health, now);
  if (state !== "stale") return null;
  return checkedAt === null
    ? t("home.helpDeskNotChecked")
    : t("home.helpDeskNotCheckedSince", {
        time: formatPastRelativeTime(checkedAt, locale, now),
      });
}

/** The neutral tag beside a page title while the reading is stale. It is never green and never counts as a problem. */
export function HelpDeskNotCheckedTag({
  className,
  health,
}: {
  className?: string;
  health: DashboardData["health"];
}) {
  const label = useHelpDeskNotChecked(health);
  return label ? (
    <span className={className} title={label}>
      <Tag filled hue="gray" icon="clock">
        {label}
      </Tag>
    </span>
  ) : null;
}
