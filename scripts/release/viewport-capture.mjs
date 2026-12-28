// Shared viewport evidence check for frozen release drivers. The helper stays
// inside the release bundle so the staged closure can bind it by hash.
import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function captureViewport(page, subject, details = []) {
  const targets = [subject, ...details];
  for (const target of targets)
    assert.equal(
      target.page(),
      page,
      "captureViewport requires locators from the captured page",
    );
  await expect(subject, "capture subject").toBeVisible();
  await subject.scrollIntoViewIfNeeded();
  for (const [index, target] of targets.entries())
    await expect(
      target,
      index ? `capture detail ${index}` : "capture subject",
    ).toBeInViewport();
  return page.screenshot();
}
