import type { MessageDictionary } from "../../translate.ts";

export const englishAuthMessages = {
  "auth.signIn.title": "Sign in to WasalX",
  "auth.signIn.action": "Sign in",
  "auth.signOut.action": "Sign out",
  "auth.error.metadataTitle": "Sign-in error",
  "auth.error.title": "Sign-in could not be completed",
  "auth.error.expiredTitle": "Your sign-in expired",
  "auth.error.invalidState":
    "We could not verify this sign-in. Start again in this browser.",
  "auth.error.default":
    "The request may have expired, or this account may not have an active workspace membership.",
  "auth.error.action": "Try again",
  "auth.error.expired": "Your sign-in request expired. Start again.",
  "auth.error.identity": "This identity could not be linked to the workspace.",
  "auth.error.membership":
    "This account has no active workspace membership. Ask a workspace owner for access.",
  "auth.error.unavailable": "Sign-in is temporarily unavailable.",
} as const satisfies MessageDictionary;
