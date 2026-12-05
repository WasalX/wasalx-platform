import { expect, type Page } from "@playwright/test";

export async function waitForTenantView(page: Page, view: string) {
  const shell = page.locator('[data-application-ready="true"]');
  await expect(shell).toBeVisible();
  const workspace = shell.locator("#main-content");
  await expect(workspace).toHaveAttribute("data-workspace-view-ready", view);
  return workspace;
}
