const account = /^(?:Your account|حسابي)$/u;

/**
 * Opens the account page, which holds the workspace switcher, language, appearance and sign-out.
 * On a phone, a screen with its own button gives it the place of the account button, so go through Home.
 */
export async function openAccountPage(page) {
  const button = page.getByRole("button", { name: account });
  const home = page.locator('nav a[href*="view=overview"]');
  await button.or(home).first().waitFor();
  if (!(await button.isVisible())) await home.first().click();
  await button.click();
  await page.getByRole("heading", { level: 1, name: account }).waitFor();
}
