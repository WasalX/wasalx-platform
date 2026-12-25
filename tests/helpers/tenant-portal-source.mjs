import { readFileSync } from "node:fs";

// The tenant portal shell, its shared UI helpers, and the views it loads on demand (#183).
export const tenantPortalFiles = [
  "app/WasalXApp.tsx",
  "app/ShellNavigation.tsx",
  "app/LanguageControl.tsx",
  "app/dashboard-data.ts",
  "app/home-numbers.ts",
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
  "app/settings/conversation-setup-ui.tsx",
  "app/tenant-ui.tsx",
  "app/MessageStatus.tsx",
  "app/dialog-close-guard.tsx",
  "app/Connections.tsx",
  "app/ConnectNumber.tsx",
  "app/ConnectPhone.tsx",
  "app/ConnectionDetail.tsx",
  "app/Groups.tsx",
  "app/groups/model.ts",
  "app/groups/RoutingCatalogSelect.tsx",
  "app/groups/TryMessage.tsx",
  "app/groups/AddGroup.tsx",
  "app/groups/GroupSetup.tsx",
  "app/TenantSettings.tsx",
  "app/settings/Privacy.tsx",
  "app/settings/parts.tsx",
  "app/Rules.tsx",
  "app/RuleEditor.tsx",
  "app/RuleOrder.tsx",
  "app/RuleVersions.tsx",
  "app/rule-sets-client.ts",
  "app/Deliveries.tsx",
  "app/DeliveryTable.tsx",
  "app/Audit.tsx",
  "app/TeamAccess.tsx",
  "app/people/InvitationPanel.tsx",
  "app/people/InviteDialog.tsx",
  "app/people/MemberPanel.tsx",
  "app/people/PanelFeedback.tsx",
  "app/people/RoleOptions.tsx",
  "app/people/RolesTable.tsx",
  "app/people/SupportAccess.tsx",
  "app/MetaCostDisclosure.tsx",
  "app/MetaTemplateList.tsx",
];

export function readTenantPortalSource() {
  return tenantPortalFiles
    .map((path) =>
      readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"),
    )
    .join("\n");
}
