/** Opens the account page, which holds the workspace switcher, language, appearance and sign-out. */
export async function openAccountPage(page) {
  await page
    .getByRole("button", { name: /^(?:Your account|حسابي)$/u })
    .click();
  await page
    .getByRole("heading", { level: 1, name: /^(?:Your account|حسابي)$/u })
    .waitFor();
}
