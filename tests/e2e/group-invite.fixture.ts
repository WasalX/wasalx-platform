import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { localeMetadata, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { tenantWorkspace } from "./tenant-view-ready";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";

const group = { id: "grp_riyadh", name: "Riyadh · Field team" };
const otherGroup = "Jeddah · Escalations";
const invitePath = `/api/groups/${group.id}/invite-link`;
const capabilityPath = `${invitePath}/capability`;
const resetPath = `${invitePath}/reset`;
const links = ["first", "replacement"].map(
  (suffix) => `https://example.invalid/fixture/group-invite/${suffix}`,
);
const actionId = "95000000-0000-4000-8000-000000000001";

const labels = {
  en: {
    title: "Group invite",
    get: "Get invite link",
    copy: "Copy invite link",
    show: "Show link",
    reset: "Reset link",
    value: "Invite link",
    confirmation: "Replace this invite link?",
    confirmBody: "The current link will stop working.",
    keep: "Keep current link",
    replace: "Replace link",
    replaced: "New link ready. The old link no longer works.",
    copied: "Invite link copied.",
    manual: "Copy failed. You can show the link and copy it manually.",
    replacing: "Replacing the link…",
    unconfirmed: "We do not know if the link was replaced.",
    retry: "Check the last reset",
    retryConfirmation: "Check the last reset?",
    retryBody:
      "If the link was replaced, you get the new one. If not, it is replaced now.",
  },
  ar: {
    title: "دعوة إلى المجموعة",
    get: "الحصول على رابط الدعوة",
    copy: "نسخ رابط الدعوة",
    show: "إظهار الرابط",
    reset: "إعادة تعيين الرابط",
    value: "رابط الدعوة",
    confirmation: "هل تريد استبدال رابط الدعوة؟",
    confirmBody: "سيتوقف الرابط الحالي عن العمل.",
    keep: "الاحتفاظ بالرابط الحالي",
    replace: "استبدال الرابط",
    replaced: "الرابط الجديد جاهز. لم يعد الرابط السابق صالحًا.",
    copied: "تم نسخ رابط الدعوة.",
    manual: "تعذّر نسخ الرابط. يمكنك إظهاره ونسخه يدويًا.",
    replacing: "جارٍ استبدال الرابط…",
    unconfirmed: "لا نعرف إن استُبدل الرابط.",
    retry: "التحقق من آخر استبدال",
    retryConfirmation: "التحقق من آخر استبدال؟",
    retryBody:
      "إذا استُبدل الرابط فستحصل على الجديد. وإذا لم يُستبدل فسيُستبدل الآن.",
  },
};

export function registerGroupInviteJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  const label = labels[locale];
  const t = createTranslator(getMessages(locale));
  const writable = role === "tenant_admin" || role === "tenant_owner";
  const opener = (page: Page, name: string) =>
    tenantWorkspace(page).getByRole("button", {
      name: t(
        writable ? "tenant.group.configureNamed" : "tenant.group.viewNamed",
        { name },
      ),
      exact: true,
    });
  const drawer = (page: Page, name = group.name) =>
    page.getByRole("dialog", { name, exact: true });
  const section = (page: Page) =>
    drawer(page).getByRole("region", { name: label.title, exact: true });
  const openAccess = (page: Page, name = group.name) =>
    drawer(page, name)
      .getByRole("tab", { name: t("groupSetup.tab.access"), exact: true })
      .click();
  const action = (scope: Locator, name: string) =>
    scope.getByRole("button", { name, exact: true });

  // A dedicated page avoids the shared console hook echoing a leaked link.
  const inviteTest = test.extend<{ invitePage: Page }>({
    // These worker options apply only to tests registered with inviteTest.
    trace: "off",
    screenshot: "off",
    video: "off",
    invitePage: async ({ context }, runWithPage) => {
      const page = await context.newPage();
      const problems = { error: false, linkInConsole: false };
      page.on("pageerror", () => {
        problems.error = true;
      });
      page.on("console", (message) => {
        problems.linkInConsole ||= links.some((link) =>
          message.text().includes(link),
        );
      });
      try {
        await installWorkspaceReadFixture(page, role);
        await runWithPage(page);
      } finally {
        await page.close();
      }
      expect(problems).toEqual({ error: false, linkInConsole: false });
    },
  });

  inviteTest.describe("Managed groups invite links", () => {
    if (role === "tenant_owner") {
      inviteTest(
        "owner verifies invite denial, concealed obtain, manual and clipboard copy, reset reconciliation, invalidation, and session clearing",
        { tag: ["@tablet", "@tablet-only"] },
        async ({ invitePage: page, context }) => {
          expect(page.viewportSize()?.width).toBe(820);
          const requests = await observeInviteRequests(page);
          let capability: { status: number; body: object } = {
            status: 403,
            body: { supported: true, eligible: true },
          };
          let activeLink = links[0];
          const revokedLinks = new Set<string>();
          let resetRequests = 0;
          let originalKey: string | undefined;
          const resolveLinkStatus = (url: string) =>
            url === activeLink ? 200 : revokedLinks.has(url) ? 410 : 404;

          await page.route(`**${capabilityPath}`, (route) =>
            route.fulfill({ status: capability.status, json: capability.body }),
          );
          await page.route(`**${invitePath}`, (route) =>
            route.fulfill({
              json: { inviteLink: activeLink },
              headers: { "cache-control": "no-store" },
            }),
          );
          await page.route(`**${resetPath}`, async (route) => {
            const request = route.request();
            const headers = request.headers();
            expect(request.method()).toBe("POST");
            expect(headers.origin).toBe(new URL(request.url()).origin);
            expect(headers["content-type"]).toMatch(
              /^application\/json(?:;|$)/u,
            );
            expect(request.postData()).toBe("{}");
            const key = headers["idempotency-key"];
            expect(typeof key === "string" && key.trim().length > 0).toBe(true);
            resetRequests++;
            if (resetRequests === 1) {
              originalKey = key;
              revokedLinks.add(activeLink);
              activeLink = links[1];
              return route.abort("failed");
            }
            expect(resetRequests).toBe(2);
            expect(key).toBe(originalKey);
            return route.fulfill({
              json: { inviteLink: activeLink, actionId, duplicate: true },
              headers: { "cache-control": "no-store" },
            });
          });
          await page.addInitScript(
            ({ first }) => {
              const clipboard = { accepted: false, attempted: 0, matched: 0 };
              Object.assign(window, { inviteClipboardFixture: clipboard });
              Object.defineProperty(navigator.clipboard, "writeText", {
                value: async (value: string) => {
                  clipboard.attempted++;
                  if (value === first) clipboard.matched++;
                  if (!clipboard.accepted) {
                    throw new DOMException(
                      "Clipboard unavailable",
                      "NotAllowedError",
                    );
                  }
                },
              });
            },
            { first: links[0] },
          );

          // 1. Capability denial (synchronized with committed client evaluation).
          await open(page, "groups");
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            localeMetadata[locale].direction,
          );
          const deniedCapability = page.waitForResponse(
            (response) => new URL(response.url()).pathname === capabilityPath,
          );
          await opener(page, group.name).click();
          await openAccess(page);
          expect((await deniedCapability).status()).toBe(403);
          await expect(
            drawer(page).locator('[data-group-invite-state="denied"]'),
          ).toBeAttached();
          await expect(section(page)).toHaveCount(0);
          for (const name of [label.get, label.copy, label.show, label.reset]) {
            await expect(action(drawer(page), name)).toHaveCount(0);
          }
          expect(requests).toEqual([]);
          await drawer(page)
            .getByRole("button", { name: t("shell.place.channels") })
            .click();
          await expect(drawer(page)).toHaveCount(0);

          // 2. Obtain without disclosure while initial link is active (200).
          capability = {
            status: 200,
            body: { supported: true, eligible: true },
          };
          expect(
            await checkLinkStatus(context, links[0], resolveLinkStatus),
          ).toBe(200);
          await opener(page, group.name).click();
          await openAccess(page);
          const invite = section(page);
          const obtain = action(invite, label.get);
          await expect(obtain).toBeEnabled();
          expect(requests).toEqual([]);
          expect(await containsInviteInDrawer(drawer(page))).toBe(false);

          await obtain.click();
          const copy = action(invite, label.copy);
          const show = action(invite, label.show);
          const reset = action(invite, label.reset);
          await expect(copy).toBeEnabled();
          expect(requests).toEqual(["GET"]);
          expect(await containsInviteInDrawer(drawer(page))).toBe(false);

          // 3. Manual copy via real focus selection, then successful clipboard copy.
          await copy.click();
          await expect
            .poll(() => hasInviteAnnouncement(invite, label.manual))
            .toBe(true);
          expect(await hasInviteAnnouncement(invite, label.copied)).toBe(false);
          expect(await containsInviteInDrawer(drawer(page))).toBe(false);
          expect(await invite.getByRole("textbox").count()).toBe(0);
          expect(await show.getAttribute("aria-expanded")).toBe("false");
          await show.click();
          await expectManualLinkByFocus(invite, label.value, links[0]);

          await page.evaluate(() => {
            (
              window as Window & {
                inviteClipboardFixture?: { accepted: boolean };
              }
            ).inviteClipboardFixture!.accepted = true;
          });
          await copy.click();
          await expect
            .poll(() => hasInviteAnnouncement(invite, label.copied))
            .toBe(true);
          expect(
            await page.evaluate(
              () =>
                (
                  window as Window & {
                    inviteClipboardFixture?: {
                      attempted: number;
                      matched: number;
                    };
                  }
                ).inviteClipboardFixture,
            ),
          ).toMatchObject({ attempted: 2, matched: 2 });
          await expectNoInviteLeak(page);

          // 4. Reset cancel, lost-receipt reconciliation, and old-link invalidation (410).
          const confirmation = page.getByRole("alertdialog", {
            name: label.confirmation,
            exact: true,
          });
          const keep = action(confirmation, label.keep);
          const replace = action(confirmation, label.replace);
          await reset.click();
          await expect(keep).toBeFocused();
          await keep.click();
          await expect(confirmation).toHaveCount(0);
          await expect(reset).toBeFocused();
          expect(requests).toEqual(["GET"]);
          expect(
            await checkLinkStatus(context, links[0], resolveLinkStatus),
          ).toBe(200);

          await reset.click();
          await expect(keep).toBeFocused();
          await page.keyboard.press("Escape");
          await expect(confirmation).toHaveCount(0);
          await expect(reset).toBeFocused();
          expect(requests).toEqual(["GET"]);

          await reset.click();
          const failedReset = page.waitForEvent(
            "requestfailed",
            (request) => new URL(request.url()).pathname === resetPath,
          );
          await replace.click();
          await failedReset;
          await expect
            .poll(() => hasInviteAnnouncement(invite, label.unconfirmed))
            .toBe(true);
          const retry = action(invite, label.retry);
          await expect(retry).toBeEnabled();
          expect(await reset.count()).toBe(0);
          expect(await containsInviteInDrawer(drawer(page))).toBe(false);

          const retryConfirmation = page.getByRole("alertdialog", {
            name: label.retryConfirmation,
            exact: true,
          });
          await retry.click();
          await expect(
            action(retryConfirmation, t("common.actions.cancel")),
          ).toBeFocused();
          await page.keyboard.press("Escape");
          await expect(retryConfirmation).toHaveCount(0);
          await expect(retry).toBeFocused();
          expect(requests).toEqual(["GET", "RESET"]);

          await retry.click();
          await action(retryConfirmation, label.retry).click();
          await expect
            .poll(() => hasInviteAnnouncement(invite, label.replaced))
            .toBe(true);
          await expect(retryConfirmation).toHaveCount(0);
          await expect(copy).toBeFocused();
          expect(await retry.count()).toBe(0);
          expect(requests).toEqual(["GET", "RESET", "RESET"]);
          expect(resetRequests).toBe(2);
          expect(await containsInviteInDrawer(drawer(page))).toBe(false);
          await show.click();
          await expectManualLinkByFocus(invite, label.value, links[1]);
          expect(
            await checkLinkStatus(context, links[0], resolveLinkStatus),
          ).toBe(410);
          expect(
            await checkLinkStatus(context, links[1], resolveLinkStatus),
          ).toBe(200);
          await expectNoInviteLeak(page);

          // 5. Session clearing removes the drawer and leaves no invite link anywhere.
          await page.evaluate(() =>
            window.dispatchEvent(
              new CustomEvent("wasalx:session-expired", {
                detail: { returnTo: "/app?view=groups" },
              }),
            ),
          );
          await expect(
            page.getByRole("heading", {
              name: t("tenant.session.expiredTitle"),
            }),
          ).toBeVisible();
          await expect(drawer(page)).toHaveCount(0);
          expect(await containsInviteInDrawer(page.locator("body"))).toBe(
            false,
          );
          await expectNoInviteLeak(page);
        },
      );
      return;
    }
    if (!writable) {
      inviteTest(
        "read-only roles get no invite controls even if the provider is eligible",
        async ({ invitePage: page }) => {
          const requests = await observeInviteRequests(page);
          await simulateCapability(page, 200, {
            supported: true,
            eligible: true,
          });
          await open(page, "groups");
          await opener(page, group.name).click();
          await openAccess(page);
          await expect(
            drawer(page).getByText(
              t("tenant.group.configuration.readOnlyTitle"),
              { exact: true },
            ),
          ).toBeVisible();
          await expect(
            drawer(page).getByRole("button", {
              name: new RegExp(
                `^(?:${label.get}|${label.copy}|${label.show}|${label.reset})$`,
                "u",
              ),
            }),
          ).toHaveCount(0);
          expect(requests).toEqual([]);
        },
      );
      return;
    }

    for (const { state, status, body } of [
      { state: "denied", status: 403, body: { error: "Invite access denied" } },
      {
        state: "unsupported",
        status: 200,
        body: { supported: false, eligible: false },
      },
      {
        state: "ineligible",
        status: 200,
        body: { supported: true, eligible: false },
      },
      {
        state: "unknown",
        status: 503,
        body: { error: "Capability unavailable" },
      },
      { state: "missing", status: 404, body: { error: "Not found" } },
      { state: "unreadable", status: 200, body: "<!doctype html>" },
      { state: "unreachable", status: 0, body: {} },
    ]) {
      inviteTest(
        `offers no controls or writes when invite capability is ${state}`,
        async ({ invitePage: page }) => {
          const requests = await observeInviteRequests(page);
          const consoleErrors: string[] = [];
          page.on("console", (message) => {
            // The browser itself reports the failed capability load; the app must add nothing.
            if (
              message.type() === "error" &&
              !(
                message.text().startsWith("Failed to load resource:") &&
                message.location().url.endsWith(capabilityPath)
              )
            )
              consoleErrors.push(message.text());
          });
          await simulateCapability(page, status, body);
          await open(page, "groups");
          const isCapability = (request: { url(): string }) =>
            new URL(request.url()).pathname === capabilityPath;
          const capability = status
            ? page
                .waitForResponse(isCapability, { timeout: 5_000 })
                .then((response) => response.status())
            : page
                .waitForEvent("requestfailed", {
                  predicate: isCapability,
                  timeout: 5_000,
                })
                .then(() => 0);
          await opener(page, group.name).click();
          await openAccess(page);
          await expect(drawer(page)).toBeVisible();
          expect(await capability).toBe(status);
          await expect(
            drawer(page).locator('[data-group-invite-state="denied"]'),
          ).toBeAttached();
          await expect(
            drawer(page).locator("form.group-config-fields"),
          ).toBeVisible();
          for (const name of [label.get, label.copy, label.show, label.reset]) {
            await expect(action(drawer(page), name)).toHaveCount(0);
          }
          expect(requests).toEqual([]);
          expect(consoleErrors).toEqual([]);
        },
      );
    }

    inviteTest(
      "explicit obtain stays concealed, supports manual copy, and clears with group and session",
      async ({ invitePage: page }, info) => {
        const requests = await observeInviteRequests(page);
        await simulateCapability(page, 200, {
          supported: true,
          eligible: true,
        });
        await page.route(`**${invitePath}`, (route) =>
          route.fulfill({
            json: { inviteLink: links[0] },
            headers: { "cache-control": "no-store" },
          }),
        );
        await page.addInitScript(
          ({ first }) => {
            const clipboard = { accepted: false, attempted: 0, matched: 0 };
            Object.assign(window, { inviteClipboardFixture: clipboard });
            Object.defineProperty(navigator.clipboard, "writeText", {
              value: async (value: string) => {
                clipboard.attempted++;
                if (value === first) clipboard.matched++;
                if (!clipboard.accepted)
                  throw new DOMException(
                    "Clipboard unavailable",
                    "NotAllowedError",
                  );
              },
            });
          },
          { first: links[0] },
        );

        await open(page, "groups");
        await opener(page, group.name).click();
        await openAccess(page);
        const invite = section(page);
        const obtain = action(invite, label.get);
        await expect(obtain).toBeEnabled();
        expect(requests).toEqual([]);
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        if (info.project.name === "mobile-390") {
          expect(
            await obtain.evaluate((element) => {
              const { width, height } = element.getBoundingClientRect();
              return width >= 44 && height >= 44;
            }),
          ).toBe(true);
        }
        await obtain.click();
        const copy = action(invite, label.copy);
        const show = action(invite, label.show);
        await expect(copy).toBeEnabled();
        expect(requests).toEqual(["GET"]);
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);

        if (info.project.name === "mobile-390") {
          const direction = localeMetadata[locale].direction;
          await expect(page.locator("html")).toHaveAttribute("dir", direction);
          expect(
            await invite.evaluate(
              (node, { names, direction }) => {
                const controls = [...node.querySelectorAll("button")].filter(
                  (button) => names.includes(button.textContent?.trim() ?? ""),
                );
                if (
                  controls
                    .map((button) => button.textContent?.trim())
                    .join("|") !== names.join("|")
                )
                  return false;
                const bounds = controls.map((button) =>
                  button.getBoundingClientRect(),
                );
                return bounds.every((rect, index) => {
                  const previous = bounds[index - 1];
                  return (
                    rect.width >= 44 &&
                    rect.height >= 44 &&
                    rect.left >= 0 &&
                    rect.right <= innerWidth + 1 &&
                    (!previous ||
                      rect.top >= previous.bottom - 1 ||
                      (Math.abs(rect.top - previous.top) <= 1 &&
                        (direction === "rtl"
                          ? rect.right <= previous.left + 1
                          : rect.left >= previous.right - 1)))
                  );
                });
              },
              { names: [label.copy, label.show, label.reset], direction },
            ),
          ).toBe(true);
        }
        await copy.click();
        await expect
          .poll(() => hasInviteAnnouncement(invite, label.manual))
          .toBe(true);
        expect(await hasInviteAnnouncement(invite, label.copied)).toBe(false);
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        expect(await invite.getByRole("textbox").count()).toBe(0);
        expect((await show.getAttribute("aria-expanded")) === "false").toBe(
          true,
        );
        await show.click();
        await expectManualLink(invite, label.value, links[0]);
        await page.evaluate(() => {
          (
            window as Window & {
              inviteClipboardFixture?: { accepted: boolean };
            }
          ).inviteClipboardFixture!.accepted = true;
        });
        await copy.click();
        await expect
          .poll(() => hasInviteAnnouncement(invite, label.copied))
          .toBe(true);
        expect(
          await page.evaluate(
            () =>
              (
                window as Window & {
                  inviteClipboardFixture?: {
                    attempted: number;
                    matched: number;
                  };
                }
              ).inviteClipboardFixture,
          ),
        ).toMatchObject({ attempted: 2, matched: 2 });
        await expectNoInviteLeak(page);

        await drawer(page)
          .getByRole("button", {
            name: t("shell.place.channels"),
          })
          .click();
        await opener(page, otherGroup).click();
        await openAccess(page, otherGroup);
        await expect(drawer(page, otherGroup)).toBeVisible();
        expect(await containsInviteInDrawer(drawer(page, otherGroup))).toBe(
          false,
        );
        await drawer(page, otherGroup)
          .getByRole("button", {
            name: t("shell.place.channels"),
          })
          .click();
        await opener(page, group.name).click();
        await openAccess(page);
        await expect(obtain).toBeEnabled();
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        await obtain.click();
        await show.click();
        await expectManualLink(invite, label.value, links[0]);

        await page.evaluate(() =>
          window.dispatchEvent(
            new CustomEvent("wasalx:session-expired", {
              detail: { returnTo: "/app?view=groups" },
            }),
          ),
        );
        await expect(
          page.getByRole("heading", { name: t("tenant.session.expiredTitle") }),
        ).toBeVisible();
        await expect(drawer(page)).toHaveCount(0);
        expect(await containsInviteInDrawer(page.locator("body"))).toBe(false);
        await expectNoInviteLeak(page);
        expect(requests).toEqual(["GET", "GET"]);
      },
    );

    inviteTest(
      "reset cancels safely and reconciles one operation before confirming replacement",
      async ({ invitePage: page }, info) => {
        const requests = await observeInviteRequests(page);
        await simulateCapability(page, 200, {
          supported: true,
          eligible: true,
        });
        await page.route(`**${invitePath}`, (route) =>
          route.fulfill({
            json: { inviteLink: links[0] },
            headers: { "cache-control": "no-store" },
          }),
        );
        let resetRequests = 0;
        let originalKey: string | undefined;
        let release = () => {};
        const firstResponse = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(`**${resetPath}`, async (route) => {
          const request = route.request();
          const headers = request.headers();
          expect(request.method()).toBe("POST");
          expect(headers.origin).toBe(new URL(request.url()).origin);
          expect(headers["content-type"]).toMatch(/^application\/json(?:;|$)/u);
          expect(request.postData()).toBe("{}");
          const key = headers["idempotency-key"];
          expect(typeof key === "string" && key.trim().length > 0).toBe(true);
          resetRequests++;
          if (resetRequests === 1) {
            originalKey = key;
            await firstResponse;
            // The provider committed once but the browser lost its receipt.
            return route.abort("failed");
          }
          expect(resetRequests).toBe(2);
          expect(key === originalKey, "the retry reuses the reset intent").toBe(
            true,
          );
          return route.fulfill({
            json: { inviteLink: links[1], actionId, duplicate: true },
            headers: { "cache-control": "no-store" },
          });
        });
        await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
        await open(page, "groups");
        await opener(page, group.name).click();
        await openAccess(page);
        const invite = section(page);
        const obtain = action(invite, label.get);
        await expect(obtain).toBeEnabled();
        expect(requests).toEqual([]);
        await obtain.click();
        const reset = action(invite, label.reset);
        const confirmation = page.getByRole("alertdialog", {
          name: label.confirmation,
          exact: true,
        });
        const keep = action(confirmation, label.keep);
        const replace = action(confirmation, label.replace);
        await reset.click();
        await expect(keep).toBeFocused();
        await expect(
          confirmation.getByText(label.confirmBody, { exact: true }),
        ).toBeVisible();
        if (info.project.name === "mobile-390") {
          for (const control of [keep, replace]) {
            expect(
              await control.evaluate((button) => {
                const { width, height } = button.getBoundingClientRect();
                return width >= 44 && height >= 44;
              }),
            ).toBe(true);
          }
        }
        await keep.click();
        await expect(confirmation).toHaveCount(0);
        await expect(reset).toBeFocused();
        expect(requests).toEqual(["GET"]);
        await reset.click();
        await expect(keep).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(confirmation).toHaveCount(0);
        await expect(reset).toBeFocused();
        expect(requests).toEqual(["GET"]);

        await reset.click();
        const failure = page.waitForEvent(
          "requestfailed",
          (request) => new URL(request.url()).pathname === resetPath,
        );
        try {
          await replace.click();
          await expect.poll(() => resetRequests).toBe(1);
          await expect
            .poll(() => hasInviteAnnouncement(invite, label.replacing))
            .toBe(true);
          await expect(replace).toBeDisabled();
          expect(await hasInviteAnnouncement(invite, label.replaced)).toBe(
            false,
          );
          expect(requests).toEqual(["GET", "RESET"]);
        } finally {
          release();
        }
        await failure;
        await expect
          .poll(() => hasInviteAnnouncement(invite, label.unconfirmed))
          .toBe(true);
        const retry = action(invite, label.retry);
        await expect(retry).toBeEnabled();
        await page.clock.fastForward(30_000);
        expect(await hasInviteAnnouncement(invite, label.replaced)).toBe(false);
        expect(await reset.count()).toBe(0);
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        expect(requests).toEqual(["GET", "RESET"]);

        const retryConfirmation = page.getByRole("alertdialog", {
          name: label.retryConfirmation,
          exact: true,
        });
        const cancelRetry = action(
          retryConfirmation,
          t("common.actions.cancel"),
        );
        const confirmRetry = action(retryConfirmation, label.retry);
        await retry.click();
        await expect(cancelRetry).toBeFocused();
        await expect(
          retryConfirmation.getByText(label.retryBody, { exact: true }),
        ).toBeVisible();
        await cancelRetry.click();
        await expect(retryConfirmation).toHaveCount(0);
        await expect(retry).toBeFocused();
        expect(requests).toEqual(["GET", "RESET"]);
        await retry.click();
        await expect(cancelRetry).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(retryConfirmation).toHaveCount(0);
        await expect(retry).toBeFocused();
        expect(requests).toEqual(["GET", "RESET"]);

        await retry.click();
        await expect(cancelRetry).toBeFocused();
        await confirmRetry.click();
        await expect
          .poll(() => hasInviteAnnouncement(invite, label.replaced))
          .toBe(true);
        await expect(retryConfirmation).toHaveCount(0);
        await expect(action(invite, label.copy)).toBeFocused();
        expect(await retry.count()).toBe(0);
        expect(requests).toEqual(["GET", "RESET", "RESET"]);
        expect(resetRequests).toBe(2);
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        await action(invite, label.show).click();
        await expectManualLink(invite, label.value, links[1]);
        await expectNoInviteLeak(page);
      },
    );

    inviteTest(
      "tablet invite controls and reset confirmation stay touch-sized inside the drawer",
      { tag: ["@tablet", "@tablet-only"] },
      async ({ invitePage: page }) => {
        expect(page.viewportSize()?.width).toBe(820);
        const requests = await observeInviteRequests(page);
        await simulateCapability(page, 200, {
          supported: true,
          eligible: true,
        });
        await page.route(`**${invitePath}`, (route) =>
          route.fulfill({
            json: { inviteLink: links[0] },
            headers: { "cache-control": "no-store" },
          }),
        );
        await open(page, "groups");
        await expect(page.locator("html")).toHaveAttribute(
          "dir",
          localeMetadata[locale].direction,
        );
        await opener(page, group.name).click();
        await openAccess(page);
        const invite = section(page);
        const obtain = action(invite, label.get);
        await expect(obtain).toBeEnabled();
        expect(requests).toEqual([]);
        await obtain.click();
        await expect(action(invite, label.copy)).toBeEnabled();
        expect(requests).toEqual(["GET"]);
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        const insideDrawer = (names: string[], scope: Locator) =>
          scope.evaluate(
            (node, { names }) => {
              const surface = node.getBoundingClientRect();
              const controls = [...node.querySelectorAll("button")].filter(
                (button) => names.includes(button.textContent?.trim() ?? ""),
              );
              return {
                found: controls.length,
                pageFits:
                  document.documentElement.scrollWidth <= innerWidth + 1,
                fits: controls.every((button) => {
                  const rect = button.getBoundingClientRect();
                  return (
                    rect.width >= 44 &&
                    rect.height >= 44 &&
                    rect.left >= Math.max(0, surface.left) - 1 &&
                    rect.right <= Math.min(innerWidth, surface.right) + 1
                  );
                }),
              };
            },
            { names },
          );
        expect(
          await insideDrawer(
            [label.copy, label.show, label.reset],
            drawer(page),
          ),
        ).toEqual({ found: 3, pageFits: true, fits: true });

        await action(invite, label.show).click();
        await expectManualLink(invite, label.value, links[0]);
        const field = invite.getByRole("textbox", {
          name: label.value,
          exact: true,
        });
        expect(
          await field.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return rect.left >= 0 && rect.right <= innerWidth + 1;
          }),
        ).toBe(true);

        const reset = action(invite, label.reset);
        const confirmation = page.getByRole("alertdialog", {
          name: label.confirmation,
          exact: true,
        });
        await reset.click();
        await expect(action(confirmation, label.keep)).toBeFocused();
        expect(
          await insideDrawer([label.keep, label.replace], confirmation),
        ).toEqual({ found: 2, pageFits: true, fits: true });
        await page.keyboard.press("Escape");
        await expect(confirmation).toHaveCount(0);
        await expect(reset).toBeFocused();
        expect(requests).toEqual(["GET"]);
        await expectNoInviteLeak(page);
      },
    );
  });
}

async function observeInviteRequests(page: Page) {
  const actions: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (!/\/api\/groups\/[^/]+\/invite-link(?:\/|$)/u.test(path)) return;
    if (path.endsWith("/capability") && request.method() === "GET") return;
    actions.push(
      path.endsWith("/reset") && request.method() === "POST"
        ? "RESET"
        : path.endsWith("/invite-link") && request.method() === "GET"
          ? "GET"
          : "UNEXPECTED",
    );
  });
  // No request may reach a live provider, including unexpected product writes.
  await page.route("**/api/groups/*/invite-link**", (route) =>
    route.fulfill({
      status: 403,
      json: { error: "Invite fixture denied this request" },
    }),
  );
  return actions;
}

async function simulateCapability(
  page: Page,
  status: number,
  body: object | string,
) {
  await page.route(`**${capabilityPath}`, (route) =>
    !status
      ? route.abort("failed")
      : typeof body === "string"
        ? route.fulfill({ status, contentType: "text/html", body })
        : route.fulfill({ status, json: body }),
  );
}

async function containsInviteInDrawer(drawer: Locator) {
  return drawer.evaluate(
    (node, values) =>
      values.some(
        (value) =>
          node.outerHTML.includes(value) ||
          [...node.querySelectorAll("input, textarea")].some((element) =>
            (element as HTMLInputElement).value.includes(value),
          ),
      ),
    links,
  );
}

async function expectManualLink(
  invite: Locator,
  name: string,
  expected: string,
) {
  await expect
    .poll(() =>
      invite
        .getByRole("textbox", { name, exact: true })
        .evaluateAll((elements, value) => {
          if (elements.length !== 1) return false;
          const element = elements[0];
          if (!(
            element instanceof HTMLInputElement ||
            element instanceof HTMLTextAreaElement
          ))
            return false;
          element.select();
          return (
            element.checkVisibility() &&
            element.readOnly &&
            element.value === value &&
            getComputedStyle(element).direction === "ltr" &&
            element.selectionStart === 0 &&
            element.selectionEnd === element.value.length
          );
        }, expected),
    )
    .toBe(true);
}

async function expectManualLinkByFocus(
  invite: Locator,
  name: string,
  expected: string,
) {
  const field = invite.getByRole("textbox", { name, exact: true });
  await expect(field).toBeVisible();
  await field.click();
  await expect(field).toBeFocused();
  await expect
    .poll(() =>
      field.evaluateAll((elements, value) => {
        if (elements.length !== 1) return false;
        const element = elements[0];
        if (!(
          element instanceof HTMLInputElement ||
          element instanceof HTMLTextAreaElement
        ))
          return false;
        return (
          document.activeElement === element &&
          element.checkVisibility() &&
          element.readOnly &&
          element.value === value &&
          getComputedStyle(element).direction === "ltr" &&
          element.selectionStart === 0 &&
          element.selectionEnd === element.value.length
        );
      }, expected),
    )
    .toBe(true);
}

/**
 * Checks a synthetic invite URL via top-level navigation in a separate untraced
 * page so the portal's `connect-src 'self'` CSP stays intact and is never bypassed.
 */
async function checkLinkStatus(
  context: BrowserContext,
  url: string,
  resolveStatus: (target: string) => number,
) {
  const recipient = await context.newPage();
  try {
    await recipient.route(
      "https://example.invalid/fixture/group-invite/*",
      (route) => {
        const status = resolveStatus(route.request().url());
        return route.fulfill({
          status,
          headers: { "cache-control": "no-store" },
          contentType: "text/plain; charset=utf-8",
          body: status === 200 ? "active" : "revoked",
        });
      },
    );
    const response = await recipient.goto(url);
    return response?.status() ?? 0;
  } finally {
    await recipient.close();
  }
}

async function hasInviteAnnouncement(invite: Locator, text: string) {
  return invite
    .locator(
      '[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]',
    )
    .evaluateAll(
      (nodes, expected) =>
        nodes.some((node) => node.textContent?.trim() === expected),
      text,
    );
}

async function expectNoInviteLeak(page: Page) {
  // Return only a boolean, even on failure, to keep links out of reports.
  expect(
    await page.evaluate((values) => {
      const surfaces = [
        location.href,
        document.cookie,
        JSON.stringify(localStorage),
        JSON.stringify(sessionStorage),
      ];
      for (const node of document.querySelectorAll(
        "[role=status], [role=alert], .toast, a[href]",
      )) {
        surfaces.push(node.textContent ?? "", node.getAttribute("href") ?? "");
      }
      return values.some((value) =>
        surfaces.some((surface) => surface.includes(value)),
      );
    }, links),
  ).toBe(false);
}
