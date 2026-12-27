import { viewPath } from "./shell";
import { expect, test, type Page } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { consumeExpectedAddAccessDenial } from "./meta-add-access.fixture";
import { consumeExpectedCoexistenceDenial } from "./meta-coexistence.fixture";
import { consumeExpectedDirectSetupDenial } from "./meta-direct-consent.fixture";
import { consumeExpectedLegacyDenial } from "./meta-legacy-migration.fixture";
import { consumeExpectedNumberReleaseDenial } from "./meta-number-release.fixture";
import { consumeExpectedReconnectDenial } from "./meta-reconnect.fixture";
import {
  consumeExpectedRoutingDenial,
  installMetaRoutingReadFixture,
} from "./meta-routing.fixture";
import { consumeExpectedActivationDenial } from "./meta-saved-activation.fixture";
import { consumeExpectedSignupDenial } from "./meta-signup.fixture";
import { consumeExpectedTemplateDenial } from "./meta-template-preparation.fixture";
import { consumeExpectedPrivacyResponse } from "./privacy-settings.fixture";
import { consumeExpectedTeamActionError } from "./team-actions.fixture";
import { TENANT_VIEW_TITLES } from "../../lib/tenant-view-titles";
import { waitForTenantView } from "./tenant-view-ready";
import { consumeExpectedObservationFailure } from "./workspace-access.fixture";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";

export const role = process.env.WASALX_E2E_ROLE ?? "tenant_owner";

export const viewsByRole: Record<string, string[]> = {
  tenant_owner: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "support",
    "audit",
    "releases",
    "settings",
  ],
  tenant_admin: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "support",
    "audit",
    "releases",
    "settings",
  ],
  supervisor: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "audit",
    "releases",
    "settings",
  ],
  agent: [
    "overview",
    "inbox",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "deliveries",
    "releases",
  ],
  auditor: [
    "overview",
    "connections",
    "groups",
    "rules",
    "automation",
    "plugins",
    "routing",
    "cases",
    "deliveries",
    "team",
    "support",
    "audit",
    "releases",
    "settings",
  ],
};

/** The page title: the place, or the section inside Settings. */
export const titleKey: Record<string, keyof typeof arabicMessages> = {
  overview: "shell.place.home",
  inbox: "shell.place.inbox",
  connections: "shell.place.channels",
  groups: "shell.place.channels",
  rules: "shell.place.automation",
  library: "shell.place.automation",
  automation: "shell.place.automation",
  plugins: "shell.place.automation",
  routing: "shell.place.automation",
  cases: "shell.place.home",
  deliveries: "shell.place.home",
  reports: "shell.place.home",
  team: "shell.settings.people",
  support: "shell.settings.support",
  audit: "shell.settings.audit",
  releases: "shell.settings.releases",
  settings: "shell.settings.general",
};

const expectedBackendErrors = new WeakMap<
  Page,
  Array<{ url: string; status: number | string }>
>();
const problems = new WeakMap<Page, string[]>();

export function expectBackendError(
  page: Page,
  path: string,
  status: number | string,
) {
  expectedBackendErrors
    .get(page)
    ?.push({ url: new URL(path, page.url()).href, status });
}

export function expectBackendUrlError(
  page: Page,
  url: string,
  status: number | string,
) {
  expectedBackendErrors.get(page)?.push({ url, status });
}

export function installArabicHooks() {
  test.beforeEach(async ({ page, request }) => {
    if (!process.env.WASALX_E2E_PLATFORM_URL) {
      const response = await request.post("/api/fixture/reset");
      expect(response.ok()).toBe(true);
    }
    await installMetaRoutingReadFixture(page);
    await installWorkspaceReadFixture(page, role);
    const observed: string[] = [];
    const backendErrors: Array<{ url: string; status: number | string }> = [];
    problems.set(page, observed);
    expectedBackendErrors.set(page, backendErrors);
    page.on("console", (message) => {
      if (consumeExpectedTeamActionError(page, message)) return;
      if (message.text().startsWith("Failed to load resource:")) {
        const index = backendErrors.findIndex(
          ({ url, status }) =>
            url === message.location().url &&
            message.text().includes(String(status)),
        );
        if (index >= 0) {
          backendErrors.splice(index, 1);
          return;
        }
      }
      if (
        message.type() === "error" &&
        !consumeExpectedNumberReleaseDenial(page, message) &&
        !consumeExpectedPrivacyResponse(page, message) &&
        !consumeExpectedActivationDenial(page, message) &&
        !consumeExpectedDirectSetupDenial(page, message) &&
        !consumeExpectedSignupDenial(page, message) &&
        !consumeExpectedReconnectDenial(page, message) &&
        !consumeExpectedCoexistenceDenial(page, message) &&
        !consumeExpectedAddAccessDenial(page, message) &&
        !consumeExpectedRoutingDenial(page, message) &&
        !consumeExpectedTemplateDenial(page, message) &&
        !consumeExpectedLegacyDenial(page, message) &&
        !consumeExpectedObservationFailure(page, message)
      ) {
        observed.push(message.text());
      }
    });
    page.on("pageerror", (error) => observed.push(error.message));
  });

  test.afterEach(async ({ page }) =>
    expect(problems.get(page) ?? []).toEqual([]),
  );
}

export async function open(page: Page, view: string) {
  await page.goto(viewPath(view, role));
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await waitForTenantView(page, view);
  const documentTitle =
    arabicMessages[
      view === "settings" ? titleKey[view] : TENANT_VIEW_TITLES[view][0]
    ];
  // Agents reach most views by link only, and such a view is named by itself.
  const title =
    role === "agent" ? documentTitle : arabicMessages[titleKey[view]];
  await expect(
    page.getByRole("heading", { level: 1, name: title, exact: true }),
  ).toHaveCount(1);
  await expect(page).toHaveTitle(`${documentTitle} · WasalX`);
}
