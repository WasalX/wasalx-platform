import { expect, type Locator } from "@playwright/test";

const between = String.raw`[\s\p{P}\p{S}]+`;

/**
 * WCAG 2.2 SC 2.5.3 Label in Name (#1486): a control shows `label` and its
 * accessible name starts with those words, so speech input that says the
 * visible label activates it. Like axe, punctuation such as "…" or a comma
 * between the words is not spoken, so only the words must match in order.
 */
export async function expectNameStartsWithLabel(
  control: Locator,
  label: string,
) {
  await expect(control).toContainText(label);
  const words = label
    .split(/[\s\p{P}\p{S}]+/u)
    .filter(Boolean)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  await expect(control).toHaveAccessibleName(
    new RegExp(`^${words.join(between)}(?=$|[\\s\\p{P}\\p{S}])`, "u"),
  );
}
