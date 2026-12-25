import { invitationEmailValid } from "./operator-field-rules.js";

/** The profile rules that Settings and the control API share. */
export function workspaceTimeZoneValid(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  // Offsets such as "+03:00" have no daylight rules and are not IANA names.
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/u.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const workspaceContactEmailValid = invitationEmailValid;

/** Black or white, whichever reads better on the workspace color (always at least 4.5:1). */
export function readableTextOn(color: string): "#000000" | "#ffffff" {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(color.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance > 0.179 ? "#000000" : "#ffffff";
}
