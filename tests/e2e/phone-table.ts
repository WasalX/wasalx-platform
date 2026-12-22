import { expect, test, type Locator, type Page } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { captureViewport } from "./viewport-capture";

// Check the scroll container before framing the row. Scrolling a wide table to
// a price or action must never make a clipped phone layout pass.
export async function expectPhoneCard(
  row: Locator,
  theme: "light" | "dark",
  keySelectors: string[],
  locale: "en" | "ar" = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en",
) {
  const page = row.page();
  expect(page.viewportSize()?.width).toBe(390);
  const language = row.locator("xpath=ancestor::*[@lang][1]");
  await expect(language).toHaveAttribute("lang", locale);
  await expect(row).toHaveCSS("direction", locale === "ar" ? "rtl" : "ltr");
  await expect(row).toHaveCSS("color-scheme", theme);
  await expect(row).toHaveCSS("display", "grid");
  await readyBoundingBox(row);
  const overflow = await row.evaluate((element) => {
    const region = element.closest("table")!.parentElement!;
    const root = document.documentElement;
    return {
      page: root.scrollWidth - root.clientWidth,
      region: region.scrollWidth - region.clientWidth,
      cells: [...element.querySelectorAll("td")].map((cell) => cell.scrollWidth - cell.clientWidth),
    };
  });
  expect(overflow.page, "page overflow").toBeLessThanOrEqual(1);
  expect(overflow.region, "table overflow").toBeLessThanOrEqual(1);
  for (const width of overflow.cells) expect(width, "cell overflow").toBeLessThanOrEqual(1);
  await row.evaluate((element) => element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }));
  await expect(row).toBeInViewport({ ratio: 1 });
  for (const selector of keySelectors) {
    const matches = row.locator(selector);
    expect(await matches.count(), selector).toBeGreaterThan(0);
    for (const target of await matches.all()) await expect(target).toBeInViewport({ ratio: 1 });
  }
}

export async function capturePhoneCard(
  row: Locator,
  name: string,
  theme: "light" | "dark",
  keySelectors: string[],
) {
  if (test.info().project.name !== "mobile-390") return;
  await expectPhoneCard(row, theme, keySelectors);
  const page = row.page();
  const locale = await page.locator("html").getAttribute("lang");
  await test.info().attach(`${name}-mobile-390-${theme}-${locale}`, {
    body: await captureViewport(page, row),
    contentType: "image/png",
  });
}

// The owner journey already captures this exact row in both themes.
export function withCaseCardCheck(open: (page: Page, view: string) => Promise<void>) {
  return async (page: Page, view: string) => {
    await open(page, view);
    if (view !== "cases" || test.info().project.name !== "mobile-390") return;
    const row = page.getByRole("row", { name: /1234567890.*10382/u });
    const theme = await page.evaluate(() => localStorage.getItem("wasalx.theme"));
    if (theme !== "light" && theme !== "dark") throw new Error("The Cases capture needs an explicit theme");
    await expectPhoneCard(row, theme, ["td:nth-child(5) span", "td:last-child button"]);
    await expect(row.locator("time")).toHaveCSS("white-space", "nowrap");
  };
}
