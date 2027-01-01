import { expect, test } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { textDirection } from "../../lib/i18n/locales.ts";
import { mailboxStepUp } from "../../app/email-setup/oauth.ts";

for (const locale of ["en", "ar"] as const) {
  const messages = getMessages(locale);
  const story = locale === "ar" ? "arabic" : "english";
  const url = `/iframe.html?id=product-administration--mailbox-settings-${story}&viewMode=story&globals=a11y.manual:!true`;
  test(`enroll an inactive mailbox and step up without exposing credentials (${locale})`, async ({
    page,
  }) => {
    if (locale === "ar")
      await page.setViewportSize({ width: 390, height: 844 });
    const provider = locale === "ar" ? "microsoft_365" : "google_workspace";
    const email = "care@example.invalid";
    const config = { email, name: "Synthetic accounts", team_id: "3" };
    const row = {
      id: "45",
      version: "f".repeat(64),
      config,
      active: false,
      editable: false,
      oauth_provider: provider,
      inbound_credential_configured: false,
      outbound_credential_configured: false,
      verification: "NOT_VERIFIED",
    };
    const writes: unknown[] = [];
    const starts: unknown[] = [];
    let supported = false;
    await page.route("**/api/inbox", async (route) => {
      const { operation, input } = route.request().postDataJSON();
      switch (operation) {
        case "MAILBOX_LIST":
          return route.fulfill({
            json: {
              items: writes.length ? [row] : [],
              next_cursor: null,
              can_create: true,
              mail_ready: true,
              ...(supported ? { oauth_providers: [provider] } : {}),
            },
          });
        case "MAILBOX_CREATE":
          writes.push(input);
          return route.fulfill({
            json: { state: "APPLIED", mailbox_id: row.id },
          });
        case "MAILBOX_SHOW":
          expect(input).toEqual({ mailbox_id: row.id });
          return route.fulfill({ json: row });
        default:
          throw new Error("Unexpected mailbox operation");
      }
    });
    await page.route("**/api/mailbox-oauth/start", async (route) => {
      const request = route.request();
      expect(request.method()).toBe("POST");
      expect(request.headers()["x-wasalx-csrf"]).toBe("synthetic");
      starts.push(request.postDataJSON());
      return route.fulfill({
        status: 403,
        json: { code: "REAUTHENTICATION_REQUIRED", error: "RAW_ERROR" },
      });
    });
    const main = page.getByRole("main");
    const button = (name: string) =>
      main.getByRole("button", { name, exact: true });
    const method = main.getByRole("combobox", {
      name: messages["emailSetup.method"],
    });
    const address = main.getByRole("textbox", {
      name: messages["mailboxes.address"],
      exact: true,
    });
    const passwords = main.locator('input[type="password"]');
    const create = button(messages["mailboxes.create"]);
    const save = button(messages["mailboxes.saveDraft"]);
    await page.goto(url);
    await expect(main).toHaveCSS("direction", textDirection(locale));
    await create.click();
    await expect(passwords).toHaveCount(2);
    await expect(method).toHaveCount(0);
    supported = true;
    await page.reload();
    await create.click();
    await expect(method.locator("option")).toHaveCount(2);
    await passwords.first().fill("synthetic-draft");
    await method.selectOption(provider);
    await expect(passwords).toHaveCount(0);
    await method.selectOption("");
    await expect(passwords.first()).toHaveValue("");
    await method.selectOption(provider);
    await save.click();
    await expect(address).toBeFocused();
    expect(writes).toEqual([]);
    await address.fill(email);
    await main
      .getByRole("combobox", { name: messages["mailboxes.team"], exact: true })
      .selectOption("3");
    await save.click();
    const authorize = button(messages["emailSetup.authorize"]);
    await expect(authorize).toBeEnabled();
    expect(writes).toEqual([
      {
        config: { ...config, oauth_provider: provider },
        operation_id: expect.any(String),
      },
    ]);
    expect(starts).toEqual([]);
    await expect(method).toHaveCount(0);
    await expect(save).toHaveCount(0);
    await expect(passwords).toHaveCount(0);
    await expect(address).toBeDisabled();
    await expect(
      main.getByText(messages["emailSetup.inactive"], { exact: true }),
    ).toBeVisible();
    await expect(button(messages["mailboxes.activate"])).toHaveCount(0);
    await authorize.click();
    const stepUp = main.getByRole("link", {
      name: messages["tenant.privacy.action.reauthenticate"],
    });
    await expect(stepUp).toHaveAttribute("href", mailboxStepUp);
    await expect(stepUp).toBeFocused();
    expect(starts).toEqual([{ provider, mailboxId: row.id }]);
    await expect(main).not.toContainText("RAW_ERROR");
    await expect(main).not.toContainText(messages["mailboxes.failed"]);
    await expect(authorize).toBeDisabled();
    await expect(
      main.getByText(messages["emailSetup.inactive"], { exact: true }),
    ).toBeVisible();
  });
}
