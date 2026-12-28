// Shared viewport evidence check for frozen release drivers. The helper stays
// inside the release bundle so the staged closure can bind it by hash.
import assert from "node:assert/strict";

async function assertVisible(locator, label) {
  assert.equal(await locator.isVisible(), true, `${label} must be visible`);
}

function assertInViewport(page, box, label) {
  const viewport = page.viewportSize();
  assert(box, `${label} must have a bounding box`);
  assert(viewport, "captureViewport requires a page viewport");
  assert(
    box.x < viewport.width &&
      box.x + box.width > 0 &&
      box.y < viewport.height &&
      box.y + box.height > 0,
    `${label} must be in the viewport`,
  );
}

export async function captureViewport(page, subject, details = []) {
  const targets = [subject, ...details];
  for (const target of targets)
    assert.equal(
      target.page(),
      page,
      "captureViewport requires locators from the captured page",
    );
  await assertVisible(subject, "capture subject");
  await subject.scrollIntoViewIfNeeded();
  assertInViewport(page, await subject.boundingBox(), "capture subject");
  for (const [index, target] of details.entries()) {
    const box = await target.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });
    assertInViewport(page, box, `capture detail ${index + 1}`);
  }
  return page.screenshot();
}
