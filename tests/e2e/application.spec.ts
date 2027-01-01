import { registerWebhookOps } from "./webhook-ops.fixture";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { expectActivationChecklist } from "./activation-checklist.fixture";
import { expectAgentHome } from "./agent-home.fixture";
import { navigateToView, openAccount, setTheme } from "./shell";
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
  documentTitles,
  navigationLink,
  open,
  personas,
  placesByRole,
  role,
  setExpectedNetworkErrors,
  titles,
} from "./application-spec.fixture";
import { expect, test, type Route } from "@playwright/test";
import { emptyConversationExtras } from "./conversation-page";

installApplicationHooks();
if (role === "tenant_owner") registerOperationsScreenshots("en");

(role !== "agent" ? test : test.skip)("workspace membership linking preserves explicit review and access boundaries", async ({ page }, testInfo) => {
  await workspaceAccessJourney(page, testInfo, "en", role === "tenant_owner");
});

if (role === "tenant_owner") {
  registerWebhookOps("en");
  registerConnectionListJourneys("en", open, expectPathFailure);
  test("owner captures tenant surfaces in light and dark", async ({ page }, testInfo) => {
    await captureTenantDesign(page, testInfo, "en", open);
  });
}

test("role navigation, history, titles, profile, and persisted theme behave as one application", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "desktop owns the exhaustive navigation transaction");
  await open(page);

  // Every place and section is reached by its own link, names itself in the title, and keeps its address.
  const primary = page.getByRole("navigation", { name: "Main navigation", exact: true });
  const places = placesByRole[role];
  await expect(primary.getByRole("link")).toHaveCount(places.length);
  expect(Math.round((await readyBoundingBox(primary.locator("..")))!.width)).toBe(84);
  for (const [place, views] of places) {
    await navigationLink(page, place).click();
    await expect(navigationLink(page, place)).toHaveAttribute("aria-current", "page");
    await expect(primary.locator('[aria-current="page"]')).toHaveCount(1);
    const names = Object.keys(views);
    const sections = page.getByRole("navigation", { name: place === "Settings" ? "Settings" : "Sections", exact: true });
    if (names.length === 1) {
      await expect(sections).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`[?&]view=${views[names[0]!]}(?:&|$)|/app/?$`, "u"));
      await expect(page.getByRole("heading", { level: 1, name: place, exact: true })).toHaveCount(1);
      continue;
    }
    if (names[0] === "All") {
      // Automation opens on one list; its filters lead to the sections, which list each other and the way back.
      const everything = async () => {
        await expect(sections).toHaveCount(0);
        await expect(page.getByRole("heading", { level: 1, name: place, exact: true })).toBeVisible();
        await expect(page).toHaveURL(/[?&]view=library(?:&|$)/u);
        await expect(page).toHaveTitle(`${place} · WasalX`);
      };
      await everything();
      const filters = page.locator("#main-content").getByRole("group", { name: "Show", exact: true });
      await expect(filters.getByRole("button")).toHaveText(["All", "Bots", "Case rules", "Customers", "Messages", "Actions"]);
      await filters.getByRole("button", { name: "Bots", exact: true }).click();
      await expect(page).toHaveURL(/[?&]filter=bot(?:&|$)/u);
      await page.getByRole("button", { name: "Manage bots", exact: true }).click();
      await expect(sections.getByRole("link", { name: "Bots", exact: true })).toHaveAttribute("aria-current", "page");
      await sections.getByRole("link", { name: "All", exact: true }).click();
      await everything();
      await filters.getByRole("button", { name: "Case rules", exact: true }).click();
      await page.getByRole("button", { name: "Manage case rules", exact: true }).click();
    }
    expect((await sections.getByRole("link").allTextContents()).sort()).toEqual([...names].sort());
    for (const name of names.filter((name) => name !== "All")) {
      const link = sections.getByRole("link", { name, exact: true });
      const view = views[name]!;
      await link.click();
      await expect(link).toHaveAttribute("aria-current", "page");
      await expect(sections.locator('[aria-current="page"]')).toHaveCount(1);
      const heading = place === "Settings" ? name : place;
      await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
      await expect(page).toHaveTitle(`${place === "Settings" ? name : documentTitles[view]} · WasalX`);
      await expect(page).toHaveURL(view === "overview" && role !== "agent" ? /^http:\/\/localhost:\d+\/app\/?$/u : new RegExp(`[?&]view=${view}(?:&|$)`, "u"));
    }
  }

  // The account page names the person and role, holds the workspace, and returns to the open screen.
  const persona = personas[role];
  // From here on the workspace has no live conversation numbers, as before its help desk is linked.
  expectNetworkFailure(page, /\/api\/inbox$/u);
  const withoutNumbers = async (route: Route) => {
    if (route.request().postDataJSON()?.operation !== "WAITING_SUMMARY") return route.fallback();
    await route.fulfill({ status: 404, json: { code: "OPERATION_NOT_FOUND" } });
  };
  await page.route("**/api/inbox", withoutNumbers);
  await openAccount(page);
  await expect(primary.locator('[aria-current="page"]')).toHaveCount(places.some(([place]) => place === "Home") ? 1 : 0);
  await expect(page.locator("#main-content")).toContainText(persona.name);
  await expect(page.locator("#main-content")).toContainText(persona.label);
  await expect(page.locator(".workspace-switcher")).toHaveAttribute("role", "group");
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: "Your account" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Your account", exact: true })).toBeFocused();

  // An agent stood on Home when the account opened, so Home has to open again to read its numbers.
  if (role === "agent") await navigationLink(page, "Inbox").click();
  await navigationLink(page, "Home").click();
  if (role !== "agent") await expect(page).toHaveURL(/\/app$/u);
  // Without live conversation numbers Home shows what the dashboard knows.
  const workingConnections = page.locator("#main-content dl > div").filter({ hasText: "Numbers working" });
  await expect(workingConnections).toContainText("1 of 2");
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
  await expect(workingConnections).toContainText("1 of 2");
  const recoveredDashboardRefresh = page.waitForResponse((response) => response.url().endsWith("/api/dashboard"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await recoveredDashboardRefresh;
  await expect(workingConnections).toContainText("2 of 2");
  await page.unroute("**/api/inbox", withoutNumbers);
  setExpectedNetworkErrors(page, []);
  await expect(page).toHaveURL(role === "agent" ? /[?&]view=overview(?:&|$)/u : /^http:\/\/localhost:\d+\/app\/?$/u);
  await expect(page).toHaveTitle("Home · WasalX");
  await navigateToView(page, "connections");
  await navigateToView(page, "groups");
  await expect(page).toHaveTitle("Groups · WasalX");
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: "Channels" })).toBeVisible();
  await expect(page).toHaveTitle("Channels · WasalX");

  const application = page.locator('[data-application-ready="true"]');
  const initialTheme = (await application.getAttribute("class"))!.includes("theme-dark") ? "dark" : "light";
  const nextTheme = initialTheme === "dark" ? "light" : "dark";
  await setTheme(page, nextTheme);
  await expect(application).toHaveClass(`theme-${nextTheme}`);
  await page.reload();
  await expect(application).toHaveClass(`theme-${nextTheme}`);

  await navigateToView(page, "connections");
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
    .getByRole("combobox", { name: "Filter by status", exact: true })
    .selectOption("needsReconnect");
  await expect(page.getByRole("listitem").filter({ hasText: "Returns desk" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Operations line" })).toHaveCount(0);

  await expectAxeClean(page);

  const quickJumpTrigger = page.getByRole("button", { name: "Search", exact: true });
  await quickJumpTrigger.focus();
  await expect(quickJumpTrigger).toBeFocused();
  await page.keyboard.press("Meta+K");
  const quickJumpDialog = page.getByRole("dialog", { name: "Quick search" });
  await expect(quickJumpDialog).toBeVisible();
  const quickJumpInput = quickJumpDialog.getByRole("combobox", { name: "Search" });
  await expect(quickJumpInput).toBeFocused();
  const quickJumpOptions = quickJumpDialog.getByRole("option");
  await expect(quickJumpOptions.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(quickJumpOptions.nth(1)).toHaveAttribute("aria-selected", "true");
  // Tab and Shift+Tab stay inside the dialog.
  for (const key of ["Shift+Tab", "Tab"]) {
    await page.keyboard.press(key);
    await expect(quickJumpDialog.locator(":focus")).toHaveCount(1);
  }
  await page.keyboard.press("Escape");
  await expect(quickJumpDialog).toHaveCount(0);
  await expect(quickJumpTrigger).toBeFocused();

  await page.keyboard.press("Control+K");
  await expect(quickJumpDialog).toBeVisible();
  await expect(quickJumpInput).toBeFocused();
  await quickJumpInput.fill("Groups");
  await expect(quickJumpOptions.first()).toContainText("Groups");
  await expect(quickJumpOptions.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(quickJumpDialog).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: role === "agent" ? "Groups" : titles.groups })).toBeVisible();
  await expect(page).toHaveURL(/[?&]view=groups(?:&|$)/u);
  await expectActivationChecklist(page, "en", role);
});

test("mobile and tablet navigation keep content bounded and role-appropriate", { tag: "@tablet" }, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop", "responsive projects own this transaction");
  await open(page);
  const viewport = testInfo.project.name === "mobile-390" ? 390 : 820;
  expect(await page.evaluate(() => window.innerWidth)).toBe(viewport);

  // The places are one bar along the bottom edge, in 44 px targets, and the tools stand beside the title.
  const primary = page.getByRole("navigation", { name: "Main navigation", exact: true });
  const places = placesByRole[role];
  await expect(primary.getByRole("link")).toHaveCount(places.length);
  const bar = (await readyBoundingBox(primary))!;
  expect(Math.round(bar.y + bar.height)).toBe(await page.evaluate(() => window.innerHeight));
  expect(Math.round(bar.width)).toBe(viewport);
  for (const target of [
    ...(await primary.getByRole("link").all()),
    page.getByRole("button", { name: "Search", exact: true }),
    page.getByRole("button", { name: "Your account", exact: true }),
    page.locator(".notification-center > button"),
  ]) {
    const box = (await readyBoundingBox(target))!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  const [place, views] = places.at(-1)!;
  await navigationLink(page, place).click();
  if (role === "agent") await expectAgentHome(page, "en");
  if (place === "Settings") {
    const sections = page.getByRole("navigation", { name: "Settings", exact: true });
    await expect(sections.getByRole("link")).toHaveCount(Object.keys(views).length);
    if (testInfo.project.name === "mobile-390") {
      // On a phone Settings is a list first; a section covers it and has its own way back.
      await expect(page.getByRole("heading", { level: 1, name: "Settings", exact: true })).toBeVisible();
      await expect(page.locator(".content")).toBeHidden();
      await sections.getByRole("link", { name: "People", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "People", exact: true })).toBeVisible();
      await expect(primary).toBeHidden();
      await expect(sections).toBeHidden();
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(sections).toBeVisible();
      await expect(primary).toBeVisible();
    } else {
      await sections.getByRole("link", { name: "People", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "People", exact: true })).toBeVisible();
      await expect(sections).toBeVisible();
    }
  } else {
    await expect(page.getByRole("heading", { level: 1, name: place, exact: true })).toBeVisible();
  }

  const geometry = await page.evaluate(() => ({
    viewport: window.innerWidth,
    root: document.documentElement.scrollWidth,
    main: document.querySelector("main")?.getBoundingClientRect().toJSON(),
  }));
  expect(geometry.root).toBeLessThanOrEqual(geometry.viewport);
  expect(Number(geometry.main?.width ?? 0)).toBeLessThanOrEqual(viewport);
  if (testInfo.project.name === "tablet-820") {
    const inbox = navigationLink(page, "Inbox");
    if (role === "auditor") {
      await expect(inbox).toHaveCount(0);
    } else {
      await page.route("**/api/inbox", async (route) => {
        expect(route.request().method()).toBe("POST");
        const read = route.request().postDataJSON();
        // The shell counts waiting conversations for the Inbox badge beside the list's own read.
        if (read.operation === "WAITING_SUMMARY") {
          expect(read.input).toEqual({});
          return route.fallback();
        }
        // An agent's Home may still refresh the person's own conversations.
        if (role === "agent" && read.operation === "CONVERSATION_LIST" && read.input.view === "mine") return route.fallback();
        expect(read).toEqual({ operation: "CONVERSATION_LIST", input: { view: "all", limit: 50 } });
        await route.fulfill({ json: { items: [], next_cursor: null, counts: { waiting: 0, mine: 0, all: 0 } } });
      });
      await inbox.click();
      await expect(page.getByRole("heading", { level: 1, name: titles.inbox })).toHaveCount(1);
      await expect(page.getByRole("complementary", { name: "Conversations" })).toBeVisible();
      await expect(page.getByText("No conversations yet", { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport);
    }
  }
  await expectAxeClean(page);
  if (testInfo.project.name === "mobile-390") await expectActivationChecklist(page, "en", role);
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
    else if (operation === "CONVERSATION_LIST" && exact({ view: "all", limit: 50 })) result = { items: [], next_cursor: null, counts: { waiting: 0, mine: 0, all: 0 } };
    else if (operation === "LIST" && exact({ ticket_number: selectedTicket.number, limit: 1 })) result = { items: [selectedTicket], next_cursor: null };
    else if (operation === "SHOW" && exact({ ticket_id: selectedTicket.id })) result = { ...selectedTicket, teams: [{ id: selectedTicket.team_id, name: selectedTicket.team }], owner_team_id: selectedTicket.team_id,
      can_update: false, can_reply: false, owners: [], states: [{ id: "2", name: "open", closed: false }],
      upload_constraints: { accepted: null, maximum_file_bytes: 1048576, maximum_files: 1, maximum_total_bytes: 1048576 } };
    else if (operation === "ARTICLES" && exact({ ticket_id: selectedTicket.id, limit: 50 })) result = { items: [selectedArticle], next_cursor: null };
    else result = emptyConversationExtras(operation);
    if (!result) return route.fallback();
    inboxReads.push({ operation, input });
    await route.fulfill({ status: 200, json: result });
  });

  await page.goto("/app?view=cases&ticket=10382");
  await waitForTenantView(page, "cases");
  await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();
  await expect(page.getByLabel("Search cases")).toHaveValue("10382");
  await expect(page.getByRole("status").filter({ hasText: /showing case.*#10382/iu })).toBeVisible();
  await expect(page.getByRole("row", { name: /1234567890.*10382/u })).toBeVisible();
  await expect(page).toHaveURL(/[?&]view=cases(?:&|$).*ticket=10382/u);

  await page.evaluate(() => {
    window.history.pushState({ wasalxView: "cases" }, "", "/app?view=cases&ticket=10381");
    window.dispatchEvent(new PopStateEvent("popstate", { state: { wasalxView: "cases" } }));
  });
  await expect(page.getByLabel("Search cases")).toHaveValue("10381");
  await expect(page.getByRole("status").filter({ hasText: /showing case.*#10381/iu })).toBeVisible();
  await expect(page.getByRole("row", { name: /ABC1234567.*10381/u })).toBeVisible();
  await page.goBack();
  await expect(page.getByLabel("Search cases")).toHaveValue("10382");
  await expect(page.getByRole("row", { name: /1234567890.*10382/u })).toBeVisible();

  await open(page, "deliveries");
  await page.getByRole("button", { name: "Open case #10382" }).click();
  await expect(page).toHaveURL(/[?&]view=inbox(?:&|$).*ticket=10382/u);
  await expect(page.getByRole("heading", { level: 2, name: selectedTicket.customer, exact: true })).toBeVisible();
  await expect(page.locator('[data-article-id="9082"]')).toContainText(selectedArticle.body);
  expect(inboxReads).toEqual(expect.arrayContaining([
    { operation: "LIST", input: { ticket_number: "10382", limit: 1 } },
    { operation: "SHOW", input: { ticket_id: "382" } },
    { operation: "ARTICLES", input: { ticket_id: "382", limit: 50 } },
  ]));
  await expectAxeClean(page);
  await page.goBack();
  await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
  await expect(page.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(/[?&]view=inbox(?:&|$).*ticket=10382/u);
  await expect(page.getByRole("heading", { level: 2, name: selectedTicket.customer, exact: true })).toBeVisible();
  await expect(page.locator('[data-article-id="9082"]')).toContainText(selectedArticle.body);

  await page.goto("/app?view=deliveries&delivery=16000000-0000-4000-8000-000000000003");
  await waitForTenantView(page, "deliveries");
  const deliveryDialog = page.getByRole("dialog", { name: "Message details" });
  await expect(deliveryDialog.getByRole("heading", { name: "Message details" })).toBeVisible();
  await deliveryDialog.getByRole("button", { name: "Messages" }).click();
  await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$)/u);
  await expect(page).not.toHaveURL(/[?&]delivery=/u);

  await open(page);
  await page.getByRole("region", { name: "Needs you" }).getByRole("listitem").filter({ hasText: "#10381" })
    .getByRole("button", { name: "Open message" }).click();
  await expect(page).toHaveURL(/[?&]view=deliveries(?:&|$).*delivery=16000000-0000-4000-8000-000000000002/u);
  await expect(deliveryDialog.getByRole("heading", { name: "Message details" })).toBeVisible();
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
  const toggle = page.getByRole("button", { name: "Automation for Riyadh · Field team", exact: true });
  const wasActive = (await toggle.getAttribute("aria-pressed")) === "true";
  await toggle.click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Check your connection and try again.");
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("status")).toContainText(
    wasActive ? "Group turned off." : "Group turned on.",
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
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: /asks to look in for 15 minutes/u })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Allow/u })).toBeVisible();
});
