import { expect, type Locator, type Page, type Route } from "@playwright/test";

const readyShell = '[data-application-ready="true"]';

/**
 * The live workspace. While a page loads, React can keep the server's copy of it in a
 * hidden element under `body`, so an id names one element only inside this shell (#1482).
 */
export function tenantWorkspace(page: Page) {
  return page.locator(readyShell).locator("#main-content");
}

export async function waitForTenantView(page: Page, view: string) {
  await expect(page.locator(readyShell)).toBeVisible();
  const workspace = tenantWorkspace(page);
  await expect(workspace).toHaveAttribute("data-workspace-view-ready", view);
  return workspace;
}

/**
 * Loads `url` with every client chunk held, so only the server HTML and the
 * stylesheets it links can paint. `firstPaint` asserts a view's own styles in
 * that state (#1464); then the chunks are released and the page finishes loading.
 */
export async function gotoWithClientChunksHeld(
  page: Page,
  url: string,
  firstPaint: () => Promise<void>,
) {
  let release = () => {},
    held = 0;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold = async (route: Route) => {
    held++;
    await released;
    await route.continue();
  };
  await page.route("**/_next/static/chunks/**", hold);
  try {
    await page.goto(url, { waitUntil: "commit" });
    await expect.poll(() => held).toBeGreaterThan(0);
    await firstPaint();
  } finally {
    release();
  }
  await page.waitForLoadState("load");
  await page.unroute("**/_next/static/chunks/**", hold);
}

/** Opens one Settings section by its address and returns the section's region. */
export async function openSettingsSection(page: Page, section: string) {
  await page.goto(`/app?view=settings&tab=${section}`);
  return (await waitForTenantView(page, "settings")).locator("#settings-panel");
}

// The seeded Data services row renders after the Connections view is ready.
// Until then the panel above Meta costs can still change the frame's layout.
export async function waitForConnectionsDataServices(workspace: Locator) {
  const dataServices = workspace.locator(
    'section[aria-labelledby="data-connections-title"]',
  );
  await expect(dataServices.getByRole("listitem").first()).toBeVisible();
}
