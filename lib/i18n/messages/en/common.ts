import type { MessageDictionary } from "../../translate.ts";

export const englishCommonMessages = {
  "common.brand.name": "WasalX",
  "common.metadata.defaultTitle": "WasalX | Shared inbox for teams",
  "common.metadata.titleTemplate": "%s · WasalX",
  "common.metadata.description":
    "Email, WhatsApp groups and bot conversations in one shared inbox. Assign, reply and follow up with a clear owner for every conversation.",
  "common.metadata.openGraphDescription":
    "Email, WhatsApp groups and bot conversations. One shared inbox for your team.",
  "common.actions.cancel": "Cancel",
  "common.actions.close": "Close",
  "common.actions.retry": "Try again",
  "common.actions.refresh": "Refresh",
  "common.actions.remove": "Remove",
  "common.actions.clearFilters": "Clear filters",
  "common.shortcut.filter": "/",
  "common.actions.signIn": "Sign in",
  "common.actions.goHome": "Go to Home",
  "common.actions.save": "Save",
  "common.forms.required": "(required)",
  "common.forms.controlCharacters":
    "Remove the invisible control characters from this text.",
  "common.forms.tooLong": "Shorten this to {max} characters or fewer.",
  "common.locale.label": "Language",
  "common.status.active": "Active",
  "common.status.inactive": "Inactive",
  "common.status.connected": "Connected",
  "common.status.disconnected": "Disconnected",
  "common.status.loading": "Loading",
  "common.status.pending": "Pending",
  "common.status.failed": "Failed",
  "common.errors.generic": "Something went wrong. Try again.",
  "common.errors.unauthenticated": "Sign in to continue.",
  "common.errors.reauthenticationRequired": "Sign in again to continue.",
  "common.errors.forbidden":
    "You do not have permission to perform this action.",
  "common.errors.notFound": "The requested item could not be found.",
  "common.errors.conflict": "This item changed. Reload and try again.",
  "common.errors.rateLimited":
    "Too many requests. Wait a moment and try again.",
  "common.errors.invalid": "Check the information and try again.",
  "common.errors.unavailable": "This service is temporarily unavailable.",
  "common.errors.network": "Check your connection and try again.",
  "common.errors.timeout": "The request took too long. Try again.",
  "common.boundary.error.heading": "WasalX is temporarily unavailable",
  "common.boundary.error.description":
    "Nothing was recorded as complete. Try again, or sign in if the problem continues.",
  "common.notFound.title": "Page not found",
} as const satisfies MessageDictionary;
