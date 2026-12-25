// The one definition of the editable public text, shared by the public pages, the operator editor and the control API.
export type PublicSiteLocale = "en" | "ar";
export type LegalKind = "terms" | "privacy";
export type PublicSiteKind = LegalKind | "company";
export const PUBLIC_SITE_KINDS: readonly PublicSiteKind[] = [
  "company",
  "terms",
  "privacy",
];
/** Two languages at this size stay under the console's 64 KiB request limit. */
export const LEGAL_TEXT_LIMIT = 14_000;

/** What the company tells visitors about itself. `localized` details are written once per language. */
export const COMPANY_DETAILS = {
  legalName: { kind: "text", localized: true, max: 200 },
  registrationNumber: { kind: "text", localized: false, max: 60 },
  address: { kind: "text", localized: true, max: 300 },
  contactEmail: { kind: "email", localized: false, max: 254 },
  hosting: { kind: "text", localized: true, max: 500 },
  backupDays: { kind: "days", localized: false, max: 4 },
  exportDays: { kind: "days", localized: false, max: 4 },
  governingLaw: { kind: "text", localized: true, max: 300 },
  prevailingLanguage: { kind: "language", localized: false, max: 2 },
} as const;
export type CompanyDetail = keyof typeof COMPANY_DETAILS;
/** Keyed by detail, or by `detail.en` and `detail.ar` when it is localized. A missing detail has no key. */
export type CompanyDetails = Record<string, string>;
export type LegalText = Record<PublicSiteLocale, string>;
export type LegalTextProblem =
  "empty" | "tooLong" | "characters" | "heading" | "detail";

export const COMPANY_DETAIL_NAMES = Object.keys(
  COMPANY_DETAILS,
) as CompanyDetail[];
export const companyDetailKeys = (name: CompanyDetail) =>
  COMPANY_DETAILS[name].localized ? [`${name}.en`, `${name}.ar`] : [name];

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]+$/u;
const UNSAFE_LINE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const UNSAFE_TEXT = /[^\P{Cc}\n]|[\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
// `{detail}` or `{detail|words to use while the detail is missing}`.
const DETAIL = /\{([A-Za-z]+)(?:\|([^{}|\n]+))?\}/gu;

function detailValue(name: CompanyDetail, value: string) {
  const { kind, max } = COMPANY_DETAILS[name];
  if (value.length > max || UNSAFE_LINE.test(value)) return false;
  if (kind === "email") return EMAIL.test(value);
  if (kind === "days") return /^[1-9]\d{0,3}$/u.test(value);
  if (kind === "language") return value === "en" || value === "ar";
  return true;
}

/** Trims every detail and leaves empty ones out. `invalid` names the keys to correct. */
export function parseCompanyDetails(
  value: unknown,
): { ok: true; content: CompanyDetails } | { ok: false; invalid: string[] } {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { ok: false, invalid: [] };
  const known = new Map(
    COMPANY_DETAIL_NAMES.flatMap((name) =>
      companyDetailKeys(name).map((key) => [key, name] as const),
    ),
  );
  const content: CompanyDetails = {};
  const invalid: string[] = [];
  for (const [key, raw] of Object.entries(value)) {
    const name = known.get(key);
    if (!name || typeof raw !== "string") return { ok: false, invalid: [] };
    const text = raw.trim();
    if (!text) continue;
    if (detailValue(name, text)) content[key] = text;
    else invalid.push(key);
  }
  return invalid.length ? { ok: false, invalid } : { ok: true, content };
}

export function missingCompanyDetails(details: CompanyDetails) {
  return COMPANY_DETAIL_NAMES.flatMap(companyDetailKeys).filter(
    (key) => !details[key],
  );
}

export function legalTextProblem(text: string): LegalTextProblem | null {
  if (!text) return "empty";
  if (text.length > LEGAL_TEXT_LIMIT) return "tooLong";
  if (UNSAFE_TEXT.test(text)) return "characters";
  if (!text.startsWith("## ")) return "heading";
  const rest = text.replace(DETAIL, (_match, name: string) =>
    Object.hasOwn(COMPANY_DETAILS, name) ? "" : "{",
  );
  return /[{}]/u.test(rest) ? "detail" : null;
}

export const normalizeLegalText = (text: string) =>
  text
    .replace(/\r\n?/gu, "\n")
    .replace(/[^\S\n]+$/gmu, "")
    .trim();

export function parseLegalText(value: unknown):
  | { ok: true; content: LegalText }
  | {
      ok: false;
      problems: Partial<Record<PublicSiteLocale, LegalTextProblem>>;
    } {
  const input =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  if (
    Object.keys(input).sort().join() !== "ar,en" ||
    typeof input.en !== "string" ||
    typeof input.ar !== "string"
  )
    return { ok: false, problems: {} };
  const content = {
    en: normalizeLegalText(input.en),
    ar: normalizeLegalText(input.ar),
  };
  const problems = Object.fromEntries(
    (["en", "ar"] as const).flatMap((locale) => {
      const problem = legalTextProblem(content[locale]);
      return problem ? [[locale, problem]] : [];
    }),
  );
  return Object.keys(problems).length
    ? { ok: false, problems }
    : { ok: true, content };
}

export type LegalSection = {
  id: string;
  title: string;
  body: (string | string[])[];
};
const LANGUAGES = {
  en: { en: "English", ar: "Arabic" },
  ar: { en: "الإنجليزي", ar: "العربي" },
} as const;

/**
 * Turns saved text into sections. A line that needs a missing detail is left out unless it gives other words to use,
 * and a section with nothing left is left out too, so visitors never see a gap.
 */
export function legalSections(
  text: string,
  locale: PublicSiteLocale,
  details: CompanyDetails,
): LegalSection[] {
  const lookup = (name: string) => {
    if (!Object.hasOwn(COMPANY_DETAILS, name)) return undefined;
    const value =
      details[
        COMPANY_DETAILS[name as CompanyDetail].localized
          ? `${name}.${locale}`
          : name
      ];
    return name === "prevailingLanguage" && (value === "en" || value === "ar")
      ? LANGUAGES[locale][value]
      : value;
  };
  const sections: LegalSection[] = [];
  let number = 0;
  let list: string[] | undefined;
  for (const source of text.split("\n")) {
    let missing = false;
    const line = source
      .replace(DETAIL, (_match, name: string, otherwise?: string) => {
        const value = lookup(name) ?? otherwise;
        if (value === undefined) missing = true;
        return value ?? "";
      })
      .trim();
    if (source.startsWith("## ")) {
      number += 1;
      list = undefined;
      sections.push({
        id: `section-${number}`,
        title: line.slice(3).trim(),
        body: [],
      });
      continue;
    }
    const section = sections.at(-1);
    if (!line) {
      list = undefined;
      continue;
    }
    if (missing || !section) continue;
    if (line.startsWith("- ")) {
      if (!list) section.body.push((list = []));
      list.push(line.slice(2).trim());
    } else {
      list = undefined;
      section.body.push(line);
    }
  }
  return sections.filter(({ title, body }) => title && body.length);
}

/** A calendar date, as `YYYY-MM-DD`. */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^2\d{3}-\d{2}-\d{2}$/u.test(value))
    return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}
