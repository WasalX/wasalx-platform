import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import { languageTag } from "../../lib/i18n/locales";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../../lib/i18n/messages/en/index.ts";
import { interpolateMessage, pluralCategory } from "../../lib/i18n/translate";
import { expectInterfaceFont } from "./design-evidence.fixture";
import { computedContrast } from "./control-contrast";
import { journeyCapturePath } from "./journey-captures.mjs";
import { expectTokenColor, metaSignupJourney } from "./meta-signup.fixture";
import { captureViewport } from "./viewport-capture";
import { captureTableAtTablet } from "./tablet-table-capture";
import { expectNameStartsWithLabel } from "./label-in-name";

type ConnectionFixture = {
  returnsState: "ACTION_REQUIRED" | "PAUSED";
  caseWorkspaceState?: string;
  lastEventAt?: string;
};
type DashboardResponse = {
  data: {
    connections: Record<string, unknown>[];
    health?: Record<string, unknown>;
  };
};

export function registerConnectionListJourneys(
  locale: "en" | "ar",
  open: (page: Page, view: string) => Promise<void>,
) {
  const messages = locale === "ar" ? arabicMessages : englishMessages;
  const official = messages["tenant.connections.officialWhatsApp"];
  const localizedMethod = messages["tenant.connection.method.official"];
  const operations = "Operations line";
  const returns = "Returns desk";

  async function openList(
    page: Page,
    fixture: ConnectionFixture | null = {
      returnsState: "ACTION_REQUIRED",
    },
  ) {
    await page.route("**/api/dashboard", async (route) => {
      const response = await route.fetch();
      const body: DashboardResponse = await response.json();
      if (fixture) {
        const { connections } = body.data;
        const officialRow = connections.find((row) => row.name === operations);
        const returnsDesk = connections.find((row) => row.name === returns);
        if (!officialRow || !returnsDesk) {
          throw new Error("The two messaging connection fixtures are required");
        }
        Object.assign(officialRow, {
          provider: "META",
          provider_state: "AVAILABLE",
          webhook_state: "ACTIVE",
        });
        returnsDesk.state = fixture.returnsState;
        if (fixture.lastEventAt) returnsDesk.last_event_at = fixture.lastEventAt;
        if (fixture.caseWorkspaceState) {
          body.data.health = {
            ...body.data.health,
            zammad: { state: fixture.caseWorkspaceState },
          };
        }
      } else {
        body.data.connections = [];
      }
      await route.fulfill({ response, json: body });
    });
    await open(page, "connections");
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const panel = page.getByRole("region", {
      name: messages["tenant.connections.messagingTitle"],
      exact: true,
    });
    const table = panel.getByRole("table");
    if (fixture) {
      // The server-rendered dashboard starts with two linked devices.
      await expect(table.getByText(official, { exact: true })).toBeVisible();
    }
    return {
      rows: table.locator("tbody").getByRole("row"),
      search: panel.getByRole("textbox", {
        name: messages["tenant.connections.search"],
        exact: true,
      }),
      method: panel.getByRole("combobox", {
        name: messages["tenant.connections.filterMethod"],
        exact: true,
      }),
      state: panel.getByRole("combobox", {
        name: messages["tenant.connections.filterState"],
        exact: true,
      }),
      emptyTitle: panel.getByText(messages["tenant.connections.emptyTitle"], {
        exact: true,
      }),
      emptyBody: panel.getByText(messages["tenant.connections.emptyBody"], {
        exact: true,
      }),
    };
  }

  for (const theme of ["dark", "light"] as const) {
    test(`Owner captures connections and Meta signup in ${theme}`, async ({
      page,
    }, testInfo) => {
      const detailPath =
        "**/api/connections/12000000-0000-4000-8000-000000000002";
      await page.route(detailPath, async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: {
            ...(await response.json()),
            engine: "GOWS",
            state: "AWAITING_AUTH",
            provider_session_state: "AWAITING_AUTH",
            provider_state: "SCAN_QR_CODE",
            action_reason: null,
            latest_operation_id: "operation-ready",
            latest_operation_type: "RESTART",
            latest_operation_state: "SUCCEEDED",
            latest_operation_attempts: 1,
            latest_operation_created_at: "2026-01-01T00:00:00.000Z",
          },
        });
      });
      const pairingCode = "ABCD-1234";
      await page.route(`${detailPath}/auth/pairing-code`, (route) =>
        route.fulfill({ json: { code: pairingCode } }),
      );

      const { rows } = await openList(page);
      if (theme === "light") {
        await page
          .getByRole("button", {
            name: messages["tenant.theme.switchLight"],
            exact: true,
          })
          .click();
      }
      const application = page.locator('[data-application-ready="true"]');
      const capture = async (
        name: string,
        subject: Locator,
        ...details: Locator[]
      ) => {
        await expect(application).toHaveAttribute("data-locale", locale);
        await expect(application).toHaveCSS("color-scheme", theme);
        await captureViewport(page, subject, details, {
          path: journeyCapturePath(name, testInfo.project.name, theme, locale),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        });
      };
      const row = rows.filter({
        has: page.getByText(returns, { exact: true }),
      });
      const actionRequired = row.getByText(
        messages["tenant.status.actionRequired"],
        {
          exact: true,
        },
      );
      await actionRequired.scrollIntoViewIfNeeded();
      await expect(actionRequired).toBeInViewport();
      // The sidebar count of connections that need action is a number, not a copyable value.
      await expectInterfaceFont(locale, { count: page.locator(".sidebar nav em") });
      await expectTokenColor(
        page.getByRole("button", {
          name: messages["tenant.connections.connect"],
          exact: true,
        }),
        "backgroundColor",
        "--wx-color-accent-solid",
      );
      // Data services actions are secondary beside "Connect number", and on desktop they share one row.
      const dataActions = page.locator(".data-connections-actions");
      const [refreshData, addHttps] = [
        "routing.integrations.refresh",
        "routing.integrations.addHttps",
      ].map((key) =>
        dataActions.getByRole("button", {
          name: messages[key as keyof typeof messages],
          exact: true,
        }),
      );
      await expect(addHttps).toBeVisible();
      await page.mouse.move(0, 0);
      expect(
        await addHttps.evaluate((element) => getComputedStyle(element).backgroundColor),
        "Add HTTPS service is a secondary action",
      ).toBe(
        await refreshData.evaluate((element) => getComputedStyle(element).backgroundColor),
      );
      if (testInfo.project.name === "desktop") {
        const rows = await dataActions
          .getByRole("button")
          .evaluateAll((buttons) =>
            new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size,
          );
        expect(rows, "Data services actions share one row").toBe(1);
      }
      await capture("connections-list", row, actionRequired);
      await captureTableAtTablet(page, testInfo, {
        name: "connections-list",
        theme,
        locale,
        region: page.locator(".connection-table"),
      });

      await row.getByRole("button").click();
      const dialog = page.getByRole("dialog", {
        name: messages["tenant.connection.detailsLabel"],
      });
      await expect(
        dialog.getByRole("heading", {
          name: messages["tenant.connection.health.title"],
          exact: true,
        }),
      ).toBeVisible();
      // DESIGN.md caps dialogs at 520 px.
      expect(
        (await readyBoundingBox(dialog.locator(".connection-detail-shell")))!.width,
      ).toBeLessThanOrEqual(520);
      // The authorization state is a status badge whose label stays on one line.
      const authorization = dialog.locator(".connection-detail-authorization");
      const badge = authorization.locator(
        ".connection-detail-section-head > .status",
      );
      await expect(badge).toHaveText(messages["tenant.status.actionRequired"]);
      expect(
        await badge.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(
            [...element.childNodes].find(
              (node) => node.nodeType === Node.TEXT_NODE,
            )!,
          );
          return range.getClientRects().length;
        }),
      ).toBe(1);
      // Facts use at most two columns and the latest operation stacks on phones, so no value is cut.
      const columns = (target: Locator) =>
        target.evaluate(
          (element) =>
            getComputedStyle(element).gridTemplateColumns.split(" ").length,
        );
      expect(
        await columns(dialog.locator(".connection-detail-facts")),
      ).toBeLessThanOrEqual(2);
      const operation = dialog.locator(".connection-detail-operation");
      if (testInfo.project.name === "mobile-390") {
        expect(await columns(operation)).toBe(1);
      }
      for (const value of await dialog
        .locator(
          ".connection-detail-facts dd, .connection-detail-operation > span",
        )
        .all()) {
        expect(
          await value.evaluate(
            (element) => element.scrollWidth <= element.clientWidth,
          ),
        ).toBe(true);
      }
      const eyebrow = dialog.getByText(messages["tenant.connection.control"], { exact: true });
      await expectInterfaceFont(locale, { eyebrow });
      // WCAG 1.4.11: the off switch track reaches 3:1 on its surface, and its thumb 3:1 on the track.
      const initiation = dialog.getByRole("button", {
        name: messages["tenant.connection.sendPolicy.initiationToggle"],
        exact: true,
      });
      await expect(initiation).toHaveAttribute("aria-pressed", "false");
      expect(
        (await computedContrast(initiation, "background-color")).ratio,
        `off switch track contrast in ${theme}`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        (await computedContrast(initiation.locator("span"), "background-color")).ratio,
        `off switch thumb contrast in ${theme}`,
      ).toBeGreaterThanOrEqual(3);
      // The switch row sits in the card's own 16 px inset, aligned with its heading, with no box of its own.
      const policy = dialog.locator('section[aria-labelledby="waha-send-policy-title"]');
      const switchRow = policy.locator(".setting-row");
      await expect(switchRow).toHaveCSS("border-top-width", "0px");
      const startEdges = await Promise.all(
        [policy.locator("h3"), switchRow.locator("b")].map((target) =>
          target.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return getComputedStyle(element).direction === "rtl" ? box.right : box.left;
          }),
        ),
      );
      expect(Math.abs(startEdges[0]! - startEdges[1]!), "switch row inset").toBeLessThanOrEqual(1);
      await capture(
        "connection-detail",
        dialog.getByRole("heading", {
          name: messages["tenant.connection.health.title"],
          exact: true,
        }),
        dialog.locator(".connection-detail-facts"),
      );

      // QR and pairing are one method choice: the chosen one shows the selected state.
      const methods = authorization
        .locator(
          ".connection-detail-auth-step > .connection-detail-authorization-actions",
        )
        .first();
      const methodButtons = methods.getByRole("button");
      await expect(methodButtons).toHaveCount(2);
      const pairingMethod = methods.getByRole("button", {
        name: messages["tenant.connection.authorization.pairing.useInstead"],
        exact: true,
      });
      await expect(methodButtons.first()).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(pairingMethod).toHaveAttribute("aria-pressed", "false");
      await pairingMethod.click();
      await expect(pairingMethod).toHaveAttribute("aria-pressed", "true");
      await expect(methodButtons.first()).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      await expectTokenColor(
        pairingMethod,
        "borderTopColor",
        "--wx-color-accent",
      );
      if (testInfo.project.name === "mobile-390") {
        // At phone width both choices stack at the full, equal width of their row.
        const widths = await methods.evaluate((element) => {
          const style = getComputedStyle(element);
          const inner =
            element.getBoundingClientRect().width -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight);
          return [
            inner,
            ...[...element.children].map(
              (child) => child.getBoundingClientRect().width,
            ),
          ].map(Math.round);
        });
        expect(new Set(widths).size, widths.join(", ")).toBe(1);
      }
      await dialog
        .getByRole("textbox", {
          name: messages["tenant.connection.authorization.pairing.number"],
          exact: true,
        })
        .fill("+12025550131");
      await dialog
        .getByRole("button", {
          name: messages["tenant.connection.authorization.pairing.request"],
          exact: true,
        })
        .click();
      const code = dialog.getByText(pairingCode, { exact: true });
      await expect(code).toBeVisible();
      // The code keeps its letter spacing in Arabic, and the instruction is given once.
      expect(
        await code.evaluate(
          (element) => parseFloat(getComputedStyle(element).letterSpacing) || 0,
        ),
      ).toBeGreaterThan(0);
      const instruction =
        locale === "ar" ? "ما دام صالحًا" : "while it remains current";
      expect(
        (await authorization.innerText()).split(instruction).length - 1,
      ).toBe(1);
      await code.scrollIntoViewIfNeeded();
      await expectInterfaceFont(locale, { eyebrow });
      // The pairing code is a value the operator copies, so it stays mono.
      expect(await code.evaluate((element) => getComputedStyle(element).fontFamily)).toMatch(/mono/iu);
      await capture("connection-authorization", code, pairingMethod);

      await metaSignupJourney(page, locale, "tenant_owner", testInfo, capture);
    });
  }

  test("Messaging connections keep each row's state and details on screen", async ({
    page,
  }, testInfo) => {
    const { rows } = await openList(page, {
      returnsState: "ACTION_REQUIRED",
      caseWorkspaceState: "FAILED",
    });
    await expect(rows).toHaveCount(2);
    // The sidebar link's name starts with its visible label and count, then says they need action (#1486).
    // Phones keep the sidebar behind the Menu button, out of the accessibility tree.
    if (testInfo.project.name !== "mobile-390") {
      const connectionsLink = page
        .getByRole("navigation", {
          name: messages["tenant.navigation.primary"],
          exact: true,
        })
        .locator('a[href="/app?view=connections"]');
      // Only the Returns desk needs action, so the badge and name say one, in the form the plural rule picks.
      const actionCount = formatNumber(1, locale);
      await expect(connectionsLink.locator("em")).toHaveText(actionCount);
      await expectNameStartsWithLabel(
        connectionsLink,
        `${messages["tenant.navigation.connections"]} ${actionCount}`,
      );
      await expect(connectionsLink).toHaveAccessibleName(
        interpolateMessage(
          messages[
            `tenant.navigation.connectionsNeedAction.${pluralCategory(locale, 1)}`
          ],
          { count: actionCount },
        ),
      );
    }
    const panel = page.getByRole("region", {
      name: messages["tenant.connections.messagingTitle"],
      exact: true,
    });
    const rowFor = (name: string) =>
      rows.filter({ has: page.getByText(name, { exact: true }) });

    if (testInfo.project.name === "mobile-390") {
      // Phones stack each row, so nothing hides behind a sideways scroll.
      const scroll = panel.locator(".table-scroll");
      await expect(scroll.locator(".table-scroll-cue")).toBeHidden();
      expect(
        await scroll.evaluate(
          (region) => region.scrollWidth - region.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);
      for (const name of [operations, returns]) {
        const row = rowFor(name);
        // Scroll the page only; scrollIntoView would also scroll the table sideways.
        await row.evaluate((element) =>
          window.scrollTo(
            0,
            element.getBoundingClientRect().top + window.scrollY - 120,
          ),
        );
        await expect(row.locator(".status")).toBeInViewport({ ratio: 1 });
        const details = row.getByRole("button", {
          name: messages["tenant.connections.viewNamed"].replace("{name}", name),
          exact: true,
        });
        await expect(details).toBeInViewport({ ratio: 1 });
        await expectNameStartsWithLabel(details, messages["tenant.actions.viewDetails"]);
      }
    }

    // The avatar shows the connection's own initial, not its method's.
    for (const name of [operations, returns]) {
      await expect(rowFor(name).locator(".provider-logo")).toHaveText(
        Array.from(name)[0]!,
      );
    }

    // The search field shows the shared line icon, never a text glyph.
    const search = panel.locator(".search");
    await expect(search.locator(":scope > svg.marketing-icon")).toHaveCount(1);
    await expect(search.locator(":scope > svg.marketing-icon")).toHaveCSS(
      "width",
      "16px",
    );
    await expect(search).not.toContainText("⌕");

    // The footer's second line explains its first instead of repeating it.
    const health = page.locator(".system-health");
    await expect(health.locator("b")).toHaveText(
      messages["tenant.health.coreAttention"],
    );
    await expect(health.locator("small")).toHaveText(
      messages["tenant.notifications.caseAttentionBody"],
    );

    // On desktop the signed-in name stays on one line and ends in an ellipsis when long;
    // the full name stays in the element's text and its title.
    if (testInfo.project.name === "desktop") {
      const name = page.locator(".profile b");
      await expect(name).toBeVisible();
      await expect(name).toHaveCSS("white-space", "nowrap");
      await expect(name).toHaveCSS("text-overflow", "ellipsis");
      expect(
        await name.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
        }),
        "the signed-in name is one line",
      ).toBe(1);
      const fullName = (await name.textContent())!;
      expect(fullName.length).toBeGreaterThan(0);
      await expect(name).toHaveAttribute("title", fullName);
      await expect(
        page.getByRole("group", { name: messages["tenant.profile.signedIn"], exact: true }),
      ).toContainText(fullName);
    }

    // A working number whose routing is held shows one tone for its badge and its note.
    const held = rowFor(operations);
    const holdNote =
      messages["tenant.connection.guidance.metaRoutingHeld.title"];
    await expect(held.getByText(holdNote, { exact: true })).toBeVisible();
    await expect(held.locator(".status")).toHaveText(
      messages["tenant.status.working"],
    );
    const application = page.locator('[data-application-ready="true"]');
    for (const theme of ["dark", "light"] as const) {
      if (theme === "light") {
        await page
          .getByRole("button", {
            name: messages["tenant.theme.switchLight"],
            exact: true,
          })
          .click();
      }
      await expect(application).toHaveCSS("color-scheme", theme);
      await expect
        .poll(() =>
          held
            .evaluate((row, text) => {
              const badge = row.querySelector(".status")!;
              const note = [...row.querySelectorAll("small")].find(
                (element) => element.textContent === text,
              )!;
              return [
                getComputedStyle(badge).color,
                getComputedStyle(note).color,
              ];
            }, holdNote)
            .then(([badge, note]) => badge === note),
        )
        .toBe(true);
    }
  });

  test.describe("Connections in the operator's browser time zone", () => {
    const timeZone = "America/New_York";
    test.use({ timezoneId: timeZone });

    test("list, health and operation timestamps show the local time across midnight", async ({
      page,
    }) => {
      const heartbeat = "2026-11-28T23:30:00.000Z";
      const lastEvent = "2026-11-28T23:45:00.000Z";
      const requested = "2026-11-29T00:15:00.000Z";
      const format = new Intl.DateTimeFormat(languageTag(locale), {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone,
      });
      await page.clock.setFixedTime(new Date("2026-11-29T00:30:00.000Z"));
      await page.route(
        "**/api/connections/12000000-0000-4000-8000-000000000002",
        async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            response,
            json: {
              ...(await response.json()),
              state: "PAUSED",
              last_heartbeat_at: heartbeat,
              last_provider_event_at: lastEvent,
              latest_operation_id: "synthetic-pause",
              latest_operation_type: "PAUSE",
              latest_operation_state: "SUCCEEDED",
              latest_operation_created_at: requested,
            },
          });
        },
      );
      const { rows } = await openList(page, {
        returnsState: "PAUSED",
        lastEventAt: lastEvent,
      });
      const row = rows.filter({ hasText: returns });
      const listTime = row.locator("time");
      await expect(listTime).toHaveAttribute("datetime", lastEvent);
      await expect(listTime).toHaveAttribute("title", format.format(new Date(lastEvent)));
      await row
        .getByRole("button", {
          name: messages["tenant.connections.viewNamed"].replace("{name}", returns),
        })
        .click();

      const dialog = page.getByRole("dialog", {
        name: messages["tenant.connection.detailsLabel"],
      });
      for (const instant of [heartbeat, lastEvent, requested]) {
        const timestamp = dialog.locator(`time[datetime="${instant}"]`);
        await expect(timestamp).toBeVisible();
        await expect(timestamp).toHaveAttribute("title", format.format(new Date(instant)));
      }
    });
  });

  test("Messaging connections shows the empty state with zero connections", async ({
    page,
  }) => {
    const { rows, emptyTitle, emptyBody } = await openList(page, null);
    await expect(rows).toHaveCount(0);
    await expect(emptyTitle).toBeVisible();
    await expect(emptyBody).toBeVisible();
  });

  for (const [label, query, expected] of [
    ["number", "12025550101", returns],
    ["localized method", localizedMethod, operations],
  ]) {
    test(`Messaging connections search by ${label} shows the matching number`, async ({
      page,
    }) => {
      const { rows, search } = await openList(page);
      await expect(rows).toHaveCount(2);
      await search.fill(query);
      await expect(rows).toHaveCount(1);
      await expect(rows.getByText(expected, { exact: true })).toBeVisible();
    });
  }

  test("Messaging connections search with no match shows the empty state", async ({
    page,
  }) => {
    const { rows, search, emptyTitle, emptyBody } = await openList(page);
    await expect(rows).toHaveCount(2);
    await search.fill("000000");
    await expect(rows).toHaveCount(0);
    await expect(emptyTitle).toBeVisible();
    await expect(emptyBody).toBeVisible();
  });

  test("Messaging connections method filter shows only official numbers", async ({
    page,
  }) => {
    const { rows, method } = await openList(page);
    await expect(rows).toHaveCount(2);
    await method.selectOption({ label: official });
    await expect(rows).toHaveCount(1);
    await expect(rows.getByText(operations, { exact: true })).toBeVisible();
  });

  test("Messaging connections state filter shows only working numbers", async ({
    page,
  }) => {
    const { rows, state } = await openList(page);
    await expect(rows).toHaveCount(2);
    await state.selectOption({ label: messages["tenant.status.working"] });
    await expect(rows).toHaveCount(1);
    await expect(rows.getByText(operations, { exact: true })).toBeVisible();
  });

  test("Messaging connections restores all rows when the selected state disappears", async ({
    page,
  }) => {
    const fixture: ConnectionFixture = { returnsState: "ACTION_REQUIRED" };
    const { rows, state } = await openList(page, fixture);
    await state.selectOption({
      label: messages["tenant.status.actionRequired"],
    });
    await expect(rows).toHaveCount(1);
    await expect(rows.getByText(returns, { exact: true })).toBeVisible();

    fixture.returnsState = "PAUSED";
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const previousState = state.locator('option[value="ACTION_REQUIRED"]');
    await expect(previousState).toHaveCount(0);
    const allStates = messages["tenant.connections.allStates"];
    await expect(state.locator("option:checked")).toHaveText(allStates);
    await expect(rows).toHaveCount(2);
    await expect(rows.getByText(operations, { exact: true })).toBeVisible();
    await expect(rows.getByText(returns, { exact: true })).toBeVisible();
  });
}
