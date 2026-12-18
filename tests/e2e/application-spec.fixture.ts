import { waitForTenantView } from "./tenant-view-ready";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";
import { consumeExpectedPrivacyResponse } from "./privacy-settings.fixture";
import { consumeExpectedLegacyDenial } from "./meta-legacy-migration.fixture";
import {
  consumeExpectedRoutingDenial,
  installMetaRoutingReadFixture,
} from "./meta-routing.fixture";
import { consumeExpectedCoexistenceDenial } from "./meta-coexistence.fixture";
import { consumeExpectedTemplateDenial } from "./meta-template-preparation.fixture";
import { consumeExpectedAddAccessDenial } from "./meta-add-access.fixture";
import { consumeExpectedActivationDenial } from "./meta-saved-activation.fixture";
import { consumeExpectedNumberReleaseDenial } from "./meta-number-release.fixture";
import { consumeExpectedReconnectDenial } from "./meta-reconnect.fixture";
import { consumeExpectedObservationFailure } from "./workspace-access.fixture";
import { consumeExpectedDirectSetupDenial } from "./meta-direct-consent.fixture";
import { consumeExpectedSignupDenial } from "./meta-signup.fixture";
import { consumeExpectedTeamActionError } from "./team-actions.fixture";
import { expect, test, type Page } from "@playwright/test";

export const role = process.env.WASALX_E2E_ROLE ?? "tenant_owner";

export const personas: Record<string, { name: string; label: string }> = {
  tenant_owner: { name: "Maya Al-Salem", label: "Tenant owner" },
  tenant_admin: { name: "Omar Haddad", label: "Tenant administrator" },
  supervisor: { name: "Sara Khan", label: "Supervisor" },
  agent: { name: "Amal Rahman", label: "Agent" },
  auditor: { name: "Faisal Noor", label: "Auditor" },
};

export const titles: Record<string, string> = {
  overview: "Operational overview",
  inbox: "Inbox",
  connections: "Connections",
  groups: "Managed groups",
  rules: "Identifier rules",
  automation: "Workflows",
  plugins: "Plugins",
  routing: "Client routing",
  cases: "Cases",
  deliveries: "Message delivery",
  team: "Team & access",
  support: "Support access",
  audit: "Audit trail",
  settings: "Workspace settings",
};

export const navigationByRole: Record<string, string[]> = {
  tenant_owner: [
    "Overview",
    "Inbox",
    "Connections",
    "Groups",
    "Rules",
    "Workflows",
    "Plugins",
    "Client routing",
    "Cases",
    "Deliveries",
    "Team & access",
    "Support access",
    "Audit",
    "Settings",
  ],
  tenant_admin: [
    "Overview",
    "Inbox",
    "Connections",
    "Groups",
    "Rules",
    "Workflows",
    "Plugins",
    "Client routing",
    "Cases",
    "Deliveries",
    "Team & access",
    "Support access",
    "Audit",
    "Settings",
  ],
  supervisor: [
    "Overview",
    "Inbox",
    "Connections",
    "Groups",
    "Rules",
    "Workflows",
    "Plugins",
    "Client routing",
    "Cases",
    "Deliveries",
    "Team & access",
    "Audit",
    "Settings",
  ],
  agent: [
    "Overview",
    "Inbox",
    "Connections",
    "Groups",
    "Rules",
    "Workflows",
    "Plugins",
    "Client routing",
    "Deliveries",
  ],
  auditor: [
    "Overview",
    "Connections",
    "Groups",
    "Rules",
    "Workflows",
    "Plugins",
    "Client routing",
    "Cases",
    "Deliveries",
    "Team & access",
    "Support access",
    "Audit",
    "Settings",
  ],
};

export const viewForNavigation: Record<string, string> = {
  Overview: "overview",
  Inbox: "inbox",
  Connections: "connections",
  Groups: "groups",
  Rules: "rules",
  Workflows: "automation",
  Plugins: "plugins",
  "Client routing": "routing",
  Cases: "cases",
  Deliveries: "deliveries",
  "Team & access": "team",
  "Support access": "support",
  Audit: "audit",
  Settings: "settings",
};

const pageProblems = new WeakMap<Page, string[]>();
const expectedNetworkErrors = new WeakMap<Page, RegExp[]>();

export function installApplicationHooks() {
  test.beforeEach(async ({ page, request }) => {
    if (!process.env.WASALX_E2E_PLATFORM_URL) {
      const response = await request.post("/api/fixture/reset");
      expect(response.ok()).toBe(true);
    }
    await installMetaRoutingReadFixture(page);
    await installWorkspaceReadFixture(page, role);
    const problems: string[] = [];
    pageProblems.set(page, problems);
    expectedNetworkErrors.set(page, []);
    page.on("console", (message) => {
      if (message.type() === "error") {
        if (consumeExpectedTeamActionError(page, message)) return;
        if (
          consumeExpectedNumberReleaseDenial(page, message) ||
          consumeExpectedPrivacyResponse(page, message) ||
          consumeExpectedActivationDenial(page, message) ||
          consumeExpectedDirectSetupDenial(page, message) ||
          consumeExpectedSignupDenial(page, message) ||
          consumeExpectedReconnectDenial(page, message) ||
          consumeExpectedCoexistenceDenial(page, message) ||
          consumeExpectedAddAccessDenial(page, message) ||
          consumeExpectedRoutingDenial(page, message) ||
          consumeExpectedTemplateDenial(page, message) ||
          consumeExpectedLegacyDenial(page, message) ||
          consumeExpectedObservationFailure(page, message)
        )
          return;
        const location = message.location().url;
        if (
          message.text().startsWith("Failed to load resource:") &&
          expectedNetworkErrors
            .get(page)
            ?.some((pattern) => pattern.test(location))
        )
          return;
        problems.push(
          `console: ${message.text()}${location ? ` · ${location}` : ""}`,
        );
      }
    });
    page.on("pageerror", (error) =>
      problems.push(`pageerror: ${error.message}`),
    );
  });

  test.afterEach(async ({ page }) => {
    expect(
      pageProblems.get(page) ?? [],
      "the browser must not emit console errors or uncaught exceptions",
    ).toEqual([]);
  });
}

export async function open(page: Page, view = "overview") {
  await page.goto(view === "overview" ? "/app" : `/app?view=${view}`);
  const workspace = await waitForTenantView(page, view);
  await expect(
    workspace.getByRole("heading", { level: 1, name: titles[view] }),
  ).toBeVisible();
  await expect(page).toHaveTitle(`${titles[view]} · WasalX`);
}

export function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function navigationLink(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", {
      name: new RegExp(
        `${escapeRegExp(name)}(?:\\s+\\d+|, \\d+ needs? action)?$`,
        "u",
      ),
    });
}

export async function navigateFromSidebar(
  page: Page,
  name: string,
  projectName: string,
) {
  if (projectName === "mobile-390") {
    const menu = page.getByRole("button", { name: "Menu" });
    if ((await menu.getAttribute("aria-expanded")) === "false")
      await menu.click();
  }
  await navigationLink(page, name).click();
}

export function expectNetworkFailure(page: Page, pattern: RegExp) {
  expectedNetworkErrors.get(page)?.push(pattern);
}

export function setExpectedNetworkErrors(page: Page, patterns: RegExp[]) {
  expectedNetworkErrors.set(page, patterns);
}

export function expectPathFailure(page: Page, path: string) {
  expectNetworkFailure(page, new RegExp(`${escapeRegExp(path)}$`, "u"));
}
