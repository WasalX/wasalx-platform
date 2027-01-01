import { expect, test, type Locator } from "@playwright/test";
import { languageTag, type Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { deadlineMessages } from "../../lib/i18n/messages/privacy-deadline.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { openSettingsSection } from "./tenant-view-ready";

const requests = "/api/privacy/requests";
const completed = `${requests}/72000000-0000-4000-8000-000000000001`;
const held = `${requests}/72000000-0000-4000-8000-000000000002`;
const retryable = `${requests}/72000000-0000-4000-8000-000000000003`;

async function expectFits(dialog: Locator) {
  await expect(dialog).toBeVisible();
  expect(
    await dialog
      .locator(".modal")
      .evaluate(
        (element) =>
          element.scrollWidth <= element.clientWidth &&
          element.getBoundingClientRect().right <= window.innerWidth &&
          element.getBoundingClientRect().left >= 0,
      ),
  ).toBe(true);
}

export function registerPrivacyDeadlineJourneys(locale: Locale, role: string) {
  const t = createTranslator(getMessages(locale));
  const extensionCopy = deadlineMessages[locale];
  const action = extensionCopy("tenant.privacy.extension.action");
  const historyTitle = extensionCopy("tenant.privacy.extension.history");
  const reason =
    locale === "ar" ? "بانتظار مراجعة المستندات" : "Awaiting document review";
  const data = { extensionDays: 7, reason };
  if (role === "auditor") {
    test("auditors see deadline changes without private reasons and cannot extend", async ({
      page,
    }) => {
      const panel = await openSettingsSection(page, "privacy");
      const response = page.waitForResponse(
        (r) => new URL(r.url()).pathname === held,
      );
      await panel
        .locator('[aria-labelledby="privacy-requests-title"]')
        .getByRole("button")
        .filter({ hasText: t("tenant.privacy.scope.case") })
        .click();
      const detail = await (await response).json();
      expect(detail.extensions).toEqual([
        expect.objectContaining({ extension_days: 5, reason: null }),
      ]);
      const reader = page.getByRole("dialog", {
        name: t("tenant.privacy.detail.title"),
      });
      await expect(
        reader.getByRole("region", { name: historyTitle }),
      ).toBeVisible();
      await expect(reader).not.toContainText(
        "Synthetic extension pending legal review",
      );
      await expect(reader.getByRole("button", { name: action })).toHaveCount(0);
      const denied = await page.request.post(`${held}/extend`, {
        headers: { "idempotency-key": crypto.randomUUID() },
        data,
      });
      expect(denied.status()).toBe(403);
      expect((await (await page.request.get(held)).json()).due_at).toBe(
        detail.due_at,
      );
    });
  }

  if (role !== "tenant_admin") return;
  test("extend a privacy deadline once and read back its history after reload", async ({
    page,
  }) => {
    const panel = await openSettingsSection(page, "privacy");
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    const reader = page.getByRole("dialog", {
      name: t("tenant.privacy.detail.title"),
    });
    const extend = reader.getByRole("button", { name: action });
    const deadline = reader.locator(".privacy-detail-facts time");
    await panel.getByRole("button", { name: /ABC1234567/u }).click();
    await expect(deadline).toBeVisible();
    await expect(extend).toHaveCount(0);
    await page.keyboard.press("Escape");
    const rejected = await page.request.post(`${completed}/extend`, {
      headers: { "idempotency-key": crypto.randomUUID() },
      data,
    });
    expect(rejected.status()).toBe(400);
    const open = panel.getByRole("button", { name: /12025550100/u });
    await open.click();
    await expect(deadline).toBeVisible();
    const before = await deadline.getAttribute("datetime");
    const after = new Date(
      Date.parse(before!) + data.extensionDays * 86_400_000,
    ).toISOString();
    await extend.click();
    const editor = page.getByRole("dialog", { name: action, exact: true });
    await expectFits(editor);
    const days = editor.getByRole("spinbutton", {
      name: extensionCopy("tenant.privacy.extension.days"),
    });
    const note = editor.getByRole("textbox", {
      name: t("tenant.privacy.table.reason"),
    });
    const submit = editor.getByRole("button", { name: action });
    await days.fill("31");
    await note.fill("ab");
    await submit.click();
    await expect(days).toBeFocused();
    await expect(note).toHaveAttribute("aria-invalid", "true");
    await days.fill(String(data.extensionDays));
    await note.fill(reason);
    const written = page.waitForResponse(
      (r) => new URL(r.url()).pathname === `${retryable}/extend`,
    );
    await submit.click();
    const response = await written;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual(data);
    const key = response.request().headers()["idempotency-key"];
    expect(key).toBeTruthy();
    expect(key).not.toContain(reason);
    await expect(
      reader.getByText(extensionCopy("tenant.privacy.extension.saved")),
    ).toBeVisible();
    const history = reader.getByRole("region", { name: historyTitle });
    const localTime = await page.evaluate(
      ({ date, language }) =>
        new Intl.DateTimeFormat(language, {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date(date)),
      { date: after, language: languageTag(locale) },
    );
    const verify = async () => {
      await expect(deadline).toHaveText(localTime);
      await expect(history.getByRole("listitem")).toHaveCount(1);
      await expect(history.getByText(reason, { exact: true })).toBeVisible();
      await expect(history.locator("time").first()).toHaveAttribute(
        "datetime",
        before!,
      );
      await expect(history.locator("time").nth(1)).toHaveAttribute(
        "datetime",
        after,
      );
      await expectFits(reader);
    };
    await verify();
    const replay = await page.request.post(`${retryable}/extend`, {
      headers: { "idempotency-key": key },
      data,
    });
    expect(await replay.json()).toMatchObject({
      duplicate: true,
      due_at: after,
    });
    const conflict = await page.request.post(`${retryable}/extend`, {
      headers: { "idempotency-key": key },
      data: { ...data, extensionDays: 8 },
    });
    expect(conflict.status()).toBe(409);
    await page.reload();
    await open.click();
    await verify();
  });
}
