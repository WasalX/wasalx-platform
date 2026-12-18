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

export const CONNECTION_NAME_MAX_LENGTH = 160;

/** A connection name on `POST /api/connections` (linked device, and Meta advanced manual setup): trimmed, 1 to 160 UTF-16 units. */
export function connectionNameProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value.trim()) return "required";
  return value.trim().length > CONNECTION_NAME_MAX_LENGTH ? "long" : null;
}

export const META_SIGNUP_NAME_MAX_LENGTH = 100;

/** A connection name on Meta embedded signup: trimmed, 1 to 100 UTF-16 units, and no Unicode Cc anywhere in the sent text. */
export function metaSignupNameProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value.trim()) return "required";
  if (value.trim().length > META_SIGNUP_NAME_MAX_LENGTH) return "long";
  return /\p{Cc}/u.test(value) ? "control" : null;
}

export const META_NUMERIC_ID_DIGITS = { min: 5, max: 32 } as const;

/** A Meta phone-number or WhatsApp Business Account ID: 5 to 32 ASCII digits. */
export function metaNumericIdProblem(value: unknown): FieldProblem | null {
  if (typeof value !== "string" || !value) return "required";
  return /^\d{5,32}$/u.test(value) ? null : "format";
}
