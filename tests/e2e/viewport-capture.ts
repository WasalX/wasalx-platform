import { expect, type Locator, type Page } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";

// A viewport screenshot holds only what is on screen. Scroll to the frame's
// subject and prove that it and the details the frame exists to show are in
// the viewport, so a capture that misses its subject fails instead of passing
// (#1450). Wait for any supplied panel results before settling fonts,
// animations and the subject's box. Full-page and
// element screenshots contain their subject already.
export async function captureViewport(
  page: Page,
  subject: Locator,
  details: Locator[] = [],
  {
    fullyVisible = [],
    ready = [],
    subjectRatio,
    ...options
  }: Omit<NonNullable<Parameters<Page["screenshot"]>[0]>, "fullPage"> & {
    fullyVisible?: Locator[];
    ready?: Locator[];
    subjectRatio?: number;
  } = {},
) {
  for (const result of ready) await expect(result).toBeVisible();
  await readyBoundingBox(subject);
  await subject.scrollIntoViewIfNeeded();
  for (const [index, shown] of [subject, ...details].entries())
    await expect(
      shown,
      index ? `capture detail ${index}` : "capture subject",
    ).toBeInViewport();
  for (const [index, shown] of fullyVisible.entries())
    await expect(
      shown,
      `capture fully visible detail ${index + 1}`,
    ).toBeInViewport({ ratio: 1 });
  if (subjectRatio !== undefined)
    await expect(subject, "capture subject coverage").toBeInViewport({ ratio: subjectRatio });
  return page.screenshot(options);
}
