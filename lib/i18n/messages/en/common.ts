import type { MessageDictionary } from "../../translate.ts";
import { englishErrorMessages } from "./errors.ts";

export const englishCommonMessages = {
  "common.brand.name": "WasalX",
  "common.metadata.defaultTitle": "WasalX — Connected support operations",
  "common.metadata.titleTemplate": "%s · WasalX",
  "common.metadata.description":
    "Email, WhatsApp groups and bot handoffs in one shared inbox. Assign, reply and follow up with a clear owner for every conversation.",
  "common.metadata.openGraphDescription":
    "Email, WhatsApp groups and bot handoffs. One shared inbox for your team.",
  "common.metadata.openGraphAlt": "WasalX shared inbox for email and WhatsApp",
  "common.actions.cancel": "Cancel",
  "common.actions.close": "Close",
  "common.actions.continue": "Continue",
  "common.actions.retry": "Try again",
  "common.actions.refresh": "Refresh",
  "common.actions.remove": "Remove",
  "common.actions.clearFilters": "Clear filters",
  "common.filters.categoryLabel": "Filter by category",
  "common.filters.allCategories": "All categories",
  "common.filters.supportWorkspace": "Support workspace",
  "common.shortcut.search": "Ctrl K",
  "common.shortcut.filter": "/",
  "common.actions.signIn": "Sign in",
  "common.actions.goHome": "Go to Home",
  "common.actions.save": "Save",
  "common.forms.required": "(required)",
  "common.forms.controlCharacters":
    "Remove the invisible control characters from this text.",
  "common.forms.tooLong": "Shorten this to {max} characters or fewer.",
  "common.locale.label": "Language",
  "common.locale.en": "English",
  "common.locale.ar": "العربية",
  "common.status.active": "Active",
  "common.status.inactive": "Inactive",
  "common.status.connected": "Connected",
  "common.status.disconnected": "Disconnected",
  "common.status.loading": "Loading",
  "common.status.pending": "Pending",
  "common.status.failed": "Failed",
  ...englishErrorMessages,
  "common.boundary.error.heading": "WasalX is temporarily unavailable",
  "common.boundary.error.description":
    "Nothing was recorded as complete. Try again, or sign in if the problem continues.",
  "common.notFound.title": "Page not found",
} as const satisfies MessageDictionary;
