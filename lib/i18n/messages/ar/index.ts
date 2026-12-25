import type { DictionaryFor } from "../../translate.ts";
import type { englishMessages } from "../en/index.ts";
import { arabicAuthMessages } from "./auth.ts";
import { arabicAutomationMessages } from "./automation.ts";
import { arabicCommonMessages } from "./common.ts";
import { arabicCaseMessages } from "./cases.ts";
import { arabicCaseListMessages } from "./case-list.ts";
import { arabicInvitationMessages } from "./invitation.ts";
import { arabicMarketingMessages } from "./marketing.ts";
import { arabicPlatformMessages } from "./platform.ts";
import { arabicTenantMessages } from "./tenant.ts";
import { arabicShellMessages } from "./shell.ts";
import { arabicInboxListMessages } from "./inbox-list.ts";
import { arabicConversationMessages } from "./conversation.ts";
import { arabicConversationPiecesMessages } from "./conversation-pieces.ts";
import { arabicNewConversationMessages } from "./new-conversation.ts";
import { arabicGroupChatMessages } from "./group-chat.ts";
import { arabicDetailsMessages } from "./details.ts";
import { arabicHomeMessages } from "./home.ts";
import { arabicReportsMessages } from "./reports.ts";
import { arabicCustomersMessages } from "./customers.ts";
import { arabicActivityMessages } from "./activity.ts";
import { arabicChannelsMessages } from "./channels.ts";
import { arabicNumberMessages } from "./number.ts";
import { arabicGroupSetupMessages } from "./group-setup.ts";
import { arabicOfficialNumberMessages } from "./official-number.ts";
import { arabicOfficialAdminMessages } from "./official-admin.ts";
import { arabicBotsMessages } from "./bots.ts";
import { arabicBotListMessages } from "./bot-list.ts";
import { arabicLibraryMessages } from "./library.ts";
import { arabicPeopleMessages } from "./people.ts";
import { arabicWorkspaceSetupMessages } from "./workspace-setup.ts";
import { arabicTeamsMessages } from "./teams.ts";
import { arabicEmailSetupMessages } from "./email-setup.ts";
import { arabicSecurityMessages } from "./security.ts";
import { arabicEntryMessages } from "./entry.ts";
import { arabicEventRulesMessages } from "./event-rules.ts";
import { arabicConversationSetupMessages } from "./conversation-setup.ts";
import { arabicOperatorMessages } from "./operator.ts";
import { arabicOperatorToolsMessages } from "./operator-tools.ts";
import { arabicPlatformSettingsMessages } from "./platform-settings.ts";
import { arabicQuickRepliesMessages } from "./quick-replies.ts";
import { arabicAccountMessages } from "./account.ts";
import { arabicBillingMessages } from "./billing.ts";
import { arabicOperatorBillingMessages } from "./operator-billing.ts";

export const arabicMessages = {
  ...arabicCommonMessages,
  ...arabicAutomationMessages,
  ...arabicCaseMessages,
  ...arabicCaseListMessages,
  ...arabicAuthMessages,
  ...arabicInvitationMessages,
  ...arabicMarketingMessages,
  ...arabicPlatformMessages,
  ...arabicTenantMessages,
  ...arabicShellMessages,
  ...arabicInboxListMessages,
  ...arabicConversationMessages,
  ...arabicConversationPiecesMessages,
  ...arabicNewConversationMessages,
  ...arabicGroupChatMessages,
  ...arabicDetailsMessages,
  ...arabicHomeMessages,
  ...arabicReportsMessages,
  ...arabicCustomersMessages,
  ...arabicActivityMessages,
  ...arabicChannelsMessages,
  ...arabicNumberMessages,
  ...arabicGroupSetupMessages,
  ...arabicOfficialNumberMessages,
  ...arabicOfficialAdminMessages,
  ...arabicBotsMessages,
  ...arabicBotListMessages,
  ...arabicLibraryMessages,
  ...arabicPeopleMessages,
  ...arabicWorkspaceSetupMessages,
  ...arabicTeamsMessages,
  ...arabicEmailSetupMessages,
  ...arabicSecurityMessages,
  ...arabicEntryMessages,
  ...arabicEventRulesMessages,
  ...arabicConversationSetupMessages,
  ...arabicOperatorMessages,
  ...arabicOperatorToolsMessages,
  ...arabicPlatformSettingsMessages,
  ...arabicQuickRepliesMessages,
  ...arabicAccountMessages,
  ...arabicBillingMessages,
  ...arabicOperatorBillingMessages,
} as const satisfies DictionaryFor<typeof englishMessages>;
