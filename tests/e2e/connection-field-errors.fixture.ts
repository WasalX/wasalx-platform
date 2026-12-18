import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { formatNumber } from "../../lib/i18n/format.ts";
import { axeOnReady } from "../helpers/browser-readiness.mjs";

// Issue 1494 (WCAG 2.2 SC 3.3.1, 1.4.1): Connect number names what blocks Continue.
// Continue stays enabled; pressing it shows catalogue error text under each rejected field,
// links it with aria-describedby and moves focus to the first rejected field.
// Portal fixture responses only: this is browser behavior, never live Meta proof.
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^$|()[\]{}\\]/gu, "\\$&");

export function registerConnectionFieldErrorJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  // Error keys are chosen at run time, so the translator takes any message key.
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );
  const required = t("common.forms.required");

  async function expectFieldError(
    dialog: Locator,
    field: Locator,
    errorId: string,
    text: string,
    describedBy = errorId,
  ) {
    const error = dialog.locator(`#${errorId}`);
    await expect(error).toHaveText(text);
    await expect(error).toBeVisible();
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toHaveAttribute("aria-describedby", describedBy);
    // The error comes first in the description, before any help text.
    await expect(field).toHaveAccessibleDescription(
      new RegExp(`^${escapeRegExp(text)}`, "u"),
    );
    // The error reads in the page direction, not only by color.
    expect(
      await error.evaluate((node) => getComputedStyle(node).direction),
    ).toBe(locale === "ar" ? "rtl" : "ltr");
  }

  test(`Connect number names each missing field, links it and focuses the first one (${locale})`, async ({
    page,
  }) => {
    await page.route("**/api/connections/meta/signup/**", (route) =>
      route.fulfill({
        json: route.request().url().endsWith("/capabilities")
          ? { enabled: false, payerModes: ["CUSTOMER"] }
          : { attempt: null },
      }),
    );
    // A rejected step must not submit. Simulate a field rejection only on Start setup.
    const submissions: string[] = [];
    await page.route("**/api/connections", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      submissions.push(route.request().postDataJSON().name);
      await route.fulfill({
        status: 400,
        json: { code: "CONNECTION_NAME_INVALID" },
      });
    });
    await open(page, "connections");
    await page
      .getByRole("button", {
        name: t("tenant.connections.connect"),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.setup.ariaLabel"),
    });
    const continueButton = dialog.getByRole("button", {
      name: t("tenant.setup.actions.continue"),
      exact: true,
    });
    const heading = (key: string) =>
      dialog.getByRole("heading", { level: 2, name: t(key), exact: true });

    // Step 1: the required marker sits on the label line and stays out of the field's name.
    const name = dialog.getByRole("textbox", {
      name: t("tenant.setup.name.label"),
      exact: true,
    });
    await expect(dialog.locator("#connection-name-label")).toHaveText(
      `${t("tenant.setup.name.label")} ${required}`,
    );
    await expect(name).toHaveAttribute("required", "");
    await name.fill("");
    await expect(continueButton).toBeEnabled();
    await continueButton.click();
    await expect(heading("tenant.setup.steps.chooseTitle")).toBeVisible();
    await expectFieldError(
      dialog,
      name,
      "connection-name-error",
      t("tenant.setup.fieldErrors.nameRequired"),
      "connection-name-error connection-name-help",
    );
    await expect(name).toBeFocused();
    await name.fill(locale === "ar" ? "خط الدعم" : "Support line");
    await expect(dialog.locator("#connection-name-error")).toHaveCount(0);
    await expect(name).not.toHaveAttribute("aria-invalid", "true");

    // Reject an overlong paste without truncation on the default linked-device path.
    const longName = (locale === "ar" ? "د" : "x").repeat(101);
    await name.fill(longName);
    await expect(name).toHaveValue(longName);
    await continueButton.click();
    await expectFieldError(
      dialog,
      name,
      "connection-name-error",
      t("tenant.setup.fieldErrors.nameTooLong", {
        max: formatNumber(100, locale),
      }),
      "connection-name-error connection-name-help",
    );
    await expect(name).toBeFocused();

    // The same embedded tab stays invalid when the provider changes.
    const tabbedName = locale === "ar" ? "خط\tالدعم" : "Support\tline";
    await name.fill(tabbedName);
    await expect(name).toHaveValue(tabbedName);
    await continueButton.click();
    await expectFieldError(
      dialog,
      name,
      "connection-name-error",
      t("tenant.setup.fieldErrors.nameControl"),
      "connection-name-error connection-name-help",
    );
    await expect(name).toBeFocused();
    await dialog
      .getByText(t("tenant.setup.providers.metaTitle"), { exact: true })
      .click();
    await expect(name).not.toBeFocused();
    await continueButton.click();
    await expect(heading("tenant.setup.steps.chooseTitle")).toBeVisible();
    await expectFieldError(
      dialog,
      name,
      "connection-name-error",
      t("tenant.setup.fieldErrors.nameControl"),
      "connection-name-error connection-name-help",
    );
    await expect(name).toBeFocused();
    await name.fill(locale === "ar" ? "خط الدعم" : "Support line");
    await expect(dialog.locator("#connection-name-error")).toHaveCount(0);

    // Meta advanced manual setup: no error before the first press, then all three, focus on the first.
    await continueButton.click();
    await dialog
      .getByRole("button", { name: t("tenant.metaSignup.manual"), exact: true })
      .click();
    const phone = dialog.getByRole("textbox", {
      name: t("tenant.setup.meta.phoneId"),
      exact: true,
    });
    const waba = dialog.getByRole("textbox", {
      name: t("tenant.setup.meta.wabaId"),
      exact: true,
    });
    const token = dialog.locator('input[type="password"]');
    await expect(token).toHaveAccessibleName(t("tenant.setup.meta.token"));
    for (const [id, key] of [
      ["connection-meta-phone-label", "tenant.setup.meta.phoneId"],
      ["connection-meta-waba-label", "tenant.setup.meta.wabaId"],
      ["connection-meta-token-label", "tenant.setup.meta.token"],
    ] as const) {
      await expect(dialog.locator(`#${id}`)).toHaveText(
        `${t(key)} ${required}`,
      );
    }
    await expect(dialog.locator(".field-error")).toHaveCount(0);
    await expect(continueButton).toBeEnabled();
    await continueButton.click();
    await expect(heading("tenant.setup.steps.reviewTitle")).toBeVisible();
    await expectFieldError(
      dialog,
      phone,
      "connection-meta-phone-error",
      t("tenant.setup.fieldErrors.phoneIdRequired"),
    );
    await expectFieldError(
      dialog,
      waba,
      "connection-meta-waba-error",
      t("tenant.setup.fieldErrors.wabaIdRequired"),
    );
    await expectFieldError(
      dialog,
      token,
      "connection-meta-token-error",
      t("tenant.setup.fieldErrors.tokenRequired"),
      "connection-meta-token-error connection-meta-token-help",
    );
    await expect(phone).toBeFocused();
    const audit = await axeOnReady(page, ".connection-modal");
    expect(
      (await audit.withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
        .violations,
    ).toEqual([]);

    // A rejected value gets its own sentence; fixing it moves focus on to the next rejected field.
    await phone.fill("12");
    await expectFieldError(
      dialog,
      phone,
      "connection-meta-phone-error",
      t("tenant.setup.fieldErrors.idDigits", {
        min: formatNumber(5, locale),
        max: formatNumber(32, locale),
      }),
    );
    await phone.fill("123456789");
    await expect(dialog.locator("#connection-meta-phone-error")).toHaveCount(0);
    await continueButton.click();
    await expect(waba).toBeFocused();
    await waba.fill("987654321");
    await token.fill("short");
    await continueButton.click();
    await expectFieldError(
      dialog,
      token,
      "connection-meta-token-error",
      t("tenant.setup.fieldErrors.tokenShort"),
      "connection-meta-token-error connection-meta-token-help",
    );
    await expect(token).toBeFocused();
    await token.fill("synthetic-browser-token-not-a-credential");
    await continueButton.click();
    await expect(heading("tenant.setup.steps.readyTitle")).toBeVisible();

    // Existing WhatsApp groups: the required acceptance names itself too.
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.back"),
        exact: true,
      })
      .click();
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.back"),
        exact: true,
      })
      .click();
    await expect(heading("tenant.setup.steps.chooseTitle")).toBeVisible();
    await dialog
      .getByText(t("tenant.setup.providers.linkedTitle"), { exact: true })
      .click();
    await continueButton.click();
    const accept = dialog.getByRole("checkbox", {
      name: t("tenant.setup.review.accept"),
      exact: true,
    });
    await expect(dialog.locator(".field-error")).toHaveCount(0);
    await continueButton.click();
    await expect(heading("tenant.setup.steps.reviewTitle")).toBeVisible();
    await expectFieldError(
      dialog,
      accept,
      "connection-accept-error",
      t("tenant.setup.fieldErrors.acceptRequired"),
    );
    await expect(accept).toBeFocused();
    await accept.check();
    await expect(dialog.locator("#connection-accept-error")).toHaveCount(0);
    await continueButton.click();
    await expect(heading("tenant.setup.steps.readyTitle")).toBeVisible();
    expect(submissions).toHaveLength(0);
    expectFailure(page, "/api/connections", 400);
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.start"),
        exact: true,
      })
      .click();
    await expectFieldError(
      dialog,
      name,
      "connection-name-error",
      t("tenant.setup.fieldErrors.nameInvalid", {
        max: formatNumber(100, locale),
      }),
      "connection-name-error connection-name-help",
    );
    await expect(name).toBeFocused();
    expect(submissions).toEqual([
      locale === "ar" ? "خط الدعم" : "Support line",
    ]);
    await expect(name).toHaveValue(submissions[0]);
    await name.fill(locale === "ar" ? "خط آخر" : "Another line");
    await expect(dialog.locator("#connection-name-error")).toHaveCount(0);
  });
}
