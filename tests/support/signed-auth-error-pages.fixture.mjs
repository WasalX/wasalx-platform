import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { localeMetadata } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";

const loginRoutes = new Set(["/auth/login", "/platform/auth/login"]);
const errorPages = [
  {
    path: "/auth/error?reason=expired",
    heading: "auth.error.expiredTitle",
    action: "auth.error.action",
  },
  {
    path: "/platform/auth/error?reason=invalid_state",
    heading: "platform.auth.failed",
    action: "platform.auth.authenticateAgain",
  },
];
const viewports = [
  { name: "desktop", options: { viewport: { width: 1280, height: 800 } } },
  {
    name: "390px touch",
    options: {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    },
  },
];

// #1498: an authentication error page starts a new sign-in only when the person follows its link.
export async function assertAuthErrorPagesStartNoSignIn(
  t,
  { resources, portalOrigin },
) {
  const identityOrigin = resources.identity.origin;
  for (const locale of ["en", "ar"]) {
    for (const { name, options } of viewports) {
      await t.test(
        `${locale} ${name}: authentication error pages start no sign-in and log no console error`,
        async () => {
          const messages = getMessages(locale);
          const context = await resources.browser.newContext({
            locale,
            ...options,
          });
          try {
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: portalOrigin },
            ]);
            const page = await context.newPage();
            const problems = [];
            page.on("request", (request) => {
              const url = new URL(request.url());
              if (url.origin === identityOrigin)
                problems.push(
                  `request: ${request.method()} identity provider ${url.pathname}`,
                );
              else if (loginRoutes.has(url.pathname))
                problems.push(`request: ${request.method()} ${url.pathname}`);
            });
            page.on("console", (message) => {
              if (message.type() === "error")
                problems.push(`console: ${message.text()}`);
            });
            page.on("pageerror", (error) =>
              problems.push(`page: ${error.message}`),
            );
            for (const { path, heading, action } of errorPages) {
              await page.goto(portalOrigin + path, { waitUntil: "load" });
              // Prefetching starts once the page is hydrated and the link is in view. A prefetch that keeps
              // failing keeps the network busy, so report the requests before reporting that it never settled.
              const settled = await page
                .waitForLoadState("networkidle", { timeout: 10_000 })
                .then(
                  () => true,
                  () => false,
                );
              assert.deepEqual(problems, [], path);
              assert.ok(settled, `${path}: the network never settled`);
              const main = page.getByRole("main");
              await expect(page.locator("html")).toHaveAttribute(
                "dir",
                localeMetadata[locale].direction,
              );
              await expect(
                main.getByRole("heading", {
                  level: 1,
                  name: messages[heading],
                  exact: true,
                }),
              ).toBeVisible();
              await expect(
                main.getByRole("link", { name: messages[action], exact: true }),
              ).toBeInViewport();
            }
            assert.deepEqual(problems, []);
          } finally {
            await context.close();
          }
        },
      );
    }
  }
}
