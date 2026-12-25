import type { Locator, Page } from "@playwright/test";

const sections = [
  "access",
  "routing",
  "templates",
  "payment",
  "groups",
  "phone-app",
  "move",
  "details",
];

/** Starts the number page with every section open, as after a sign-in step. Call it before the page loads. */
export async function openNumberSections(page: Page) {
  await page.addInitScript((open) => {
    try {
      sessionStorage.setItem("wasalx:number-open", JSON.stringify(open));
    } catch {
      // A blank or sandboxed document has no session storage.
    }
  }, sections);
}

/** Opens one section the way an operator does. */
export async function openNumberSection(dialog: Locator, id: string) {
  await dialog
    .locator(`[data-number-section="${id}"]:not([open]) > summary`)
    .click();
}
