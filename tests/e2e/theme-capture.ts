import { expect, type Locator, type Page } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { journeyCapturePath } from "./journey-captures.mjs";
import { captureViewport } from "./viewport-capture";

/** Whether the target itself is painted at its top, middle and bottom, not a bar or an overlay on top of it. */
const uncovered = (target: Locator) =>
  target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    return [box.top + 2, box.top + box.height / 2, box.bottom - 2].every(
      (y) => {
        const hit = document.elementFromPoint(x, y);
        return hit !== null && (element.contains(hit) || hit.contains(element));
      },
    );
  });

/**
 * Captures the state on screen in light and dark. The shell follows a theme
 * saved in another tab, so the theme changes in place: an unsaved form, a
 * pending change or an opened link stays exactly as the journey left it, and
 * no step runs twice. Each `shown` locator must be whole, on screen and not
 * covered in both frames.
 */
export async function captureInBothThemes(
  page: Page,
  frame: {
    name: string;
    viewport: string;
    locale: string;
    subject: Locator;
    shown: Locator[];
  },
) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => {
      const key = "wasalx.theme";
      localStorage.setItem(key, value);
      window.dispatchEvent(
        new StorageEvent("storage", { key, newValue: value }),
      );
    }, theme);
    await expect(page.locator('[data-application-ready="true"]')).toHaveCSS(
      "color-scheme",
      theme,
    );
    await readyBoundingBox(frame.subject);
    await frame.subject.evaluate((element) =>
      element.scrollIntoView({ block: "center", behavior: "instant" }),
    );
    for (const [index, target] of frame.shown.entries())
      await expect
        .poll(() => uncovered(target), {
          message: `${frame.name} detail ${index + 1} is not covered`,
        })
        .toBe(true);
    await captureViewport(page, frame.subject, [], {
      fullyVisible: frame.shown,
      path: journeyCapturePath(frame.name, frame.viewport, theme, frame.locale),
      animations: "disabled",
      caret: "hide",
      scale: "css",
    });
  }
}
