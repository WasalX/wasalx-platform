import { expect, type Locator } from "@playwright/test";

/**
 * WCAG 2.2 SC 2.5.3 Label in Name (#1486): a control shows `label` and its
 * accessible name starts with those words, so speech input that says the
 * visible label activates it. Trailing punctuation such as "…" is not spoken.
 */
export async function expectNameStartsWithLabel(
  control: Locator,
  label: string,
) {
  await expect(control).toContainText(label);
  const spoken = label.replace(/[\p{P}\p{S}\s]+$/u, "");
  const pattern = spoken.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  await expect(control).toHaveAccessibleName(
    new RegExp(`^${pattern}(?=$|[\\s\\p{P}])`, "u"),
  );
}
