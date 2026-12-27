import { expect, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";

type Locale = "en" | "ar";

const translate = (locale: Locale) => createTranslator(getMessages(locale));

/** The row of one bot in the bot list. */
export const botRow = (page: Page, name: string) =>
  page
    .locator(".bot-list article")
    .filter({ has: page.getByText(name, { exact: true }) });

/** Opens a bot from the list; its steps show first. */
export async function openBot(page: Page, locale: Locale, name: string) {
  await botRow(page, name)
    .getByRole("button", {
      name: translate(locale)("botList.open", { name }),
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("heading", { level: 2, name, exact: true }),
  ).toBeVisible();
}

export async function openBotTab(
  page: Page,
  locale: Locale,
  tab: "steps" | "handover" | "versions",
) {
  const target = page.getByRole("tab", {
    name: translate(locale)(`botList.tabs.${tab}`),
    exact: true,
  });
  await target.click();
  await expect(target).toHaveAttribute("aria-selected", "true");
}

/** Chooses a version of the open bot in its Versions tab. */
export async function chooseBotVersion(
  page: Page,
  locale: Locale,
  version: number,
) {
  await openBotTab(page, locale, "versions");
  const choice = page.locator(".bot-versions").getByRole("button", {
    name: new RegExp(
      `^${translate(locale)("botList.version.number", { version: formatNumber(version, locale) })}`,
      "u",
    ),
  });
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
}

/** Back from an open bot to the list of bots. */
export async function closeBot(page: Page, locale: Locale) {
  await page
    .getByRole("button", { name: translate(locale)("botList.back") })
    .click();
  await expect(page.locator(".bot-list")).toBeVisible();
}

/** The conversation of case #10422 runs a bot version outside the catalog. */
export async function serveRetiredBotVersion(page: Page) {
  await page.route(
    "**/api/bot-flows/82000000-0000-4000-8000-000000000099",
    async (route) => {
      expect(route.request().method()).toBe("GET");
      await route.fulfill({
        json: {
          flow_version_id: "82000000-0000-4000-8000-000000000099",
          name: "Request status",
          state: "RETIRED",
          version: 1,
          definition: {
            schemaVersion: 1,
            startNodeId: "lookup",
            nodes: [
              {
                id: "lookup",
                type: "action",
                actionId: "order_lookup",
                input: {},
                onSuccess: "handoff",
                onFailure: "handoff",
              },
              { id: "handoff", type: "handoff", priority: "2 normal" },
            ],
          },
        },
      });
    },
  );
}
