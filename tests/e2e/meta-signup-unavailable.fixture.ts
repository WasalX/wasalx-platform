import { expect, test, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { axeOnReady, readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { journeyCapturePath } from "./journey-captures.mjs";
import { expectTokenColor } from "./meta-signup.fixture";
import { captureViewport } from "./viewport-capture";

// Issue 1500: when the workspace's guided setup capability is off, Connect number step 2 states that
// first, offers manual setup as its one primary action and keeps the step counter at 2 of 3.
// The capability is mocked at the portal boundary (simulated provider evidence, never live Meta).
// Runs in the tenant_admin shards, which have room under their job cap; owners and administrators share this step.

export const metaSignupUnavailableCaptureTitle = (theme: string) =>
  `Administrator sees manual setup first when guided setup is unavailable in ${theme}`;

export function registerMetaSignupUnavailableJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );
  const counter = t("tenant.setup.eyebrow", {
    step: formatNumber(2, locale),
    total: formatNumber(3, locale),
  });

  async function startMetaSetup(page: Page) {
    await page
      .getByRole("button", {
        name: t("tenant.connections.connect"),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.setup.ariaLabel"),
    });
    await dialog
      .getByText(t("tenant.setup.providers.metaTitle"), { exact: true })
      .click();
    await dialog
      .getByLabel(t("tenant.setup.name.label"))
      .fill("Customer service");
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.continue"),
        exact: true,
      })
      .click();
    return dialog;
  }

  for (const theme of ["dark", "light"] as const) {
    test(
      metaSignupUnavailableCaptureTitle(theme),
      async ({ page }, testInfo) => {
        let guidedEnabled = false;
        const reads: string[] = [];
        await page.route("**/api/connections/meta/signup/**", async (route) => {
          const path = new URL(route.request().url()).pathname.split(
            "/signup/",
          )[1]!;
          if (route.request().method() !== "GET")
            throw new Error(`Unexpected signup write: ${path}`);
          reads.push(path);
          await route.fulfill({
            json:
              path === "capabilities"
                ? guidedEnabled
                  ? { enabled: true, payerModes: ["CUSTOMER"] }
                  : {
                      enabled: false,
                      unavailableReason: "META_SIGNUP_NOT_CONFIGURED",
                      payerModes: ["CUSTOMER"],
                    }
                : { attempt: null },
          });
        });
        await open(page, "connections");
        if (theme === "light") {
          await page
            .getByRole("button", {
              name: t("tenant.theme.switchLight"),
              exact: true,
            })
            .click();
        }
        const application = page.locator('[data-application-ready="true"]');
        await expect(application).toHaveCSS("color-scheme", theme);

        let dialog = await startMetaSetup(page);
        const title = dialog.getByRole("heading", {
          name: t("tenant.metaSignup.guidedUnavailable.title"),
          exact: true,
        });
        await expect(title).toBeVisible();
        await expect(
          dialog
            .getByRole("status")
            .filter({ hasText: t("tenant.metaSignup.guidedUnavailable.body") }),
        ).toBeVisible();
        // The step counter shows 2 of 3 here and stays the same on the manual form.
        await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
        // Neither guided purpose can proceed, so the question and the link-styled route are gone.
        await expect(
          dialog.getByRole("radio", {
            name: t("tenant.metaSignup.addAccess.purpose.NEW_NUMBER"),
          }),
        ).toHaveCount(0);
        await expect(
          dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(
          dialog.getByRole("button", {
            name: t("tenant.metaSignup.manual"),
            exact: true,
          }),
        ).toHaveCount(0);
        // Manual setup is the one primary action: a solid violet button, not a link.
        const manual = dialog.getByRole("button", {
          name: t("tenant.metaSignup.guidedUnavailable.manual"),
          exact: true,
        });
        await expect(dialog.locator(".button.primary")).toHaveCount(1);
        await expect(manual).toHaveClass(/\bprimary\b/u);
        await expectTokenColor(
          manual,
          "backgroundColor",
          "--wx-color-accent-solid",
        );
        await expect(manual).toHaveCSS("text-decoration-line", "none");
        // The limit comes first: nothing in the step body sits above its heading.
        const [head, heading, action] = await Promise.all(
          [dialog.locator(".modal-head"), title, manual].map(
            async (target) => (await readyBoundingBox(target))!,
          ),
        );
        expect(
          heading.y,
          "limit heading follows the dialog header",
        ).toBeGreaterThanOrEqual(head.y + head.height);
        expect(action.y, "primary action follows the limit").toBeGreaterThan(
          heading.y,
        );
        await expect(manual).toBeInViewport();
        expect(
          (
            await (
              await axeOnReady(page)
            )
              .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
              .analyze()
          ).violations,
        ).toEqual([]);
        await expect(application).toHaveAttribute("data-locale", locale);
        await captureViewport(page, title, [manual], {
          path: journeyCapturePath(
            "meta-signup-unavailable",
            testInfo.project.name,
            theme,
            locale,
          ),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        });

        await manual.click();
        await expect(
          dialog.getByRole("textbox", {
            name: t("tenant.setup.meta.phoneId"),
            exact: true,
          }),
        ).toBeVisible();
        await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
        await expect(dialog.getByRole("heading", { level: 2 })).toBeFocused();

        // Back to step 1 and forward again: the limit leads at once, with no purpose question shown.
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.back"),
            exact: true,
          })
          .click();
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.continue"),
            exact: true,
          })
          .click();
        await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
        await expect(
          dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(title).toBeVisible();
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.back"),
            exact: true,
          })
          .click();
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.cancel"),
            exact: true,
          })
          .click();
        // The typed name is a draft, so closing asks before discarding it.
        await page
          .getByRole("button", {
            name: t("tenant.dialog.discard.confirm"),
            exact: true,
          })
          .click();
        await expect(dialog).toHaveCount(0);

        // Where guided setup is available the step is unchanged: the purpose question, no counter, manual as a link.
        guidedEnabled = true;
        dialog = await startMetaSetup(page);
        await expect(
          dialog.getByRole("heading", {
            name: t("tenant.metaSignup.title"),
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
            exact: true,
          }),
        ).toBeVisible();
        await expect(dialog.getByText(counter, { exact: true })).toHaveCount(0);
        await expect(
          dialog.getByRole("button", {
            name: t("tenant.metaSignup.manual"),
            exact: true,
          }),
        ).toHaveCSS("text-decoration-line", "underline");
        await expect(title).toHaveCount(0);
        expect(
          reads.filter((path) => path === "capabilities").length,
        ).toBeGreaterThanOrEqual(3);
      },
    );
  }
}
