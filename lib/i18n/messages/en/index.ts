import { englishAuthMessages } from "./auth.ts";
import { englishInvitationMessages } from "./invitation.ts";
import { englishMarketingMessages } from "./marketing.ts";
import { englishPlatformMessages } from "./platform.ts";
import { englishEntryMessages } from "./entry.ts";
import { englishOperatorMessages } from "./operator.ts";
import { englishOperatorToolsMessages } from "./operator-tools.ts";
import { englishOperatorBillingMessages } from "./operator-billing.ts";
import { englishPlatformSettingsMessages } from "./platform-settings.ts";
import { englishWorkspaceMessages } from "./workspace.ts";

export const englishMessages = {
  ...englishWorkspaceMessages,
  ...englishAuthMessages,
  ...englishInvitationMessages,
  ...englishMarketingMessages,
  ...englishPlatformMessages,
  ...englishEntryMessages,
  ...englishOperatorMessages,
  ...englishPlatformSettingsMessages,
  ...englishOperatorToolsMessages,
  ...englishOperatorBillingMessages,
} as const;
