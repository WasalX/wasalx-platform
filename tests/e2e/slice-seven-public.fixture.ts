import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";

export async function followInvitationHome(page: Page, locale: Locale) {
  const landing = new URL("/", page.url()).href;
  const home = page.getByRole("main").getByRole("link", {
    name: getMessages(locale)["invitation.result.failed.action"],
    exact: true,
  });
  await expect(
    home,
    "The invitation cannot choose its own return destination",
  ).toHaveAttribute("href", "/");
  await home.click();
  await expect(
    page,
    "The recovery link returns to the same landing page",
  ).toHaveURL(landing);
}

export function registerSliceSevenPublicJourney(locale: Locale) {
  test(
    "tablet landing remembers its theme and follows a safe invitation fallback",
    {
      tag: ["@tablet", "@tablet-only"],
    },
    async ({ page }) => {
      const copy = getMessages(locale);
      const arabic = locale === "ar";
      expect(
        page.viewportSize()?.width,
        "The public journey uses the tablet viewport",
      ).toBe(820);
      await page.goto("/");
      await expect(
        page.locator("html"),
        "The public shell uses the selected locale and direction",
      ).toHaveAttribute("dir", arabic ? "rtl" : "ltr");
      await page
        .getByRole("button", {
          name: arabic ? "التبديل إلى المظهر الداكن" : "Switch to dark theme",
        })
        .click();
      const shell = page.locator(".marketing-shell");
      await expect(shell, "The theme toggle applies dark mode").toHaveClass(
        /theme-dark/u,
      );
      expect(
        await page.evaluate(() => localStorage.getItem("wasalx.theme")),
        "Dark mode survives navigation",
      ).toBe("dark");
      await page.reload();
      await expect(
        shell,
        "The landing page reads back dark mode after reload",
      ).toHaveClass(/theme-dark/u);
      const landing = await page.request.get("/");
      expect(
        landing.status(),
        "The server renders the remembered landing theme",
      ).toBe(200);
      expect(
        await landing.text(),
        "The dark theme is present before hydration",
      ).toContain('class="marketing-shell theme-dark"');

      await page.goto("/invitations/accept#token=invalid");
      await expect(
        page,
        "The malformed invitation fragment is removed",
      ).toHaveURL(/\/invitations\/accept$/u);
      const main = page.getByRole("main");
      await expect(
        main.getByRole("heading", {
          name: copy["invitation.accept.invalid"],
          exact: true,
        }),
        "The incomplete invitation shows the localized fallback",
      ).toBeVisible();
      await expect(
        main.getByRole("link", {
          name: copy["invitation.accept.signInInstead"],
          exact: true,
        }),
        "The fallback sign-in link stays within the portal",
      ).toHaveAttribute("href", "/auth/login?return_to=/app");

      const result = await page.goto(
        "/invitations/result?state=constructor&return_to=%2Fapp",
      );
      expect(
        result?.status(),
        "An unknown result state has a safe public response",
      ).toBe(200);
      await expect(
        main.getByRole("heading", {
          name: copy["invitation.result.failed.title"],
          exact: true,
        }),
        "Unknown invitation state renders the localized failure",
      ).toBeVisible();
      await followInvitationHome(page, locale);
      await expect(
        page.locator("html"),
        "The fallback navigation preserves the visitor's locale",
      ).toHaveAttribute("lang", locale);
      await expect(
        shell,
        "The landing theme survives the invitation round trip",
      ).toHaveClass(/theme-dark/u);
    },
  );
}
