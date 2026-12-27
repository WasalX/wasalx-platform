import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { localeMetadata } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";

const pageColor = { light: "rgb(244, 244, 246)", dark: "rgb(9, 9, 11)" };
const surfaces = {
  platform: {
    path: "/platform",
    storageKey: "wasalx-platform-theme",
    cookie: "wasalx_platform_theme",
    loading: "platform.loading",
    shell: "div:has(> #platform-main):visible",
    account: "operator.account.open",
    useDark: "platform.theme.useDarkLabel",
    // The overview read takes this table.
    table: "public.metering_capture_state",
  },
  tenant: {
    // An agent's Home: on a phone the Inbox hides the account button.
    path: "/app?view=overview",
    storageKey: "wasalx.theme",
    cookie: "wasalx_theme",
    loading: "tenant.loading.workspace",
    shell: "[data-application-ready]:visible",
    account: "shell.account",
    useDark: "account.dark",
    // Every role reads connections when the workspace loads.
    table: "public.connections",
  },
};

// #1518: with no saved choice, the loading screen and the shell already have the system theme before any script runs.
// A lock on the first read holds the loading screen; held scripts then keep the streamed shell from hydrating.
export async function assertSystemShellPaint(
  t,
  { resources, portalOrigin, signedIn },
  surface,
) {
  const { path, storageKey, cookie, table, ...names } = surfaces[surface];
  const storageState = await signedIn.storageState();
  for (const locale of ["en", "ar"]) {
    const messages = getMessages(locale);
    for (const width of [1280, 390]) {
      await t.test(
        `${surface} ${locale} ${width}px: the first paint follows the system theme`,
        async () => {
          const phone = width === 390;
          const context = await resources.browser.newContext({
            storageState,
            viewport: { width, height: 844 },
            isMobile: phone,
            hasTouch: phone,
          });
          const themeCookie = async () =>
            (await context.cookies(portalOrigin)).find(
              ({ name }) => name === cookie,
            )?.value;
          try {
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: portalOrigin },
            ]);
            const page = await context.newPage();
            const root = page.locator("html");
            const shell = page.locator(names.shell);
            for (const system of ["light", "dark"]) {
              await page.emulateMedia({ colorScheme: system });
              const scripts = Promise.withResolvers();
              const hold = async (route) => {
                await scripts.promise;
                await route.continue();
              };
              await page.route("**/*.js", hold);
              try {
                await resources.admin.query("BEGIN");
                try {
                  await resources.admin.query(
                    `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`,
                  );
                  await page.goto(portalOrigin + path, { waitUntil: "commit" });
                  const loading = page.getByRole("main", {
                    name: messages[names.loading],
                    exact: true,
                  });
                  await loading.waitFor();
                  await expect(loading).toHaveAttribute(
                    "dir",
                    localeMetadata[locale].direction,
                  );
                  await expect(loading).toHaveCSS(
                    "background-color",
                    pageColor[system],
                  );
                  await expect(root).toHaveCSS("color-scheme", system);
                } finally {
                  await resources.admin.query("ROLLBACK");
                }
                await expect(shell).toHaveClass(/\btheme-system\b/u);
                await expect(shell).toHaveCSS(
                  "background-color",
                  pageColor[system],
                );
                await expect(root).toHaveCSS(
                  "background-color",
                  pageColor[system],
                );
              } finally {
                scripts.resolve();
                await page.unrouteAll({ behavior: "wait" });
              }
              // Hydration resolves the class; until then the shell stays .theme-system.
              await shell.and(page.locator(`.theme-${system}`)).waitFor();
              const opposite = system === "light" ? "dark" : "light";
              await page.emulateMedia({ colorScheme: opposite });
              await expect(shell).toHaveCSS(
                "background-color",
                pageColor[opposite],
              );
              assert.equal(
                await page.evaluate(
                  (key) => localStorage.getItem(key),
                  storageKey,
                ),
                null,
              );
              assert.equal(await themeCookie(), undefined);
            }
            // The system is light now. A chosen dark theme outlives system changes and a reload.
            await shell
              .getByRole("button", {
                // On wide screens the operator's own name comes first.
                name:
                  surface === "platform"
                    ? new RegExp(`${messages[names.account]}$`, "u")
                    : messages[names.account],
                exact: true,
              })
              .click();
            await shell
              .getByRole("button", {
                name: messages[names.useDark],
                exact: true,
              })
              .click();
            await expect(root).toHaveCSS("color-scheme", "dark");
            await page.emulateMedia({ colorScheme: "dark" });
            await page.emulateMedia({ colorScheme: "light" });
            await expect(root).toHaveCSS("color-scheme", "dark");
            assert.equal(await themeCookie(), "dark");
            await page.reload();
            await expect(shell).toHaveClass(/\btheme-dark\b/u);
            // Earlier releases left this cookie without a choice, so on its own it must not pin the theme.
            await page.evaluate(
              (key) => localStorage.removeItem(key),
              storageKey,
            );
            await page.reload();
            await expect(shell).toHaveClass(/\btheme-light\b/u);
            await expect.poll(themeCookie).toBe("system");
          } finally {
            await context.close();
          }
        },
      );
    }
  }
}
