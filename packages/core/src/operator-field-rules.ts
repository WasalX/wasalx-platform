// Field rules the control API enforces and the operator forms check before they send
// (DESIGN.md Inputs). One source, so a value a form accepts is never rejected by the
// server for a reason the form could have named under the field.

/** C0 controls and DEL; group text may keep tab, line feed and carriage return. */
export function hasControlCharacters(value: string, allowTabAndBreaks = false) {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    if (allowTabAndBreaks && (code === 9 || code === 10 || code === 13))
      return false;
    return code < 32 || code === 127;
  });
}

export type FieldProblem =
  "required" | "long" | "short" | "control" | "format" | "range";

/** Trimmed operator text such as a bot agent prefix: no surrounding space, 1 to `maximum` code points, no controls. */
export function boundedTextProblem(
  value: unknown,
  maximum: number,
): FieldProblem | null {
  if (typeof value !== "string" || value !== value.trim() || value.length < 1)
    return "required";
  if (Array.from(value).length > maximum) return "long";
  return hasControlCharacters(value) ? "control" : null;
}

/** Official group subject and description as Meta receives them (trimmed, NFC). */
export function officialGroupTextProblem(
  value: unknown,
  maximum: number,
  allowEmpty: boolean,
): FieldProblem | null {
  if (typeof value !== "string") return "required";
  if (hasControlCharacters(value, true)) return "control";
  const normalized = value.trim().normalize("NFC");
  if (!allowEmpty && !normalized) return "required";
  return Array.from(normalized).length > maximum ? "long" : null;
}

export const META_ACCESS_TOKEN_LENGTH = { min: 16, max: 4_096 } as const;

/** A Meta System User access token as the control API accepts it on create and rotation. */
export function metaAccessTokenProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value) return "required";
  if (value.length < META_ACCESS_TOKEN_LENGTH.min) return "short";
  if (value.length > META_ACCESS_TOKEN_LENGTH.max) return "long";
  return hasControlCharacters(value) ? "control" : null;
}

export const INVITATION_EMAIL_MAX_LENGTH = 320;
export const INVITATION_EXPIRY_DAYS = { min: 1, max: 30, default: 7 } as const;

const INVITATION_EMAIL =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/iu;

export function normalizeInvitationEmail(value: unknown) {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

export function invitationEmailValid(value: unknown) {
  const email = normalizeInvitationEmail(value);
  return (
    INVITATION_EMAIL.test(email) &&
    email.length <= INVITATION_EMAIL_MAX_LENGTH &&
    !hasControlCharacters(email)
  );
}

export function invitationExpiryValid(value: unknown) {
  const days = Number(value);
  return (
    Number.isSafeInteger(days) &&
    days >= INVITATION_EXPIRY_DAYS.min &&
    days <= INVITATION_EXPIRY_DAYS.max
  );
}

export const INVITATION_DISPLAY_NAME_MAX_LENGTH = 120;

/** The optional invitee display name: empty after trimming means none; otherwise 1 to 120 UTF-16 units and no controls, tab included. */
export function invitationDisplayNameProblem(
  value: unknown,
): FieldProblem | null {
  if (value === undefined || value === null) return null;
  const name = String(value).trim();
  if (!name) return null;
  if (name.length > INVITATION_DISPLAY_NAME_MAX_LENGTH) return "long";
  return hasControlCharacters(name) ? "control" : null;
}

export function normalizeInvitationDisplayName(value: unknown) {
  if (value === undefined || value === null) return null;
  return String(value).trim() || null;
}

export const PERSON_NAME_MAX_LENGTH = 60;

/** A first or last name on a sign-in account. */
export function personNameProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value.trim()) return "required";
  if (value.trim().length > PERSON_NAME_MAX_LENGTH) return "long";
  // The identity provider refuses these characters in a person's name.
  if (/[<>&"$%!#?§;*~/\\|^=[\]{}()]/u.test(value)) return "format";
  return /\p{Cc}/u.test(value) ? "control" : null;
}

export const ACCOUNT_PASSWORD_LENGTH = { min: 12, max: 128 } as const;

/** Mirrors `passwordPolicy` in the staff realm, which has the final say. */
export function accountPasswordProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value) return "required";
  if (value.length < ACCOUNT_PASSWORD_LENGTH.min) return "short";
  if (value.length > ACCOUNT_PASSWORD_LENGTH.max) return "long";
  if (/\p{Cc}/u.test(value)) return "control";
  return [/\p{Lu}/u, /\p{Ll}/u, /\p{Nd}/u, /[^\p{L}\p{Nd}]/u].every((kind) =>
    kind.test(value),
  )
    ? null
    : "format";
}

export const CONNECTION_NAME_MAX_LENGTH = 100;
export const CONNECTION_NAME_ERROR = {
  code: "CONNECTION_NAME_INVALID",
  message: "A valid connection name is required.",
} as const;

/** Every creation path: 1–100 UTF-16 units after trimming, no Unicode Cc in the submitted text. */
export function connectionNameProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value.trim()) return "required";
  if (value.trim().length > CONNECTION_NAME_MAX_LENGTH) return "long";
  return /\p{Cc}/u.test(value) ? "control" : null;
}

export const META_NUMERIC_ID_DIGITS = { min: 5, max: 32 } as const;

/** A Meta phone-number or WhatsApp Business Account ID: 5 to 32 ASCII digits. */
export function metaNumericIdProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value) return "required";
  return /^\d{5,32}$/u.test(value) ? null : "format";
}

export const REVIEW_REFERENCE_MAX_LENGTH = 256;

/** Corrected reference submitted to reprocess a review item: 1-256 UTF-16 units after NFC and trimming, no C0/DEL controls. */
export function reviewReferenceProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string") return "required";
  const cleaned = value.normalize("NFC").trim();
  if (!cleaned) return "required";
  if (cleaned.length > REVIEW_REFERENCE_MAX_LENGTH) return "long";
  return hasControlCharacters(cleaned) ? "control" : null;
}

const UUID_REFERENCE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Trimmed connection UUID entered to load a Meta routing observation. */
export function connectionReferenceProblem(
  value: unknown,
): FieldProblem | null {
  if (typeof value !== "string" || !value.trim()) return "required";
  return UUID_REFERENCE.test(value.trim()) ? null : "format";
}

export const META_TRANSITION_RECEIVER_MAX_LENGTH = 32;
export const META_TRANSITION_TERMS_VERSION_MAX_LENGTH = 128;
export const META_TRANSITION_TERMS_TEXT_MAX_BYTES = 32_768;

/** Lowercase 64-character SHA-256 digest used by Meta transition review evidence fields. */
export function sha256HexProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value) return "required";
  return /^[a-f0-9]{64}$/u.test(value) ? null : "format";
}

/** Receiving Meta business ID on a managed transition grant: 1-32 ASCII digits. */
export function metaTransitionReceiverIdProblem(
  value: unknown,
): FieldProblem | null {
  if (typeof value !== "string" || !value) return "required";
  if (!/^\d+$/u.test(value)) return "format";
  return value.length > META_TRANSITION_RECEIVER_MAX_LENGTH ? "long" : null;
}

/** Managed transition terms version: 1-128 ASCII letters, digits, dots, underscores, or hyphens. */
export function metaTransitionTermsVersionProblem(
  value: unknown,
): FieldProblem | null {
  if (typeof value !== "string" || !value) return "required";
  if (value.length > META_TRANSITION_TERMS_VERSION_MAX_LENGTH) return "long";
  return /^[A-Za-z0-9._-]+$/u.test(value) ? null : "format";
}

/** Managed transition terms document text: 1-32,768 UTF-8 bytes. */
export function metaTransitionTermsTextProblem(
  value: unknown,
): FieldProblem | null {
  if (typeof value !== "string" || value.length < 1) return "required";
  return new TextEncoder().encode(value).byteLength >
    META_TRANSITION_TERMS_TEXT_MAX_BYTES
    ? "long"
    : null;
}

export const PRIVACY_EXTENSION = {
  minDays: 1,
  maxDays: 30,
  maxTotalDays: 3650,
  minReason: 3,
  maxReason: 500,
} as const;

export function privacyExtensionDaysAvailable(state: string, dueDays: unknown) {
  if (
    !["QUEUED", "RUNNING", "FAILED_RETRYABLE", "BLOCKED_LEGAL_HOLD"].includes(state) ||
    typeof dueDays !== "number" || !Number.isSafeInteger(dueDays) || dueDays < 1
  ) return 0;
  return Math.max(0, Math.min(PRIVACY_EXTENSION.maxDays, PRIVACY_EXTENSION.maxTotalDays - dueDays));
}

export function privacyExtensionReason(value: unknown) {
  if (typeof value !== "string") return null;
  const reason = value.trim();
  const length = Array.from(reason).length;
  if (
    length > PRIVACY_EXTENSION.maxReason ||
    length < PRIVACY_EXTENSION.minReason ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(reason)
  ) return null;
  return reason;
}
