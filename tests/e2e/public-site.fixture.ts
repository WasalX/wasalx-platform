import type { Page } from "@playwright/test";

export const locale = process.env.WASALX_E2E_LOCALE ?? "en";
export const arabic = locale === "ar";

export async function openChooser(page: Page) {
  const chooser = page.locator(".inbox-browse-toggle");
  if (
    (await chooser.isVisible()) &&
    (await chooser.getAttribute("aria-expanded")) === "false"
  ) {
    await chooser.click();
  }
}
