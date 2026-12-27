import { expect, type Locator, type Page } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { expectTableTimesOnOneLine } from "./table-times.ts";

// A viewport screenshot holds only what is on screen. Scroll to the frame's
// subject and prove that it and the details the frame exists to show are in
// the viewport, so a capture that misses its subject fails instead of passing
// (#1450). Callers wait for async content that affects the frame before this
// helper settles the fonts, animations and subject's box. Every frame also
// checks that the times in its tables stay on one line (#1493). Full-page and
// element screenshots contain their subject already.
export async function captureViewport(
  page: Page,
  subject: Locator,
  details: Locator[] = [],
  {
    fullyVisible = [],
    ...options
  }: Omit<NonNullable<Parameters<Page["screenshot"]>[0]>, "fullPage"> & {
    fullyVisible?: Locator[];
  } = {},
) {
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
  await expectTableTimesOnOneLine(page);
  return page.screenshot(options);
}
