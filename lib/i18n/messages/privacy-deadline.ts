import { createTranslator } from "../translate.ts";
import { arabicPrivacyDeadline } from "./ar/privacy-deadline.ts";
import { englishPrivacyDeadline } from "./en/privacy-deadline.ts";

// Load these messages with Settings, outside the initial workspace bundle.
export const deadlineMessages = {
  en: createTranslator(englishPrivacyDeadline),
  ar: createTranslator(arabicPrivacyDeadline),
};
