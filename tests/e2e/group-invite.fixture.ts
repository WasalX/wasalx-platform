import { expect, test, type Locator, type Page } from "@playwright/test";
import { localeMetadata, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";

const group = { id: "grp_riyadh", name: "Riyadh · Last mile" };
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
    confirmation: "Replace this invite link?",
    keep: "Keep current link",
    replace: "Replace link",
    replaced: "New link ready. The old link no longer works.",
    copied: /^(?:(?:invite )?link copied|copied)/iu,
    manual: /(?:manual|select|copy the link)/iu,
  },
  ar: {
    title: "دعوة إلى المجموعة",
    get: "الحصول على رابط الدعوة",
    copy: "نسخ رابط الدعوة",
    show: "إظهار الرابط",
    reset: "إعادة تعيين الرابط",
    confirmation: "هل تريد استبدال رابط الدعوة؟",
    keep: "الاحتفاظ بالرابط الحالي",
    replace: "استبدال الرابط",
    replaced: "الرابط الجديد جاهز. لم يعد الرابط السابق صالحًا.",
    copied: /تم (?:النسخ|نسخ)|نُسخ/u,
    manual: /يدوي|تحديد|انسخ/u,
  },
};

export function registerGroupInviteJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role === "tenant_owner") return;
  const label = labels[locale];
  const t = createTranslator(getMessages(locale));
  const writable = role === "tenant_admin";
  const opener = (page: Page, name: string) =>
    page.getByRole("button", {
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
    ]) {
      inviteTest(
        `offers no controls or writes when invite capability is ${state}`,
        async ({ invitePage: page }) => {
          const requests = await observeInviteRequests(page);
          await simulateCapability(page, status, body);
          await open(page, "groups");
          const capability = page.waitForResponse(
            (response) => new URL(response.url()).pathname === capabilityPath,
            { timeout: 5_000 },
          );
          await opener(page, group.name).click();
          await expect(drawer(page)).toBeVisible();
          expect((await capability).status()).toBe(status);
          for (const name of [label.get, label.copy, label.show, label.reset]) {
            await expect(action(drawer(page), name)).toHaveCount(0);
          }
          expect(requests).toEqual([]);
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
          .poll(async () =>
            (await neutralAnnouncements(invite)).some((text) =>
              label.manual.test(text),
            ),
          )
          .toBe(true);
        expect(
          (await neutralAnnouncements(invite)).some((text) =>
            label.copied.test(text),
          ),
        ).toBe(false);
        await expectManualLink(invite, links[0]);
        await page.evaluate(() => {
          (
            window as Window & {
              inviteClipboardFixture?: { accepted: boolean };
            }
          ).inviteClipboardFixture!.accepted = true;
        });
        await copy.click();
        await expect
          .poll(async () =>
            (await neutralAnnouncements(invite)).some((text) =>
              label.copied.test(text),
            ),
          )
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
            name: t("tenant.group.configuration.closeLabel"),
          })
          .click();
        await opener(page, otherGroup).click();
        await expect(drawer(page, otherGroup)).toBeVisible();
        expect(await containsInviteInDrawer(drawer(page, otherGroup))).toBe(
          false,
        );
        await drawer(page, otherGroup)
          .getByRole("button", {
            name: t("tenant.group.configuration.closeLabel"),
          })
          .click();
        await opener(page, group.name).click();
        await expect(obtain).toBeEnabled();
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        await obtain.click();
        await show.click();
        await expectManualLink(invite, links[0]);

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
        const operations: string[] = [];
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
          const key = headers["idempotency-key"];
          expect(Boolean(key)).toBe(true);
          operations.push(key);
          if (operations.length === 1) {
            await firstResponse;
            // The provider committed once but the browser lost its receipt.
            return route.abort("failed");
          }
          expect(operations).toHaveLength(2);
          expect(operations[1]).toBe(operations[0]);
          return route.fulfill({
            json: { inviteLink: links[1], actionId, duplicate: true },
            headers: { "cache-control": "no-store" },
          });
        });
        await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
        await open(page, "groups");
        await opener(page, group.name).click();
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
        const newLinkReady = invite.getByText(label.replaced, { exact: true });
        await reset.click();
        await expect(keep).toBeFocused();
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
        const beforeReset = await neutralAnnouncements(invite);
        const failure = page.waitForEvent(
          "requestfailed",
          (request) => new URL(request.url()).pathname === resetPath,
        );
        let pendingMessages: string[] = [];
        try {
          await replace.click();
          await expect.poll(() => operations.length).toBe(1);
          await expect(newLinkReady).toHaveCount(0);
          await expect
            .poll(
              async () =>
                (await neutralAnnouncements(invite)).some(
                  (text) => !beforeReset.includes(text),
                ) ||
                ((await replace.isVisible()) && (await replace.isDisabled())),
            )
            .toBe(true);
          pendingMessages = await neutralAnnouncements(invite);
          expect(requests).toEqual(["GET", "RESET"]);
        } finally {
          release();
        }
        await failure;
        await expect
          .poll(async () =>
            (await neutralAnnouncements(invite)).some(
              (text) =>
                !beforeReset.includes(text) && !pendingMessages.includes(text),
            ),
          )
          .toBe(true);
        await page.clock.fastForward(30_000);
        await expect(newLinkReady).toHaveCount(0);
        expect(requests).toEqual(["GET", "RESET"]);

        // Reconciliation is deliberate. A repeated request must use the original key.
        await reset.click();
        await expect(keep).toBeFocused();
        await replace.click();
        await expect(newLinkReady).toBeVisible();
        expect(requests).toEqual(["GET", "RESET", "RESET"]);
        expect(operations).toHaveLength(2);
        expect(await containsInviteInDrawer(drawer(page))).toBe(false);
        await action(invite, label.show).click();
        await expectManualLink(invite, links[1]);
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

async function simulateCapability(page: Page, status: number, json: object) {
  await page.route(`**${capabilityPath}`, (route) =>
    route.fulfill({ status, json }),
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

async function expectManualLink(invite: Locator, expected: string) {
  await expect
    .poll(() =>
      invite.getByRole("textbox").evaluateAll((elements, value) => {
        if (elements.length !== 1) return false;
        const element = elements[0];
        if (!(
          element instanceof HTMLInputElement ||
          element instanceof HTMLTextAreaElement
        ))
          return false;
        const labelled = Boolean(
          element.getAttribute("aria-label")?.trim() ||
          [...(element.labels ?? [])].some((label) =>
            label.textContent?.trim(),
          ) ||
          element
            .getAttribute("aria-labelledby")
            ?.split(/\s+/u)
            .some((id) => document.getElementById(id)?.textContent?.trim()),
        );
        element.select();
        return (
          element.checkVisibility() &&
          labelled &&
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

async function neutralAnnouncements(invite: Locator) {
  return invite
    .locator(
      '[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]',
    )
    .evaluateAll(
      (nodes, values) =>
        nodes
          .map((node) =>
            values.reduce(
              (text, value) => text.replaceAll(value, "[redacted]"),
              node.textContent?.trim() ?? "",
            ),
          )
          .filter(Boolean),
      links,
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
