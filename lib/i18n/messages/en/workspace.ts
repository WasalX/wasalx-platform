import { englishAutomationMessages } from "./automation.ts";
import { englishCommonMessages } from "./common.ts";
import { englishCaseMessages } from "./cases.ts";
import { englishCaseListMessages } from "./case-list.ts";
import { englishTenantMessages } from "./tenant.ts";
import { englishShellMessages } from "./shell.ts";
import { englishInboxListMessages } from "./inbox-list.ts";
import { englishSearchMessages } from "./search.ts";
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
import { englishMessageTemplatesMessages } from "./message-templates.ts";
import { englishOfficialAdminMessages } from "./official-admin.ts";
import { englishBotsMessages } from "./bots.ts";
import { englishBotListMessages } from "./bot-list.ts";
import { englishLibraryMessages } from "./library.ts";
import { englishPeopleMessages } from "./people.ts";
import { englishWorkspaceSetupMessages } from "./workspace-setup.ts";
import { englishTeamsMessages } from "./teams.ts";
import { englishEmailSetupMessages } from "./email-setup.ts";
import { englishSecurityMessages } from "./security.ts";
import { englishEventRulesMessages } from "./event-rules.ts";
import { englishConversationSetupMessages } from "./conversation-setup.ts";
import { englishOperatorToolsMessages } from "./operator-tools.ts";
import { englishQuickRepliesMessages } from "./quick-replies.ts";
import { englishAccountMessages } from "./account.ts";
import { englishReleasesMessages } from "./releases.ts";
import { englishBillingMessages } from "./billing.ts";
import { englishDeveloperMessages } from "./developer.ts";

/** Every message /app can show. Areas with their own pages are added in index.ts. */
export const englishWorkspaceMessages = {
  ...englishCommonMessages,
  ...englishAutomationMessages,
  ...englishCaseMessages,
  ...englishCaseListMessages,
  ...englishTenantMessages,
  ...englishShellMessages,
  ...englishInboxListMessages,
  ...englishSearchMessages,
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
  ...englishMessageTemplatesMessages,
  ...englishOfficialAdminMessages,
  ...englishBotsMessages,
  ...englishBotListMessages,
  ...englishLibraryMessages,
  ...englishPeopleMessages,
  ...englishWorkspaceSetupMessages,
  ...englishTeamsMessages,
  ...englishEmailSetupMessages,
  ...englishSecurityMessages,
  ...englishEventRulesMessages,
  ...englishConversationSetupMessages,
  ...englishOperatorToolsMessages,
  ...englishQuickRepliesMessages,
  ...englishAccountMessages,
  ...englishBillingMessages,
  ...englishReleasesMessages,
  ...englishDeveloperMessages,
} as const;
