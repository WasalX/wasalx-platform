import type { Locale } from "../locales.ts";
import type { MessageDictionary } from "../translate.ts";
import { arabicWorkspaceMessages } from "./ar/workspace.ts";
import { englishWorkspaceMessages } from "./en/workspace.ts";

/** Areas with their own pages; nothing under /app shows their text. */
export const OUTSIDE_WORKSPACE = [
  "auth",
  "entry",
  "invitation",
  "marketing",
  "operator",
  "operatorAudit",
  "operatorBilling",
  "operatorTools",
  "platform",
  "platformSettings",
] as const;

/** The text /app loads, one script for each language; other areas stay out. */
export function getWorkspaceMessages(locale: Locale): MessageDictionary {
  return locale === "ar" ? arabicWorkspaceMessages : englishWorkspaceMessages;
}
