import { englishAuthMessages } from "./auth.ts";
import { englishAutomationMessages } from "./automation.ts";
import { englishCommonMessages } from "./common.ts";
import { englishCaseMessages } from "./cases.ts";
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
import { englishChannelsMessages } from "./channels.ts";
import { englishGroupSetupMessages } from "./group-setup.ts";
import { englishOfficialNumberMessages } from "./official-number.ts";
import { englishBotsMessages } from "./bots.ts";
import { englishLibraryMessages } from "./library.ts";
import { englishPeopleMessages } from "./people.ts";
import { englishWorkspaceSetupMessages } from "./workspace-setup.ts";
import { englishSecurityMessages } from "./security.ts";
import { englishEntryMessages } from "./entry.ts";
import { englishQuickRepliesMessages } from "./quick-replies.ts";

export const englishMessages = {
  ...englishCommonMessages,
  ...englishAutomationMessages,
  ...englishCaseMessages,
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
  ...englishChannelsMessages,
  ...englishGroupSetupMessages,
  ...englishOfficialNumberMessages,
  ...englishBotsMessages,
  ...englishLibraryMessages,
  ...englishPeopleMessages,
  ...englishWorkspaceSetupMessages,
  ...englishSecurityMessages,
  ...englishEntryMessages,
  ...englishQuickRepliesMessages,
} as const;
