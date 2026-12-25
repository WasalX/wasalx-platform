/** One product release and its notes, as the console writes it and every workspace reads it. */
export const RELEASE_NOTE_KINDS = [
  "ACTION",
  "NEW",
  "IMPROVED",
  "FIXED",
  "SECURITY",
] as const;
export type ReleaseNoteKind = (typeof RELEASE_NOTE_KINDS)[number];

export const RELEASE_LIMITS = { title: 160, note: 600, notes: 30 } as const;

export type LocalizedText = { en: string; ar: string };
export type ReleaseNote = { kind: ReleaseNoteKind } & LocalizedText;
export type ProductReleaseInput = {
  /** `MAJOR.MINOR.PATCH`, the stable release tag without its `v`. */
  number: string;
  /** `YYYY-MM-DD` */
  releasedOn: string;
  title: LocalizedText;
  notes: ReleaseNote[];
};
export type ProductRelease = ProductReleaseInput & { id: string };
export type OperatorRelease = ProductRelease & {
  state: "DRAFT" | "PUBLISHED";
  version: number;
  updatedAt: string;
};

export type ReleaseProblem = "number" | "date" | "title" | "notes";

export function isReleaseNumber(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}$/u.test(value)
  );
}

function isCalendarDate(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/u.test(value)
  )
    return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return (
    Number.isFinite(time) && new Date(time).toISOString().startsWith(value)
  );
}

/** Text in both languages, trimmed; null when either is missing, too long or has control characters. */
function localized(value: unknown, maximum: number): LocalizedText | null {
  if (!value || typeof value !== "object") return null;
  const { en, ar } = value as Record<string, unknown>;
  if (typeof en !== "string" || typeof ar !== "string") return null;
  const text = { en: en.trim(), ar: ar.trim() };
  return [text.en, text.ar].every(
    (part) =>
      part.length > 0 && part.length <= maximum && !/\p{Cc}/u.test(part),
  )
    ? text
    : null;
}

export function parseProductRelease(
  value: unknown,
): { release: ProductReleaseInput } | { problem: ReleaseProblem } {
  const input = (value && typeof value === "object" ? value : {}) as Record<
    string,
    unknown
  >;
  if (!isReleaseNumber(input.number)) return { problem: "number" };
  if (!isCalendarDate(input.releasedOn)) return { problem: "date" };
  const title = localized(input.title, RELEASE_LIMITS.title);
  if (!title) return { problem: "title" };
  if (
    !Array.isArray(input.notes) ||
    input.notes.length < 1 ||
    input.notes.length > RELEASE_LIMITS.notes
  )
    return { problem: "notes" };
  const notes: ReleaseNote[] = [];
  for (const raw of input.notes as unknown[]) {
    const text = localized(raw, RELEASE_LIMITS.note);
    const kind = RELEASE_NOTE_KINDS.find(
      (item) => item === (raw as { kind?: unknown } | null)?.kind,
    );
    if (!text || !kind) return { problem: "notes" };
    notes.push({ kind, ...text });
  }
  return {
    release: {
      number: input.number,
      releasedOn: input.releasedOn,
      title,
      notes,
    },
  };
}
