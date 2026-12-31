// The one definition of a public access request, shared by the portal form, its route and the control API.
export const ACCESS_REQUEST_TEAM_SIZES = [
  "1-5",
  "6-20",
  "21-50",
  "51+",
] as const;
export const ACCESS_REQUEST_LIMITS = {
  fullName: 120,
  email: 254,
  organization: 160,
  message: 2_000,
} as const;
export type AccessRequestState = "PENDING" | "CONTACTED" | "APPROVING" | "ACCEPTED" | "DECLINED";
export type AccessRequestInput = {
  fullName: string;
  email: string;
  organization: string;
  teamSize: (typeof ACCESS_REQUEST_TEAM_SIZES)[number];
  message: string | null;
  locale: "en" | "ar";
};
export type AccessRequestField = Exclude<keyof AccessRequestInput, "locale">;

const fields = [
  "fullName",
  "email",
  "organization",
  "teamSize",
  "message",
  "locale",
];

/** Returns the normalized request, or the fields that need correcting (empty when the shape itself is wrong). */
export function parseAccessRequest(
  value: unknown,
):
  | { ok: true; request: AccessRequestInput }
  | { ok: false; invalid: AccessRequestField[] } {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    return { ok: false, invalid: [] };
  const input = value as Record<string, unknown>;
  if (input.locale !== "en" && input.locale !== "ar")
    return { ok: false, invalid: [] };
  const invalid: AccessRequestField[] = [];
  const line = (key: "fullName" | "organization" | "email") => {
    const text =
      typeof input[key] === "string" ? input[key].normalize("NFC").trim() : "";
    if (
      !text ||
      text.length > ACCESS_REQUEST_LIMITS[key] ||
      /\p{Cc}/u.test(text)
    )
      invalid.push(key);
    return text;
  };
  const fullName = line("fullName");
  const email = line("email").toLowerCase();
  if (
    !invalid.includes("email") &&
    !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u.test(email)
  )
    invalid.push("email");
  const organization = line("organization");
  const teamSize = ACCESS_REQUEST_TEAM_SIZES.find(
    (size) => size === input.teamSize,
  );
  if (!teamSize) invalid.push("teamSize");
  const message =
    typeof input.message === "string"
      ? input.message.normalize("NFC").replaceAll("\r\n", "\n").trim()
      : "";
  if (
    message.length > ACCESS_REQUEST_LIMITS.message ||
    /[^\P{Cc}\n\t]/u.test(message)
  )
    invalid.push("message");
  if (invalid.length || !teamSize) return { ok: false, invalid };
  return {
    ok: true,
    request: {
      fullName,
      email,
      organization,
      teamSize,
      message: message || null,
      locale: input.locale,
    },
  };
}
