import { expect, type Page } from "@playwright/test";
import { readStableLayout } from "../helpers/browser-readiness.mjs";

// Every time in a table cell renders on one line and fits its cell, on a
// desktop or tablet row and on a phone card alike (DESIGN.md "Tabs and
// relative times", #1493). Times that are not laid out (a hidden panel or
// card copy) have no line boxes and are skipped.
export async function expectTableTimesOnOneLine(page: Page) {
  const times = await readStableLayout(page, () =>
    page.locator(":is(td, th) time").evaluateAll((elements) =>
      elements.flatMap((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const lines = [...range.getClientRects()].filter(
          (rect) => rect.width > 0 && rect.height > 0,
        );
        if (!lines.length) return [];
        const cell = element.closest("td, th")!;
        const style = getComputedStyle(cell);
        const tops = lines.map((rect) => rect.top);
        const lineHeight = Math.min(...lines.map((rect) => rect.height));
        const width = element.getBoundingClientRect().width;
        const room =
          cell.clientWidth -
          parseFloat(style.paddingInlineStart) -
          parseFloat(style.paddingInlineEnd) +
          1;
        return [
          {
            text: (element as HTMLElement).innerText,
            table: element.closest("table")?.className ?? "",
            oneLine: Math.max(...tops) - Math.min(...tops) <= lineHeight / 2,
            fits: width <= room,
            width: Math.round(width),
            room: Math.round(room),
          },
        ];
      }),
    ),
  );
  expect(
    times.filter(({ oneLine, fits }) => !oneLine || !fits),
    "a table's times stay on one line inside their cell",
  ).toEqual([]);
}
