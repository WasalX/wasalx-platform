import type { MessageDictionary } from "../../translate.ts";

export const englishAuthMessages = {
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
  "auth.error.ownAccount":
    "This workspace does not accept your company sign-in. Sign out, then use your own WasalX sign-in.",
  "auth.error.signOut": "Sign out",
  "auth.company.title": "Sign in with your company",
  "auth.company.detail":
    "Enter your work email and we will take you to your company's sign-in.",
  "auth.company.email": "Work email",
  "auth.company.emailError": "Enter a valid email address.",
  "auth.company.notFound":
    "No company sign-in is set up for this address. Use your WasalX sign-in.",
  "auth.company.submit": "Continue",
  "auth.company.submitting": "Opening…",
  "auth.company.own": "Use my WasalX sign-in",
} as const satisfies MessageDictionary;
