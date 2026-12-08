import { expect, type Page } from "@playwright/test";
import {
  getClientRoutingCapabilities,
  getClientRoutingIntegrations,
  getDashboardData,
  getReviewItems,
  getReviewSummary,
  getTeamAccess,
  getWorkspaceSettings,
} from "../../lib/fixture-data";
import type { FixtureTenantRole } from "../../lib/fixture-role";
import {
  languageTag,
  textDirection,
  type Locale,
} from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { TENANT_VIEW_TITLES } from "../../lib/tenant-view-titles";
import { waitForTenantView } from "../e2e/tenant-view-ready";
import { workspaceReadFixture } from "../e2e/workspace-read.fixture";

export const portalViewports = {
  desktop: { viewport: { width: 1440, height: 1000 } },
  "mobile-390": {
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  },
  "tablet-820": {
    viewport: { width: 820, height: 1180 },
    hasTouch: true,
    isMobile: true,
  },
};

export function portalBrowserOptions(locale: Locale) {
  return {
    locale: languageTag(locale),
    colorScheme: "dark",
    contextOptions: { reducedMotion: "reduce" },
  } as const;
}

export async function installPortalStoryReads(
  page: Page,
  role: FixtureTenantRole,
) {
  const reads = {
    "/api/dashboard": async () => {
      const data = await getDashboardData();
      return { data: { ...data, tenant: { ...data.tenant, role } } };
    },
    "/api/client-routing/capabilities": getClientRoutingCapabilities,
    "/api/client-routing/integrations": getClientRoutingIntegrations,
    "/api/reviews": getReviewItems,
    "/api/reviews/summary": getReviewSummary,
    "/api/settings": getWorkspaceSettings,
    "/api/team": getTeamAccess,
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/inbox" && request.method() === "POST") {
      const json = workspaceReadFixture(
        role,
        request.method(),
        request.postDataJSON(),
      );
      if (json !== null) return route.fulfill({ json });
    }
    if (request.method() === "GET" && Object.hasOwn(reads, path)) {
      const read = reads[path as keyof typeof reads];
      return route.fulfill({ json: await read() });
    }
    throw new Error(
      `Missing Portal shell fixture for ${request.method()} ${path}`,
    );
  });
}

export async function openPortalStory(
  page: Page,
  locale: Locale,
  role: FixtureTenantRole,
  view: string,
) {
  const query = new URLSearchParams({
    id: "product-portal-shell--workspace",
    viewMode: "story",
    globals: `a11y.manual:!true;auditLocale:${locale};auditTheme:dark`,
    args: `role:${role};view:${view};fixtureReads:!true`,
    view,
  });
  const response = await page.goto(`/iframe.html?${query}`);
  expect(response?.ok()).toBe(true);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    textDirection(locale),
  );
  const workspace = await waitForTenantView(page, view);
  const title = getMessages(locale)[TENANT_VIEW_TITLES[view]![0]];
  await expect(
    workspace.getByRole("heading", { level: 1, name: title, exact: true }),
  ).toBeVisible();
  await expect(page).toHaveTitle(`${title} · WasalX`);
}
