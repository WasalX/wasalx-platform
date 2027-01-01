import { expect, test } from "@playwright/test";
import { textDirection } from "../../lib/i18n/locales.ts";
import { arabicSocialSetup } from "../../lib/i18n/messages/ar/meta-social-setup.ts";
import { englishSocialSetup } from "../../lib/i18n/messages/en/meta-social-setup.ts";
import {
  axeOnReady,
  pressWhenReady,
  readStableLayout,
} from "../helpers/browser-readiness.mjs";

for (const locale of ["en", "ar"] as const) {
  for (const theme of ["light", "dark"] as const) {
    for (const viewport of ["phone", "desktop"] as const) {
      const phone = viewport === "phone";
      test(`Meta social setup handoff (${locale}, ${theme}, ${viewport})`, async ({
        page,
      }, testInfo) => {
        const ar = locale === "ar";
        const m = ar ? arabicSocialSetup : englishSocialSetup;
        if (phone) await page.setViewportSize({ width: 390, height: 844 });
        const globals = `a11y.manual:!true;auditTheme:${theme};auditLocale:${locale}`;
        const id = `product-meta-social-setup--${ar ? "arabic" : "english"}`;
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(
          `/iframe.html?${new URLSearchParams({ id, viewMode: "story", globals })}`,
        );
        const main = page.getByRole("main");
        const field = (name: string) =>
          main.getByRole("textbox", { name, exact: true });
        const button = (name: string) =>
          main.getByRole("button", { name, exact: true });
        const scenario = main.getByRole("combobox", {
          name: ar ? "حالة المحاكاة" : "Simulation",
        });
        const method = main.getByRole("combobox", { name: m.method });
        const name = field(m.name);
        const account = field(m.account);
        const linkedPage = field(m.page);
        const submit = button(m.submit);
        const accept = button(ar ? "قبول" : "Accept");
        const status = main.getByRole("status");
        const accountId = "98765432109876543210987654321098";
        const pageId = "12345678901234567890";
        const title = ar ? "خدمة العملاء" : "Customer care";
        const requests = async () =>
          JSON.parse((await main.getAttribute("data-requests"))!);

        await expect(main).toHaveCSS("direction", textDirection(locale));
        await expect(page.locator(".wx-story-canvas")).toHaveClass(
          new RegExp(`theme-${theme}`),
        );
        const calls: string[] = [];
        page.on("request", (request) => {
          if (["fetch", "xhr"].includes(request.resourceType()))
            calls.push(request.method());
        });
        await expect(method.locator("option")).toHaveText([
          m.INSTAGRAM_LOGIN,
          m.PAGE_OAUTH,
        ]);
        await expect(linkedPage).toHaveCount(0);
        await expect(name).toHaveAttribute("dir", "auto");
        await expect(account).toHaveAttribute("dir", "ltr");
        await pressWhenReady(submit, "Enter");
        await expect(name).toBeFocused();
        await name.fill("secret://example");
        await account.fill("012345");
        await pressWhenReady(submit, "Enter");
        await expect(name).toBeFocused();
        await expect(name).toHaveAttribute("aria-invalid", "true");
        await name.fill(title);
        await pressWhenReady(submit, "Enter");
        await expect(account).toBeFocused();
        await expect(account).toHaveAccessibleDescription(m.invalidId);
        expect(await requests()).toEqual([]);
        await account.fill(accountId);
        await method.selectOption({ label: m.PAGE_OAUTH });
        await expect(account).toHaveValue("");
        await expect(name).toHaveValue(title);
        await expect(linkedPage).toHaveAttribute("dir", "ltr");
        await account.fill(accountId);
        await pressWhenReady(account, "Enter");
        await expect(linkedPage).toBeFocused();
        await linkedPage.fill(pageId);
        expect(
          await readStableLayout(page, () =>
            main.evaluate((root) => {
              const [, account, linked] = [
                ...root.querySelectorAll("input"),
              ].map((input) => input.getBoundingClientRect());
              return {
                stacked: linked.top > account.bottom,
                overflow:
                  document.documentElement.scrollWidth > window.innerWidth ||
                  Array.from(root.querySelectorAll("input")).some(
                    (field) => field.scrollWidth > field.clientWidth + 1,
                  ),
              };
            }),
          ),
        ).toEqual({ stacked: phone, overflow: false });

        const audit = await axeOnReady(page, "#storybook-root");
        const { violations } = await audit
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(violations).toEqual([]);
        await main.screenshot({
          path: testInfo.outputPath("linked-page.png"),
          animations: "disabled",
          caret: "hide",
        });
        await linkedPage.press("Tab");
        await expect(submit).toBeFocused();
        await pressWhenReady(submit, "Enter");
        await expect(submit).toHaveAttribute("aria-busy", "true");
        await expect(submit).toBeFocused();
        await expect(method).toBeDisabled();
        await expect(account).not.toBeEditable();
        await expect(submit).toBeDisabled();
        await submit.dispatchEvent("click");
        await main
          .getByRole("form")
          .evaluate((form) => (form as HTMLFormElement).requestSubmit());
        const linked = {
          name: title,
          selection: {
            provider: "instagram",
            authMode: "PAGE_OAUTH",
            accountId,
            pageId,
          },
        };
        expect(await requests()).toEqual([linked]);
        await button(ar ? "رفض" : "Reject").click();
        await expect(status).toHaveText(m.failed);
        await expect(main).not.toContainText("synthetic private detail");
        await expect(linkedPage).toHaveValue(pageId);
        await submit.click();
        await accept.click();
        await expect(status).toHaveText(m.accepted);
        await expect(submit).toBeDisabled();
        await submit.dispatchEvent("click");
        expect(await requests()).toEqual([linked, linked]);
        await method.selectOption({ label: m.INSTAGRAM_LOGIN });
        await expect(status).toBeEmpty();
        await expect(account).toHaveValue("");
        await expect(linkedPage).toHaveCount(0);
        await method.selectOption({ label: m.PAGE_OAUTH });
        await expect(linkedPage).toHaveValue("");

        for (const option of ["readOnly", "unavailable"]) {
          await scenario.selectOption(option);
          await expect(main.getByRole("form")).toHaveCount(0);
          await expect(submit).toHaveCount(0);
        }
        await scenario.selectOption("linked");
        await expect(method).toHaveCount(0);
        await expect(linkedPage).toBeVisible();
        await scenario.selectOption("direct");
        await expect(method).toHaveCount(0);
        await expect(linkedPage).toHaveCount(0);
        await name.fill(title);
        await account.fill(accountId);
        await submit.click();
        const direct = {
          name: title,
          selection: {
            provider: "instagram",
            authMode: "INSTAGRAM_LOGIN",
            accountId,
          },
        };
        expect(await requests()).toEqual([linked, linked, direct]);
        await scenario.selectOption("messenger");
        await expect(
          main.getByRole("form", { name: m.messenger }),
        ).toBeVisible();
        await accept.click();
        await expect(status).toBeEmpty();
        await expect(name).toHaveValue("");
        await expect(account).toHaveCount(0);
        await expect(method).toHaveCount(0);
        await expect(main.getByRole("textbox")).toHaveCount(2);
        await name.fill(title);
        await linkedPage.fill(pageId);
        await submit.click();
        await accept.click();
        await expect(status).toHaveText(m.accepted);
        expect(await requests()).toEqual([
          linked,
          linked,
          direct,
          {
            name: title,
            selection: {
              provider: "messenger",
              authMode: "PAGE_OAUTH",
              accountId: pageId,
            },
          },
        ]);
        await linkedPage.fill(accountId);
        await expect(status).toBeEmpty();
        expect(calls).toEqual([]);
        expect(errors).toEqual([]);
      });
    }
  }
}
