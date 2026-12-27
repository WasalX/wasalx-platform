import type { RatingSettings } from "./reports-contract.ts";
import type { SavedReplyDraft } from "./saved-replies-contract.ts";
import type { FieldDefinition } from "./tags-contract.ts";

/** Writes whose unknown outcome SETUP_RECEIPT can recover, by settings screen. */
export const setupWrites = {
  replies: ["SAVED_REPLY_CREATE", "SAVED_REPLY_SAVE", "SAVED_REPLY_DELETE"],
  tags: [
    "TAG_CREATE",
    "TAG_SAVE",
    "TAG_DELETE",
    "FIELD_CREATE",
    "FIELD_SAVE",
    "FIELD_DELETE",
  ],
  rating: ["RATING_SAVE"],
  targetAlerts: ["TARGET_ALERTS_SAVE"],
} as const;
export type SetupArea = keyof typeof setupWrites;
export type SetupWrite = (typeof setupWrites)[SetupArea][number];
export type SetupIntent = { operation_id: string; kind: SetupWrite };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Only the two identifiers are ever stored; anything else in the slot is refused. */
export function parseSetupIntent(
  raw: string | null,
  area: SetupArea,
): SetupIntent | null {
  if (raw === null) return null;
  if (raw.length > 256) throw new Error("Oversized recovery identifiers");
  const value = JSON.parse(raw) as Record<string, unknown> | null;
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).sort().join() !== "kind,operation_id" ||
    typeof value.operation_id !== "string" ||
    !UUID.test(value.operation_id) ||
    !(setupWrites[area] as readonly unknown[]).includes(value.kind)
  )
    throw new Error("Invalid recovery identifiers");
  return value as SetupIntent;
}

export type SetupFailure =
  "reauthenticate" | "denied" | "conflict" | "rejected" | "unknown";

/** Anything the server did not clearly refuse may have been saved, so it stays unknown. */
export function setupFailure(cause: unknown): SetupFailure {
  const { status, code } = (cause ?? {}) as { status?: number; code?: string };
  if (code === "REAUTHENTICATION_REQUIRED") return "reauthenticate";
  if (code === "WORKSPACE_OUTCOME_UNKNOWN") return "unknown";
  if (status === 401 || status === 403) return "denied";
  if (status === 409) return "conflict";
  if (status && [400, 404, 413, 422, 429].includes(status)) return "rejected";
  return "unknown";
}

export type PlaceholderName = "customer" | "agent" | "case";
export type ReplySegment = { text: string } | { placeholder: PlaceholderName };

export function replySegments(body: string): ReplySegment[] {
  return body
    .split(/(\{(?:customer|agent|case)\})/u)
    .filter(Boolean)
    .map((part) => {
      const name = /^\{(customer|agent|case)\}$/u.exec(part)?.[1];
      return name ? { placeholder: name as PlaceholderName } : { text: part };
    });
}

const length = (value: string) => [...value].length;
const control = /\p{Cc}/u;
/** Text may hold line breaks and tabs, nothing else from the control range. */
const bodyControl = /[^\P{Cc}\n\r\t]/u;

export type SetupProblem =
  "required" | "tooLong" | "characters" | "duplicate" | "tooMany";
export type SetupProblems = Partial<
  Record<
    | "name"
    | "shortcut"
    | "body"
    | "teams"
    | "choices"
    | "question_en"
    | "question_ar",
    { problem: SetupProblem; limit?: number }
  >
>;

function line(
  value: string,
  limit: number,
  forbidden: RegExp = control,
  optional = false,
) {
  if (!value.trim())
    return optional ? undefined : ({ problem: "required" } as const);
  if (length(value) > limit) return { problem: "tooLong", limit } as const;
  if (forbidden.test(value)) return { problem: "characters" } as const;
  return undefined;
}

const present = (problems: SetupProblems): SetupProblems =>
  Object.fromEntries(Object.entries(problems).filter(([, value]) => value));

/** null means every team, so an empty choice can never turn into every team by accident. */
export type TeamChoice = string[] | null;
export const teamChoice = (ids: string[]): TeamChoice =>
  ids.length ? ids : null;
const teamProblem = (teams: TeamChoice) =>
  teams?.length === 0 ? ({ problem: "required" } as const) : undefined;

export type ReplyForm = Omit<SavedReplyDraft, "team_ids"> & {
  teams: TeamChoice;
};

/** The slash is how people type it, not part of the stored shortcut. */
export const cleanShortcut = (value: string) =>
  value.trim().replace(/^\/+/u, "");

export const checkReply = (form: ReplyForm) =>
  present({
    name: line(form.name, 160),
    shortcut: line(form.shortcut, 100, control, true),
    body: line(form.body, 4096, bodyControl),
    teams: teamProblem(form.teams),
  });

export const checkTagName = (
  name: string,
  others: readonly { name: string }[],
) => sameName(name, others) ?? line(name, 100, /[\p{Cc},*]/u);

function sameName(name: string, others: readonly { name: string }[]) {
  const key = name.trim().toLowerCase();
  return key && others.some((other) => other.name.toLowerCase() === key)
    ? ({ problem: "duplicate" } as const)
    : undefined;
}

export const choiceLines = (value: string) =>
  value
    .split("\n")
    .map((choice) => choice.trim())
    .filter(Boolean);

export function checkField(
  field: FieldDefinition,
  others: readonly { name: string }[],
) {
  const { choices } = field;
  const choiceProblem = !choices.length
    ? ({ problem: "required" } as const)
    : choices.length > 100
      ? ({ problem: "tooMany", limit: 100 } as const)
      : new Set(choices).size !== choices.length
        ? ({ problem: "duplicate" } as const)
        : choices
            .map((choice) => line(choice, 160))
            .find((problem) => problem !== undefined);
  return present({
    name: sameName(field.name, others) ?? line(field.name, 100),
    choices: field.type === "choice" ? choiceProblem : undefined,
  });
}

export const ratingDelays = [0, 5, 15, 30, 60] as const;
export type RatingForm = Pick<
  RatingSettings,
  "enabled" | "question_en" | "question_ar" | "delay_minutes"
> & { teams: TeamChoice };

export const checkRating = (form: RatingForm) =>
  present({
    question_en: line(form.question_en, 500),
    question_ar: line(form.question_ar, 500),
    teams: teamProblem(form.teams),
  });
