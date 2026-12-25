import { readFileSync } from "node:fs";

// The tenant portal shell, its shared UI helpers, and the views it loads on demand (#183).
export const tenantPortalFiles = [
  "app/WasalXApp.tsx",
  "app/dashboard-data.ts",
  "app/NotificationCenter.tsx",
  "app/Home.tsx",
  "app/Reports.tsx",
  "app/AutomationLibrary.tsx",
  "app/AccountPanel.tsx",
  "app/settings/WorkingHours.tsx",
  "app/settings/ReplyTargets.tsx",
  "app/settings/SavedReplies.tsx",
  "app/settings/TagsAndFields.tsx",
  "app/settings/CustomerRating.tsx",
  "app/tenant-ui.tsx",
  "app/dialog-close-guard.tsx",
  "app/Connections.tsx",
  "app/ConnectionDetail.tsx",
  "app/Groups.tsx",
  "app/groups/model.ts",
  "app/groups/RoutingCatalogSelect.tsx",
  "app/groups/TryMessage.tsx",
  "app/groups/AddGroup.tsx",
  "app/groups/GroupSetup.tsx",
  "app/TenantSettings.tsx",
  "app/Rules.tsx",
  "app/Deliveries.tsx",
  "app/Audit.tsx",
  "app/TeamAccess.tsx",
  "app/MetaCostDisclosure.tsx",
];

export function readTenantPortalSource() {
  return tenantPortalFiles
    .map((path) =>
      readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"),
    )
    .join("\n");
}
