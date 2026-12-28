import { expect, test, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { expectTokenColor } from "./meta-signup.fixture";
import { tenantWorkspace } from "./tenant-view-ready";

// Issues #1500 and #1519:
// Connect number step 2 shows only a neutral loading state with the step heading
// until guided-setup capability is known; when unavailable (both 503 and
// enabled: false), it states the limit first with manual setup as the single
// primary button and a consistent step counter, and re-entry reuses the known
// capability without flashing the purpose question or Meta view.
// Runs in the tenant_admin shard at desktop and 390 px in EN and AR.
export function registerConnectNumberStepTwoJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );

  test("Connect number step 2 shows only neutral loading before guided setup is off and re-entry reuses it", async ({
    page,
  }) => {
    const stepTwoEyebrow = t("tenant.setup.eyebrow", {
      step: formatNumber(2, locale),
      total: formatNumber(3, locale),
    });

    for (const mode of ["enabled-false", "503"] as const) {
      let capabilityCalls = 0;
      let attemptCalls = 0;
      let releaseCapability!: () => void;
      const heldCapability = new Promise<void>((resolve) => {
        releaseCapability = resolve;
      });
      await page.unroute("**/api/connections/meta/signup/**");
      await page.route("**/api/connections/meta/signup/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/capabilities")) {
          capabilityCalls += 1;
          if (capabilityCalls === 1) await heldCapability;
          if (mode === "503") {
            expectFailure(
              page,
              "/api/connections/meta/signup/capabilities",
              503,
            );
            await route.fulfill({
              status: 503,
              json: { code: "META_SIGNUP_NOT_CONFIGURED" },
            });
            return;
          }
          await route.fulfill({
            json: { enabled: false, payerModes: ["CUSTOMER"] },
          });
          return;
        }
        attemptCalls += 1;
        await route.fulfill({ json: { attempt: null } });
      });

      await open(page, "connections");
      await tenantWorkspace(page)
        .getByRole("button", {
          name: t("tenant.connections.connect"),
          exact: true,
        })
        .click();
      const dialog = page.getByRole("dialog", {
        name: t("tenant.setup.ariaLabel"),
        exact: true,
      });
      await expect(dialog).toBeVisible();
      await dialog
        .getByRole("textbox", {
          name: t("tenant.setup.name.label"),
          exact: true,
        })
        .fill(`Setup ${mode}`);
      await dialog
        .getByText(t("tenant.setup.providers.metaTitle"), { exact: true })
        .click();

      try {
        await expect
          .poll(() => capabilityCalls, {
            message: `capability request should start (${mode})`,
          })
          .toBe(1);
        const stepHeading = dialog.getByRole("heading", {
          level: 2,
          name: t("tenant.setup.steps.metaTitle"),
          exact: true,
        });
        await expect(stepHeading).toBeVisible();
        await expect(dialog).toContainText(stepTwoEyebrow);
        await expect(
          dialog.getByRole("status").filter({
            hasText: t("tenant.metaSignup.loading"),
          }),
        ).toBeVisible();
        await expect(
          dialog.locator('input[name="meta-connection-purpose"]'),
        ).toHaveCount(0);
        await expect(
          dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel")),
        ).toHaveCount(0);
        await expect(
          dialog.locator('section[aria-labelledby="meta-signup-heading"]'),
        ).toHaveCount(0);
        await expect(
          dialog.getByRole("button", {
            name: t("tenant.metaSignup.manual"),
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(
          dialog.getByText(t("tenant.metaSignup.unavailable"), { exact: true }),
        ).toHaveCount(0);
      } finally {
        releaseCapability();
      }

      await expect(
        dialog.getByText(t("tenant.metaSignup.unavailable"), { exact: true }),
      ).toBeVisible();
      await expect(dialog).toContainText(stepTwoEyebrow);
      await expect(
        dialog.locator('input[name="meta-connection-purpose"]'),
      ).toHaveCount(0);
      await expect(
        dialog.locator('section[aria-labelledby="meta-signup-heading"]'),
      ).toHaveCount(0);
      const manual = dialog.getByRole("button", {
        name: t("tenant.metaSignup.manual"),
        exact: true,
      });
      await expect(manual).toBeVisible();
      await expect(dialog.locator(".button.primary")).toHaveCount(1);
      await expect(dialog.locator(".button.primary")).toHaveText(
        t("tenant.metaSignup.manual"),
      );
      await expectTokenColor(
        manual,
        "backgroundColor",
        "--wx-color-accent-solid",
      );
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await expectAxeClean(page);

      // Watch for any transient flash on re-entry into step 2.
      await dialog.evaluate((node, loadingText) => {
        const flashes: string[] = [];
        const check = () => {
          if (node.querySelector('input[name="meta-connection-purpose"]'))
            flashes.push("purpose");
          if (
            node.querySelector('section[aria-labelledby="meta-signup-heading"]')
          )
            flashes.push("meta-view");
          if (node.textContent?.includes(loadingText)) flashes.push("loading");
        };
        const observer = new MutationObserver(check);
        observer.observe(node, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        (
          window as unknown as {
            __step2FlashWatch?: { stop: () => string[] };
          }
        ).__step2FlashWatch = {
          stop() {
            observer.disconnect();
            return flashes;
          },
        };
      }, t("tenant.metaSignup.loading"));

      await dialog
        .getByRole("button", {
          name: t("tenant.setup.actions.back"),
          exact: true,
        })
        .click();
      await expect(
        dialog.getByRole("heading", {
          level: 2,
          name: t("channels.connect.question"),
          exact: true,
        }),
      ).toBeVisible();
      await dialog
        .getByText(t("tenant.setup.providers.metaTitle"), { exact: true })
        .click();
      await expect(
        dialog.getByText(t("tenant.metaSignup.unavailable"), { exact: true }),
      ).toBeVisible();
      await expect(manual).toBeVisible();

      const flashes = await page.evaluate(
        () =>
          (
            window as unknown as {
              __step2FlashWatch?: { stop: () => string[] };
            }
          ).__step2FlashWatch?.stop() ?? [],
      );
      expect(
        flashes,
        `no transient flash on step 2 re-entry (${mode})`,
      ).toEqual([]);
      expect(capabilityCalls, `re-entry reuses capability (${mode})`).toBe(1);
      expect(attemptCalls, `unavailable skips attempt reads (${mode})`).toBe(0);

      await pressWhenReady(manual, "Enter");
      await expect(dialog).toContainText(stepTwoEyebrow);
      await expect(
        dialog.getByRole("textbox", {
          name: t("tenant.setup.meta.phoneId"),
          exact: true,
        }),
      ).toBeVisible();
    }
  });
}
