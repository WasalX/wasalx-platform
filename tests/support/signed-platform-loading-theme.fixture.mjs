import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { localeMetadata } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";

// The overview read takes this table, so holding a lock on it keeps /platform streaming its loading screen.
const overviewTable = "public.metering_capture_state";

// #1497: the streamed platform loading screen takes the operator's stored theme, even against the system preference.
// Its Suspense fallback stays server HTML until the console streams in, so the theme cookie decides it.
export async function assertPlatformLoadingFollowsStoredTheme(
  t,
  { resources, portalOrigin, signIn },
) {
  for (const locale of ["en", "ar"]) {
    for (const theme of ["light", "dark"]) {
      await t.test(
        `${locale} ${theme}: the platform loading screen follows the stored theme`,
        async () => {
          const messages = getMessages(locale);
          const context = await resources.browser.newContext({
            colorScheme: theme === "light" ? "dark" : "light",
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
          });
          try {
            const page = await context.newPage();
            await signIn(context, page);
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: portalOrigin },
              {
                name: "wasalx_platform_theme",
                value: theme,
                url: portalOrigin,
              },
            ]);
            await resources.admin.query("BEGIN");
            try {
              await resources.admin.query(
                `LOCK TABLE ${overviewTable} IN ACCESS EXCLUSIVE MODE`,
              );
              await page.goto(`${portalOrigin}/platform`, {
                waitUntil: "commit",
              });
              const loading = page.getByRole("main", {
                name: messages["platform.loading"],
                exact: true,
              });
              await expect(
                loading.getByRole("heading", {
                  name: messages["platform.loading.state"],
                  exact: true,
                }),
              ).toBeVisible();
              await expect(loading).toHaveAttribute("aria-busy", "true");
              await expect(loading).toHaveAttribute(
                "dir",
                localeMetadata[locale].direction,
              );
              await expect(loading).toHaveClass(
                new RegExp(`(?:^|\\s)theme-${theme}(?:\\s|$)`, "u"),
              );
              await expect(page.locator("html")).toHaveCSS(
                "color-scheme",
                theme,
              );
            } finally {
              await resources.admin.query("ROLLBACK");
            }
            await expect(
              page.getByRole("heading", {
                name: messages["platform.navigation.tenants"],
                exact: true,
              }),
            ).toBeVisible();
            assert.equal(
              await page
                .getByRole("main", {
                  name: messages["platform.loading"],
                  exact: true,
                })
                .count(),
              0,
            );
          } finally {
            await context.close();
          }
        },
      );
    }
  }
}
