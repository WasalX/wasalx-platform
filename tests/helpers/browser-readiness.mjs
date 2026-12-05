import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";

/**
 * @template T
 * @param {import("@playwright/test").Page} page
 * @param {() => Promise<T>} measure
 * @returns {Promise<T>}
 */
export async function readStableLayout(page, measure) {
  let previous;
  let measurement;
  await expect
    .poll(
      async () => {
        await page.evaluate(async () => {
          await document.fonts.ready;
        });
        measurement = await measure();
        const fontsLoaded = await page.evaluate(
          () => document.fonts.status === "loaded",
        );
        const snapshot =
          fontsLoaded && measurement != null
            ? JSON.stringify(measurement)
            : undefined;
        const settled = snapshot !== undefined && snapshot === previous;
        previous = snapshot;
        return settled;
      },
      { message: "Layout must settle before measuring" },
    )
    .toBe(true);
  return measurement;
}

/** @param {import("@playwright/test").Locator} target */
export async function readyBoundingBox(target) {
  await expect(target).toBeVisible();
  return readStableLayout(target.page(), () => target.boundingBox());
}

/**
 * @param {import("@playwright/test").Locator} target
 * @param {string} key
 */
export async function pressWhenReady(
  target,
  key,
  { alreadyFocused = false } = {},
) {
  await expect(target).toBeVisible();
  await expect(target).toBeEnabled();
  if (!alreadyFocused) await target.focus();
  await expect(target).toBeFocused();
  await target.page().keyboard.press(key);
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {...string} selectors
 */
export async function axeOnReady(page, ...selectors) {
  const audit = new AxeBuilder({ page });
  for (const selector of selectors) {
    await expect(
      page.locator(selector).filter({ visible: true }).first(),
    ).toBeVisible();
    audit.include(selector);
  }
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            document.fonts.status === "loaded" &&
            document
              .getAnimations()
              .every(
                ({ effect, pending, playState }) =>
                  effect?.getComputedTiming().endTime === Infinity ||
                  (!pending && playState !== "running"),
              ),
        ),
      {
        message: "Fonts and finite animations must settle before an axe audit",
      },
    )
    .toBe(true);
  return audit;
}
