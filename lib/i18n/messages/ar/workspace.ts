import { arabicAutomationMessages } from "./automation.ts";
import { arabicCommonMessages } from "./common.ts";
import { arabicCaseMessages } from "./cases.ts";
import { arabicCaseListMessages } from "./case-list.ts";
import { arabicTenantMessages } from "./tenant.ts";
import { arabicShellMessages } from "./shell.ts";
import { arabicInboxListMessages } from "./inbox-list.ts";
import { arabicSearchMessages } from "./search.ts";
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
import { arabicMessageTemplatesMessages } from "./message-templates.ts";
import { arabicOfficialAdminMessages } from "./official-admin.ts";
import { arabicBotsMessages } from "./bots.ts";
import { arabicBotListMessages } from "./bot-list.ts";
import { arabicLibraryMessages } from "./library.ts";
import { arabicPeopleMessages } from "./people.ts";
import { arabicWorkspaceSetupMessages } from "./workspace-setup.ts";
import { arabicTeamsMessages } from "./teams.ts";
import { arabicEmailSetupMessages } from "./email-setup.ts";
import { arabicSecurityMessages } from "./security.ts";
import { arabicEventRulesMessages } from "./event-rules.ts";
import { arabicConversationSetupMessages } from "./conversation-setup.ts";
import { arabicOperatorToolsMessages } from "./operator-tools.ts";
import { arabicQuickRepliesMessages } from "./quick-replies.ts";
import { arabicAccountMessages } from "./account.ts";
import { arabicReleasesMessages } from "./releases.ts";
import { arabicBillingMessages } from "./billing.ts";
import { arabicDeveloperMessages } from "./developer.ts";

/** Every message /app can show. Areas with their own pages are added in index.ts. */
export const arabicWorkspaceMessages = {
  ...arabicCommonMessages,
  ...arabicAutomationMessages,
  ...arabicCaseMessages,
  ...arabicCaseListMessages,
  ...arabicTenantMessages,
  ...arabicShellMessages,
  ...arabicInboxListMessages,
  ...arabicSearchMessages,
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
  ...arabicMessageTemplatesMessages,
  ...arabicOfficialAdminMessages,
  ...arabicBotsMessages,
  ...arabicBotListMessages,
  ...arabicLibraryMessages,
  ...arabicPeopleMessages,
  ...arabicWorkspaceSetupMessages,
  ...arabicTeamsMessages,
  ...arabicEmailSetupMessages,
  ...arabicSecurityMessages,
  ...arabicEventRulesMessages,
  ...arabicConversationSetupMessages,
  ...arabicOperatorToolsMessages,
  ...arabicQuickRepliesMessages,
  ...arabicAccountMessages,
  ...arabicBillingMessages,
  ...arabicReleasesMessages,
  ...arabicDeveloperMessages,
} as const;
