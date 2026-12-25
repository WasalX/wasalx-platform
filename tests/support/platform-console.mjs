/** Opens a place of the operators' console: tenants, capacity, support, costs, reviews, audit or settings. */
export async function openPlatformPlace(page, place) {
  await page
    .getByRole("complementary")
    .locator(`#platform-navigation a[href="#${place}"]`)
    .click();
}

/** Opens one workspace from the list, where its actions are. */
export async function openPlatformWorkspace(page, name) {
  await page
    .getByRole("main")
    .locator("#tenants")
    .getByRole("cell", { name, exact: true })
    .getByRole("button", { name, exact: true })
    .click();
  await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
}

/** Opens the menu that holds the language, theme and sign-out controls. */
export async function openPlatformAccount(page) {
  const account = page.locator('button[aria-controls="platform-account"]');
  if ((await account.getAttribute("aria-expanded")) !== "true")
    await account.click();
}
