import { expect, type Locator } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";

// Counts loading placeholders in the scroll area that holds the element: the
// nearest scrolling ancestor, or the whole document.
function loadingInScrollArea(element: Element) {
  let area = element.parentElement;
  while (area && area !== document.body) {
    if (/auto|scroll/u.test(getComputedStyle(area).overflowY)) break;
    area = area.parentElement;
  }
  const scope = area && area !== document.body ? area : document;
  return scope.querySelectorAll(".review-loading").length;
}

// #1445 captures: brings a group of native date fields and their value lines
// wholly into frame and proves each part is whole (ratio 1), so a capture never
// shows a line cut at an edge. Lazy sections in the same scroll area load
// first: one that grows after the scroll pushes the group back out of frame.
// Fonts load first too, because the Arabic font changes line heights.
export async function frameDateFields(group: Locator, parts: Locator[]) {
  const loading = () => group.evaluate(loadingInScrollArea);
  const message = "lazy sections in the scroll area have loaded";
  await expect.poll(loading, { message }).toBe(0);
  const page = group.page();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await readyBoundingBox(group);
  await group.evaluate((element) =>
    element.scrollIntoView({ block: "center", behavior: "instant" }),
  );
  await readyBoundingBox(group);
  for (const [index, part] of parts.entries()) {
    const whole = `date part ${index} is whole`;
    await expect(part, whole).toBeInViewport({ ratio: 1 });
  }
}
