// Shared browser readiness. tests/browser-readiness.test.mjs enforces its use.
// One rule it cannot detect reliably: after an action that mounts or remounts
// a panel (tab switch, navigation, reload), wait for that panel's own read to
// render before changing state that a `page.route` handler reads (#1407).
import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";

/**
 * The one settle check for measurements and audits: fonts are loaded and
 * finite animations have finished. Looping animations never finish, so they
 * are cancelled back to their base style. Unlike a Playwright screenshot with
 * `animations: "disabled"`, they are not restored afterwards: `axeOnReady`
 * returns before its caller runs the audit, so a restore would bring back the
 * mid-animation state the audit must not see, and `play()` on a cancelled CSS
 * animation restarts it rather than resuming it. A cancelled CSS animation
 * starts again when its element remounts or its `animation-name` changes.
 * @param {import("@playwright/test").Page} page
 */
function pageSettled(page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    for (const animation of document.getAnimations()) {
      if (animation.effect?.getComputedTiming().endTime === Infinity) {
        animation.cancel();
      }
    }
    return (
      document.fonts.status === "loaded" &&
      document
        .getAnimations()
        .every(({ pending, playState }) => !pending && playState !== "running")
    );
  });
}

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
        const pageReady = await pageSettled(page);
        measurement = await measure();
        const snapshot =
          pageReady && measurement != null
            ? JSON.stringify(measurement)
            : undefined;
        const settled = snapshot !== undefined && snapshot === previous;
        previous = snapshot;
        return settled;
      },
      {
        message:
          "Fonts, finite animations and layout must settle before measuring",
      },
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
    .poll(() => pageSettled(page), {
      message: "Fonts and finite animations must settle before an axe audit",
    })
    .toBe(true);
  return audit;
}

const viewportScreenshotOptions = /** @type {const} */ ([
  "animations", "caret", "omitBackground", "path", "quality", "scale", "timeout", "type",
]);

/** @typedef {Pick<NonNullable<Parameters<import("@playwright/test").Page["screenshot"]>[0]>, typeof viewportScreenshotOptions[number]>} CaptureOptions */

/** @param {CaptureOptions} options */
function checkedScreenshotOptions(options) {
  const snapshot = { ...options };
  if ("clip" in options || "fullPage" in options ||
    Object.keys(snapshot).some(key => !viewportScreenshotOptions.some(option => option === key))) {
    throw new Error("Capture requires an uncropped viewport or element. Unsupported screenshot option.");
  }
  return snapshot;
}

/** Preserve an existing element-sized frame or pixel measurement.
 * @param {import("@playwright/test").Locator} subject
 * @param {CaptureOptions} options
 */
export async function captureElement(subject, options = {}) {
  const screenshotOptions = checkedScreenshotOptions(options);
  await readyBoundingBox(subject);
  return subject.screenshot(screenshotOptions);
}

/** Preserve the existing Playwright element baselines and their comparison settings.
 * @param {import("@playwright/test").Locator} subject
 * @param {string} name
 * @param {Pick<CaptureOptions, "animations" | "caret" | "scale" | "timeout"> & { maxDiffPixels?: number }} options
 */
export async function expectElementScreenshot(subject, name, { maxDiffPixels, ...options } = {}) {
  const screenshotOptions = checkedScreenshotOptions(options);
  await expect(subject).toBeVisible();
  await expect(subject).toHaveScreenshot(name, { ...screenshotOptions, maxDiffPixels });
}

/**
 * Scroll to and settle the subject. Large subjects and ordinary details must
 * intersect the viewport; controls in wholeDetails must fit, including inside
 * their scroll containers.
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} subject
 * @param {import("@playwright/test").Locator[]} details
 * @param {CaptureOptions} options
 * @param {import("@playwright/test").Locator[]} wholeDetails
 */
export async function captureViewport(page, subject, details = [], options = {}, wholeDetails = []) {
  const checks = [
    { target: subject, label: "capture subject", ratio: 0 },
    ...Array.from(details, (target, index) => ({ target, label: `capture detail ${index + 1}`, ratio: 0 })),
    ...Array.from(wholeDetails, (target, index) => ({ target, label: `whole capture detail ${index + 1}`, ratio: 1 })),
  ];
  for (const { target } of checks) {
    if (target.page() !== page) throw new Error("captureViewport requires all locators to belong to the same page");
  }
  const screenshotOptions = checkedScreenshotOptions(options);
  await readyBoundingBox(subject);
  await subject.scrollIntoViewIfNeeded();
  for (const { target, label, ratio } of checks) {
    await expect(target, label).toBeVisible();
    await expect(target, label).toBeInViewport({ ratio });
  }
  return page.screenshot(screenshotOptions);
}
