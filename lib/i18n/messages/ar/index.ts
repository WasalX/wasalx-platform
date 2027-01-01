import { arabicPrivacyDeadline } from "./privacy-deadline.ts";
import type { DictionaryFor } from "../../translate.ts";
import type { englishMessages } from "../en/index.ts";
import { arabicAuthMessages } from "./auth.ts";
import { arabicInvitationMessages } from "./invitation.ts";
import { arabicMarketingMessages } from "./marketing.ts";
import { arabicPlatformMessages } from "./platform.ts";
import { arabicEntryMessages } from "./entry.ts";
import { arabicOperatorMessages } from "./operator.ts";
import { arabicOperatorBillingMessages } from "./operator-billing.ts";
import { arabicPlatformSettingsMessages } from "./platform-settings.ts";
import { arabicWorkspaceMessages } from "./workspace.ts";

export const arabicMessages = {
  ...arabicWorkspaceMessages,
  ...arabicPrivacyDeadline,
  ...arabicAuthMessages,
  ...arabicInvitationMessages,
  ...arabicMarketingMessages,
  ...arabicPlatformMessages,
  ...arabicEntryMessages,
  ...arabicOperatorMessages,
  ...arabicPlatformSettingsMessages,
  ...arabicOperatorBillingMessages,
} as const satisfies DictionaryFor<typeof englishMessages>;
