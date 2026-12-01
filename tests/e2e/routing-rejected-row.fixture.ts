import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";

const now = new Date("2026-11-29T00:00:00.000Z");
const routing = "/api/client-routing";

async function readRoutingCatalog(request: APIRequestContext) {
  const response = await request.get(routing + "/catalog?limit=25");
  expect(response.ok()).toBe(true);
  return (await response.json()).items as Array<{
    id: string;
    version: number;
    state: string;
    revision: number;
    snapshot_sha256: string;
  }>;
}

export function registerRoutingRejectedRowJourney(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));

  const newDraft = async (page: Page) => {
    await page
      .getByRole("button", { name: t("routing.versions.new"), exact: true })
      .click();
    const editor = page.locator("form").filter({
      has: page.getByRole("heading", { name: t("routing.editor.title") }),
    });
    await expect(editor).toBeVisible();
    return editor;
  };

  test("rejects a malformed routing draft and names the rejected client row", async ({
    page,
    request,
  }) => {
    await page.clock.setFixedTime(now);
    const before = await readRoutingCatalog(request);
    const writes: string[] = [];
    page.on("request", (attempt) => {
      if (
        attempt.method() === "POST" &&
        new URL(attempt.url()).pathname === routing
      )
        writes.push(attempt.url());
    });
    await open(page, "routing");
    const editor = await newDraft(page);
    await editor
      .getByLabel(t("routing.editor.versionName"))
      .fill("Synthetic invalid draft");
    await editor
      .getByText(t("routing.editor.advancedClient"), { exact: true })
      .first()
      .click();
    const rejectedRow = "synthetic-rejected-client";
    await editor
      .getByLabel(t("routing.editor.clientId"), { exact: true })
      .first()
      .fill(rejectedRow);
    const group = editor
      .getByRole("group", { name: t("routing.editor.matchValues") })
      .first();
    await group
      .getByRole("button", { name: t("routing.editor.addMatch") })
      .click();
    const matcher = group.locator(".routing-matcher-row").last();
    await matcher.getByLabel(t("routing.editor.type")).selectOption("EMAIL");
    await matcher.getByLabel(t("routing.editor.value")).fill("invalid-email");
    await editor
      .getByRole("button", { name: t("routing.editor.create"), exact: true })
      .click();
    const error = editor.getByRole("alert");
    await expect(error).toBeVisible();
    expect(writes).toEqual([]);
    expect(await readRoutingCatalog(request)).toEqual(before);
    await expect(error).toContainText(rejectedRow);
  });
}
