import { viewPath } from "./shell";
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
  tenant_owner: { name: "Maya Al-Salem", label: "Owner" },
  tenant_admin: { name: "Omar Haddad", label: "Administrator" },
  supervisor: { name: "Sara Khan", label: "Supervisor" },
  agent: { name: "Amal Rahman", label: "Agent" },
  auditor: { name: "Faisal Noor", label: "Auditor" },
};

/** The page title: the place, or the section inside Settings. */
export const titles: Record<string, string> = {
  overview: "Home",
  inbox: "Inbox",
  connections: "Channels",
  groups: "Channels",
  rules: "Automation",
  library: "Automation",
  automation: "Automation",
  plugins: "Automation",
  routing: "Automation",
  cases: "Home",
  deliveries: "Home",
  reports: "Home",
  team: "People",
  billing: "Billing",
  support: "Support access",
  audit: "Audit log",
  releases: "What's new",
  settings: "General",
};

/** The browser tab names the view itself. */
export const documentTitles: Record<string, string> = {
  ...titles,
  groups: "Groups",
  rules: "Case rules",
  automation: "Bots",
  plugins: "Actions",
  routing: "Customers",
  cases: "Cases",
  deliveries: "Messages",
  reports: "Reports",
};

type PlaceName = "Inbox" | "Home" | "Channels" | "Automation" | "Settings";

/** Independent oracle: what each role sees in the rail, and the views of each place. */
export const placesByRole: Record<
  string,
  ReadonlyArray<
    readonly [place: PlaceName, views: Readonly<Record<string, string>>]
  >
> = (() => {
  const channels = { Numbers: "connections", Groups: "groups" };
  const automation = {
    All: "library",
    Bots: "automation",
    "Case rules": "rules",
    Customers: "routing",
    Actions: "plugins",
  };
  const home = { Overview: "overview", Messages: "deliveries", Cases: "cases" };
  const setup = {
    "Working hours": "settings",
    "Reply targets": "settings",
    "Saved replies": "settings",
    "Tags and fields": "settings",
    "Customer rating": "settings",
  };
  const security = { "Sign-in": "settings", Privacy: "settings" };
  const all = (settings: Record<string, string>) =>
    [
      ["Inbox", { Inbox: "inbox" }],
      ["Home", { ...home, Reports: "reports" }],
      ["Channels", channels],
      ["Automation", automation],
      ["Settings", settings],
    ] as const;
  const admin = {
    General: "settings",
    People: "team",
    Roles: "team",
    Teams: "team",
    "API and webhooks": "settings",
    Billing: "billing",
    ...setup,
    ...security,
    "Support access": "support",
    "Audit log": "audit",
    "What's new": "releases",
  };
  return {
    tenant_owner: all({ ...admin, Email: "settings" }),
    tenant_admin: all(admin),
    supervisor: all({
      General: "settings",
      People: "team",
      Roles: "team",
      ...setup,
      "Sign-in": "settings",
      "Audit log": "audit",
      "What's new": "releases",
    }),
    agent: [
      ["Inbox", { Inbox: "inbox" }],
      ["Home", { Overview: "overview" }],
    ],
    auditor: [
      ["Home", home],
      ["Channels", channels],
      ["Automation", automation],
      [
        "Settings",
        {
          General: "settings",
          People: "team",
          "API and webhooks": "settings",
          Roles: "team",
          Billing: "billing",
          ...security,
          "Support access": "support",
          "Audit log": "audit",
          "What's new": "releases",
        },
      ],
    ],
  };
})();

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

/** Agents reach most views by link only, and such a view is named by itself. */
export async function open(page: Page, view = "overview") {
  await page.goto(viewPath(view, role));
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: (role === "agent" ? documentTitles : titles)[view],
      exact: true,
    }),
  ).toBeVisible();
  await waitForTenantView(page, view);
  await expect(page).toHaveTitle(`${documentTitles[view]} · WasalX`);
}

export function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** One place in the rail (or the bar at the bottom of a phone), with or without its count. */
export function navigationLink(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "Main navigation", exact: true })
    .getByRole("link", {
      name: new RegExp(
        `^${escapeRegExp(name)}(?:, \\d+ (?:waiting|needs? (?:action|attention)))?$`,
        "u",
      ),
    });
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
