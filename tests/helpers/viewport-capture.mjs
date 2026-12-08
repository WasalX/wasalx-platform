import { expect } from "@playwright/test";
import { readyBoundingBox } from "./browser-readiness.mjs";

/**
 * Scroll to and settle the subject. Large subjects and ordinary details must
 * intersect the viewport; controls in wholeDetails must fit, including inside
 * their scroll containers.
 * @param {import("@playwright/test").Page} page
 * @param {import("@playwright/test").Locator} subject
 * @param {import("@playwright/test").Locator[]} details
 * @param {Omit<NonNullable<Parameters<import("@playwright/test").Page["screenshot"]>[0]>, "clip" | "fullPage">} options
 * @param {import("@playwright/test").Locator[]} wholeDetails
 */
export async function captureViewport(page, subject, details = [], options = {}, wholeDetails = []) {
  const screenshotOptions = { ...options };
  if ("clip" in options || "fullPage" in options || "clip" in screenshotOptions || "fullPage" in screenshotOptions) {
    throw new Error("captureViewport requires an uncropped viewport");
  }
  await readyBoundingBox(subject);
  await subject.scrollIntoViewIfNeeded();
  await expect(subject, "capture subject").toBeInViewport();
  for (const [index, detail] of details.entries()) {
    await expect(detail, `capture detail ${index + 1}`).toBeInViewport();
  }
  for (const [index, detail] of wholeDetails.entries()) {
    await expect(detail, `whole capture detail ${index + 1}`).toBeInViewport({ ratio: 1 });
  }
  return page.screenshot(screenshotOptions);
}
