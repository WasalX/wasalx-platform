import { axeOnReady, readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { captureViewport } from "./viewport-capture";
import { englishAuthMessages } from "../../lib/i18n/messages/en/auth.ts";
import { arabicAuthMessages } from "../../lib/i18n/messages/ar/auth.ts";
import { englishInvitationMessages } from "../../lib/i18n/messages/en/invitation.ts";
import { arabicInvitationMessages } from "../../lib/i18n/messages/ar/invitation.ts";
import { englishPlatformMessages } from "../../lib/i18n/messages/en/platform.ts";
import { englishCommonMessages } from "../../lib/i18n/messages/en/common.ts";
import { arabicCommonMessages } from "../../lib/i18n/messages/ar/common.ts";
import { arabicPlatformMessages } from "../../lib/i18n/messages/ar/platform.ts";
import { journeyCapturePath } from "./journey-captures.mjs";
import { arabic, locale, openChooser } from "./public-site.fixture";

test("landing icons stay centered with touch and mouse input", async ({ browser }, testInfo) => {
  for (const hasTouch of [false, true]) {
    const context = await browser.newContext({ ...testInfo.project.use, hasTouch, reducedMotion: "no-preference" });
    const page = await context.newPage();
    try {
      await page.goto("/");
      await expect(page.locator(".marketing-motion-toggle")).toBeVisible();
      const checkIcons = async () => {
        const failures = await page.locator(".marketing-shell .marketing-icon").evaluateAll(icons => icons.flatMap(icon => {
          const bounds = icon.getBoundingClientRect();
          if (!icon.checkVisibility() || !bounds.width || !bounds.height) return [];
          const parent = icon.parentElement!;
          const box = parent.getBoundingClientRect();
          const style = getComputedStyle(parent);
          const contentCenterY = (box.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) + box.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom)) / 2;
          const name = `${parent.className} > ${icon.getAttribute("class")}`;
          const centered = parent.matches(".marketing-theme-toggle, .inbox-icon-button, .inbox-source-icon, .inbox-composer button[type=submit]") ||
            (parent.matches(".marketing-motion-toggle") && !parent.querySelector("span")!.checkVisibility());
          const errors = [];
          if (centered && (Math.abs(bounds.x + bounds.width / 2 - box.x - box.width / 2) > 1 || Math.abs(bounds.y + bounds.height / 2 - box.y - box.height / 2) > 1)) errors.push(`${name}: off center`);
          if (parent.matches("button, a.wx-button") && Math.abs(bounds.y + bounds.height / 2 - contentCenterY) > 1) errors.push(`${name}: vertically misaligned`);
          if (parent.matches("button, a, .inbox-source-icon") && (bounds.x < box.x - 1 || bounds.right > box.right + 1 || bounds.y < box.y - 1 || bounds.bottom > box.bottom + 1)) errors.push(`${name}: outside control`);
          if (centered && parent.matches("button") && matchMedia("(pointer: coarse)").matches && (box.width < 44 || box.height < 44)) errors.push(`${name}: small touch target`);
          return errors;
        }));
        expect(failures, `touch=${hasTouch}, theme=${await page.locator(".marketing-shell").getAttribute("class")}`).toEqual([]);
      };
      await checkIcons();
      await page.locator(".marketing-motion-toggle").click();
      await expect(page.locator(".marketing-motion-toggle .marketing-icon-play")).toBeVisible();
      await page.locator(".inbox-views button").first().click();
      for (const theme of ["light", "dark"]) {
        if (theme === "dark") await page.locator(".marketing-theme-toggle").click();
        await checkIcons();
        await page.locator("#demo-reply").fill("1234567890");
        await checkIcons();
        await page.locator("#demo-reply").fill("");
        await page.locator(".inbox-request-reply").first().click();
        await expect(page.locator(".inbox-icon-button")).toBeVisible();
        await checkIcons();
        await page.locator(".inbox-icon-button").click();
        await page.locator(".inbox-views button").last().click();
        await openChooser(page);
        for (const tool of ["filter", "group", "sort"]) {
          await page.locator(`[data-panel="${tool}"]`).click();
          if (tool === "filter") await page.locator('[name="demo-status-filter"]').selectOption("open");
          await checkIcons();
          if (tool === "filter") await page.locator('[name="demo-status-filter"]').selectOption("");
        }
        await page.locator(".inbox-views button").first().click();
      }
      await page.locator(".marketing-motion-toggle").click();
      await expect(page.locator(".marketing-icon-pause")).toBeVisible();
      await checkIcons();
    } finally {
      await context.close();
    }
  }
});

test("landing theme is accessible, remembered and rendered before hydration", async ({ page }, testInfo) => {
  await page.goto("/");
  const shell = page.locator(".marketing-shell");
  await expect(shell).toHaveClass(/theme-light/u);
  await testInfo.attach(`public-site-${locale}-${testInfo.project.name}-light`, {
    body: await captureViewport(page, page.locator("#marketing-title"), [], { animations: "disabled" }), contentType: "image/png",
  });
  await page.getByRole("button", { name: arabic ? "التبديل إلى المظهر الداكن" : "Switch to dark theme" }).click();
  await expect(shell).toHaveClass(/theme-dark/u);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe("dark");
  expect(await page.evaluate(() => localStorage.getItem("wasalx.theme"))).toBe("dark");
  await testInfo.attach(`public-site-${locale}-${testInfo.project.name}-dark`, {
    body: await captureViewport(page, page.locator("#marketing-title"), [], { animations: "disabled" }), contentType: "image/png",
  });
  await page.locator("#demo-reply").fill(arabic ? "رسالة تجريبية" : "Example message");
  await page.locator(".inbox-composer button[type=submit]").click();
  expect((await (await axeOnReady(page)).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations).toEqual([]);
  await page.reload();
  await expect(shell).toHaveClass(/theme-dark/u);
  const html = await (await page.request.get("/")).text();
  expect(html).toContain('class="marketing-shell theme-dark"');
  expect(html).toMatch(/<meta name="color-scheme" content="dark"/u);
  await page.getByRole("button", { name: arabic ? "English" : "العربية", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", arabic ? "en" : "ar");
  await expect(shell).toHaveClass(/theme-dark/u);
  await page.getByRole("button", { name: arabic ? "Switch to light theme" : "التبديل إلى المظهر الفاتح" }).click();
  await expect(shell).toHaveClass(/theme-light/u);
  await page.reload();
  await expect(shell).toHaveClass(/theme-light/u);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe("light");
});

test(
  "tablet keeps the landing theme through invitation fallback navigation",
  { tag: ["@tablet", "@tablet-only"] },
  async ({ page }) => {
    const copy = arabic ? arabicInvitationMessages : englishInvitationMessages;
    await page.goto("/");
    const shell = page.locator(".marketing-shell");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      arabic ? "rtl" : "ltr",
    );
    await expect(shell).toHaveClass(/theme-light/u);
    await page
      .getByRole("button", {
        name: arabic ? "التبديل إلى المظهر الداكن" : "Switch to dark theme",
        exact: true,
      })
      .click();
    await expect(shell).toHaveClass(/theme-dark/u);
    expect(
      await page.evaluate(() => localStorage.getItem("wasalx.theme")),
    ).toBe("dark");
    await page.reload();
    await expect(shell).toHaveClass(/theme-dark/u);
    const landing = await page.request.get("/");
    expect(landing.ok()).toBeTruthy();
    expect(await landing.text()).toContain(
      'class="marketing-shell theme-dark"',
    );

    const result = await page.goto("/invitations/result?state=constructor");
    expect(result?.status()).toBe(200);
    const main = page.getByRole("main");
    await expect(
      main.getByRole("heading", {
        name: copy["invitation.result.failed.title"],
        exact: true,
      }),
    ).toBeVisible();
    const fallback = main.getByRole("link", {
      name: copy["invitation.result.failed.action"],
      exact: true,
    });
    await expect(fallback).toHaveAttribute("href", "/");
    await fallback.click();
    await expect(page).toHaveURL("/");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(shell).toHaveClass(/theme-dark/u);

    await test.step("tablet invitation and auth-error pages stay bounded and accessible", async () => {
      const invitationCopy = arabic
        ? arabicInvitationMessages
        : englishInvitationMessages;
      const authCopy = arabic ? arabicAuthMessages : englishAuthMessages;
      const expectedDir = arabic ? "rtl" : "ltr";
      const resultCases: ReadonlyArray<
        readonly [string, keyof typeof englishInvitationMessages, string]
      > = [
        [
          "expired_or_used",
          "invitation.result.expired.title",
          "/auth/login?return_to=/app",
        ],
        ["identity_mismatch", "invitation.result.mismatch.title", "/"],
        ["identity_unverified", "invitation.result.unverified.title", "/"],
        [
          "membership_conflict",
          "invitation.result.conflict.title",
          "/auth/login?return_to=/app",
        ],
        ["authentication_failed", "invitation.result.failed.title", "/"],
        ["constructor", "invitation.result.failed.title", "/"],
        ["__proto__", "invitation.result.failed.title", "/"],
      ];

      for (const [state, titleKey, href] of resultCases) {
        const response = await page.goto(`/invitations/result?state=${state}`);
        expect(response?.status()).toBe(200);
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator("html")).toHaveAttribute("dir", expectedDir);
        await expect(page.locator("main h1")).toHaveText(
          invitationCopy[titleKey],
        );
        await expect(page.locator("main .wx-button")).toHaveAttribute(
          "href",
          href,
        );
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(820);
        if (state === "expired_or_used") {
          expect(
            (
              await (await axeOnReady(page))
                .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
                .analyze()
            ).violations,
          ).toEqual([]);
        }
      }

      await page.goto("/invitations/accept#token=invalid");
      await expect(page).toHaveURL(/\/invitations\/accept$/u);
      await expect(page.locator("html")).toHaveAttribute("dir", expectedDir);
      await expect(page.locator("main h1")).toHaveText(
        invitationCopy["invitation.accept.invalid"],
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(820);
      expect(
        (
          await (await axeOnReady(page))
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze()
        ).violations,
      ).toEqual([]);

      await page.route("**/api/invitations/accept/start", (route) =>
        route.fulfill({ status: 503, json: {} }),
      );
      await page.goto(`/invitations/accept#token=${"a".repeat(43)}`);
      await expect(page.locator("html")).toHaveAttribute("dir", expectedDir);
      await expect(page.locator("main h1")).toHaveText(
        invitationCopy["invitation.accept.unavailable"],
      );
      await expect(
        page.getByRole("main").getByRole("button", {
          name: invitationCopy["invitation.accept.retry"],
          exact: true,
        }),
      ).toBeEnabled();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(820);
      expect(
        (
          await (await axeOnReady(page))
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze()
        ).violations,
      ).toEqual([]);

      await page.goto("/auth/error?reason=expired");
      await expect(page.locator("html")).toHaveAttribute("dir", expectedDir);
      await expect(page.locator("main h1")).toHaveText(
        authCopy["auth.error.expiredTitle"],
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(820);
      expect(
        (
          await (await axeOnReady(page))
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze()
        ).violations,
      ).toEqual([]);
    });
  },
);

test("public shared inbox explains channels, ownership and pricing in both languages", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute("dir", arabic ? "rtl" : "ltr");
  await expect(page.locator("h1")).toContainText(arabic ? "كل محادثاتك" : "All your conversations.");
  await expect(page.getByRole("heading", { name: arabic ? "قروبات عملائك. وكل طلب له متابعة." : "Customer groups. Every request tracked." })).toBeVisible();
  await expect(page.locator(".marketing-channels")).toContainText(arabic ? "قريبًا" : "Coming soon");
  await expect(page.getByRole("group", { name: arabic ? "قريبًا" : "Coming soon", exact: true })).toContainText(arabic ? "إنستقرام" : "Instagram");
  await page.locator('.inbox-views button').nth(1).click();
  await openChooser(page);
  for (const scope of [".marketing-channels", ".inbox-sidebar"]) {
    await expect(page.locator(scope)).toContainText(scope === ".marketing-channels" ? (arabic ? "واتساب · بوتات وقروبات" : "WhatsApp Bots & Groups") : (arabic ? "بوت واتساب" : "WhatsApp bot"));
    for (const channel of arabic ? ["إنستقرام", "إكس", "تيك توك", "سلاك"] : ["Instagram", "X", "TikTok", "Slack"]) await expect(page.locator(scope)).toContainText(channel);
    for (const channel of ["whatsapp", "instagram", "x", "tiktok", "slack"]) await expect(page.locator(scope + " .marketing-icon-" + channel).first()).toBeVisible();
  }
  const heroChannels = page.locator(".marketing-channels > ul > li");
  await expect(heroChannels).toHaveText(arabic ? ["واتساب · بوتات وقروبات", "الإيميل"] : ["WhatsApp Bots & Groups", "Email"]);
  expect(await heroChannels.evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor))).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
  await expect(page.locator(".inbox-team-heading")).toHaveText(arabic ? ["العمليات", "المبيعات", "خدمة العملاء", "الدعم الفني"] : ["Operations", "Sales", "Customer support", "Technical support"]);
  await expect(page.locator("#product .inbox-conversation-header")).toContainText("#1042");
  await expect(page.locator(".marketing-bot-channels")).toContainText(arabic ? "بوتات أكثر · قريبًا" : "More bots · Coming soon");
  const groupExample = page.locator(".marketing-group-example");
  await expect(groupExample.locator(".marketing-group-ticket")).toContainText("#1042");
  await expect(groupExample.locator(".marketing-group-rule")).toContainText(arabic ? "رقم مرجعي · 10 خانات" : "Reference number · 10 digits");
  await expect(groupExample.locator("mark")).toHaveText("1234567890");
  await expect(groupExample.locator(".inbox-trigger-label")).toHaveText(arabic ? "رسالة تفتح حالة" : "Trigger message");
  await expect(page.locator('#product [data-origin="0"] .inbox-trigger-label')).toHaveText(arabic ? "رسالة تفتح حالة" : "Trigger message");
  await expect(page.locator('#product [data-origin="0"] mark')).toHaveText("1234567890");
  await expect(page.locator('#product .inbox-message-followup .inbox-trigger-label')).toHaveCount(0);
  await expect(page.locator('#product blockquote mark, #product .inbox-message-outbound mark')).toHaveCount(0);
  await expect(groupExample.locator(".inbox-ticket-state")).toHaveText(arabic ? "مفتوحة" : "Open");
  await expect(groupExample.locator(".inbox-message-outbound blockquote")).toContainText(arabic ? "منى" : "Mona");
  await expect(groupExample.locator(".inbox-message-outbound blockquote")).toContainText(arabic ? "فيه أي تحديث؟" : "Any update on this?");
  expect(await page.locator(".marketing-bot-channels ul").evaluate(el => getComputedStyle(el).justifyContent)).toBe("center");
  await expect(page.locator("#product .inbox-message-followup blockquote")).toContainText("1234567890");
  await expect(page.locator(".inbox-upcoming")).toContainText(arabic ? "قريبًا" : "Coming soon");
  await expect(page.locator("#contact a").first()).toHaveAttribute("href", arabic ? "mailto:contact@example.invalid" : "mailto:contact@example.invalid");
  const contact = await page.locator(".marketing-contact-actions").evaluate(element => {
    const [button, address] = [...element.children].map(child => child.getBoundingClientRect());
    return { gap: address.top - button.bottom, offset: Math.abs(address.left + address.width / 2 - button.left - button.width / 2) };
  });
  expect(contact.gap).toBeGreaterThanOrEqual(12);
  expect(contact.offset).toBeLessThan(1);
  const workflow = page.getByRole("figure", { name: arabic ? "أمثلة على الأتمتة" : "Automation examples" });
  await expect(workflow.getByRole("region", { name: arabic ? "استعلم عن طلب" : "Check a request", exact: true })).toBeVisible();
  await expect(workflow.getByRole("region", { name: arabic ? "حوّل المحادثة للفريق المناسب" : "Route a conversation", exact: true })).toContainText(arabic ? "مبيعات أو دعم" : "Sales or support");
  await expect(workflow.getByRole("region", { name: arabic ? "خلّ القروب على اطلاع" : "Keep the group updated", exact: true })).toContainText(arabic ? "باقتباس آخر رسالة بالحالة" : "Quote the latest case message");
  await expect(workflow).toContainText(arabic ? "قروب واتساب" : "WhatsApp group");
  await expect(workflow).toContainText("/status ORD-42");
  await expect(workflow).toContainText(arabic ? "محادثة البوت" : "Bot conversation");
  await expect(workflow.locator(".marketing-flow-action")).toContainText(arabic ? "استعلم عن وضع الطلب" : "Check request status");
  await expect(workflow).toContainText(arabic ? "طلبك جاهز." : "Your request is ready.");
  await expect(workflow).toContainText(arabic ? "انغلقت الحالة" : "Case closed");
  await expect(workflow.locator("button, input, select, a")).toHaveCount(0);
  await expect(page.getByRole("link", { name: arabic ? "تسجيل الدخول" : "Sign in", exact: true })).toHaveAttribute("href", "/auth/login?return_to=/app");
  const names = arabic ? ["فهد", "سارة", "نورة", "خالد"] : ["Fahad", "Sara", "Noura", "Khalid"];
  for (const index of [1, 2, 3, 0]) {
    await openChooser(page);
    await page.locator(`.inbox-row[value="${index}"]`).click();
    await expect(page.locator(`.inbox-row[value="${index}"]`)).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#inbox-conversation .inbox-assignment")).toContainText(names[index]);
    await page.locator('#demo-reply').fill('Reply ' + names[index]);
    await page.locator('.inbox-composer button[type=submit]').click();
    await expect(page.locator('#inbox-conversation .inbox-message-outbound').filter({hasText:'Reply ' + names[index]})).toHaveCount(1);
  }
  expect(await page.locator(".inbox-window").evaluate(el => getComputedStyle(el).animationName)).toBe("none");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  expect((await (await axeOnReady(page)).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations).toEqual([]);

  await page.getByRole("button", { name: arabic ? "English" : "العربية", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", arabic ? "en" : "ar");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("dir", arabic ? "ltr" : "rtl");
  await expect(page.locator("#contact a").first()).toHaveAttribute("href", arabic ? "mailto:contact@example.invalid" : "mailto:contact@example.invalid");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

test("landing uses bundled language fonts and centers its Riyadh footer", async ({ page }) => {
  const fontRequests: string[] = [];
  page.on("request", request => { if (request.url().includes("NotoSansArabic-Variable.woff2")) fontRequests.push(request.url()); });
  await page.goto("/");
  await page.evaluate(() => document.fonts.ready);
  await page.locator(".inbox-views button").nth(1).click();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable"); await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  for (const selector of ["#contact-title", ".marketing-close p", ".inbox-bubble p", ".inbox-bubble blockquote span", ".inbox-views button", ".inbox-composer textarea", ".inbox-status-control select", ".marketing-flow-action strong", ".inbox-author-role", ".inbox-trigger-label", ".inbox-reply-context strong", ".inbox-composer-context blockquote span", ".inbox-bubble mark", ".inbox-sender-switch button", ".inbox-sender-name"]) {
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    expect(fonts.length, selector).toBeGreaterThan(0);
    expect(fonts.every(font => font.isCustomFont && font.familyName === (arabic ? "Noto Sans Arabic" : "Geist")), JSON.stringify({ selector, fonts })).toBe(true);
  }
  const ticketStatus = page.getByRole("combobox", { name: arabic ? "وضع الحالة" : "Case status", exact: true });
  await ticketStatus.click();
  expect(await ticketStatus.locator("option").evaluateAll(options => options.every(option => getComputedStyle(option).fontFamily === getComputedStyle(option.parentElement!).fontFamily))).toBe(true);
  await page.keyboard.press("Escape");
  const { nodeId: brand } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".marketing-brand" });
  expect((await cdp.send("CSS.getPlatformFontsForNode", { nodeId: brand })).fonts.every(font => font.familyName === "Geist")).toBe(true);
  await cdp.detach();
  expect(fontRequests.length).toBe(arabic ? 1 : 0);
  const footer = page.locator(".marketing-footer");
  await expect(footer).toContainText(arabic ? "صُنع بـ ❤️ في الرياض" : "Built with ❤️ in Riyadh");
  expect(await footer.evaluate(element => {
    const footerBox = element.getBoundingClientRect(), copyBox = element.querySelector(".marketing-footer-copy")!.getBoundingClientRect();
    return Math.abs(copyBox.left + copyBox.width / 2 - footerBox.left - footerBox.width / 2);
  })).toBeLessThan(1);
  if ((await page.viewportSize())!.width < 681) {
    await expect(footer).toHaveCSS("flex-direction", "column");
    await expect(footer).toHaveCSS("text-align", "center");
    const offsets = await footer.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return [...element.children].map(child => { const box = child.getBoundingClientRect(); return Math.abs(box.left + box.width / 2 - bounds.left - bounds.width / 2); });
    });
    expect(Math.max(...offsets)).toBeLessThan(1);
  }
});

test("landing motion can pause, respects reduced motion and yields to inbox interaction", async ({ page }, testInfo) => {
  const start = new Date("2026-01-01T00:00:00Z");
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  await page.goto("/");
  await page.locator("#product").scrollIntoViewIfNeeded();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(page.locator("#product")).toHaveAttribute("data-running", "true");
  await expect(page.locator(".marketing-shell")).toHaveAttribute("data-motion", "on");
  await expect(page.locator('#product')).toHaveAttribute('data-view','groups');
  await expect(page.locator('#product .inbox-original .inbox-trigger')).toHaveAttribute('data-created','false');
  expect(await page.locator('#product .inbox-message-followup').evaluate(element => element.getBoundingClientRect().height)).toBe(0);
  // Step through the inbox's 2.6-second phases before checking the next scene.
  await page.clock.runFor(2600);
  await expect(page.locator('#product .inbox-original .inbox-trigger')).toHaveAttribute('data-created','true');
  await page.clock.runFor(2600);
  await expect(page.locator('#product')).toHaveAttribute('data-view','tickets');
  await expect(page.locator('#product .inbox-message-followup')).toBeVisible();
  await page.clock.runFor(2600);
  await expect(page.locator('#product .inbox-message-outbound blockquote').last()).toContainText(arabic ? 'فيه أي تحديث؟' : 'Any update on this?');
  await page.clock.runFor(2600);
  await expect(page.locator('#product')).toHaveAttribute('data-view','groups');
  await expect(page.locator('#product .inbox-message-outbound blockquote').last()).toContainText(arabic ? 'فيه أي تحديث؟' : 'Any update on this?');
  await page.locator("h1").scrollIntoViewIfNeeded();
  await expect(page.locator(".marketing-caret")).toHaveAttribute("data-running", "true");
  const title = page.locator(".marketing-type-text");
  const advanceHeadline = async (matches: (value: string | null) => boolean) => {
    // Advance the word hold, then step below the 35 ms delete delay as React commits each character.
    for (let elapsed = 0; elapsed < 5000 && !matches(await title.textContent());) {
      const step = elapsed === 0 ? 2200 : 25;
      await page.clock.runFor(step);
      elapsed += step;
    }
  };
  const initial = await title.textContent();
  await advanceHeadline(value => value !== initial);
  await expect(title).not.toHaveText(initial ?? "");
  await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName(arabic ? "كل محادثاتك، في مكان واحد." : "All your conversations. One shared inbox.");
  await page.locator("#product").scrollIntoViewIfNeeded();
  await expect(page.locator("#product")).toHaveAttribute("data-running", "true");
  const toggle = page.getByRole("button", { name: arabic ? "إيقاف الحركة" : "Pause animation", exact: true });
  await toggle.click();
  await expect(page.locator(".marketing-shell")).toHaveAttribute("data-motion", "off");
  const frozen = await page.locator("#inbox-conversation").textContent();
  const frozenTitle = await title.textContent();
  await page.clock.runFor(3000);
  expect(await page.locator("#inbox-conversation").textContent()).toBe(frozen);
  expect(await title.textContent()).toBe(frozenTitle);
  await page.getByRole("button", { name: arabic ? "تشغيل الحركة" : "Play animation", exact: true }).click();
  await page.locator(".inbox-views button").nth(1).click();
  await expect(page.locator("#product")).toHaveAttribute("data-view", "tickets");
  await openChooser(page);
  await page.locator('.inbox-row[value="2"]').click();
  await page.clock.runFor(16);
  await page.locator("#demo-reply").fill("Draft stays while animation stops");
  await page.clock.runFor(6000);
  await expect(page.locator("#demo-reply")).toHaveValue("Draft stays while animation stops");
  await expect(page.locator('.inbox-row[value="2"]')).toHaveAttribute("aria-pressed", "true");
  await page.locator(".inbox-composer button[type=submit]").click();
  await expect(page.getByRole("status")).toHaveText(arabic ? "تم إرسال الرد في المثال" : "Example reply sent");
  await page.locator("#contact").scrollIntoViewIfNeeded();
  await expect(page.locator("#product")).toHaveAttribute("data-running", "false");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".marketing-shell")).toHaveAttribute("data-motion", "off");
  await expect(title).toHaveText(arabic ? "كل محادثاتك،" : "All your conversations.");
  await expect(page.locator(".marketing-motion-toggle")).toBeHidden();
  if (testInfo.project.name === "desktop") {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await page.evaluate(() => window.scrollTo(0, 0));
    const labels = arabic ? ["قروبات واتساب", "بوت واتساب", "الإيميل", "إنستقرام", "إكس", "تيك توك", "سلاك"] : ["WhatsApp groups", "WhatsApp bot", "Email", "Instagram", "X", "TikTok", "Slack"];
    await expect(page.locator(".marketing-caret")).toHaveAttribute("data-running", "true");
    for (const [index, label] of labels.entries()) {
      await advanceHeadline(value => value === label);
      await expect(title).toHaveText(label);
      await expect(title).toHaveAttribute("data-whatsapp", String(index < 2));
      await expect(page.locator(".marketing-type-soon")).toHaveAttribute("data-shown", String(index >= 3));
    }
  }
});

test("public access pages keep safe invitation fallbacks and keyboard navigation", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(page.locator(".marketing-skip")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main")).toBeFocused();
  for (const target of ["main", "product", "workflows-title", "contact"]) {
    await page.goto(`/#${target}`);
    const positions = await page.locator(`#${target}`).evaluate(element => {
      const header = document.querySelector(".marketing-header")!.getBoundingClientRect();
      return { headerTop: header.top, headerBottom: header.bottom, targetTop: element.getBoundingClientRect().top };
    });
    expect(positions.headerTop).toBe(0);
    expect(positions.targetTop).toBeGreaterThanOrEqual(positions.headerBottom);
  }
  if (testInfo.project.name === "desktop") {
    await page.locator("html").evaluate(el => { el.style.fontSize = "200%"; });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await page.getByRole("link", { name: arabic ? "كيف يشتغل" : "How it works", exact: true }).click();
    expect(await page.locator("#product").evaluate(element => element.getBoundingClientRect().top - document.querySelector(".marketing-header")!.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(0);
  }
  const invitationCopy = arabic ? arabicInvitationMessages : englishInvitationMessages;
  const capturedOutcomes = new Map<string, {
    capture: "invitation-result-expired-or-used" | "invitation-result-identity-mismatch";
    title: keyof typeof englishInvitationMessages;
    detail: keyof typeof englishInvitationMessages;
    action: keyof typeof englishInvitationMessages;
  }>([
    ["expired_or_used", {
      capture: "invitation-result-expired-or-used",
      title: "invitation.result.expired.title",
      detail: "invitation.result.expired.detail",
      action: "invitation.result.expired.action",
    }],
    ["identity_mismatch", {
      capture: "invitation-result-identity-mismatch",
      title: "invitation.result.mismatch.title",
      detail: "invitation.result.mismatch.detail",
      action: "invitation.result.mismatch.action",
    }],
  ]);
  for (const state of ["expired_or_used", "identity_mismatch", "identity_unverified", "membership_conflict", "authentication_failed", "constructor", "__proto__"]) {
    const response = await page.goto(`/invitations/result?state=${state}`);
    expect(response?.status()).toBe(200);
    await expect(page.locator("main h1")).toBeVisible();
    const href = state === "expired_or_used" || state === "membership_conflict" ? "/auth/login?return_to=/app" : "/";
    await expect(page.locator("main .wx-button")).toHaveAttribute("href", href);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    const outcome = capturedOutcomes.get(state);
    if (outcome) {
      const shell = page.locator(".public-access-shell");
      const panel = page.locator("main section");
      const heading = panel.getByRole("heading", { level: 1, name: invitationCopy[outcome.title], exact: true });
      const detail = panel.getByText(invitationCopy[outcome.detail], { exact: true });
      const action = panel.getByRole("link", { name: invitationCopy[outcome.action], exact: true });
      await expect(heading).toBeVisible();
      await expect(detail).toBeVisible();
      await expect(action).toHaveAttribute("href", href);
      await expect(shell).toHaveCSS("color-scheme", "light");
      const captureOutcome = (theme: "light" | "dark-preview") => captureViewport(
        page,
        panel,
        [heading, detail],
        {
          fullyVisible: [action],
          path: journeyCapturePath(outcome.capture, testInfo.project.name, theme, locale),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        },
      );
      await captureOutcome("light");
      // The public route ships in light mode. Preview its existing dark tokens in this test only.
      await shell.evaluate(element => element.classList.replace("theme-light", "theme-dark"));
      await expect(shell).toHaveCSS("color-scheme", "dark");
      await captureOutcome("dark-preview");
      await shell.evaluate(element => element.classList.replace("theme-dark", "theme-light"));
    }
  }
  await page.goto("/invitations/accept#token=invalid");
  await expect(page).toHaveURL(/\/invitations\/accept$/u);
  await expect(page.locator("main h1")).toHaveText(arabic ? "رابط الدعوة غير مكتمل" : "This invitation link is incomplete");
  const invitation = page.locator(".public-access-shell");
  const capture = (theme: "light" | "dark-preview") => page.screenshot({
    path: journeyCapturePath("invitation-incomplete", testInfo.project.name, theme, locale),
    fullPage: true,
    animations: "disabled",
    caret: "hide",
    scale: "css",
  });
  await expect(invitation).toHaveCSS("color-scheme", "light");
  await capture("light");
  // The public route ships in light mode. Preview its existing dark tokens in this test only.
  await invitation.evaluate(shell => shell.classList.replace("theme-light", "theme-dark"));
  await expect(invitation).toHaveCSS("color-scheme", "dark");
  await capture("dark-preview");
  await invitation.evaluate(shell => shell.classList.replace("theme-dark", "theme-light"));
  await page.route("**/api/invitations/accept/start", route => route.fulfill({ status: 503, json: {} }));
  await page.goto(`/invitations/accept#token=${"a".repeat(43)}`);
  await expect(page.locator("main h1")).toHaveText(arabic ? "تعذّر فتح الدعوة الآن" : "We can’t open the invitation right now");
  await expect(page.locator("main button")).toBeEnabled();
  expect((await (await axeOnReady(page)).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations).toEqual([]);
  await page.goto("/auth/error?reason=expired");
  await expect(page.locator("main h1")).toHaveText(arabic ? "انتهت صلاحية تسجيل دخولك" : "Your sign-in expired");
  expect((await (await axeOnReady(page)).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations).toEqual([]);
  await assertAuthErrorThemeAndTouch(page, testInfo);
  await assertBoundaryFirstPaint(page, testInfo);
});

// #1497: both authentication error pages and the not-found page follow the stored or system theme, and their action is a
// 44 px target on touch screens. The not-found page takes the theme of the surface its path belongs to; a public path stays
// light, like the public site, whatever is stored or preferred.
async function assertAuthErrorThemeAndTouch(page: Page, testInfo: TestInfo) {
  const authCopy = arabic ? arabicAuthMessages : englishAuthMessages;
  const platformCopy = arabic ? arabicPlatformMessages : englishPlatformMessages;
  const commonCopy = arabic ? arabicCommonMessages : englishCommonMessages;
  const touch = testInfo.project.name === "mobile-390";
  const notFound = { capture: null, themed: page.getByRole("main"), heading: commonCopy["common.notFound.title"], action: commonCopy["common.actions.goHome"] };
  const errorPages = [
    { capture: "auth-error", path: "/auth/error?reason=expired", themed: page.locator(".public-access-shell"), storageKey: "wasalx.theme", heading: authCopy["auth.error.expiredTitle"], action: authCopy["auth.error.action"] },
    { capture: "platform-auth-error", path: "/platform/auth/error?reason=invalid_state", themed: page.getByRole("main"), storageKey: "wasalx-platform-theme", heading: platformCopy["platform.auth.failed"], action: platformCopy["platform.auth.authenticateAgain"] },
    { ...notFound, path: "/app/no-such-page", storageKey: "wasalx.theme" },
    { ...notFound, path: "/platform/no-such-page", storageKey: "wasalx-platform-theme" },
    { ...notFound, path: "/no-such-page", storageKey: null },
  ] as const;
  const themeClass = (theme: string) => new RegExp(`(?:^|\\s)theme-${theme}(?:\\s|$)`, "u");
  for (const { capture, path, themed, storageKey, heading, action } of errorPages) {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(path);
      const main = page.getByRole("main");
      await expect(main.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("dir", arabic ? "rtl" : "ltr");
      // A page on the public surface stays light, like the public site, whatever the system prefers.
      const expected = storageKey ? theme : "light";
      await expect(themed).toHaveClass(themeClass(expected));
      await expect(page.locator("html")).toHaveCSS("color-scheme", expected);
      expect(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)).toBe(touch);
      const box = await readyBoundingBox(main.getByRole("link", { name: action, exact: true }));
      expect(box?.height ?? 0, `${path} action height`).toBeGreaterThanOrEqual(touch ? 44 : 24);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      expect((await (await axeOnReady(page)).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze()).violations).toEqual([]);
      if (capture) await page.screenshot({
        path: journeyCapturePath(capture, testInfo.project.name, theme, locale),
        fullPage: true,
        animations: "disabled",
        caret: "hide",
        scale: "css",
      });
    }
    if (!storageKey) continue;
    // A stored choice outranks the system preference, which is still dark here.
    await page.evaluate((key) => localStorage.setItem(key, "light"), storageKey);
    await page.reload();
    await expect(themed).toHaveClass(themeClass("light"));
    await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
    await page.evaluate((key) => localStorage.removeItem(key), storageKey);
  }
}

// #1497: the not-found page paints its surface's theme from the server HTML, before any script runs, so hydration
// never switches it: the stored tenant theme under /app, the stored platform theme under /platform, and light on a
// public path (an invitation path or a look-alike such as /apps included) whatever is stored or preferred. Each run stores tenant and platform
// themes that differ, under both system preferences.
async function assertBoundaryFirstPaint(page: Page, testInfo: TestInfo) {
  const commonCopy = arabic ? arabicCommonMessages : englishCommonMessages;
  const authCopy = arabic ? arabicAuthMessages : englishAuthMessages;
  const platformCopy = arabic ? arabicPlatformMessages : englishPlatformMessages;
  const origin = new URL(testInfo.project.use.baseURL!).origin;
  const opposite = { light: "dark", dark: "light" } as const;
  let blockedScripts = 0;
  await page.route("**/*.js", (route) => {
    blockedScripts += 1;
    return route.abort();
  });
  try {
    for (const system of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: system });
      // #1518: inspect the server paint before hydration can correct a guessed theme.
      await page.context().clearCookies({ name: /^(?:__Host-)?wasalx_(?:platform_)?theme$/u });
      for (const [path, heading] of [
        ["/auth/error?reason=expired", authCopy["auth.error.expiredTitle"]],
        ["/platform/auth/error?reason=invalid_state", platformCopy["platform.auth.failed"]],
        ["/app/no-such-page", commonCopy["common.notFound.title"]],
        ["/platform/no-such-page", commonCopy["common.notFound.title"]],
        ["/no-such-page", commonCopy["common.notFound.title"]],
      ] as const) {
        await page.goto(path);
        await expect(page.getByRole("main").getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
        const expected = path === "/no-such-page" ? "light" : system;
        await expect(page.locator("html")).toHaveAttribute("dir", arabic ? "rtl" : "ltr");
        await expect(page.locator("[data-boundary-recovery]:visible"), path).toHaveCSS("color-scheme", expected);
        await expect(page.locator("html"), path).toHaveCSS("color-scheme", expected);
        await expect(page.locator("html"), path).toHaveCSS("background-color", expected === "light" ? "rgb(244, 244, 246)" : "rgb(9, 9, 11)");
      }
      for (const tenant of ["light", "dark"] as const) {
        const platform = opposite[tenant];
        await page.context().addCookies([
          { name: "wasalx_theme", value: tenant, url: origin },
          { name: "wasalx_platform_theme", value: platform, url: origin },
        ]);
        for (const [path, expected] of [["/app/no-such-page", tenant], ["/platform/no-such-page", platform], ["/no-such-page", "light"], ["/apps", "light"], ["/invitations", "light"], ["/invitations/nope", "light"]] as const) {
          await page.goto(path);
          await expect(page.getByRole("main").getByRole("heading", { level: 1, name: commonCopy["common.notFound.title"], exact: true })).toBeVisible();
          await expect(page.locator("html")).toHaveAttribute("dir", arabic ? "rtl" : "ltr");
          await expect(page.locator("html"), `${path}: system ${system}, tenant ${tenant}, platform ${platform}`).toHaveCSS("color-scheme", expected);
        }
      }
    }
    expect(blockedScripts, "the first paint is checked without any script").toBeGreaterThan(0);
  } finally {
    await page.unroute("**/*.js");
    await page.context().clearCookies({ name: /^wasalx_(?:platform_)?theme$/u });
  }
}
