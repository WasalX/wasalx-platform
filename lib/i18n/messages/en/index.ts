import { englishAuthMessages } from "./auth.ts";
import { englishAutomationMessages } from "./automation.ts";
import { englishCommonMessages } from "./common.ts";
import { englishCaseMessages } from "./cases.ts";
import { englishCaseListMessages } from "./case-list.ts";
import { englishInvitationMessages } from "./invitation.ts";
import { englishMarketingMessages } from "./marketing.ts";
import { englishPlatformMessages } from "./platform.ts";
import { englishTenantMessages } from "./tenant.ts";
import { englishShellMessages } from "./shell.ts";
import { englishInboxListMessages } from "./inbox-list.ts";
import { englishConversationMessages } from "./conversation.ts";
import { englishConversationPiecesMessages } from "./conversation-pieces.ts";
import { englishNewConversationMessages } from "./new-conversation.ts";
import { englishGroupChatMessages } from "./group-chat.ts";
import { englishDetailsMessages } from "./details.ts";
import { englishHomeMessages } from "./home.ts";
import { englishReportsMessages } from "./reports.ts";
import { englishCustomersMessages } from "./customers.ts";
import { englishActivityMessages } from "./activity.ts";
import { englishChannelsMessages } from "./channels.ts";
import { englishNumberMessages } from "./number.ts";
import { englishGroupSetupMessages } from "./group-setup.ts";
import { englishOfficialNumberMessages } from "./official-number.ts";
import { englishOfficialAdminMessages } from "./official-admin.ts";
import { englishBotsMessages } from "./bots.ts";
import { englishBotListMessages } from "./bot-list.ts";
import { englishLibraryMessages } from "./library.ts";
import { englishPeopleMessages } from "./people.ts";
import { englishWorkspaceSetupMessages } from "./workspace-setup.ts";
import { englishTeamsMessages } from "./teams.ts";
import { englishEmailSetupMessages } from "./email-setup.ts";
import { englishSecurityMessages } from "./security.ts";
import { englishEntryMessages } from "./entry.ts";
import { englishEventRulesMessages } from "./event-rules.ts";
import { englishConversationSetupMessages } from "./conversation-setup.ts";
import { englishOperatorMessages } from "./operator.ts";
import { englishOperatorToolsMessages } from "./operator-tools.ts";
import { englishPlatformSettingsMessages } from "./platform-settings.ts";
import { englishQuickRepliesMessages } from "./quick-replies.ts";
import { englishAccountMessages } from "./account.ts";
import { englishBillingMessages } from "./billing.ts";
import { englishOperatorBillingMessages } from "./operator-billing.ts";

export const englishMessages = {
  ...englishCommonMessages,
  ...englishAutomationMessages,
  ...englishCaseMessages,
  ...englishCaseListMessages,
  ...englishAuthMessages,
  ...englishInvitationMessages,
  ...englishMarketingMessages,
  ...englishPlatformMessages,
  ...englishTenantMessages,
  ...englishShellMessages,
  ...englishInboxListMessages,
  ...englishConversationMessages,
  ...englishConversationPiecesMessages,
  ...englishNewConversationMessages,
  ...englishGroupChatMessages,
  ...englishDetailsMessages,
  ...englishHomeMessages,
  ...englishReportsMessages,
  ...englishCustomersMessages,
  ...englishActivityMessages,
  ...englishChannelsMessages,
  ...englishNumberMessages,
  ...englishGroupSetupMessages,
  ...englishOfficialNumberMessages,
  ...englishOfficialAdminMessages,
  ...englishBotsMessages,
  ...englishBotListMessages,
  ...englishLibraryMessages,
  ...englishPeopleMessages,
  ...englishWorkspaceSetupMessages,
  ...englishTeamsMessages,
  ...englishEmailSetupMessages,
  ...englishSecurityMessages,
  ...englishEntryMessages,
  ...englishEventRulesMessages,
  ...englishConversationSetupMessages,
  ...englishOperatorMessages,
  ...englishOperatorToolsMessages,
  ...englishPlatformSettingsMessages,
  ...englishQuickRepliesMessages,
  ...englishAccountMessages,
  ...englishBillingMessages,
  ...englishOperatorBillingMessages,
} as const;
