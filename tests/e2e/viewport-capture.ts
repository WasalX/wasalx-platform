import { expect, type Locator, type Page } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";

// A viewport screenshot holds only what is on screen. Scroll to the frame's
// subject and prove that it and the details the frame exists to show are in
// the viewport, so a capture that misses its subject fails instead of passing
// (#1450). Fonts, animations and the subject's box settle first, so a late
// layout shift cannot move the subject after the scroll. The in-viewport check
// also fails when an inner scroller clips the subject. Element screenshots
// contain their element; a full-page one is allowed only where the subject is
// the whole document (documentCaptures in tests/browser-readiness.test.mjs).
export async function captureViewport(
  page: Page,
  subject: Locator,
  details: Locator[] = [],
  options: Omit<
    NonNullable<Parameters<Page["screenshot"]>[0]>,
    "fullPage"
  > = {},
) {
  await readyBoundingBox(subject);
  await subject.scrollIntoViewIfNeeded();
  for (const [index, shown] of [subject, ...details].entries())
    await expect(
      shown,
      index ? `capture detail ${index}` : "capture subject",
    ).toBeInViewport();
  return page.screenshot(options);
}
