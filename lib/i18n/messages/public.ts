import type { Locale } from "../locales.ts";
import { arabicPublicMessages } from "./ar/public.ts";
import { englishPublicMessages } from "./en/public.ts";

export type PublicMessageKey = keyof typeof englishPublicMessages;
export type PublicMessages = Readonly<Record<PublicMessageKey, string>>;

export function getPublicMessages(locale: Locale): PublicMessages {
  return locale === "ar" ? arabicPublicMessages : englishPublicMessages;
}
