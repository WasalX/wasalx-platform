import { expect, type Page } from "@playwright/test";

const readyShell = '[data-application-ready="true"]';

export function tenantWorkspace(page: Page) {
  return page.locator(readyShell).locator("#main-content");
}

export async function waitForTenantView(page: Page, view: string) {
  await expect(page.locator(readyShell)).toBeVisible();
  const workspace = tenantWorkspace(page);
  await expect(workspace).toHaveAttribute("data-workspace-view-ready", view);
  return workspace;
}
