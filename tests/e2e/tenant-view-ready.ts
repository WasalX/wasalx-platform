import { expect, type Page } from "@playwright/test";

export async function waitForTenantView(page: Page, view: string) {
  const shell = page.locator('[data-application-ready="true"]');
  await expect(shell).toBeVisible();
  await expect(shell.locator("#main-content")).toHaveAttribute(
    "data-workspace-view-ready",
    view,
  );
}
