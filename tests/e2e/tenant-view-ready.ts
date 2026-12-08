import { expect, type Locator, type Page } from "@playwright/test";

export async function waitForTenantView(page: Page, view: string) {
  const shell = page.locator('[data-application-ready="true"]');
  await expect(shell).toBeVisible();
  const workspace = shell.locator("#main-content");
  await expect(workspace).toHaveAttribute("data-workspace-view-ready", view);
  return workspace;
}

// The seeded Data services row renders after the Connections view is ready.
// Until then the panel above Meta costs can still change the frame's layout.
export async function waitForConnectionsDataServices(workspace: Locator) {
  const dataServices = workspace.locator(
    'section[aria-labelledby="data-connections-title"]',
  );
  await expect(dataServices.getByRole("listitem").first()).toBeVisible();
}
