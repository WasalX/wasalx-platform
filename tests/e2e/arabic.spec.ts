import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { waitForTenantView } from "./tenant-view-ready";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";
import { auditWorkspaceJourney, registerAuditPagingJourney } from "./audit-workspace.fixture";
import { consumeExpectedPrivacyResponse, registerPrivacySettingsJourneys } from "./privacy-settings.fixture";
import { consumeExpectedLegacyDenial, metaLegacyMigrationJourney } from "./meta-legacy-migration.fixture";
import { consumeExpectedRoutingDenial, installMetaRoutingReadFixture, metaRoutingJourney } from "./meta-routing.fixture";
import { consumeExpectedCoexistenceDenial, metaCoexistenceJourney } from "./meta-coexistence.fixture";
import { consumeExpectedTemplateDenial, metaTemplatePreparationJourney } from "./meta-template-preparation.fixture";
import { consumeExpectedAddAccessDenial, metaAddAccessJourney } from "./meta-add-access.fixture";
import {consumeExpectedActivationDenial,metaSavedActivationJourney} from "./meta-saved-activation.fixture";
import {consumeExpectedNumberReleaseDenial,metaNumberReleaseJourney} from "./meta-number-release.fixture";
import { consumeExpectedReconnectDenial, metaReconnectJourney } from "./meta-reconnect.fixture";
import { metaDeletionStatusJourney, registerUnavailableDeletionReceipt } from "./meta-deletion.fixture";
import { keepOpenPolicyJourney } from "./keep-open-policy.fixture";
import { handoffRetryJourney } from "./handoff-retry.fixture";
import { fixedHandoffOwnerJourney, nativeRoutingEditorFocusJourney, nativeRoutingSyncJourney } from "./native-routing-sync.fixture";
import { accountObservationJourney, consumeExpectedObservationFailure, workspaceAccessJourney, supportScopeJourney } from "./workspace-access.fixture";
import { consumeExpectedDirectSetupDenial, metaDirectConsentJourney } from "./meta-direct-consent.fixture";
import { consumeExpectedSignupDenial, metaSignupJourney } from "./meta-signup.fixture";
import { ticketEventWorkflowJourney } from "./ticket-event-workflows.fixture";
import { registerOperationsScreenshots } from "./operations-screenshots.fixture";
import { expectAxeClean } from "../helpers/axe";
import { captureTenantDesign, verifyRuleModalLabels } from "./design-evidence.fixture";
import { registerConnectionListJourneys } from "./connection-list.fixture";
import { registerConnectionRecoveryJourneys, registerConnectionTabletJourneys } from "./connection-recovery.fixture";
import { registerConnectionAccessJourneys } from "./connection-access.fixture";
import { verifyDeliveryTimelineKeyboardScroll } from "./delivery-timeline.fixture";
import { registerGroupInviteJourneys } from "./group-invite.fixture";
import { registerQuickJumpJourneys } from "./quick-jump.fixture";
import { registerSliceFourRegressionJourneys } from "./slice-four-regressions.fixture";
import { registerRoutingBotActionJourneys } from "./routing-bot-actions.fixture";
import { registerSliceFourJourneys } from "./slice-four.fixture";
import { registerSliceFourTabletJourneys } from "./slice-four-tablet.fixture";
import { registerWorkflowOutputJourneys } from "./workflow-output.fixture";
import { registerSliceOneJourneys } from "./slice-one.fixture";
import { registerSliceOneInboxJourneys } from "./slice-one-inbox.fixture";
import { registerSliceOneAdminAndAccessJourneys } from "./slice-one-admin-access.fixture";
import { registerSliceThreeAccessJourneys, registerSliceThreeTabletJourneys } from "./slice-three-access.fixture";
import { registerSliceThreeUiRegressions } from "./slice-three-ui-regressions.fixture";
import { registerSliceSixJourneys } from "./slice-six.fixture";
import { registerUrlStateJourneys } from "./url-state-journeys.fixture";
import { registerInboxUrlStateJourneys } from "./inbox-url-state.fixture";
import { registerSettingsControlJourneys } from "./settings-controls.fixture";
import { registerConnectionFieldErrorJourneys } from "./connection-field-errors.fixture";
import { registerDialogFocusJourneys } from "./dialog-focus.fixture";
import { registerConnectionNotFoundJourneys } from "./connection-not-found.fixture";
import {
  consumeExpectedTeamActionError,
  registerTeamActionJourneys,
} from "./team-actions.fixture";
import { expect, test, type Page } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { captureViewport } from "./viewport-capture";

const role = process.env.WASALX_E2E_ROLE ?? "tenant_owner";
registerPrivacySettingsJourneys("ar", role);
registerAuditPagingJourney("ar", role);
registerUnavailableDeletionReceipt("ar", role);
if (role === "tenant_owner") registerOperationsScreenshots("ar");
test("Audit uses localized workspace actions and truthful actors with permitted CSV export", { tag: "@tablet" }, async ({ page }, testInfo) => {
  await auditWorkspaceJourney(page, "ar", role, testInfo);
});
test("retryable human handoff has a fenced operator retry without resume or close", async ({ page }) => {
  await handoffRetryJourney(page, "ar", role);
});

test("Arabic native routing sync keeps explicit queue policies separate from native readback", async ({ page }, testInfo) => {
  await nativeRoutingSyncJourney(page, testInfo, "ar", role);
});
test("Arabic queue defaults editor keeps keyboard focus when it opens, cancels and saves", async ({ page }) => {
  await nativeRoutingEditorFocusJourney(page, "ar", role, (target, path, status) =>
    expectedBackendErrors.get(target)?.push({ url: new URL(path, target.url()).href, status }));
});
test("Arabic fixed handoff agent selection preserves explicit and omitted immutable draft behavior", async ({ page }, testInfo) => {
  test.skip(role !== "tenant_owner");
  await fixedHandoffOwnerJourney(page, testInfo, "ar");
});
(role !== "agent" ? test : test.skip)("Arabic linked account observations warn without changing Source membership", async ({ page }, testInfo) => {
  await accountObservationJourney(page, testInfo, "ar");
});

test("Meta saved access enables receiving only after current checks", async ({page},testInfo)=>{
 await metaSavedActivationJourney(page,"ar",role,testInfo);
});

test("Meta number release preserves reservation review and exact uncertain recovery",async({page},testInfo)=>{
 await metaNumberReleaseJourney(page,'ar',role,testInfo);
});

test("Meta existing-number access stays paused and recovers without registration or replay", async ({ page }, testInfo) => {
  await metaAddAccessJourney(page, "ar", role, testInfo);
});

test("Arabic Meta external routing preserves exact lost-response recovery and separate bot state", async ({ page }, testInfo) => {
  await metaRoutingJourney(page, "ar", role, testInfo);
});

test("Meta Business app consent and inert imports preserve unknown and stopped states", async ({ page }, testInfo) => {
  await metaCoexistenceJourney(page, "ar", role, testInfo);
});

test("Meta legacy move retains original requests, one-use access and paused completion", async ({ page }, testInfo) => {
  await metaLegacyMigrationJourney(page, "ar", role, testInfo);
});

test("Meta template preparation retains original requests and never grants number transfer", async ({ page }, testInfo) => {
  await metaTemplatePreparationJourney(page, "ar", role, testInfo);
});



test("Meta reconnect renews exact paused access without activating the connection", async ({ page }, testInfo) => {
  await metaReconnectJourney(page, "ar", role, testInfo);
});



test("Arabic Meta signup keeps callback, selection and recovery bound to the active attempt", async ({ page }, testInfo) => {
  await metaSignupJourney(page, "ar", role, testInfo);
});

(role !== "agent" ? test : test.skip)("workspace membership linking preserves explicit review and access boundaries", async ({ page }, testInfo) => {
  await workspaceAccessJourney(page, testInfo, "ar", role === "tenant_owner");
});
(role === "tenant_owner" ? test : test.skip)("support scope preserves department assignment", async ({ page }, testInfo) => {
  await supportScopeJourney(page, testInfo, "ar");
});
test("Arabic Meta direct setup and later Groups consent remain independent", async ({ page }, testInfo) => {
  await metaDirectConsentJourney(page, "ar", role, testInfo);
});
const viewsByRole: Record<string, string[]> = {
  tenant_owner: ["overview", "inbox", "connections", "groups", "rules", "automation", "plugins", "routing", "cases", "deliveries", "team", "support", "audit", "settings"],
  tenant_admin: ["overview", "inbox", "connections", "groups", "rules", "automation", "plugins", "routing", "cases", "deliveries", "team", "support", "audit", "settings"],
  supervisor: ["overview", "inbox", "connections", "groups", "rules", "automation", "plugins", "routing", "cases", "deliveries", "team", "audit", "settings"],
  agent: ["overview", "inbox", "connections", "groups", "rules", "automation", "plugins", "routing", "deliveries"],
  auditor: ["overview", "connections", "groups", "rules", "automation", "plugins", "routing", "cases", "deliveries", "team", "support", "audit", "settings"],
};
const titleKey: Record<string, keyof typeof arabicMessages> = {
  overview: "tenant.title.overview",
  inbox: "inbox.title",
  connections: "tenant.title.connections",
  groups: "tenant.title.groups",
  rules: "tenant.title.rules",
  automation: "tenant.title.automation",
  plugins: "tenant.title.plugins",
  routing: "tenant.title.routing",
  cases: "tenant.title.cases",
  deliveries: "tenant.title.deliveries",
  team: "tenant.title.team",
  support: "tenant.title.support",
  audit: "tenant.title.audit",
  settings: "tenant.title.settings",
};

const expectedBackendErrors = new WeakMap<Page, Array<{ url: string; status: number | string }>>();
const problems = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  await installMetaRoutingReadFixture(page);
  await installWorkspaceReadFixture(page, role);
  const observed: string[] = [];
  const backendErrors: Array<{ url: string; status: number | string }> = [];
  problems.set(page, observed);
  expectedBackendErrors.set(page, backendErrors);
  page.on("console", (message) => {
    if (consumeExpectedTeamActionError(page, message)) return;
    if (message.text().startsWith("Failed to load resource:")) {
      const index = backendErrors.findIndex(({ url, status }) =>
        url === message.location().url && message.text().includes(String(status)));
      if (index >= 0) { backendErrors.splice(index, 1); return; }
    }
    if (message.type() === "error" && !consumeExpectedNumberReleaseDenial(page, message) && !consumeExpectedPrivacyResponse(page, message) && !consumeExpectedActivationDenial(page, message) && !consumeExpectedDirectSetupDenial(page, message) && !consumeExpectedSignupDenial(page, message) && !consumeExpectedReconnectDenial(page, message) && !consumeExpectedCoexistenceDenial(page, message) && !consumeExpectedAddAccessDenial(page, message) && !consumeExpectedRoutingDenial(page, message) && !consumeExpectedTemplateDenial(page, message) && !consumeExpectedLegacyDenial(page, message) && !consumeExpectedObservationFailure(page, message)) observed.push(message.text());
  });
  page.on("pageerror", (error) => observed.push(error.message));
});
test.afterEach(async ({ page }) => expect(problems.get(page) ?? []).toEqual([]));

async function open(page: Page, view: string) {
  await page.goto(view === "overview" ? "/app" : `/app?view=${view}`);
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await waitForTenantView(page, view);
  const title = arabicMessages[titleKey[view]];
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(page).toHaveTitle(`${title} · WasalX`);
}

registerTeamActionJourneys("ar", role, open);
registerRoutingBotActionJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({
    url: new URL(path, page.url()).href,
    status,
  }),
);
registerWorkflowOutputJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);
registerSliceFourJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);
registerSliceSixJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);
// Issue 820: code and data fields stay left-to-right and Arabic fields keep DESIGN.md's 34 to 38 px.
(role === "tenant_admin" ? test : test.skip)("Arabic client routing keeps code fields left-to-right at the field height", async ({ page }, testInfo) => {
  const fieldHeights = (target: Page) => target.locator(".routing-workspace").locator('input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]), select').evaluateAll(fields => fields.filter(field => field.getClientRects().length).map(field => Math.round(field.getBoundingClientRect().height)));
  await open(page, "routing");
  // DESIGN.md: 34 to 38 px fields on a fine pointer; a 44 px touch minimum on a coarse pointer.
  const coarse = await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches);
  const expectFieldHeight = (height: number) => { if (coarse) expect(height).toBeGreaterThanOrEqual(44); else { expect(height).toBeGreaterThanOrEqual(34); expect(height).toBeLessThanOrEqual(38); } };
  const simulator = page.locator(".routing-simulator");
  for (const name of ["email", "identifier", "identifierNamespace"]) await expect(simulator.locator(`input[name="${name}"]`)).toHaveAttribute("dir", "ltr");
  for (const height of await fieldHeights(page)) expectFieldHeight(height);
  if (testInfo.project.name !== "desktop") return;
  await page.getByRole("button", { name: arabicMessages["routing.versions.new"], exact: true }).click();
  const clients = page.getByRole("group", { name: arabicMessages["routing.editor.clients"], exact: true });
  await expect(clients).toBeVisible();
  const ltrFields = [
    page.getByLabel(arabicMessages["routing.fields.wasalx"], { exact: true }),
    clients.getByLabel(arabicMessages["routing.editor.clientId"], { exact: true }),
    clients.getByLabel(arabicMessages["routing.editor.value"], { exact: true }),
    clients.getByLabel(arabicMessages["routing.editor.namespace"], { exact: true }),
  ];
  for (const fields of ltrFields) {
    expect(await fields.count()).toBeGreaterThan(0);
    expect(await fields.evaluateAll(items => items.map(item => item.getAttribute("dir")))).toEqual(Array(await fields.count()).fill("ltr"));
  }
  const heights = await fieldHeights(page);
  expect(heights.length).toBeGreaterThan(8);
  for (const height of heights) expectFieldHeight(height);
  await expect(page.locator(".routing-editor-grid label>small").first()).toHaveCSS("font-size", "12px");
  const addSource = page.getByRole("button", { name: arabicMessages["routing.editor.addSource"], exact: true });
  expect(await addSource.evaluate(button => button.parentElement!.classList.contains("wx-card-actions") && button.getBoundingClientRect().width < button.parentElement!.getBoundingClientRect().width / 2)).toBe(true);
});
if (role === "tenant_owner") {
  registerConnectionListJourneys("ar", open);
  test("owner captures tenant surfaces in light and dark", async ({ page }, testInfo) => {
    await captureTenantDesign(page, testInfo, "ar", open);
  });
  test("Arabic rule modal labels every visible field in RTL", async ({ page }, testInfo) => {
    await open(page, "rules");
    await verifyRuleModalLabels(page, testInfo, "ar");
  });

  for (const [status, expected] of [
    [409, arabicMessages["common.errors.conflict"]],
    [502, arabicMessages["common.errors.unavailable"]],
  ] as const) {
    test(`Arabic groups bulk pause localizes HTTP ${status}`, async ({ page }, testInfo) => {
      const englishError = "The selected groups could not be updated.";
      await page.route("**/api/groups/bulk-toggle", async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toMatchObject({ enabled: false });
        expectedBackendErrors.get(page)!.push({ url: route.request().url(), status });
        await route.fulfill({ status, json: { error: englishError } });
      });
      await open(page, "groups");
      await page.getByRole("checkbox", { name: arabicMessages["tenant.group.selection.selectVisible"], exact: true }).check();
      await page.getByRole("region", { name: arabicMessages["tenant.group.bulk.actionsLabel"], exact: true })
        .getByRole("button", { name: arabicMessages["tenant.group.bulk.pauseSelectedOpen"], exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: arabicMessages["tenant.group.bulk.pauseSelected"], exact: true }).click();
      await expect(page.locator(".bulk-feedback")).toContainText(expected);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("alert").getByText(expected, { exact: true })).toBeVisible();
      await expect(page.getByText(englishError, { exact: false })).toHaveCount(0);
      await testInfo.attach(`groups-bulk-error-${status}-ar-${testInfo.project.name}`, { body: await captureViewport(page, page.getByRole("alert").getByText(expected, { exact: true })), contentType: "image/png" });
    });
  }

  for (const [view, operation, title, expected] of [
    ["team", "TEAM_LIST", arabicMessages["teamsAdmin.title"], arabicMessages["teamsAdmin.listFailed"]],
    ["settings", "MAILBOX_LIST", arabicMessages["mailboxes.title"], arabicMessages["mailboxes.failed"]],
  ] as const) {
    test(`Arabic ${operation} failure uses catalogue text`, async ({ page }, testInfo) => {
      const englishError = "Could not load the administration records.";
      const status = 500;
      await page.route("**/api/inbox", async (route) => {
        const request = route.request();
        if (request.method() !== "POST" || request.postDataJSON().operation !== operation) return route.fallback();
        expectedBackendErrors.get(page)!.push({ url: request.url(), status });
        await route.fulfill({ status, json: { error: englishError } });
      });
      await open(page, view);
      if (view === "team") {
        await page
          .getByRole("tab", { name: arabicMessages["tenant.team.tabs.teams"] })
          .click();
      }
      if (view === "settings") {
        await page
          .getByRole("tab", {
            name: arabicMessages["tenant.settings.sections.mailboxes"],
            exact: true,
          })
          .click();
      }
      const panel = page.getByRole("region", { name: title, exact: true });
      await expect(panel.getByRole("alert")).toHaveText(expected);
      await expect(page.getByText(englishError, { exact: false })).toHaveCount(0);
      await panel.scrollIntoViewIfNeeded();
      await testInfo.attach(`${view}-load-error-ar-${testInfo.project.name}`, { body: await captureViewport(page, panel.getByRole("alert")), contentType: "image/png" });
    });
  }
}

test("all authorized tenant routes render public Arabic copy and RTL", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop owns the exhaustive Arabic route pass");
  for (const view of viewsByRole[role]) await open(page, view);
  await expect(page.getByRole("navigation", { name: arabicMessages["tenant.navigation.primary"] })).toBeVisible();
  await expect(page.locator(".workspace-switcher")).not.toContainText(/Managed|Standard/u);
  await expectAxeClean(page);
});

test("Arabic mobile and tablet layouts remain bounded with tenant context visible", { tag: "@tablet" }, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "responsive projects own this pass");
  await open(page, role === "agent" ? "deliveries" : "settings");
  await expect(page.locator(".workspace-switcher")).toBeVisible();
  await expect(page.locator(".environment")).toBeVisible();
  // The badge is a status label, not code: Arabic letters must join in the interface font.
  await expect(page.locator(".environment")).toHaveCSS("font-family", /Noto Sans Arabic/u);
  const width = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth }));
  expect(width.document).toBeLessThanOrEqual(width.viewport);
  await expectAxeClean(page);
});

test("Arabic data-service connections keep recovery and read-only states clear", async ({ page }, testInfo) => {
  const canWrite = ["tenant_owner", "tenant_admin"].includes(role);
  const integrations = canWrite ? [
    { id: "87000000-0000-4000-8000-000000000020", provider: "NOTION", display_name: "Northstar المالية", binding_reference: "secret://configured", state: "CONNECTED", revision: 2 },
    { id: "87000000-0000-4000-8000-000000000021", provider: "NOTION", display_name: "مراجعة العمليات", binding_reference: null, state: "CONNECTING", revision: 1 },
    { id: "87000000-0000-4000-8000-000000000022", provider: "NOTION", display_name: "مساحة مؤرشفة", binding_reference: null, state: "REVOKED", revision: 1 },
  ] : [];
  await page.route("**/api/client-routing/integrations", async (route) => {
    await route.fulfill({ json: integrations });
  });
  await open(page, "connections");
  const connections = page.locator("#main-content").getByRole("region", {
    name: arabicMessages["routing.integrations.title"],
    exact: true,
  });
  await expect(connections.getByRole("heading", { level: 2, name: arabicMessages["routing.integrations.title"] })).toBeVisible();
  if (canWrite) {
    await expect(connections.locator("ul.data-connection-list")).toBeVisible();
    await expect(connections.locator(".data-connection-list bdi").first()).toHaveText("Northstar المالية");
    await expect(connections.getByText(arabicMessages["tenant.status.connecting"], { exact: true })).toBeVisible();
    await expect(connections.getByText(arabicMessages["tenant.status.revoked"], { exact: true })).toBeVisible();
    await expect(connections.getByRole("button", { name: "إعادة الاتصال: مراجعة العمليات" })).toBeVisible();
  } else {
    await expect(connections.getByText(arabicMessages["routing.integrations.emptyReadOnly"], { exact: true })).toBeVisible();
    await expect(connections.getByRole("button", { name: arabicMessages["routing.integrations.connectNotion"] })).toHaveCount(0);
  }
  if (testInfo.project.name === "mobile-390") {
    await page.locator("html").evaluate((element) => { element.style.fontSize = "200%"; });
    const overflow = await connections.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow, "Arabic data services must remain bounded at narrow 200% zoom").toBeLessThanOrEqual(1);
  }
  await expectAxeClean(page);
});

// #821. The tenant administrator shard owns this pass; the owner shards stay out of it (#527).
(role === "tenant_admin" ? test : test.skip)("Arabic workflow canvas mirrors its steps and keeps tenant text and digits readable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "tablet-820", "desktop and phone own this pass");
  await open(page, "automation");
  await expect(page.locator(".bot-version-list").getByRole("button", { name: /Customer care/u, pressed: true })).toBeVisible();
  // Tenant-written English keeps its punctuation inside the Arabic step summary.
  await expect(page.locator(".bot-flow-detail .bot-node-list p").first()).toContainText("⁨How can we help?⁩");
  await page.getByRole("button", { name: arabicMessages["bot.flows.new"], exact: true }).click();
  await expect(page.getByRole("heading", { name: arabicMessages["bot.editor.title"], exact: true })).toBeFocused();
  const nodes = page.locator(".workflow-graph .react-flow__node");
  await expect(nodes.nth(1)).toBeAttached();
  // Steps flow right to left: inputs on the right, outputs on the left.
  const [first, second] = await Promise.all([readyBoundingBox(nodes.nth(0)), readyBoundingBox(nodes.nth(1))]);
  expect(first!.x).toBeGreaterThan(second!.x);
  await expect(nodes.nth(1).locator(".react-flow__handle.target")).toHaveClass(/react-flow__handle-right/u);
  await expect(nodes.nth(0).locator(".react-flow__handle.source").first()).toHaveClass(/react-flow__handle-left/u);
  await expect(nodes.nth(0).locator(".workflow-output small").first()).toHaveAttribute("dir", "auto");
  // Hint numbers use the shared Arabic formatter.
  const number = (value: number) => formatNumber(value, "ar");
  await expect(page.locator("#bot-keep-open-minutes-help")).toHaveText(arabicMessages["bot.keepOpen.minutesHelp"]!
    .replace("{min}", number(1)).replace("{max}", number(1440)).replace("{default}", number(120)));
  await expect(page.locator("#bot-keep-open-minutes-help")).not.toContainText(/[0-9]/u);
  if (testInfo.project.name === "mobile-390") {
    // Phones open at a readable zoom and pan to the rest of the flow.
    await expect.poll(() => page.locator(".workflow-graph .react-flow__viewport").evaluate((element) =>
      new DOMMatrixReadOnly(getComputedStyle(element).transform).a)).toBeGreaterThanOrEqual(0.75);
  }
});

test("Arabic modal focus, cancellation, and bidi values stay isolated", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop" || role === "auditor", "one writable desktop role owns modal semantics");
  await open(page, "automation");
  await page.getByRole("tab", { name: arabicMessages["bot.tabs.conversations"] }).click();
  const conversation = page.getByRole("article").filter({ hasText: /#10421/u });
  const historyButton = conversation.getByRole("button", { name: arabicMessages["bot.conversations.viewExecution"] });
  await historyButton.click();
  const history = page.getByRole("dialog", { name: /10421/u });
  await expect(history).toContainText(arabicMessages["bot.events.actionSucceeded"]);
  await expect(history).toContainText(arabicMessages["bot.events.actionFailed"]);
  await expect(history).toContainText(arabicMessages["bot.events.actionRetryRequested"]);
  await expect(history).toContainText(arabicMessages["bot.node.title.requestLocation"]);
  await history.getByRole("button", { name: arabicMessages["bot.conversations.closeExecution"] }).click();
  await expect(historyButton).toBeFocused();
  const resume = page.getByRole("button", { name: arabicMessages["bot.command.resume"] }).first();
  await resume.click();
  const resumeDialog = page.getByRole("dialog", { name: arabicMessages["bot.command.resumeTitle"] });
  await expect(resumeDialog.getByRole("button", { name: arabicMessages["automation.common.cancel"] })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(resume).toBeFocused();
  await expect(page.locator("bdi").first()).toBeVisible();
});

if (role === "tenant_owner") {
  test("Arabic delivery timeline is keyboard-scrollable at large text", async ({ page }, testInfo) => {
    await open(page, "deliveries");
    await verifyDeliveryTimelineKeyboardScroll(page, testInfo, "ar");
  });
}

test("generic configuration dialogs remain centered in RTL on desktop and mobile", async ({ page }) => {
  test.skip(
    !["tenant_owner", "tenant_admin"].includes(role),
    "writable desktop and mobile projects own modal geometry",
  );
  await open(page, "connections");
  await page.getByRole("button", { name: arabicMessages["tenant.connections.connect"], exact: true }).click();
  const dialog = page.getByRole("dialog", { name: arabicMessages["tenant.setup.ariaLabel"] });
  await expect(dialog).toBeVisible();
  const geometry = await dialog.locator(":scope > .modal").evaluate((surface) => {
    const bounds = surface.getBoundingClientRect();
    return {
      horizontalOffset: Math.abs(bounds.left + bounds.width / 2 - window.innerWidth / 2),
      verticalOffset: Math.abs(bounds.top + bounds.height / 2 - window.innerHeight / 2),
    };
  });
  expect(geometry.horizontalOffset).toBeLessThanOrEqual(2);
  expect(geometry.verticalOffset).toBeLessThanOrEqual(2);
  await dialog.getByRole("button", { name: arabicMessages["tenant.setup.actions.close"] }).click();
  await expect(dialog).toBeHidden();
});

test("tall configuration dialog actions remain visible at short height and 200% zoom in RTL", async ({ page }, testInfo) => {
  test.skip(
    role !== "tenant_owner" || testInfo.project.name !== "desktop",
    "one writable desktop role owns short-height modal geometry",
  );
  await page.setViewportSize({ width: 842, height: 520 });
  await open(page, "connections");
  await page.locator("html").evaluate((element) => { element.style.fontSize = "200%"; });
  await page.getByRole("button", { name: arabicMessages["tenant.connections.connect"], exact: true }).click();
  const dialog = page.getByRole("dialog", { name: arabicMessages["tenant.setup.ariaLabel"] });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: arabicMessages["tenant.setup.actions.continue"], exact: true })).toBeVisible();
  const geometry = await dialog.locator(":scope > .modal").evaluate((surface) => {
    const footer = surface.querySelector<HTMLElement>(":scope > .modal-actions");
    if (!footer) throw new Error("The modal action footer is missing.");
    const surfaceBounds = surface.getBoundingClientRect();
    const footerBounds = footer.getBoundingClientRect();
    return {
      contentOverflows: surface.scrollHeight > surface.clientHeight,
      footerTop: footerBounds.top,
      footerBottom: footerBounds.bottom,
      surfaceTop: surfaceBounds.top,
      surfaceBottom: surfaceBounds.bottom,
      viewportBottom: window.innerHeight,
    };
  });
  expect(geometry.contentOverflows, "the regression viewport must exercise a tall modal").toBe(true);
  expect(geometry.footerTop).toBeGreaterThanOrEqual(geometry.surfaceTop - 1);
  expect(geometry.footerBottom).toBeLessThanOrEqual(geometry.surfaceBottom + 1);
  expect(geometry.footerBottom).toBeLessThanOrEqual(geometry.viewportBottom);
});

(role === "tenant_owner" ? test : test.skip)("ticket event workflows edit publish and bind with pinned versions", async ({ page }, testInfo) => {
  test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
  await ticketEventWorkflowJourney(page, testInfo, "ar");
});


(role === "tenant_owner" ? test : test.skip)("keep-open bot policy preserves legacy and immutable draft settings", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-390");
  await keepOpenPolicyJourney(page, testInfo, "ar");
});
test("ar deletion receipt status stays truthful and out of URL queries", async ({ page }, testInfo) => {
  test.skip(role !== "tenant_owner");
  await metaDeletionStatusJourney(page, "ar", testInfo);
});

registerSliceOneJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);

registerConnectionRecoveryJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);
registerConnectionAccessJourneys("ar", role, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);

registerConnectionTabletJourneys("ar", role, open);

registerGroupInviteJourneys("ar", role, open);
registerQuickJumpJourneys("ar", role, open);
registerSliceFourRegressionJourneys("ar", role, open);

registerSliceOneInboxJourneys("ar", role, open, (page, path, status) => expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }));
registerSliceThreeAccessJourneys("ar", role, open, (page, path, status) => expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }));
registerSliceOneAdminAndAccessJourneys("ar", role, open, (page, path, status) => expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }));
registerSliceThreeTabletJourneys("ar", role, open);
registerSliceThreeUiRegressions("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);

registerSliceFourTabletJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);
registerUrlStateJourneys("ar", role, open);
registerInboxUrlStateJourneys("ar", role, open);
registerSettingsControlJourneys("ar", role, open);
registerConnectionFieldErrorJourneys("ar", role, open);
registerDialogFocusJourneys("ar", role, open, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);
registerConnectionNotFoundJourneys("ar", role, (page, path, status) =>
  expectedBackendErrors.get(page)?.push({ url: new URL(path, page.url()).href, status }),
);
