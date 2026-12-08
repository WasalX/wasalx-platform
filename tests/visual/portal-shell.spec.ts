import { expect, test } from "@playwright/test";
import { supportedLocales, textDirection } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import {
  readStableLayout,
  readyBoundingBox,
} from "../helpers/browser-readiness.mjs";
import { captureViewport } from "../e2e/viewport-capture";
import {
  installPortalStoryReads,
  openPortalStory,
  portalBrowserOptions,
  portalViewports,
} from "./portal-story.fixture";

const roles = [
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
  "auditor",
] as const;
const viewports = Object.keys(
  portalViewports,
) as (keyof typeof portalViewports)[];

for (const locale of supportedLocales) {
  const t = createTranslator(getMessages(locale));
  const direction = textDirection(locale);
  test.describe(locale, () => {
    test.describe.configure({ timeout: 10_000 });
    test.use(portalBrowserOptions(locale));

    for (const viewport of viewports) {
      test.describe(viewport, () => {
        test.use(portalViewports[viewport]);

        test("quick jump trigger is hidden at phone width and shown above it", async ({
          page,
        }) => {
          await installPortalStoryReads(page, "tenant_admin");
          await openPortalStory(page, locale, "tenant_admin", "overview");
          const trigger = page.locator(".topbar").getByRole("button", {
            name: t("tenant.quickJump.triggerLabel"),
            exact: true,
            includeHidden: true,
          });
          await expect(trigger).toHaveCount(1);
          const size = page.viewportSize()!;
          if (size.width <= 760) {
            await expect(trigger).toBeHidden();
            return;
          }
          await expect(trigger).toBeVisible();
          await expect(trigger).toContainText(t("tenant.quickJump.trigger"));
          if (
            await page.evaluate(
              () => matchMedia("(any-pointer: coarse)").matches,
            )
          ) {
            const box = (await readyBoundingBox(trigger))!;
            expect(box.width).toBeGreaterThanOrEqual(44);
            expect(box.height).toBeGreaterThanOrEqual(44);
          }
          await page.setViewportSize({ width: 760, height: size.height });
          await expect(trigger).toBeHidden();
          await page.setViewportSize({ width: 761, height: size.height });
          await expect(trigger).toBeVisible();
        });

        for (const role of roles) {
          if (viewport !== "desktop") {
            test(`${role} mobile and tablet layouts remain bounded with tenant context visible`, async ({
              page,
            }) => {
              await installPortalStoryReads(page, role);
              await openPortalStory(
                page,
                locale,
                role,
                role === "agent" ? "deliveries" : "settings",
              );
              await expect(page.locator(".workspace-switcher")).toBeVisible();
              await expect(page.locator(".environment")).toBeVisible();
              if (locale === "ar") {
                await expect(page.locator(".environment")).toHaveCSS(
                  "font-family",
                  /Noto Sans Arabic/u,
                );
              }
              const width = await page.evaluate(() => ({
                viewport: innerWidth,
                document: document.documentElement.scrollWidth,
              }));
              expect(width.document).toBeLessThanOrEqual(width.viewport);
              await expectAxeClean(page);
            });
          }

          if (role === "agent" || role === "auditor") {
            test(`${role} sidebar groups expose localized names, omit empty role sections, and collapse cleanly on tablet`, async ({
              page,
            }) => {
              await installPortalStoryReads(page, role);
              await openPortalStory(page, locale, role, "overview");
              if (viewport === "mobile-390") {
                await page
                  .getByRole("button", {
                    name: t("tenant.sidebar.openNavigation"),
                    exact: true,
                  })
                  .click();
              }
              const primaryNav = page.getByRole("navigation", {
                name: t("tenant.navigation.primary"),
                exact: true,
              });
              const sections =
                role === "agent"
                  ? (["operate", "channels"] as const)
                  : (["operate", "channels", "workspace"] as const);
              const group = (section: (typeof sections)[number]) =>
                primaryNav.getByRole("group", {
                  name: t(`tenant.navigation.sections.${section}`),
                  exact: true,
                });
              const label = (section: (typeof sections)[number]) =>
                primaryNav.locator(`#primary-navigation-section-${section}`);
              await expect(primaryNav.locator(".sidebar-group")).toHaveCount(
                sections.length,
              );
              if (role === "agent") {
                await expect(label("workspace")).toHaveCount(0);
                await expect(group("workspace")).toHaveCount(0);
              } else {
                await expect(
                  primaryNav.locator('a[href="/app?view=inbox"]'),
                ).toHaveCount(0);
                await expect(
                  primaryNav.locator('a[href="/app?view=cases"]'),
                ).toBeVisible();
                await expect(
                  primaryNav.locator('a[href="/app?view=audit"]'),
                ).toBeVisible();
              }
              for (const section of sections) {
                const id = `primary-navigation-section-${section}`;
                await expect(group(section)).toBeVisible();
                await expect(group(section)).toHaveAttribute(
                  "aria-labelledby",
                  id,
                );
                await expect(group(section).locator(`#${id}`)).toHaveText(
                  t(`tenant.navigation.sections.${section}`),
                );
              }

              if (viewport === "tablet-820") {
                const shell = page.locator(".app-shell");
                await expect(shell).toHaveAttribute(
                  "data-sidebar-pinned",
                  "false",
                );
                const railWidth = await page
                  .locator("aside.sidebar")
                  .evaluate((element) =>
                    Math.round(element.getBoundingClientRect().width),
                  );
                expect(railWidth).toBe(72);
                for (const section of sections) {
                  await expect(label(section)).toHaveCSS("display", "none");
                  await expect(group(section)).toBeVisible();
                }
                for (let index = 1; index < sections.length; index++) {
                  const divider = primaryNav
                    .locator(".sidebar-group")
                    .nth(index);
                  await expect(divider).toHaveCSS("border-top-width", "1px");
                  await expect(divider).toHaveCSS("border-top-style", "solid");
                  await expect(divider).not.toHaveCSS(
                    "border-top-color",
                    "rgba(0, 0, 0, 0)",
                  );
                }
                await page
                  .getByRole("button", {
                    name: t("tenant.sidebar.pin"),
                    exact: true,
                  })
                  .click();
                await expect(shell).toHaveAttribute(
                  "data-sidebar-pinned",
                  "true",
                );
                for (const section of sections) {
                  await expect(label(section)).toBeVisible();
                  await expect(label(section)).toHaveCSS("display", "block");
                }
                await page
                  .getByRole("button", {
                    name: t("tenant.sidebar.unpin"),
                    exact: true,
                  })
                  .click();
                await expect(shell).toHaveAttribute(
                  "data-sidebar-pinned",
                  "false",
                );
              } else {
                for (const section of sections)
                  await expect(label(section)).toBeVisible();
              }
            });
          }

          if (
            viewport !== "tablet-820" &&
            (role === "tenant_owner" || role === "tenant_admin")
          ) {
            test(`${role} configuration dialogs remain centered`, async ({
              page,
            }) => {
              await installPortalStoryReads(page, role);
              await openPortalStory(page, locale, role, "connections");
              await page
                .getByRole("button", {
                  name: t("tenant.connections.connect"),
                  exact: true,
                })
                .click();
              const dialog = page.getByRole("dialog", {
                name: t("tenant.setup.ariaLabel"),
              });
              await expect(dialog).toBeVisible();
              const geometry = await dialog
                .locator(":scope > .modal")
                .evaluate((surface) => {
                  const bounds = surface.getBoundingClientRect();
                  return {
                    horizontalOffset: Math.abs(
                      bounds.left + bounds.width / 2 - window.innerWidth / 2,
                    ),
                    verticalOffset: Math.abs(
                      bounds.top + bounds.height / 2 - window.innerHeight / 2,
                    ),
                  };
                });
              expect(geometry.horizontalOffset).toBeLessThanOrEqual(2);
              expect(geometry.verticalOffset).toBeLessThanOrEqual(2);
              await dialog
                .getByRole("button", { name: t("tenant.setup.actions.close") })
                .click();
              await expect(dialog).toBeHidden();
            });
          }
        }

        if (viewport === "tablet-820") return;

        for (const [view, operation, panelTitle, failure, tab] of [
          [
            "team",
            "TEAM_LIST",
            "teamsAdmin.title",
            "teamsAdmin.listFailed",
            "tenant.team.tabs.teams",
          ],
          [
            "settings",
            "MAILBOX_LIST",
            "mailboxes.title",
            "mailboxes.failed",
            "tenant.settings.sections.mailboxes",
          ],
        ] as const) {
          test(`tenant_owner ${operation} failure uses catalogue text`, async ({
            page,
          }, testInfo) => {
            await installPortalStoryReads(page, "tenant_owner");
            const rawError = "Could not load the administration records.";
            await page.route("**/api/inbox", (route) => {
              const request = route.request();
              if (
                request.method() !== "POST" ||
                request.postDataJSON().operation !== operation
              )
                return route.fallback();
              return route.fulfill({ status: 500, json: { error: rawError } });
            });
            await openPortalStory(page, locale, "tenant_owner", view);
            await page.getByRole("tab", { name: t(tab), exact: true }).click();
            const panel = page.getByRole("region", {
              name: t(panelTitle),
              exact: true,
            });
            const alert = panel.getByRole("alert");
            await expect(alert).toHaveText(t(failure));
            await expect(
              page.getByText(rawError, { exact: false }),
            ).toHaveCount(0);
            await panel.scrollIntoViewIfNeeded();
            await testInfo.attach(`${view}-load-error-${locale}-${viewport}`, {
              body: await captureViewport(page, alert),
              contentType: "image/png",
            });
          });
        }

        test("tenant_admin Groups selection, connection filter and Deliveries tabs keep target sizes and logical sides", async ({
          page,
        }) => {
          await installPortalStoryReads(page, "tenant_admin");
          await openPortalStory(page, locale, "tenant_admin", "groups");
          const checkbox = page
            .locator("#main-content .select-column input[type=checkbox]")
            .first();
          const box = (await readyBoundingBox(checkbox))!;
          const coarse = await page.evaluate(
            () => matchMedia("(any-pointer: coarse)").matches,
          );
          const minimum = coarse ? 44 : 24;
          expect(box.width).toBeGreaterThanOrEqual(minimum);
          expect(box.height).toBeGreaterThanOrEqual(minimum);

          const filter = page
            .locator("#main-content .toolbar .filter-select")
            .first();
          await expect(filter.locator("select")).toBeVisible();
          const sides = await readStableLayout(page, () =>
            filter.evaluate((label) => {
              const select = label.querySelector<HTMLElement>("select")!;
              const chevron = getComputedStyle(label, "::after");
              const selectStyle = getComputedStyle(select);
              const toolbar = label.parentElement!;
              const toolbarStyle = getComputedStyle(toolbar);
              return {
                chevronLeft: parseFloat(chevron.left),
                chevronRight: parseFloat(chevron.right),
                paddingLeft: parseFloat(selectStyle.paddingLeft),
                paddingRight: parseFloat(selectStyle.paddingRight),
                labelWidth: label.getBoundingClientRect().width,
                selectWidth: select.getBoundingClientRect().width,
                toolbarContent:
                  toolbar.clientWidth -
                  parseFloat(toolbarStyle.paddingLeft) -
                  parseFloat(toolbarStyle.paddingRight),
              };
            }),
          );
          const [chevronEnd, chevronStart] =
            direction === "rtl"
              ? [sides.chevronLeft, sides.chevronRight]
              : [sides.chevronRight, sides.chevronLeft];
          const [paddingEnd, paddingStart] =
            direction === "rtl"
              ? [sides.paddingLeft, sides.paddingRight]
              : [sides.paddingRight, sides.paddingLeft];
          expect(chevronEnd).toBeLessThan(chevronStart);
          expect(paddingEnd).toBeGreaterThan(paddingStart);
          if (viewport === "mobile-390") {
            expect(
              Math.abs(sides.labelWidth - sides.toolbarContent),
            ).toBeLessThanOrEqual(1);
            expect(
              Math.abs(sides.selectWidth - sides.labelWidth),
            ).toBeLessThanOrEqual(1);
          }

          await openPortalStory(page, locale, "tenant_admin", "deliveries");
          const tabs = page.getByRole("group", {
            name: t("tenant.deliveries.filterLabel"),
            exact: true,
          });
          await expect(tabs.getByRole("button").first()).toBeVisible();
          const strip = await readStableLayout(page, () =>
            tabs.evaluate((node) => {
              const style = getComputedStyle(node);
              return {
                overflowX: style.overflowX,
                overscroll: style.overscrollBehaviorX,
                paddingLeft: parseFloat(style.paddingLeft),
                paddingRight: parseFloat(style.paddingRight),
                buttonWidths: [...node.querySelectorAll("button")].map(
                  (button) => button.getBoundingClientRect().width,
                ),
                pageOverflow: document.documentElement.scrollWidth - innerWidth,
              };
            }),
          );
          expect(strip).toMatchObject({
            overflowX: "auto",
            overscroll: "contain",
          });
          const [tabEnd, tabStart] =
            direction === "rtl"
              ? [strip.paddingLeft, strip.paddingRight]
              : [strip.paddingRight, strip.paddingLeft];
          expect(tabEnd).toBeGreaterThan(tabStart);
          for (const width of strip.buttonWidths)
            expect(width).toBeGreaterThanOrEqual(minimum);
          expect(strip.pageOverflow).toBeLessThanOrEqual(1);
        });
      });
    }

    test("tenant_owner tall configuration dialog actions stay on screen at 200% zoom", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 842, height: 520 });
      await installPortalStoryReads(page, "tenant_owner");
      await openPortalStory(page, locale, "tenant_owner", "connections");
      await page.locator("html").evaluate((element) => {
        element.style.fontSize = "200%";
      });
      await page
        .getByRole("button", {
          name: t("tenant.connections.connect"),
          exact: true,
        })
        .click();
      const dialog = page.getByRole("dialog", {
        name: t("tenant.setup.ariaLabel"),
      });
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByRole("button", {
          name: t("tenant.setup.actions.continue"),
          exact: true,
        }),
      ).toBeVisible();
      const geometry = await dialog
        .locator(":scope > .modal")
        .evaluate((surface) => {
          const footer = surface.querySelector<HTMLElement>(
            ":scope > .modal-actions",
          );
          if (!footer) throw new Error("The modal action footer is missing.");
          const surfaceBounds = surface.getBoundingClientRect();
          const footerBounds = footer.getBoundingClientRect();
          return {
            contentOverflows: surface.scrollHeight > surface.clientHeight,
            footerTop: footerBounds.top,
            footerBottom: footerBounds.bottom,
            surfaceTop: surfaceBounds.top,
            surfaceBottom: surfaceBounds.bottom,
            viewportBottom: window.innerHeight,
          };
        });
      expect(
        geometry.contentOverflows,
        "the regression viewport must exercise a tall modal",
      ).toBe(true);
      expect(geometry.footerTop).toBeGreaterThanOrEqual(
        geometry.surfaceTop - 1,
      );
      expect(geometry.footerBottom).toBeLessThanOrEqual(
        geometry.surfaceBottom + 1,
      );
      expect(geometry.footerBottom).toBeLessThanOrEqual(
        geometry.viewportBottom,
      );
    });
  });
}
