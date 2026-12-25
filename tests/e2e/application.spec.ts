import { waitForTenantView } from "./tenant-view-ready";
import { workspaceAccessJourney } from "./workspace-access.fixture";
import { registerOperationsScreenshots } from "./operations-screenshots.fixture";
import { expectAxeClean } from "../helpers/axe";
import { captureTenantDesign } from "./design-evidence.fixture";
import { registerConnectionListJourneys } from "./connection-list.fixture";
import {
  expectNetworkFailure,
  expectPathFailure,
  installApplicationHooks,
  navigationByRole,
  navigationLink,
  open,
  personas,
  role,
  titles,
  viewForNavigation,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";

installApplicationHooks();
if (role === "tenant_owner") registerOperationsScreenshots("en");

(role !== "agent" ? test : test.skip)("workspace membership linking preserves explicit review and access boundaries", async ({ page }, testInfo) => {
  await workspaceAccessJourney(page, testInfo, "en", role === "tenant_owner");
});

if (role === "tenant_owner") {
  registerConnectionListJourneys("en", open, expectPathFailure);
  test("owner captures tenant surfaces in light and dark", async ({ page }, testInfo) => {
    await captureTenantDesign(page, testInfo, "en", open);
  });
}

test("role navigation, history, titles, profile, and persisted theme behave as one application", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop owns the exhaustive navigation transaction");
  await open(page);

  const persona = personas[role];
  await expect(page.locator(".profile")).toContainText(persona.name);
  await expect(page.locator(".profile")).toContainText(persona.label);
  await expect(page.locator(".workspace-switcher")).toHaveAttribute("role", "group");
  await expect(page.locator(".profile")).toHaveAttribute("role", "group");
  const sidebarPin = page.getByRole("button", { name: "Pin sidebar open" });
  await expect(sidebarPin).toHaveAttribute("aria-pressed", "false");
  await sidebarPin.click();
  await expect(page.getByRole("button", { name: "Use automatic sidebar" })).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(page.getByRole("button", { name: "Use automatic sidebar" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Use automatic sidebar" }).click();
  await expect(page.getByRole("button", { name: "Pin sidebar open" })).toHaveAttribute("aria-pressed", "false");

  const primary = page.getByRole("navigation", { name: "Primary navigation" });
  await expect(primary.getByRole("link")).toHaveCount(navigationByRole[role].length);
  for (const name of navigationByRole[role]) {
    await expect(navigationLink(page, name)).toBeVisible();
  }

  for (const name of navigationByRole[role]) {
    const view = viewForNavigation[name];
    await navigationLink(page, name).click();
    await expect(page.getByRole("heading", { level: 1, name: titles[view] })).toBeVisible();
    await expect(page).toHaveTitle(`${titles[view]} · WasalX`);
    await expect(page).toHaveURL(view === "overview" ? /^http:\/\/localhost:\d+\/app\/?$/u : new RegExp(`[?&]view=${view}(?:&|$)`, "u"));
  }

  await navigationLink(page, "Overview").click();
  const workingConnections = page.getByRole("button", { name: /Working connections/u });
  await expect(workingConnections).toContainText("1 / 2");
  let readinessRefreshes = 0;
  await page.route("**/api/dashboard", async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { data: { connections: Array<Record<string, unknown>> } };
    readinessRefreshes += 1;
    Object.assign(body.data.connections[1], {
      state: "WORKING",
      provider: "META",
      provider_session_state: "WORKING",
      provider_state: readinessRefreshes > 1 ? "AVAILABLE" : "UNAVAILABLE",
      webhook_state: "ACTIVE",
      last_heartbeat_at: new Date().toISOString(),
      last_provider_event_at: readinessRefreshes > 1 ? new Date().toISOString() : null,
      last_processed_provider_message_at: readinessRefreshes > 1 ? new Date().toISOString() : null,
      meta_routing_configuration_ready: true,
      webhook_admission_opened_at: new Date(Date.now() - 1_000).toISOString(),
    });
    await route.fulfill({ response, json: body });
  });
  const dashboardRefresh = page.waitForResponse((response) => response.url().endsWith("/api/dashboard"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await dashboardRefresh;
  await expect(workingConnections).toContainText("1 / 2");
  const recoveredDashboardRefresh = page.waitForResponse((response) => response.url().endsWith("/api/dashboard"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await recoveredDashboardRefresh;
  await expect(workingConnections).toContainText("2 / 2");
  await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/app\/?$/u);
  await expect(page).toHaveTitle("Operational overview · WasalX");
  await navigationLink(page, "Connections").click();
  await navigationLink(page, "Groups").click();
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: "Connections" })).toBeVisible();
  await expect(page).toHaveTitle("Connections · WasalX");

  const themeButton = page.getByRole("button", { name: /Switch to (light|dark) theme/u });
  const initialThemeLabel = await themeButton.getAttribute("aria-label");
  await themeButton.click();
  await expect(themeButton).not.toHaveAttribute("aria-label", initialThemeLabel ?? "");
  const persistedThemeLabel = await themeButton.getAttribute("aria-label");
  await page.reload();
  await expect(page.getByRole("button", { name: persistedThemeLabel ?? "" })).toBeVisible();

  await navigationLink(page, "Connections").click();
  // Two numbers fit at a glance, so there is nothing to search or filter until there are more.
  const connectionSearch = page.getByLabel("Search numbers");
  await expect(page.getByRole("button", { name: "Returns desk, open details" })).toBeVisible();
  await expect(connectionSearch).toHaveCount(0);
  await page.route("**/api/dashboard", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const [first] = body.data.connections;
    for (const extra of [3, 4, 5, 6])
      body.data.connections.push({ ...first, id: `12000000-0000-4000-8000-00000000000${extra}`, name: `Extra line ${extra}` });
    await route.fulfill({ response, json: body });
  });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(connectionSearch).toBeVisible();
  await page.keyboard.press("/");
  await expect(connectionSearch).toBeFocused();
  await page.keyboard.type("ops/line");
  await expect(connectionSearch).toHaveValue("ops/line");
  await connectionSearch.fill("");
  await expect(page.getByRole("heading", { level: 2, name: "WhatsApp numbers" })).toBeAttached();
  await expect(page.getByRole("heading", { level: 2, name: "Data services" })).toBeVisible();
  await page
    .getByRole("combobox", { name: "Filter by state", exact: true })
    .selectOption("needsReconnect");
  await expect(page.getByRole("listitem").filter({ hasText: "Returns desk" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Operations line" })).toHaveCount(0);

  await expectAxeClean(page);

  const quickJumpTrigger = page.getByRole("button", { name: "Quick jump", exact: true });
  await quickJumpTrigger.focus();
  await expect(quickJumpTrigger).toBeFocused();
  await page.keyboard.press("Meta+K");
  const quickJumpDialog = page.getByRole("dialog", { name: "Quick jump" });
  await expect(quickJumpDialog).toBeVisible();
  const quickJumpInput = quickJumpDialog.getByRole("combobox", { name: "Filter quick-jump destinations" });
  await expect(quickJumpInput).toBeFocused();
  const quickJumpOptions = quickJumpDialog.getByRole("option");
  await expect(quickJumpOptions.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(quickJumpOptions.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(quickJumpDialog).toHaveCount(0);
  await expect(quickJumpTrigger).toBeFocused();

  await page.keyboard.press("Control+K");
  await expect(quickJumpDialog).toBeVisible();
  await expect(quickJumpInput).toBeFocused();
  await quickJumpInput.fill("Managed groups");
  await expect(quickJumpOptions).toHaveCount(1);
  await expect(quickJumpOptions.first()).toContainText("Groups");
  await page.keyboard.press("ArrowDown");
  await expect(quickJumpOptions.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(quickJumpDialog).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: titles.groups })).toBeVisible();
  await expect(page).toHaveURL(/[?&]view=groups(?:&|$)/u);
});

test("mobile and tablet navigation keep content bounded and role-appropriate", { tag: "@tablet" }, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "responsive projects own this transaction");
  await open(page);
  const viewport = testInfo.project.name === "mobile-390" ? 390 : 820;
  expect(await page.evaluate(() => window.innerWidth)).toBe(viewport);

  const primary = page.getByRole("navigation", { name: "Primary navigation" });
  const target = role === "agent" ? "Deliveries" : role === "auditor" ? "Settings" : "Groups";
  if (testInfo.project.name === "mobile-390") {
    await expect(primary.getByRole("link")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Menu" }).click();
    const closeMenu = page.getByRole("button", { name: "Close menu" });
    await closeMenu.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: "Sign out" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(closeMenu).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Menu" })).toBeFocused();
    await page.getByRole("button", { name: "Menu" }).click();
  }
  await expect(primary.getByRole("link")).toHaveCount(navigationByRole[role].length);
  await navigationLink(page, target).click();
  await expect(page.getByRole("heading", { level: 1, name: titles[viewForNavigation[target]] })).toBeVisible();

  const geometry = await page.evaluate(() => ({
    viewport: window.innerWidth,
    root: document.documentElement.scrollWidth,
    main: document.querySelector("main")?.getBoundingClientRect().toJSON(),
  }));
  expect(geometry.root).toBeLessThanOrEqual(geometry.viewport);
  expect(Number(geometry.main?.width ?? 0)).toBeLessThanOrEqual(viewport);
  const pin = page.getByRole("button", { name: "Pin sidebar open" });
  if (testInfo.project.name === "tablet-820") {
    await expect(pin).toBeVisible();
    expect(await page.locator(".sidebar").evaluate((element) => element.getBoundingClientRect().width)).toBe(72);
    await pin.click();
    expect(await page.locator(".sidebar").evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(150);
    await page.getByRole("button", { name: "Use automatic sidebar" }).click();
    expect(await page.locator(".sidebar").evaluate((element) => element.getBoundingClientRect().width)).toBe(72);

    const inbox = navigationLink(page, "Inbox");
    if (role === "auditor") {
      await expect(inbox).toHaveCount(0);
    } else {
      await page.route("**/api/inbox", async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({ operation: "LIST", input: { limit: 50, state: "open" } });
        await route.fulfill({ json: { items: [], next_cursor: null } });
      });
      await inbox.click();
      await expect(page.getByRole("heading", { level: 1, name: titles.inbox })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Conversation workspace" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "No conversations here" })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport);
    }
  } else {
    await expect(pin).toBeHidden();
    await expect(primary.getByRole("link")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Menu" }).click();
    await expect(navigationLink(page, "Overview").locator(".nav-label")).toBeVisible();
  }
  await expectAxeClean(page);
});

(role === "tenant_owner" ? test : test.skip)("typed case and delivery links preserve context and open the exact operational record", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop");

  // A selected friendly ticket must resolve to a distinct native ID; never
  // treat a case number as an article or ticket database identifier.
  const selectedTicket = { id: "382", number: "10382", title: "Riyadh delivery support", updated_at: "2026-10-17T10:00:00.000Z",
    state: "open", closed: false, team: "Riyadh Operations", team_id: "28", owner: null, owner_id: "1", customer: "Riyadh customer", channel: "whatsapp" };
  const selectedArticle = { id: "9082", body: "Source message for case 10382", body_complete: true, body_sha256: "d5796b138b95caa7fe18a6e789f7ea2f111a066e747bed3b266342b40bd83f94", total_characters: 29,
    internal: false, author: "Riyadh customer", sender: "Customer", created_at: "2026-10-17T10:00:00.000Z", attachments: [] };
  const inboxReads: Array<{ operation: string; input: Record<string, unknown> }> = [];
  await page.route("**/api/inbox", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    let payload: unknown;
    try { payload = route.request().postDataJSON(); } catch { return route.fallback(); }
    const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
    if (!plain(payload) || Object.keys(payload).sort().join(",") !== "input,operation" || typeof payload.operation !== "string" || !plain(payload.input)) return route.fallback();
    const { operation, input } = payload;
    const exact = (value: Record<string, unknown>) => JSON.stringify(Object.entries(input).sort()) === JSON.stringify(Object.entries(value).sort());
    let result: unknown;
    if (operation === "CHECK" && exact({})) result = { allowed: true };
    else if (operation === "LIST" && exact({ limit: 50, state: "open" })) result = { items: [], next_cursor: null };
    else if (operation === "LIST" && exact({ ticket_number: selectedTicket.number, limit: 1 })) result = { items: [selectedTicket], next_cursor: null };
    else if (operation === "SHOW" && exact({ ticket_id: selectedTicket.id })) result = { ...selectedTicket, teams: [{ id: selectedTicket.team_id, name: selectedTicket.team }], owner_team_id: selectedTicket.team_id,
      can_update: false, can_reply: false, owners: [], states: [{ id: "2", name: "open", closed: false }],
      upload_constraints: { accepted: null, maximum_file_bytes: 1048576, maximum_files: 1, maximum_total_bytes: 1048576 } };
    else if (operation === "ARTICLES" && exact({ ticket_id: selectedTicket.id, limit: 50 })) result = { items: [selectedArticle], next_cursor: null };
    else return route.fallback();
    inboxReads.push({ operation, input });
    await route.fulfill({ status: 200, json: result });
  });

  await page.goto("/app?view=cases&ticket=10382");
  await waitForTenantView(page, "cases");
  await expect(page.getByRole("heading", { level: 1, name: "Cases" })).toBeVisible();
  await expect(page.getByLabel("Search linked cases")).toHaveValue("10382");
  await expect(page.getByRole("status")).toContainText(/showing the link for support case.*#10382/iu);
  await expect(page.getByRole("row", { name: /1234567890.*10382/u })).toBeVisible();
  await expect(page).toHaveURL(/[?&]view=cases(?:&|$).*ticket=10382/u);

  await page.evaluate(() => {
    window.history.pushState({ wasalxView: "cases" }, "", "/app?view=cases&ticket=10381");
    window.dispatchEvent(new PopStateEvent("popstate", { state: { wasalxView: "cases" } }));
  });
  await expect(page.getByLabel("Search linked cases")).toHaveValue("10381");
  await expect(page.getByRole("status")).toContainText(/showing the link for support case.*#10381/iu);
  await expect(page.getByRole("row", { name: /ABC1234567.*10381/u })).toBeVisible();
  await page.goBack();
  await expect(page.getByLabel("Search linked cases")).toHaveValue("10382");
  await expect(page.getByRole("row", { name: /1234567890.*10382/u })).toBeVisible();

  await open(page, "deliveries");
  await page.getByRole("button", { name: "Open case #10382" }).click();
  await expect(page).toHaveURL(/[?&]view=inbox(?:&|$).*ticket=10382/u);
  await expect(page.getByRole("heading", { level: 2, name: selectedTicket.title, exact: true })).toBeVisible();
  await expect(page.locator('[data-article-id="9082"]')).toContainText(selectedArticle.body);
  expect(inboxReads).toEqual(expect.arrayContaining([
    { operation: "LIST", input: { ticket_number: "10382", limit: 1 } },
    { operation: "SHOW", input: { ticket_id: "382" } },
    { operation: "ARTICLES", input: { ticket_id: "382", limit: 50 } },
  ]));
  await expectAxeClean(page);
  await page.goBack();
  await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
  await expect(page.getByRole("heading", { level: 1, name: "Message delivery" })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/[?&]view=inbox(?:&|$).*ticket=10382/u);
  await expect(page.getByRole("heading", { level: 2, name: selectedTicket.title, exact: true })).toBeVisible();
  await expect(page.locator('[data-article-id="9082"]')).toContainText(selectedArticle.body);

  await page.goto("/app?view=deliveries&delivery=16000000-0000-4000-8000-000000000003");
  await waitForTenantView(page, "deliveries");
  const deliveryDialog = page.getByRole("dialog", { name: "Delivery timeline" });
  await expect(deliveryDialog.getByRole("heading", { name: "Delivery timeline" })).toBeVisible();
  await deliveryDialog.getByRole("button", { name: "Close delivery details" }).click();
  await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
  await expect(page).not.toHaveURL(/[?&]delivery=/u);

  await open(page);
  await page.getByRole("button", { name: /Needs attention/u }).click();
  await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$).*delivery=16000000-0000-4000-8000-000000000002/u);
  await expect(deliveryDialog.getByRole("heading", { name: "Delivery timeline" })).toBeVisible();
  await expectAxeClean(page);
});

(role === "tenant_owner" ? test : test.skip)("a rejected mutation is announced and retries the same request safely", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop");
  await open(page, "groups");
  let rejectOnce = true;
  expectNetworkFailure(page, /\/api\/groups\/grp_riyadh\/toggle$/u);
  await page.route("**/api/groups/grp_riyadh/toggle", async (route) => {
    if (route.request().method() === "POST" && rejectOnce) {
      rejectOnce = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  // The switch keeps one name; aria-pressed alone carries its state.
  const toggle = page.getByRole("button", { name: "Automation for Riyadh · Last mile", exact: true });
  const wasActive = (await toggle.getAttribute("aria-pressed")) === "true";
  await toggle.click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Check your connection and try again.");
  await alert.getByRole("button", { name: "Retry same request" }).click();
  await expect(page.getByRole("status")).toContainText(
    wasActive ? "Group automation paused" : "Group automation activated",
  );
  await expect(toggle).toHaveAttribute("aria-pressed", String(!wasActive));
});

(role === "tenant_owner" ? test : test.skip)("async page failure exposes a plain-language recovery action", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop");
  let failOnce = true;
  expectNetworkFailure(page, /\/api\/support-access$/u);
  await page.route("**/api/support-access", async (route) => {
    if (route.request().method() === "GET" && failOnce) {
      failOnce = false;
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Support evidence is temporarily unavailable." }) });
      return;
    }
    await route.continue();
  });
  await open(page, "support");
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Support requests unavailable");
  await expect(alert).toContainText("temporarily unavailable");
  await alert.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("heading", { name: "Access requests" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Review" }).first()).toBeVisible();
});
