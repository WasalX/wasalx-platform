import type { Locator, Page, TestInfo } from "@playwright/test";
import { journeyCapturePath } from "./journey-captures.mjs";
import { captureViewport } from "./viewport-capture";

// A desktop journey that captures a table also frames that table at tablet
// width (820 px) as `<name>-narrow`, so the shared capture checks, including
// one-line table times, run there too (#1493). The subject is the table's
// scroll region: at 820 px a wide table may scroll inside it. The desktop size
// comes back afterwards, so the journey continues unchanged.
export async function captureTableAtTablet(
  page: Page,
  testInfo: TestInfo,
  frame: { name: string; theme: string; locale: string; region: Locator },
) {
  if (testInfo.project.name !== "desktop") return;
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 820, height: 1_180 });
  try {
    await captureViewport(page, frame.region, [], {
      path: journeyCapturePath(
        `${frame.name}-narrow`,
        "tablet-820",
        frame.theme,
        frame.locale,
      ),
      animations: "disabled",
      caret: "hide",
      scale: "css",
    });
  } finally {
    await page.setViewportSize(desktop);
  }
}
