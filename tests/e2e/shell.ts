import { expect, type Page } from "@playwright/test";
import { isLocale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";

const messages = async (page: Page) => {
  const lang = await page.locator("html").getAttribute("lang");
  if (!isLocale(lang)) throw new Error(`Unexpected page language: ${lang}`);
  return getMessages(lang) as Readonly<Record<string, string>>;
};

/** The address of a view: agents land in the Inbox, so their Home names its view. Settings opens a section on every width. */
export function viewPath(view: string, role: string) {
  if (view === "overview")
    return role === "agent" ? "/app?view=overview" : "/app";
  return view === "settings"
    ? "/app?view=settings&tab=general"
    : `/app?view=${view}`;
}

/** What each view is called in the search dialog. */
const VIEW_LABELS: Record<string, string> = {
  overview: "shell.place.home",
  inbox: "shell.place.inbox",
  library: "shell.place.automation",
  settings: "shell.place.settings",
  team: "shell.settings.people",
  support: "shell.settings.support",
  audit: "shell.settings.audit",
};

/** Opens a view in one step, by its link when the shell shows one, otherwise through the search dialog. */
export async function navigateToView(page: Page, view: string) {
  const link = page
    .locator(".app-shell nav")
    .locator(`a[href="/app?view=${view}"]`)
    .filter({ visible: true })
    .first();
  if (await link.isVisible()) return link.click();
  const copy = await messages(page);
  await page.keyboard.press("Control+K");
  const dialog = page.getByRole("dialog", {
    name: copy["tenant.quickJump.title"],
    exact: true,
  });
  await expect(dialog).toBeVisible();
  const label = copy[VIEW_LABELS[view] ?? `shell.view.${view}`]!;
  await dialog
    .getByRole("group", {
      name: copy["tenant.quickJump.group.views"],
      exact: true,
    })
    .getByRole("option")
    .filter({ has: page.locator("b").getByText(label, { exact: true }) })
    .click();
  await expect(dialog).toHaveCount(0);
}

/** The account page holds the workspace, language, appearance and sign-out. */
export async function openAccount(page: Page) {
  const copy = await messages(page);
  const heading = page.getByRole("heading", {
    level: 1,
    name: copy["shell.account"],
    exact: true,
  });
  if (await heading.isVisible()) return;
  await page
    .getByRole("button", { name: copy["shell.account"], exact: true })
    .click();
  await expect(heading).toBeVisible();
}

/** Phones show a back button; on wide screens the browser's own back does the same. */
export async function closeAccount(page: Page) {
  const copy = await messages(page);
  const back = page
    .getByRole("button", { name: copy["shell.back"], exact: true })
    .filter({ visible: true });
  if (await back.count()) await back.click();
  else await page.goBack();
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: copy["shell.account"],
      exact: true,
    }),
  ).toHaveCount(0);
}

export async function setTheme(page: Page, theme: "light" | "dark") {
  const copy = await messages(page);
  await openAccount(page);
  const option = page.getByRole("button", {
    name: copy[`account.${theme}`],
    exact: true,
  });
  await option.click();
  await expect(option).toHaveAttribute("aria-pressed", "true");
  await closeAccount(page);
}
