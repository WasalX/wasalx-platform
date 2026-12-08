import { expect, type Locator } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";

// #1445 captures: brings a group of native date fields and their value lines wholly into
// frame and proves each part is whole (ratio 1), so a capture never shows a line cut at an
// edge. Fonts load first, because the Arabic font changes line heights after first paint.
export async function frameDateFields(group: Locator, parts: Locator[]) {
  await group.page().evaluate(() => document.fonts.ready.then(() => undefined));
  await readyBoundingBox(group);
  await group.evaluate((element) =>
    element.scrollIntoView({ block: "center", behavior: "instant" }),
  );
  await readyBoundingBox(group);
  for (const [index, part] of parts.entries())
    await expect(part, `date field part ${index} is whole in frame`).toBeInViewport({ ratio: 1 });
}
