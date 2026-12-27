import { expect, type Locator } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^$|()[\]{}\\]/gu, "\\$&");

/** A rejected field names its problem under it, first in its description (DESIGN.md, Inputs). */
export async function expectFieldError(
  locale: Locale,
  scope: Locator,
  field: Locator,
  errorId: string,
  text: string,
  describedBy = errorId,
) {
  const error = scope.locator(`#${errorId}`);
  await expect(error).toHaveText(text);
  await expect(error).toBeVisible();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAttribute("aria-describedby", describedBy);
  // The error comes first in the description, before any help text.
  await expect(field).toHaveAccessibleDescription(
    new RegExp(`^${escapeRegExp(text)}`, "u"),
  );
  // The error reads in the page direction, not only by color.
  expect(await error.evaluate((node) => getComputedStyle(node).direction)).toBe(
    locale === "ar" ? "rtl" : "ltr",
  );
}
