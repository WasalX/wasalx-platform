import type { Locale } from "../i18n/locales.ts";

export type ContentSection = {
  id: string;
  title: string;
  /** A string is a paragraph; an array is a bulleted list. */
  body: readonly (string | readonly string[])[];
};
export type LocalizedSections = Readonly<
  Record<Locale, readonly ContentSection[]>
>;
