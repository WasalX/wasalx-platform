import type { MessageDictionary } from "../../translate.ts";

/** Kept apart: the shell needs these before it has a dictionary, and nothing else of the common text. */
export const englishErrorMessages = {
  "common.errors.generic": "Something went wrong. Try again.",
  "common.errors.unauthenticated": "Sign in to continue.",
  "common.errors.reauthenticationRequired": "Sign in again to continue.",
  "common.errors.forbidden":
    "You do not have permission to perform this action.",
  "common.errors.notFound": "The requested item could not be found.",
  "common.errors.conflict": "This item changed. Reload and try again.",
  "common.errors.planLimitReached": "Your plan’s limit is reached. Change the plan or remove something first.",
  "common.errors.rateLimited":
    "Too many requests. Wait a moment and try again.",
  "common.errors.invalid": "Check the information and try again.",
  "common.errors.unavailable": "This service is temporarily unavailable.",
  "common.errors.network": "Check your connection and try again.",
  "common.errors.timeout": "The request took too long. Try again.",
} as const satisfies MessageDictionary;
