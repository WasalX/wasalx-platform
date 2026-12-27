// Actual component interaction with a synthetic bridge: exploratory UI evidence only.
// This never verifies SMTP/IMAP, a real provider, the native gateway or a release candidate.
import { axeOnReady, pressWhenReady, readyBoundingBox } from "./helpers/browser-readiness.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { chromium, expect } from "@playwright/test";
import { formatNumber } from "../lib/i18n/format.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { createTranslator } from "../lib/i18n/translate.ts";
import { expectFieldError } from "./e2e/field-errors.ts";
import { adminFixture, syntheticCredentials } from "./helpers/admin-bridge-fixture.mjs";
import { syntheticBrowserTrace } from "./helpers/synthetic-browser-trace.mjs";

const base = process.env.WASALX_STORYBOOK_URL ?? "http://127.0.0.1:6227";
const output = process.env.WASALX_SYNTHETIC_UI_OUTPUT ?? "output/playwright/admin";
const [phase, locale, ...extra] = process.argv.slice(2);
const journeys = new Map([
  ["verification-time", locale => locale === "ar" ? mailboxVerificationTimeArabic() : mailboxVerificationTime()],
  ["teams-list-recovery", teamsListRecovery],
  ["teams", teamsJourney],
  ["support-decisions", supportDecisions],
  ["mailbox-settings", locale => mailboxJourney("settings", locale)],
  ["mailbox-administration", locale => mailboxJourney("administration", locale)],
]);
const journey = journeys.get(phase);
assert.ok(journey && ["en", "ar"].includes(locale) && extra.length === 0, "Specify one administration journey and an en or ar locale");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ ...(process.env.WASALX_VISUAL_BROWSER_PATH ? { executablePath: process.env.WASALX_VISUAL_BROWSER_PATH } : {}), headless: true });
const trace = syntheticBrowserTrace(browser, base, output);
const results = [];
// Phase timings in the CI log show where the journey's time goes (#377).
const timings = {};
async function timed(phase, action) {
  const started = performance.now();
  try { return await action(); } finally {
    const entry = timings[phase] ??= { count: 0, ms: 0 };
    entry.count++; entry.ms += performance.now() - started;
  }
}
async function settle(test, navigate, recovery) {
  const { button, fixture, page, surface, t } = test;
  const teams = surface === "teams";
  const listFailed = teams && fixture.control.failRead === "TEAM_LIST";
  const section = teams ? "teamsAdmin" : "mailboxes";
  const create = button(teams ? "teamsAdmin.createTeam" : "mailboxes.create");
  // Wait on this navigation's document. A mailbox focus probe and its mount
  // request have the same payload, but only the mount renders the initial list.
  await timed("navigation:load", () => navigate({ waitUntil: "load" }));
  await timed("navigation:ready", async () => {
    if (listFailed) {
      await expect(page.getByRole("alert")).toHaveText(t("teamsAdmin.listFailed"));
      await expect(button("common.actions.retry")).toBeEnabled();
    } else if (teams) {
      const firstTeam = fixture.teams[0];
      if (firstTeam) {
        await expect(page.getByRole("button", { name: firstTeam.name, exact: true })).toBeVisible();
        await expect(button("teamsAdmin.more")).toBeVisible();
      } else {
        await expect(page.getByText(t("teamsAdmin.empty"), { exact: true })).toBeVisible();
      }
    } else {
      const firstMailbox = fixture.mailboxes[0].config.email;
      await expect(page.getByRole("button", { name: firstMailbox, exact: true })).toBeVisible();
      await expect(button("mailboxes.more")).toBeVisible();
      if (surface === "administration") {
        // The parent commits the team page and cursor together. The options
        // themselves only render once the operator opens the mailbox editor.
        await expect(button("teamsAdmin.more")).toBeVisible();
      }
      if (!fixture.control.setupReady) await expect(page.getByText(t("mailboxes.templateReview"), { exact: true })).toBeVisible();
    }
    await expect(page.getByRole("status").filter({ hasText: t(`${section}.loading`) })).toHaveCount(0);
    if (recovery === "pending") await expect(button(`${section}.check`)).toBeEnabled();
    else if (recovery === "corrupt") await expect(page.getByRole("alert")).toHaveText(t(`${section}.corruptRecovery`));
    else if (!listFailed && (teams || fixture.control.canCreate)) await expect(create).toBeEnabled();
  });
}
const reload = (test, recovery) => settle(test, options => test.page.reload(options), recovery);
const story = (surface, locale) => `${base}/iframe.html?id=product-administration--${surface === "teams" ? "support-teams" : surface === "settings" ? "mailbox-settings" : surface === "support" ? "support-access" : "mailbox-administration"}-${locale === "ar" ? "arabic" : "english"}`;

async function installPollingClock(page) {
  await page.addInitScript(() => {
    // Drive interval callbacks explicitly so wall time cannot stand in for focus.
    const intervals = new Map();
    let nextId = -1;
    window.setInterval = (callback, _delay, ...args) => {
      const id = nextId--;
      intervals.set(id, () => callback(...args));
      return id;
    };
    window.clearInterval = id => { intervals.delete(id); };
    window.tickAdminPolling = () => {
      for (const tick of intervals.values()) tick();
    };
    window.addEventListener("focus", event => {
      if (event.target === window && event.isTrusted) event.stopImmediatePropagation();
    }, true);
  });
}

async function setup(surface, locale, configure, viewport = { width: 1440, height: 1000 }, timezoneId) {
  const context = await timed("context", () => trace.newContext({ viewport, timezoneId }));
  const page = await context.newPage(), fixture = adminFixture();
  configure?.(fixture);
  await fixture.install(page);
  await installPollingClock(page);
  page.on("dialog", async dialog => { assert.ok(["confirm", "beforeunload"].includes(dialog.type())); await dialog.accept(); });
  const messages = getMessages(locale);
  const t = key => { assert.ok(typeof messages[key] === "string" && messages[key] !== key, `Missing actual locale key ${locale}:${key}`); return messages[key]; };
  const button = key => page.getByRole("button", { name: t(key), exact: true });
  const test = { context, page, fixture, t, button, surface, locale };
  test.open = () => settle(test, options => page.goto(story(surface, locale), options));
  await test.open();
  return test;
}
async function assertFormContainment(test, viewport, required = ["FIELDSET", "INPUT"]) {
  const result = await test.page.locator("main").evaluate(main => {
    const failures = [], visible = [];
    for (const element of main.querySelectorAll("fieldset, legend, label, input, select, textarea, button, small")) {
      const style = getComputedStyle(element), rect = element.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || !element.getClientRects().length) continue;
      if (rect.width <= 0 || rect.height <= 0) {
        failures.push({ tag: element.tagName, id: element.id, reason: "non-positive rendered geometry" });
        continue;
      }
      visible.push(element.tagName);
      const boundaries = [element.closest("form"), element.closest(".panel"), element.parentElement?.closest("fieldset")].filter(Boolean);
      const bounds = [{ left: 0, right: innerWidth }, ...boundaries.map(parent => parent.getBoundingClientRect())];
      if (bounds.some(bound => rect.left < bound.left - 1 || rect.right > bound.right + 1)) {
        failures.push({ tag: element.tagName, id: element.id, left: rect.left, right: rect.right });
      }
    }
    return { visible, failures };
  });
  assert.ok(required.every(tag => result.visible.includes(tag)), "Actual populated administration form must be present");
  assert.deepEqual(result.failures, [], `${test.surface}/${test.locale}/${viewport}: controls/help must fit their form, fieldset, panel and viewport`);
}
const captureAndAudit = (test, state) => timed("capture-and-audit", () => captureAndAuditNow(test, state));
async function captureAndAuditNow(test, state) {
  const { page, locale, surface } = test;
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator("main")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
  const font = await page.locator("main").evaluate(element => getComputedStyle(element).fontFamily);
  assert.match(font, locale === "ar" ? /Noto Sans Arabic/u : /Geist/u);
  for (const [name, width, height] of [["desktop", 1440, 1000], ["mobile", 390, 844], ["zoom-equivalent", 720, 500]]) {
    await page.setViewportSize({ width, height });
    await page.getByRole("button").filter({ visible: true }).first().focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement !== document.body && document.activeElement.matches(":focus-visible")), true, `${surface}/${locale}/${name}: keyboard focus`);
    await timed("screenshot", () => page.screenshot({ path: `${output}/${surface}-${locale}-${state}-${name}.png`, fullPage: true }));
    await timed("containment", () => assertFormContainment(test, name));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${surface}/${locale}/${name}: horizontal overflow`);
    const audit = await timed("axe", async () => (await axeOnReady(page, "main")).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze());
    assert.deepEqual(audit.violations.map(item => ({ id: item.id, targets: item.nodes.map(node => node.target) })), [], `${surface}/${locale}/${name}: accessibility findings`);
  }
  await page.setViewportSize({ width: 720, height: 500 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${surface}/${locale}: 200% equivalent viewport overflow`);
  await page.setViewportSize({ width: 1440, height: 1000 });
}

const captureCoherence = (test, state, options) => timed("capture-coherence", () => captureCoherenceNow(test, state, options));
async function captureCoherenceNow(test, state, { signature = false, unknown = false, mailboxAddress } = {}) {
  const { page, surface, locale } = test;
  for (const [size, width, height] of [["desktop",1440,1000],["mobile",390,844],["zoom-equivalent",720,500]]) {
    await page.setViewportSize({ width, height }); await page.evaluate(() => document.fonts.ready);
    if (mailboxAddress) await expect(page.getByRole("listitem").getByText(mailboxAddress, { exact: true })).toBeVisible();
    if (signature) { await page.keyboard.press("Tab"); await page.locator("textarea").focus(); }
    await timed("screenshot", () => page.screenshot({ path: `${output}/${surface}-${locale}-${state}-${size}.png`, fullPage: true }));
    // The list page holds the signature form; its fields are a select and a text area.
    await timed("containment", () => assertFormContainment(test, size, signature ? ["SELECT", "TEXTAREA"] : mailboxAddress ? ["SELECT", "BUTTON"] : undefined));
    const report = await page.locator("main").evaluate((main, { signature, unknown, mailboxList }) => {
      const errors = [], count = { lists: 0, checks: 0, signatures: 0, actions: 0 };
      const token = (property, name) => { const probe = document.createElement("span"); probe.style.setProperty(property, `var(${name})`); main.append(probe); const value = getComputedStyle(probe).getPropertyValue(property); probe.remove(); return value; };
      const contained = (child, parent) => { const a=child.getBoundingClientRect(),b=parent.getBoundingClientRect(); return a.width>0 && a.height>0 && a.left>=b.left-1 && a.right<=b.right+1; };
      for (const list of main.querySelectorAll('ul[role="list"]')) {
        count.lists++; if (getComputedStyle(list).listStyleType!=="none" || !list.children.length) errors.push("list semantics/reset");
        for(const row of list.children) for(const child of row.children) if(!contained(child,row)||!contained(child,list)||child.scrollWidth>child.clientWidth+1)errors.push("mailbox row/button/status clipping");
      }
      for (const input of main.querySelectorAll('input[type="checkbox"]')) {
        if (!input.getClientRects().length) continue; count.checks++;
        const label=input.closest("label"),r=input.getBoundingClientRect(),s=getComputedStyle(input),l=getComputedStyle(label);
        if(r.width<12||r.width>24||r.height<12||r.height>24||!contained(input,label)||l.display!=="flex"||l.flexDirection!=="row"||label.getBoundingClientRect().height<43||s.accentColor!==token("color","--accent")) errors.push("native checkbox row/size/accent/target");
      }
      for(const textarea of main.querySelectorAll("textarea")) {
        count.signatures++;const s=getComputedStyle(textarea);
        if(s.backgroundColor!==token("background-color","--surface")||s.borderTopColor!==token("color","--wx-color-border-field")||s.borderTopStyle!=="solid"||s.borderTopLeftRadius!==token("border-top-left-radius","--wx-radius-control")||s.paddingInlineStart!==token("padding-inline-start","--wx-space-3")||s.resize!=="vertical"||!contained(textarea,textarea.closest("label")))errors.push("signature token controls");
        if(signature && (document.activeElement!==textarea || !textarea.matches(":focus-visible") || s.outlineStyle!=="solid" || parseFloat(s.outlineWidth)<2))errors.push("signature keyboard focus");
      }
      for(const band of main.querySelectorAll("[data-test-state]")) {
        count.actions++;
        if(unknown && (band.dataset.testState!=="unknown" || band.querySelectorAll("button").length!==2))errors.push("UNKNOWN must offer a check and another test, never turning on");
        for(const button of band.querySelectorAll("button")) if(!contained(button,band)||!contained(button,main))errors.push("action containment");
      }
      if((mailboxList||signature)&&!count.lists || (signature&&(!count.signatures||!count.checks)) || (unknown&&!count.actions))errors.push("required populated state absent");
      return {errors,count};
    }, { signature, unknown, mailboxList: Boolean(mailboxAddress) });
    assert.deepEqual(report.errors, [], `${surface}/${locale}/${state}/${size}: selector coherence`);
  }
  await page.setViewportSize({ width:1440, height:1000 });
}
async function assertReauthBox(link) {
  await link.page().keyboard.press("Tab"); await link.focus();
  assert.equal(await link.evaluate(element => { const s=getComputedStyle(element),r=element.getBoundingClientRect(); return element.tagName==="A" && ["inline-flex","flex"].includes(s.display) && r.height>=34 && element.matches(":focus-visible"); }), true, "Reauthentication keeps link semantics with a real focusable button box");
}

async function assertPrivateStorage(test, key, allowedKeys) {
  const raw = await test.page.evaluate(key => sessionStorage.getItem(key), key);
  assert.ok(raw, "Recovery metadata is persisted before dispatch");
  const metadata = JSON.parse(raw);
  assert.deepEqual(Object.keys(metadata).sort(), allowedKeys.slice().sort());
  for (const value of Object.values(syntheticCredentials)) assert.ok(!raw.includes(value));
  assert.ok(!raw.includes("example.invalid") && !raw.includes("Synthetic") && !raw.includes("private"));
}
const refreshRequest = {
  teams: { operation: "TEAM_LIST", input: { limit: 1 } },
  mailbox: { operation: "MAILBOX_LIST", input: {} },
};
async function focusCheck({ page }, { operation, input }, { status = 200, code, releaseHeld } = {}) {
  await timed("focus-check", async () => {
    const [request] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith("/api/inbox")
        && request.method() === "POST" && isDeepStrictEqual(request.postDataJSON(), { operation, input })),
      (async () => {
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await releaseHeld?.();
      })(),
    ]);
    const response = await request.response();
    assert.equal(response?.status(), status, `${operation}: focus request status`);
    if (code) assert.equal((await response.json()).code, code, `${operation}: focus request result`);
  });
}
async function checkDraftOutage(test, refresh, alertKey) {
  const { fixture, page, t } = test;
  await expect(page.getByRole("alert")).toHaveCount(0);
  const poll = fixture.hold(refresh.operation, input => isDeepStrictEqual(input, refresh.input));
  try {
    await page.evaluate(() => window.tickAdminPolling());
    const staleRequest = await poll.entered;
    fixture.control.failRead = refresh.operation;
    await focusCheck(test, refresh, {
      status: 503,
      code: "TEMPORARY_UNAVAILABLE",
      releaseHeld: async () => {
        poll.release();
        assert.equal((await staleRequest.response())?.status(), 200, "The earlier poll succeeds before the focus outage");
      },
    });
    await expect(page.getByRole("alert")).toHaveText(t(alertKey));
  } finally {
    poll.release();
  }
}
const waitForReadCommit = (page, { readId }) => expect(page.locator("main")).toHaveAttribute("data-settled-read", readId);

async function assertCorruptRecovery(test, storageKey) {
  const { button, fixture, page, surface, t } = test;
  const teams = surface === "teams";
  const section = teams ? "teamsAdmin" : "mailboxes";
  const malformed = "{";
  const attemptsBeforeReload = fixture.mutationAttempts;
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.evaluate(({ storageKey, malformed }) => sessionStorage.setItem(storageKey, malformed), { storageKey, malformed });
  // Complete hydration while the new document's list is still loading. The
  // recovery notice must survive the subsequent successful list response.
  const list = fixture.hold(teams ? "TEAM_LIST" : "MAILBOX_LIST", input => isDeepStrictEqual(input, teams ? { limit: 50 } : {}));
  await Promise.all([
    reload(test, "corrupt"),
    (async () => {
      try {
        await list.entered;
        await expect(page.getByRole("status").filter({ hasText: t(`${section}.loading`) })).toBeVisible();
        await expect(page.getByRole("alert")).toHaveText(t(`${section}.corruptRecovery`));
      } finally {
        list.release();
      }
    })(),
  ]);
  const assertStillBlocked = async () => {
    await expect(page.getByRole("alert")).toHaveText(t(`${section}.corruptRecovery`));
    await expect(button(teams ? "teamsAdmin.createTeam" : "mailboxes.create")).toBeDisabled();
    await expect(button("common.actions.retry")).toBeDisabled();
    await expect(button(`${section}.more`)).toBeDisabled();
    await expect(button(`${section}.check`)).toHaveCount(0);
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), storageKey), malformed);
    assert.equal(fixture.mutationAttempts, attemptsBeforeReload, "Corrupt recovery sends no mutation attempts");
  };
  await assertStillBlocked();

  const refresh = teams ? refreshRequest.teams : refreshRequest.mailbox;
  const failedRead = fixture.hold(refresh.operation, input => isDeepStrictEqual(input, refresh.input));
  fixture.control.failRead = refresh.operation;
  try {
    await focusCheck(test, refresh, {
      status: 503,
      code: "TEMPORARY_UNAVAILABLE",
      releaseHeld: async () => {
        await failedRead.entered;
        failedRead.release();
      },
    });
    await waitForReadCommit(page, failedRead);
    await assertStillBlocked();
  } finally {
    failedRead.release();
  }
}
const mailboxTeamPicker = ({ page, t }) => page.getByRole("combobox", { name: t("mailboxes.team"), exact: true });
async function assertMailboxTeamOptions(test, { legacy, paginated = false } = {}) {
  const teams = paginated ? test.fixture.teams : test.fixture.teams.slice(0, 2);
  const expected = [
    { id: "", name: test.t("mailboxes.chooseTeam") },
    ...(legacy ? [{ id: legacy.config.team_id, name: legacy.team_name }] : []),
    ...teams.map(({ id, name }) => ({ id, name })),
  ];
  const options = mailboxTeamPicker(test).locator("option");
  await expect.poll(
    () => options.evaluateAll(nodes => nodes.map(option => ({ id: option.value, name: option.label }))),
    { message: "All mailbox team options match the fixture IDs, labels and order" },
  ).toEqual(expected);
}
async function startVerification(test, mailbox, action = "mailboxes.verify") {
  await test.button(action).click();
  // The check button is enabled only after the receipt and follow-up LIST/SHOW have settled with a clean draft.
  await expect(test.page.locator('[data-test-state="checking"]').getByRole("button", { name: test.t("emailSetup.checkAgain"), exact: true })).toBeEnabled();
  await expect(test.button("mailboxes.verify")).toHaveCount(0);
  // Let the re-enabled refresh effect install its focus listener before the event.
  await test.page.evaluate(() => new Promise(requestAnimationFrame));
  assert.ok(mailbox.verification_operation_id, "Verification has a persisted operation ID");
  return {
    operation: "MAILBOX_VERIFY_STATUS",
    input: { mailbox_id: mailbox.id, operation_id: mailbox.verification_operation_id },
  };
}
async function quotaFailure(page, prefix, action) {
  await page.evaluate(prefix => {
    const original = Storage.prototype.setItem;
    window.restoreAdminStorage = () => { Storage.prototype.setItem = original; };
    Storage.prototype.setItem = function(key, value) { if (key.startsWith(prefix)) throw new DOMException("Synthetic quota", "QuotaExceededError"); return original.call(this, key, value); };
  }, prefix);
  try { await action(); } finally { await page.evaluate(() => window.restoreAdminStorage()); }
}

async function teamsListRecovery(locale) {
  for (const [size, width, height] of [["desktop", 1440, 1000], ["mobile", 390, 844]]) {
    const test = await setup("teams", locale, fixture => { fixture.control.failRead = "TEAM_LIST"; }, { width, height });
    const { page, fixture, t, button } = test;
    const empty = page.getByText(t("teamsAdmin.empty"), { exact: true });
    const editor = page.getByRole("textbox", { name: t("teamsAdmin.name"), exact: true });
    const team = page.getByRole("button", { name: /Synthetic customer support/u });
    const capture = async state => {
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
      await timed("screenshot", () => page.screenshot({ path: `${output}/teams-${locale}-list-${state}-${size}.png`, fullPage: true }));
    };
    await expect(page.getByRole("alert")).toHaveText(t("teamsAdmin.listFailed"));
    await expect(button("common.actions.retry")).toBeEnabled();
    await expect(button("teamsAdmin.createTeam")).toHaveCount(0);
    await expect(empty).toHaveCount(0);
    await expect(editor).toHaveCount(0);
    assert.ok(await page.evaluate(() => { const alert = document.querySelector(".settings-feedback.error"), box = alert.getBoundingClientRect(); return [...alert.children].every(child => child.getBoundingClientRect().bottom <= box.bottom - 4); }), "the load-failure text and button stay inside the alert");
    await capture("failed");

    await button("common.actions.retry").click();
    await expect(team).toBeVisible();
    await expect(editor).toHaveCount(0);
    await expect(button("teamsAdmin.createTeam")).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(empty).toHaveCount(0);
    await capture("retried-populated");

    fixture.teams.length = 0;
    await test.open();
    await expect(empty).toBeVisible();
    await expect(editor).toHaveCount(0);
    await expect(button("teamsAdmin.createTeam")).toBeEnabled();
    await expect(team).toHaveCount(0);
    await expect(button("common.actions.retry")).toHaveCount(0);
    await capture("empty");
    await trace.closeContext(test.context);
  }
}

async function teamsJourney(locale) {
  const test = await setup("teams", locale), { page, fixture, t, button } = test;
  const storageKey = "wasalx:team-operation:storybook:synthetic-admin-teams";
  try {
    await expect(page.getByRole("heading", { name: t("teamsAdmin.title"), exact: true })).toBeVisible();
    await pressWhenReady(button("teamsAdmin.createTeam"), "Enter");
    const name = page.getByRole("textbox", { name: t("teamsAdmin.name"), exact: true }), note = page.getByLabel(t("teamsAdmin.note"), { exact: true });
    await name.focus(); await page.keyboard.type("Synthetic delivery team"); await page.keyboard.press("Tab"); await expect(note).toBeFocused();
    await note.fill("Synthetic private team description");
    await quotaFailure(page, "wasalx:team-operation:", async () => {
      await button("teamsAdmin.save").click(); await expect(page.getByRole("alert")).toContainText(t("teamsAdmin.storage")); assert.equal(fixture.writes.length, 0);
    });
    await expect(note).toHaveValue("Synthetic private team description");
    fixture.control.loseCommit = "TEAM_CREATE";
    await button("teamsAdmin.save").click(); await expect(button("teamsAdmin.check")).toBeVisible();
    await assertPrivateStorage(test, storageKey, ["kind", "operation_id"]);
    // Check is visible while the write is pending and enabled after the fixture aborts the response.
    await expect(button("teamsAdmin.check")).toBeEnabled();
    assert.equal(fixture.writes.filter(row => row.operation === "TEAM_CREATE").length, 1);
    await reload(test, "pending"); await button("teamsAdmin.check").click();
    await expect(name).toHaveValue("Synthetic delivery team"); await expect(note).toHaveValue("Synthetic private team description");
    assert.equal(fixture.writes.filter(row => row.operation === "TEAM_CREATE").length, 1);
    const back = button("teamsAdmin.title"), team = page.getByRole("button", { name: "Synthetic delivery team", exact: true });
    await back.click(); await button("teamsAdmin.more").click(); await expect(team).toBeVisible(); await team.click();
    const access = (name, key) => page.getByRole("switch", { name: t("teams.accessFor").replace("{name}", name).replace("{access}", t(key)), exact: true });
    // Read comes from the person's role: shown as on, and not something this screen can take away.
    await expect(access("Synthetic agent", "teams.readShort")).toBeChecked(); await expect(access("Synthetic agent", "teams.readShort")).toBeDisabled();
    await button("teamsAdmin.moreMembers").click();
    await expect(access("Synthetic inherited observer", "teams.fullShort")).toBeDisabled();
    await note.fill("Preserve private unsaved team description during grant save");
    await access("Synthetic agent", "teams.replyShort").click();
    fixture.control.reject = "TEAM_SAVE";
    await button("teamsAdmin.save").click(); await expect(button("teamsAdmin.check")).toBeVisible();
    // The access was saved on its own first; the rejected team change stays a draft.
    assert.equal(fixture.writes.filter(row => row.operation === "TEAM_GRANT_SAVE").length, 1);
    await expect(access("Synthetic agent", "teams.replyShort")).toBeChecked(); await expect(access("Synthetic inherited observer", "teams.fullShort")).toBeVisible();
    await expect(note).toHaveValue("Preserve private unsaved team description during grant save");
    await button("teamsAdmin.check").click(); await expect(button("teamsAdmin.check")).toBeEnabled();
    await button("teamsAdmin.cancelMissing").click(); await expect(button("teamsAdmin.check")).toHaveCount(0);
    await expect(note).toHaveValue("Preserve private unsaved team description during grant save");
    await button("teamsAdmin.save").click(); await expect(page.getByRole("status")).toContainText(t("teamsAdmin.saved"));
    await expect(note).toBeEnabled();
    await reload(test); await button("teamsAdmin.more").click(); await team.click();
    await expect(note).toHaveValue("Preserve private unsaved team description during grant save");
    await note.fill("Preserve draft during a temporary check failure");
    await checkDraftOutage(test, refreshRequest.teams, "teamsAdmin.failed");
    await expect(note).toHaveValue("Preserve draft during a temporary check failure");
    await button("teamsAdmin.save").click(); await expect(page.getByRole("status")).toContainText(t("teamsAdmin.saved"));
    const exact = page.getByRole("group", { name: t("teams.exact").replace("{name}", "Synthetic agent"), exact: true });
    await page.getByRole("button", { name: t("teams.exact").replace("{name}", "Synthetic agent"), exact: true }).click();
    await captureAndAudit(test, "saved");
    assert.equal(await page.getByRole("checkbox").count(), 4);
    for(const checkbox of await page.getByRole("checkbox").all()) {
      const native = await checkbox.evaluate(input => { const label=input.closest("label"),r=input.getBoundingClientRect(); const probe=document.createElement("span");probe.style.color="var(--accent)";label.append(probe);const accent=getComputedStyle(probe).color;probe.remove();return r.width>=12&&r.width<=24&&r.height>=12&&r.height<=24&&label.getBoundingClientRect().height>=43&&getComputedStyle(input).accentColor===accent; });
      assert.equal(native,true,"Grant checkboxes retain native sizing and module-owned label targets");
    }
    // Reauthentication preserves the draft and uses the existing privileged entry point.
    await note.fill("Preserve draft during privileged reauthentication");
    await exact.getByRole("checkbox", { name: t("teamsAdmin.create"), exact: true }).uncheck(); fixture.control.reauth = "TEAM_GRANT_SAVE";
    await button("teamsAdmin.save").click();
    await expect(note).toHaveValue("Preserve draft during privileged reauthentication");
    await expect(page.getByRole("link", { name: t("tenant.privacy.action.reauthenticate"), exact: true })).toHaveAttribute("href", /step_up=privileged/u);
    await assertReauthBox(page.getByRole("link", { name: t("tenant.privacy.action.reauthenticate"), exact: true }));
    // Issue 1037: grant fieldsets draw no browser border; the person titles the row.
    assert.equal(await exact.evaluate(fieldset => getComputedStyle(fieldset).borderTopStyle), "none");
    await button("teamsAdmin.cancelMissing").click();
    await expect(page.getByRole("status").filter({ hasText: t("teamsAdmin.cancelled") })).toBeVisible();
    await expect(note).toBeEnabled(); await expect(exact.getByRole("checkbox", { name: t("teamsAdmin.create"), exact: true })).not.toBeChecked();
    // Turning a team off says what stays, and nothing is sent until it is confirmed.
    const active = page.getByRole("switch", { name: t("teamsAdmin.active"), exact: true }), saves = () => fixture.writes.filter(row => row.operation === "TEAM_SAVE").length, before = saves();
    await active.click(); await button("teams.keepOn").click(); await expect(active).toBeChecked(); assert.equal(saves(), before);
    await active.click(); await expect(page.getByRole("dialog")).toContainText(t("teams.turnOffOpenUnknown")); await button("teams.turnOff").click();
    // The unsaved access goes first and reports its own success, so wait for the team's own save.
    await expect.poll(() => saves()).toBe(before + 1);
    await expect(page.getByRole("status").filter({ hasText: t("teamsAdmin.saved") })).toBeVisible(); await expect(active).not.toBeChecked(); assert.equal(saves(), before + 1);
    // Pending read after confirmed denial must never repopulate the old team's data.
    await reload(test);
    // The faces of the list are read first; the held read is the one that opens the team.
    await expect(page.getByRole("img", { name: /Synthetic agent/u })).toHaveCount(2);
    const held = fixture.hold("TEAM_SHOW", input => input.team_id === fixture.teams[0].id);
    const supportTeam = page.getByRole("button", { name: /Synthetic customer support/u });
    const assertNoOldTeamEditor = async () => {
      await expect(page.getByRole("textbox", { name: t("teamsAdmin.name"), exact: true })).toHaveCount(0);
      await expect(page.getByText("agent@example.invalid", { exact: true })).toHaveCount(0);
    };
    await supportTeam.click();
    const oldRequest = await held.entered;
    fixture.control.denied = true;
    await focusCheck(test, refreshRequest.teams, { status: 403, code: "FORBIDDEN" });
    await expect(page.getByRole("alert")).toHaveText(t("teamsAdmin.failed"));
    await expect(page.getByRole("textbox", { name: t("teamsAdmin.name"), exact: true })).toHaveCount(0);
    held.release();
    assert.equal((await oldRequest.response())?.status(), 200);
    await waitForReadCommit(page, held);
    await expect(page.getByRole("alert")).toHaveText(t("teamsAdmin.failed"));
    await expect(supportTeam).toHaveCount(0);
    await assertNoOldTeamEditor();
    assert.ok(!(await page.locator("body").innerText()).includes("SYNTHETIC_INTERNAL_FAILURE_MUST_NOT_RENDER"));
    fixture.control.denied = false; await button("common.actions.retry").click(); await expect(supportTeam).toBeVisible();
    // A restored list could reveal stale detail that was hidden by the denial.
    await assertNoOldTeamEditor();
    await assertCorruptRecovery(test, storageKey);
    results.push({ surface: "teams", locale, mode: "simulated_bridge", evidence_scope: "exploratory_ui", status: "passed", writes: fixture.writes });
  } catch (failure) { results.push({ surface: "teams", locale, mode: "simulated_bridge", evidence_scope: "exploratory_ui", status: "failed", error_class: failure.name }); throw failure; }
  await trace.closeContext(test.context);
}

async function mailboxJourney(surface, locale) {
  const test = await setup(surface, locale), { page, fixture, t, button } = test;
  const storageKey = `wasalx:mailbox-operation:storybook:synthetic-admin-${surface}`;
  const label = key => page.getByLabel(t(key), { exact: true });
  const teamPicker = mailboxTeamPicker(test);
  const [defaultTeam, selectedTeam] = fixture.teams;
  const legacyMailbox = fixture.mailboxes[0];
  const paginated = surface === "administration";
  const createdAddress = "qualification.delivery.mailbox.with.a.long.supported.name@example.invalid";
  const createdMailbox = () => fixture.mailboxes.find(row => row.config.email === createdAddress);
  const mailboxButton = email => page.getByRole("button", { name: email, exact: true });
  try {
    await expect(page.getByRole("heading", { name: t("mailboxes.title"), exact: true })).toBeVisible();
    await mailboxButton("support@example.invalid").click();
    await assertMailboxTeamOptions(test, { legacy: legacyMailbox });
    await expect(teamPicker).toHaveValue("99");
    await expect(teamPicker.locator("option[value='99']")).toHaveText("Synthetic historical support");
    if (paginated) {
      await button("teamsAdmin.more").click();
      await assertMailboxTeamOptions(test, { legacy: legacyMailbox, paginated });
      await expect(teamPicker.locator("option[value='9']")).toHaveText("Synthetic escalation");
    }
    const back = button("mailboxes.title"); await back.click(); await expect(mailboxButton("support@example.invalid")).toBeFocused();
    await pressWhenReady(button("mailboxes.create"), "Enter");
    await label("mailboxes.address").fill(createdAddress); await label("mailboxes.name").fill("Synthetic delivery mailbox");
    await assertMailboxTeamOptions(test, { paginated });
    await expect(teamPicker).toHaveValue(defaultTeam.id);
    assert.notEqual(selectedTeam.id, defaultTeam.id);
    await teamPicker.selectOption({ label: selectedTeam.name });
    await expect(teamPicker).toHaveValue(selectedTeam.id);
    // The usual servers and usernames are suggested from the address.
    await expect(page.getByRole("group", { name: t("mailboxes.inbound"), exact: true }).getByLabel(t("mailboxes.host"), { exact: true })).toHaveValue("imap.example.invalid");
    for (const direction of ["inbound", "outbound"]) {
      const group = page.getByRole("group", { name: t(`mailboxes.${direction}`), exact: true });
      await group.getByLabel(t("mailboxes.host"), { exact: true }).fill(`${direction === "inbound" ? "imap" : "smtp"}.example.invalid`);
      await group.getByLabel(t("mailboxes.user"), { exact: true }).fill(createdAddress);
      await group.getByLabel(t("mailboxes.password"), { exact: true }).fill(syntheticCredentials[direction]);
    }
    fixture.control.loseCommit = "MAILBOX_CREATE";
    await button("mailboxes.saveDraft").click(); await expect(button("mailboxes.check")).toBeVisible();
    await assertPrivateStorage(test, storageKey, ["kind", "operation_id"]);
    for (const password of await page.locator('input[type="password"]').all()) await expect(password).toHaveValue("");
    await expect(button("mailboxes.check")).toBeEnabled();
    assert.equal(fixture.writes.filter(row => row.operation === "MAILBOX_CREATE").length, 1);
    await reload(test, "pending"); await button("mailboxes.check").click();
    await expect(label("mailboxes.address")).toHaveValue(createdAddress);
    await assertMailboxTeamOptions(test);
    await expect(teamPicker).toHaveValue(selectedTeam.id);
    assert.equal(createdMailbox()?.config.team_id, selectedTeam.id, "Recovered mailbox stores the chosen team ID");
    await expect(button("mailboxes.activate")).toHaveCount(0);
    await back.click(); await button("mailboxes.more").click(); await expect(mailboxButton(createdAddress)).toBeVisible();
    await captureCoherence(test, "long-list", { mailboxAddress: createdAddress });
    assert.equal(fixture.writes.filter(row => row.operation === "MAILBOX_CREATE").length, 1);
    await mailboxButton(createdAddress).click();
    await focusCheck(test, await startVerification(test, createdMailbox()));
    await expect(button("mailboxes.activate")).toBeEnabled();
    await button("mailboxes.activate").click(); await expect(button("mailboxes.pause")).toBeVisible();
    await expect(label("mailboxes.address")).toBeDisabled(); await button("mailboxes.pause").click();
    await expect(label("mailboxes.address")).toBeEnabled();
    await label("mailboxes.name").fill("Synthetic updated delivery mailbox with a long supported display name");
    // Another server or user needs its own password; the same one keeps the saved password.
    for (const direction of ["inbound", "outbound"]) {
      const group = page.getByRole("group", { name: t(`mailboxes.${direction}`), exact: true });
      const password = group.getByLabel(t("mailboxes.password"), { exact: true }), again = group.getByText(t("mailboxes.passwordAgain"), { exact: true });
      for (const key of ["mailboxes.host", "mailboxes.user"]) {
        const field = group.getByLabel(t(key), { exact: true }), before = await field.inputValue();
        await field.fill("other.example.invalid");
        await expect(again).toBeVisible(); await expect(password).toHaveAttribute("required", "");
        const saves = fixture.writes.length;
        await button("mailboxes.saveDraft").click(); await expect(password).toBeFocused();
        assert.equal(fixture.writes.length, saves, "A changed server or user must not be saved without its password");
        await field.fill(before); await expect(again).toHaveCount(0); await expect(password).not.toHaveAttribute("required");
      }
    }
    await button("mailboxes.saveDraft").click(); await expect(button("mailboxes.activate")).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: t("mailboxes.saved") })).toBeVisible();
    // Pause also shows Saved. Save draft is enabled again after the new operation settles.
    await expect(button("mailboxes.saveDraft")).toBeEnabled();
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), storageKey), null, "Mailbox operation must settle before reload");
    await reload(test); await button("mailboxes.more").click(); await mailboxButton(createdAddress).click();
    await expect(label("mailboxes.name")).toHaveValue("Synthetic updated delivery mailbox with a long supported display name");
    await assertMailboxTeamOptions(test);
    await expect(teamPicker).toHaveValue(selectedTeam.id);
    assert.equal(createdMailbox()?.config.team_id, selectedTeam.id, "Reloaded mailbox stores the chosen team ID");
    // Verification's unknown result is distinct from a lost operation response.
    fixture.control.verification = "UNKNOWN";
    await focusCheck(test, await startVerification(test, createdMailbox()));
    await expect(button("mailboxes.recheck")).toBeVisible();
    await expect(button("mailboxes.activate")).toHaveCount(0);
    await captureCoherence(test, "verification-unknown", { unknown: true });
    fixture.control.verification = "VERIFIED";
    await focusCheck(test, await startVerification(test, createdMailbox(), "mailboxes.recheck"));
    await expect(button("mailboxes.activate")).toBeEnabled();
    const signature = page.getByRole("textbox", { name: t("mailboxes.signatureHelp"), exact: true });
    const openSignature = () => page.getByRole("region", { name: t("mailboxes.signature"), exact: true }).getByRole("combobox").selectOption("2");
    await back.click(); await openSignature();
    await signature.fill("Synthetic plain team signature"); await expect(button("mailboxes.saveSignature")).toBeDisabled();
    await captureCoherence(test, "signature-unchecked", { signature: true });
    await page.getByRole("checkbox", { name: t("mailboxes.replaceFormatting"), exact: true }).check();
    await captureCoherence(test, "signature-replacement", { signature: true });
    fixture.control.loseCommit = "MAILBOX_SIGNATURE_SAVE";
    await button("mailboxes.saveSignature").click(); await expect(button("mailboxes.check")).toBeVisible();
    await assertPrivateStorage(test, storageKey, ["kind", "operation_id", "team_id"]);
    await expect(button("mailboxes.check")).toBeEnabled();
    await reload(test, "pending"); await button("mailboxes.check").click();
    await expect(signature).toHaveValue("Synthetic plain team signature"); await expect(label("mailboxes.address")).toHaveCount(0);
    await reload(test); await openSignature(); await expect(signature).toHaveValue("Synthetic plain team signature");
    await button("mailboxes.more").click(); await mailboxButton(createdAddress).click();
    await assertMailboxTeamOptions(test);
    await expect(teamPicker).toHaveValue(selectedTeam.id);
    await label("mailboxes.name").fill("Private mailbox draft survives check outage");
    await checkDraftOutage(test, refreshRequest.mailbox, "inbox.serviceUnavailable");
    await expect(label("mailboxes.name")).toHaveValue("Private mailbox draft survives check outage");
    fixture.control.reject = "MAILBOX_SAVE";
    await button("mailboxes.saveDraft").click(); await expect(button("mailboxes.check")).toBeVisible();
    await button("mailboxes.check").click(); await expect(button("mailboxes.check")).toBeVisible();
    await button("mailboxes.cancelMissing").click(); await expect(button("mailboxes.check")).toHaveCount(0);
    await expect(label("mailboxes.name")).toHaveValue("Private mailbox draft survives check outage");
    await button("mailboxes.saveDraft").click(); await expect(page.getByRole("status").filter({ hasText: t("mailboxes.saved") })).toBeVisible();
    await expect(button("mailboxes.saveDraft")).toBeEnabled();
    await captureAndAudit(test, "paused");
    fixture.control.reauth = "MAILBOX_LIST";
    await focusCheck(test, refreshRequest.mailbox, { status: 403, code: "REAUTHENTICATION_REQUIRED" });
    await assertReauthBox(page.getByRole("link", { name: t("tenant.privacy.action.reauthenticate"), exact: true }));
    // Initial setup prevents activation even with a previously verified configuration.
    fixture.mailboxes[0].verification = "VERIFIED"; fixture.mailboxes[0].verification_version = fixture.mailboxes[0].version;
    fixture.control.setupReady = false; fixture.control.canCreate = false;
    await reload(test); await expect(button("mailboxes.create")).toBeDisabled();
    await expect(page.getByText(t("mailboxes.templateReview"), { exact: true })).toBeVisible();
    await mailboxButton("support@example.invalid").click(); await expect(page.locator('[data-test-state="passed"]')).toBeVisible(); await expect(button("mailboxes.activate")).toBeDisabled();
    await assertMailboxTeamOptions(test, { legacy: legacyMailbox });
    fixture.control.setupReady = true; fixture.control.canCreate = true; await reload(test);
    // A stale signature response after a denial cannot restore an editor or private body.
    const held = fixture.hold("MAILBOX_SIGNATURE_SHOW", input => input.team_id === "2");
    await openSignature();
    const oldRequest = await held.entered;
    fixture.control.denied = true;
    await focusCheck(test, refreshRequest.mailbox, { status: 403, code: "FORBIDDEN" });
    await expect(page.getByRole("alert")).toHaveText(t("mailboxes.failed"));
    await expect(mailboxButton("support@example.invalid")).toHaveCount(0);
    await expect(label("mailboxes.address")).toHaveCount(0);
    held.release();
    assert.equal((await oldRequest.response())?.status(), 200);
    await waitForReadCommit(page, held);
    await expect(page.getByRole("alert")).toHaveText(t("mailboxes.failed"));
    await expect(mailboxButton("support@example.invalid")).toHaveCount(0);
    await expect(label("mailboxes.address")).toHaveCount(0);
    await expect(signature).toHaveCount(0);
    await expect(page.getByText("Synthetic legacy signature", { exact: true })).toHaveCount(0);
    for (const secret of Object.values(syntheticCredentials)) assert.ok(!(await page.locator("body").innerText()).includes(secret));
    assert.ok(!(await page.locator("body").innerText()).includes("SYNTHETIC_INTERNAL_FAILURE_MUST_NOT_RENDER"));
    fixture.control.denied = false; await button("common.actions.retry").first().click(); await expect(mailboxButton("support@example.invalid")).toBeVisible();
    await expect(label("mailboxes.address")).toHaveCount(0);
    await expect(signature).toHaveCount(0);
    await assertCorruptRecovery(test, storageKey);
    results.push({ surface, locale, mode: "simulated_bridge", evidence_scope: "exploratory_ui", status: "passed", writes: fixture.writes });
  } catch (failure) { results.push({ surface, locale, mode: "simulated_bridge", evidence_scope: "exploratory_ui", status: "failed", error_class: failure.name }); throw failure; }
  await trace.closeContext(test.context);
}

async function mailboxVerificationTime() {
  const verifiedAt = "2026-11-28T23:30:00.000Z";
  const timezoneId = "America/New_York";
  const test = await setup("settings", "en", fixture => {
    Object.assign(fixture.mailboxes[0], { verification: "VERIFIED", verification_version: "1", verification_completed_at: verifiedAt });
  }, { width: 390, height: 844 }, timezoneId);
  const { page, t } = test;
  await page.getByRole("button", { name: "support@example.invalid", exact: true }).click();
  const row = page.locator("[data-test-state]");
  await expect(row).toHaveAttribute("data-test-state", "passed");
  await expect(row.getByText(t("emailSetup.passedTitle"), { exact: true })).toBeVisible();
  const localized = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: timezoneId })
    .format(new Date(verifiedAt));
  await expect(row.locator('time[datetime="' + verifiedAt + '"]')).toHaveText(localized);
  await assertMailboxTeamOptions(test, { legacy: test.fixture.mailboxes[0] });
  await trace.closeContext(test.context);
}

async function mailboxVerificationTimeArabic() {
  const verifiedAt = "2026-11-28T23:30:00.000Z";
  const timezoneId = "Asia/Riyadh";
  const test = await setup("settings", "ar", fixture => {
    Object.assign(fixture.mailboxes[0], { verification: "VERIFIED", verification_version: "1", verification_completed_at: verifiedAt });
    // A stale instant on an unverified row must stay hidden.
    Object.assign(fixture.mailboxes[1], { verification: "NOT_VERIFIED", verification_completed_at: verifiedAt });
  }, { width: 390, height: 844 }, timezoneId);
  const { page, t } = test;
  await page.getByRole("button", { name: "support@example.invalid", exact: true }).click();
  const row = page.locator("[data-test-state]");
  await expect(row).toHaveAttribute("data-test-state", "passed");
  await expect(row.getByText(t("emailSetup.passedTitle"), { exact: true })).toBeVisible();
  const localized = new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-arab", { dateStyle: "medium", timeStyle: "short", timeZone: timezoneId })
    .format(new Date(verifiedAt));
  assert.match(localized, /[٠-٩]/u);
  const time = row.locator('time[datetime="' + verifiedAt + '"]');
  await expect(time).toHaveText(localized);
  await expect(row.locator("small")).toContainText(t("mailboxes.verifiedAt"));
  const box = await readyBoundingBox(time);
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390, "verification time must fit a 390 px viewport");
  await assertMailboxTeamOptions(test, { legacy: test.fixture.mailboxes[0] });
  await page.getByRole("button", { name: t("mailboxes.title"), exact: true }).click();
  await page.getByRole("button", { name: "billing@example.invalid", exact: true }).click();
  await expect(row).toHaveAttribute("data-test-state", "notTested");
  await expect(row.locator("time")).toHaveCount(0);
  await trace.closeContext(test.context);
}

// Issue 1516: an owner's support decision names the rejected value before anything is sent.
async function supportDecisions(locale) {
  const context = await timed("context", () => trace.newContext({ viewport: { width: 1440, height: 1000 } })), page = await context.newPage();
  const t = createTranslator(getMessages(locale)), number = value => formatNumber(value, locale);
  const id = "51000000-0000-4000-8000-000000000001", decisions = [];
  let current = {
    id, operator_email: "operator@example.invalid", operator_display_name: "Synthetic operator", reason: "Synthetic support reason",
    scope: "OPERATIONAL_METADATA", requested_duration_seconds: 900, state: "PENDING", version: 1,
    requested_at: "2026-10-17T15:00:00.000Z", request_expires_at: "2026-10-18T15:00:00.000Z", access_expires_at: null, decision_reason: null,
  };
  await page.route("**/api/support-access", route => route.fulfill({ json: [current] }));
  await page.route("**/api/support-access/*/*", route => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    decisions.push([action, route.request().postDataJSON()]);
    current = { ...current, state: action === "approve" ? "APPROVED" : "REVOKED", version: current.version + 1 };
    return route.fulfill({ json: current });
  });
  await timed("navigation:load", () => page.goto(story("support", locale), { waitUntil: "load" }));
  await timed("navigation:ready", () => page.getByRole("article").waitFor());
  await expect(page.locator("main")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
  const card = page.getByRole("alertdialog"), errors = card.locator(".field-error"), fieldId = `support-request-${id}-field`;
  const press = (scope, action) => scope.getByRole("button", { name: t(`tenant.support.actions.${action}`), exact: true });
  const reject = async (action, field, text) => {
    await press(card, action).click();
    await expect(field).toBeFocused();
    await expectFieldError(locale, card, field, `${fieldId}-error`, text, `${fieldId}-error ${fieldId}-help`);
  };
  const reason = card.getByRole("textbox", { name: t("tenant.support.drawer.decisionReason"), exact: true });
  const tooShort = t("tenant.support.drawer.reasonShort", { min: number(3) });

  await press(page, "denyEllipsis").click();
  await expect(card.getByText(t("common.forms.required"), { exact: true })).toBeVisible();
  await expect(reason).toHaveAccessibleDescription(t("tenant.support.drawer.reasonBody"));
  await expect(errors).toHaveCount(0);
  await reason.fill(" ab "); await reject("deny", reason, tooShort);
  await reason.fill("one\ntwo"); await reject("deny", reason, t("tenant.support.drawer.reasonControl"));
  await press(card, "cancel").click();

  // A new decision starts without the last one's error.
  await press(page, "approveEllipsis").click();
  const minutes = card.getByRole("spinbutton", { name: t("tenant.support.drawer.grantedMinutes"), exact: true });
  await expect(minutes).toHaveValue("15"); await expect(errors).toHaveCount(0);
  for (const value of ["", "4", "16", "5.5"]) {
    await minutes.fill(value);
    await reject("approve", minutes, t("tenant.support.drawer.minutesRange", { min: number(5), max: number(15) }));
  }
  for (const [size, width, height] of [["desktop", 1440, 1000], ["mobile", 390, 844]]) {
    await page.setViewportSize({ width, height });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `support/${locale}/${size}: horizontal overflow`);
    await page.screenshot({ path: `${output}/support-${locale}-rejected-${size}.png`, fullPage: true });
    const audit = await (await axeOnReady(page, "main")).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    assert.deepEqual(audit.violations.map(item => item.id), [], `support/${locale}/${size}: accessibility findings`);
  }
  await minutes.fill("5"); await expect(errors).toHaveCount(0);
  await expect(minutes).toHaveAccessibleDescription(t("tenant.support.drawer.approveBody"));
  assert.deepEqual(decisions, [], "a rejected decision sends nothing");
  await press(card, "approve").click();

  await press(page, "revokeEllipsis").click();
  // The card keeps what was typed before Cancel, so start from an empty reason.
  await reason.fill(""); await reject("revoke", reason, tooShort);
  await reason.fill(" abc "); await press(card, "revoke").click();
  await expect(card).toHaveCount(0);
  assert.deepEqual(decisions, [["approve", { expectedVersion: 1, durationSeconds: 300 }], ["revoke", { expectedVersion: 2, reason: "abc" }]]);
  await trace.closeContext(context);
}

try {
  await timed(`journey:${phase}:${locale}`, () => journey(locale));
  console.log(`Synthetic administration ${phase} (${locale}) passed.`);
} catch (error) {
  await trace.retainFailure();
  throw error;
} finally {
  console.log(`Synthetic administration phase timings (ms): ${JSON.stringify(Object.fromEntries(Object.entries(timings).map(([phase, { count, ms }]) => [phase, { count, ms: Math.round(ms) }])))}`);
  await writeFile(
    `${output}/synthetic-ui-results.json`,
    JSON.stringify(
      {
        mode: "simulated_bridge",
        evidence_scope: "exploratory_ui",
        cases: results,
      },
      null,
      2,
    ),
  );
  await browser.close();
}
