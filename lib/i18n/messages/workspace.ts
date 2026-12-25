import type { Locale } from "../locales.ts";
import type { MessageDictionary } from "../translate.ts";
import { getMessages } from "./index.ts";

/** Areas with their own pages; nothing under /app shows their text. */
export const OUTSIDE_WORKSPACE = [
  "auth",
  "entry",
  "invitation",
  "marketing",
  "operator",
  "platform",
] as const;
const outside: ReadonlySet<string> = new Set(OUTSIDE_WORKSPACE);
const workspaceMessages = new Map<Locale, MessageDictionary>();

/** The text that /app sends to the browser: every page load carries it, so other areas stay out. */
export function getWorkspaceMessages(locale: Locale): MessageDictionary {
  let messages = workspaceMessages.get(locale);
  if (!messages) {
    messages = Object.fromEntries(
      Object.entries(getMessages(locale)).filter(
        ([key]) => !outside.has(key.slice(0, key.indexOf("."))),
      ),
    );
    workspaceMessages.set(locale, messages);
  }
  return messages;
}
