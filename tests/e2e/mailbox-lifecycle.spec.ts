import { expect, test, type Locator, type Page } from "@playwright/test";
import { localeMetadata } from "../../lib/i18n/locales";
import { getMessages, type MessageKey } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import type {
  MailboxConfig,
  MailboxOperation,
  MailboxRow,
} from "../../lib/mailbox-contract";
import {
  adminFixture,
  syntheticCredentials,
} from "../helpers/admin-bridge-fixture.mjs";
import {
  emailMatcherTitle,
  journeyCapturePath,
  mailboxJourneyViewports,
  mailboxLifecycleTitle,
  mailboxRecoveryTitle,
} from "./journey-captures.mjs";
import { waitForTenantView } from "./tenant-view-ready";
import { captureViewport } from "./viewport-capture";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const t = createTranslator(getMessages(locale));
const mailboxUrl = "/app?view=settings&tab=mailboxes";
const routingPath = "/api/client-routing";
const email = "delivery@example.invalid";
const config: MailboxConfig = {
  email,
  name: "Synthetic delivery mailbox",
  team_id: "2",
  inbound: {
    host: "imap.example.invalid",
    port: 993,
    security: "TLS",
    user: email,
    folder: "INBOX",
  },
  outbound: {
    host: "smtp.example.invalid",
    port: 587,
    security: "STARTTLS",
    user: email,
  },
};

type AdminFixture = ReturnType<typeof adminFixture>;
type Theme = "light" | "dark";

async function openMailbox(page: Page, fixture: AdminFixture) {
  await fixture.install(
    page,
    (operation, input) =>
      operation.startsWith("MAILBOX_") ||
      (operation === "TEAM_LIST" && input.limit === 100),
  );
  await page.goto(mailboxUrl);
  const main = await waitForTenantView(page, "settings");
  const panel = main.getByRole("region", {
    name: t("mailboxes.title"),
    exact: true,
  });
  const button = (key: MessageKey) =>
    panel.getByRole("button", { name: t(key), exact: true });
  const field = (key: MessageKey, scope = panel) =>
    scope.getByLabel(t(key), { exact: true });
  const row = (address: string) =>
    panel.getByRole("listitem").filter({
      has: page.getByText(address, { exact: true }),
    });
  const select = (address: string) => row(address).getByRole("button").click();
  const text = (key: MessageKey) => panel.getByText(t(key), { exact: true });
  return { panel, button, field, row, select, text };
}

async function applyThemeAndCheckLocale(page: Page, theme: Theme) {
  if (theme === "light") {
    await page
      .getByRole("button", { name: t("tenant.theme.switchLight"), exact: true })
      .click();
  }
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    localeMetadata[locale].direction,
  );
  await expect(page.locator('[data-application-ready="true"]')).toHaveCSS(
    "color-scheme",
    theme,
  );
}

function inboxResponse(
  page: Page,
  operation: MailboxOperation,
  before?: string,
) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/inbox" &&
      response.request().method() === "POST" &&
      response.request().postDataJSON()?.operation === operation &&
      (before === undefined ||
        response.request().postDataJSON().input.before === before),
  );
}

async function mailboxReadback(
  action: Locator,
  page: Page,
  expected: Partial<MailboxRow>,
) {
  const [response] = await Promise.all([
    inboxResponse(page, "MAILBOX_SHOW"),
    action.click(),
  ]);
  expect(response.ok()).toBe(true);
  const mailbox: MailboxRow = await response.json();
  expect(mailbox).toMatchObject(expected);
  return mailbox;
}

async function completeVerification(page: Page, signature: Locator) {
  // The status refresh listener is reinstalled when the verification write settles.
  await expect(signature).toBeEnabled();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const [response] = await Promise.all([
    inboxResponse(page, "MAILBOX_VERIFY_STATUS"),
    page.evaluate(() => window.dispatchEvent(new Event("focus"))),
  ]);
  expect(response.ok()).toBe(true);
  return response.json() as Promise<MailboxRow>;
}

for (const theme of ["light", "dark"] as const) {
  test.describe(theme, () => {
    test.beforeEach(async ({ page }) => {
      await page.clock.setFixedTime(new Date("2026-11-29T00:00:00.000Z"));
    });

    test(`${mailboxLifecycleTitle} in ${theme}`, async ({ page }, testInfo) => {
      const fixture = adminFixture();
      const seeded = fixture.mailboxes.splice(0);
      fixture.control.setupReady = false;
      const { panel, button, field, row, select, text } = await openMailbox(
        page,
        fixture,
      );
      const capture = (
        name: string,
        subject: Locator,
        details: Locator[] = [],
      ) =>
        captureViewport(page, subject, details, {
          path: journeyCapturePath(
            name,
            mailboxJourneyViewports[testInfo.project.name],
            theme,
            locale,
          ),
        });
      const create = button("mailboxes.create");
      const more = button("mailboxes.more");
      const activate = button("mailboxes.activate");
      const save = button("mailboxes.saveDraft");
      const signature = button("mailboxes.signature");
      const address = field("mailboxes.address");

      await applyThemeAndCheckLocale(page, theme);
      await expect(text("mailboxes.empty")).toBeVisible();
      await expect(more).toHaveCount(0);
      await expect(create).toBeEnabled();
      await capture("mailbox-empty", text("mailboxes.empty"), [create]);

      await create.click();
      await address.fill(email);
      await field("mailboxes.name").fill(config.name);
      await field("mailboxes.team").selectOption(config.team_id);
      for (const direction of ["inbound", "outbound"] as const) {
        const group = panel.getByRole("group", {
          name: t(`mailboxes.${direction}`),
          exact: true,
        });
        const settings = config[direction];
        await field("mailboxes.host", group).fill(settings.host);
        await field("mailboxes.port", group).fill(String(settings.port));
        await field("mailboxes.security", group).selectOption(
          settings.security,
        );
        await field("mailboxes.user", group).fill(settings.user);
        await group
          .locator('input[type="password"]')
          .fill(syntheticCredentials[direction]);
      }
      await field("mailboxes.folder").fill(config.inbound.folder);
      const created = await mailboxReadback(save, page, {
        config,
        version: "1",
        active: false,
        verification: "NOT_VERIFIED",
        inbound_credential_configured: true,
        outbound_credential_configured: true,
      });
      await expect(panel.locator('input[type="password"]').first()).toHaveValue(
        "",
      );
      await expect(panel.locator('input[type="password"]').last()).toHaveValue(
        "",
      );
      await expect(activate).toBeDisabled();

      fixture.control.verification = "UNKNOWN";
      const started = await mailboxReadback(button("mailboxes.verify"), page, {
        id: created.id,
        verification: "RUNNING",
        verification_version: null,
      });
      const unknown = await completeVerification(page, signature);
      expect(unknown).toMatchObject({
        id: created.id,
        verification: "UNKNOWN",
        verification_operation_id: started.verification_operation_id,
      });
      await expect(button("mailboxes.recheck")).toBeVisible();
      await expect(row(email)).toContainText(
        t("mailboxes.verification.UNKNOWN"),
      );
      await expect(activate).toBeDisabled();

      fixture.control.verification = "VERIFIED";
      const rechecked = await mailboxReadback(
        button("mailboxes.recheck"),
        page,
        {
          id: created.id,
          verification: "RUNNING",
        },
      );
      expect(rechecked.verification_operation_id).not.toBe(
        started.verification_operation_id,
      );
      const verified = await completeVerification(page, signature);
      expect(verified).toMatchObject({
        id: created.id,
        verification: "VERIFIED",
        verification_operation_id: rechecked.verification_operation_id,
        verification_version: created.version,
      });
      await expect(row(email)).toContainText(
        t("mailboxes.verification.VERIFIED"),
      );
      await expect(button("mailboxes.recheck")).toHaveCount(0);
      await expect(text("mailboxes.templateReview")).toBeVisible();
      await expect(activate).toBeDisabled();
      expect(fixture.writes.map(({ operation }) => operation)).toEqual([
        "MAILBOX_CREATE",
        "MAILBOX_VERIFY_START",
        "MAILBOX_VERIFY_RECHECK",
      ]);
      await capture(
        "mailbox-activation-blocked",
        text("mailboxes.templateReview"),
        [row(email)],
      );

      fixture.control.setupReady = true;
      await page.reload();
      await select(email);
      await expect(address).toHaveValue(email);
      await expect(text("mailboxes.templateReview")).toHaveCount(0);
      await mailboxReadback(activate, page, {
        id: created.id,
        config,
        active: true,
      });
      await expect(address).toBeDisabled();
      await mailboxReadback(button("mailboxes.pause"), page, {
        id: created.id,
        config,
        active: false,
      });
      await expect(address).toBeEnabled();

      await signature.click();
      const signatureBody = panel.locator("textarea");
      const saveSignature = button("mailboxes.saveSignature");
      const originalSignature = fixture.execute("MAILBOX_SIGNATURE_SHOW", {
        team_id: config.team_id,
      });
      await expect(signatureBody).toHaveValue(originalSignature.body);
      const body =
        locale === "ar" ? "فريق الدعم التجريبي" : "Synthetic support team";
      await signatureBody.fill(body);
      await expect(saveSignature).toBeDisabled();
      await panel
        .getByRole("checkbox", {
          name: t("mailboxes.replaceFormatting"),
          exact: true,
        })
        .check();
      const [savedSignature] = await Promise.all([
        inboxResponse(page, "MAILBOX_SIGNATURE_SHOW"),
        saveSignature.click(),
      ]);
      expect(savedSignature.ok()).toBe(true);
      expect(await savedSignature.json()).toEqual({
        team_id: config.team_id,
        body,
        version: "2",
        requires_plain_replacement: false,
      });
      await expect(signatureBody).toHaveValue(body);
      await expect(saveSignature).toBeDisabled();
      await capture("mailbox-signature-saved", signatureBody, [saveSignature]);

      fixture.mailboxes.unshift(...seeded);
      await page.reload();
      await expect(panel.getByRole("listitem")).toHaveCount(2);
      const [first, second, last] = seeded;
      await expect(row(last.config.email)).toHaveCount(0);
      await expect(row(email)).toHaveCount(0);
      const [nextPage] = await Promise.all([
        inboxResponse(page, "MAILBOX_LIST", second.id),
        more.click(),
      ]);
      expect(nextPage.request().postDataJSON().input).toEqual({
        before: second.id,
      });
      await expect(panel.getByRole("listitem")).toHaveCount(4);
      for (const mailbox of [first, second, last, created])
        await expect(row(mailbox.config.email)).toBeVisible();
      await expect(more).toHaveCount(0);
      await capture("mailbox-paged", row(email), [row(last.config.email)]);
    });

    test(`${mailboxRecoveryTitle} in ${theme}`, async ({ page }, testInfo) => {
      const fixture = adminFixture();
      const { id, config: original, version } = fixture.mailboxes[0];
      const { panel, button, field, select, text } = await openMailbox(
        page,
        fixture,
      );
      const address = field("mailboxes.address");
      const name = field("mailboxes.name");
      const port = field(
        "mailboxes.port",
        panel.getByRole("group", {
          name: t("mailboxes.inbound"),
          exact: true,
        }),
      );
      const save = button("mailboxes.saveDraft");
      const check = button("mailboxes.check");
      const read = () => fixture.execute("MAILBOX_SHOW", { mailbox_id: id });
      page.on("dialog", (dialog) => void dialog.accept());

      await applyThemeAndCheckLocale(page, theme);
      await select(original.email);
      await expect(name).toHaveValue(original.name);
      await address.fill("invalid-address");
      await save.click();
      expect(
        await address.evaluate(
          (field: HTMLInputElement) => field.validity.typeMismatch,
        ),
      ).toBe(true);
      expect(read()).toMatchObject({ config: original, version });
      await address.fill(original.email);
      await port.fill("65536");
      await save.click();
      expect(
        await port.evaluate(
          (field: HTMLInputElement) => field.validity.rangeOverflow,
        ),
      ).toBe(true);
      expect(read()).toMatchObject({ config: original, version });
      expect(fixture.writes).toEqual([]);
      await port.fill(String(original.inbound.port));

      const concurrent = {
        ...original,
        name: "Synthetic concurrent mailbox edit",
      };
      fixture.execute("MAILBOX_SAVE", {
        mailbox_id: id,
        expected_version: version,
        operation_id: crypto.randomUUID(),
        config: concurrent,
        credentials: {},
      });
      await name.fill("Synthetic reconciled mailbox edit");
      const [stale] = await Promise.all([
        inboxResponse(page, "MAILBOX_SAVE"),
        save.click(),
      ]);
      const staleInput = stale.request().postDataJSON().input;
      expect(stale.status()).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "CONFLICT" });
      expect(staleInput.expected_version).toBe(version);
      await expect(panel.getByRole("alert")).toHaveText(t("mailboxes.unknown"));
      await expect(save).toBeDisabled();
      const [missing] = await Promise.all([
        inboxResponse(page, "MAILBOX_RECEIPT"),
        check.click(),
      ]);
      expect(missing.request().postDataJSON().input).toMatchObject({
        operation_id: staleInput.operation_id,
        cancel_if_missing: false,
      });
      expect(await missing.json()).toEqual({ state: "UNKNOWN" });
      await button("mailboxes.cancelMissing").click();
      await expect(text("mailboxes.cancelled")).toBeVisible();
      expect(read()).toMatchObject({ config: concurrent, version: "2" });
      await select(original.email);
      await expect(name).toHaveValue(concurrent.name);

      const edited = {
        ...concurrent,
        name: "Synthetic reconciled mailbox edit",
        inbound: { ...concurrent.inbound, port: 1993 },
      };
      await name.fill(edited.name);
      await port.fill(String(edited.inbound.port));
      await mailboxReadback(save, page, { id, config: edited, version: "3" });
      await expect(save).toBeEnabled();
      expect(fixture.writes).toHaveLength(2);
      expect(fixture.writes[1].operation_id).not.toBe(staleInput.operation_id);

      const committed = {
        ...edited,
        name: "Synthetic mailbox with a lost response",
      };
      fixture.control.loseCommit = "MAILBOX_SAVE";
      await name.fill(committed.name);
      await save.click();
      const unconfirmed = panel.getByRole("alert");
      await expect(unconfirmed).toHaveText(t("mailboxes.unknown"));
      await expect(check).toBeEnabled();
      await expect(save).toBeDisabled();
      expect(read()).toMatchObject({ config: committed, version: "4" });
      await captureViewport(page, unconfirmed, [], {
        path: journeyCapturePath(
          "mailbox-change-unconfirmed",
          mailboxJourneyViewports[testInfo.project.name],
          theme,
          locale,
        ),
      });

      await page.reload();
      await expect(check).toBeEnabled();
      const [receipt, authoritative] = await Promise.all([
        inboxResponse(page, "MAILBOX_RECEIPT"),
        inboxResponse(page, "MAILBOX_SHOW"),
        check.click(),
      ]);
      expect(receipt.request().postDataJSON().input).toMatchObject({
        operation_id: fixture.writes[2].operation_id,
        mailbox_id: id,
      });
      expect(await receipt.json()).toMatchObject({
        state: "APPLIED",
        mailbox_id: id,
      });
      expect(await authoritative.json()).toMatchObject({
        id,
        config: committed,
        version: "4",
      });
      await expect(name).toHaveValue(committed.name);
      await expect(save).toBeEnabled();
      await expect(check).toHaveCount(0);
      expect(fixture.writes).toHaveLength(3);
    });

    test(`${emailMatcherTitle} in ${theme}`, async ({
      page,
      request,
    }, testInfo) => {
      const versionIds = async () => {
        const response = await request.get(routingPath);
        expect(response.ok()).toBe(true);
        return ((await response.json()) as Array<{ id: string }>).map(
          ({ id }) => id,
        );
      };
      const before = await versionIds();
      const createdIds: string[] = [];
      let posts = 0;
      await page.route(`**${routingPath}`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        posts++;
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        const created = await response.json();
        createdIds.push(created.id);
        await route.fulfill({ response });
      });

      await page.goto("/app?view=routing");
      const main = await waitForTenantView(page, "routing");
      await applyThemeAndCheckLocale(page, theme);
      await main
        .getByRole("button", { name: t("routing.versions.new"), exact: true })
        .click();
      const editor = main.locator("form.routing-editor");
      const clients = editor.getByRole("group", {
        name: t("routing.editor.clients"),
        exact: true,
      });
      const client = clients.locator("article").first();
      const clientId = `synthetic-email-route-${theme}`;
      const matcher = client.locator(".routing-matcher-row").first();
      const value = matcher.getByLabel(t("routing.editor.value"), {
        exact: true,
      });
      const submit = editor.getByRole("button", {
        name: t("routing.editor.create"),
        exact: true,
      });
      const draftName = `Synthetic mailbox email route (${theme})`;

      await editor
        .getByLabel(t("routing.editor.versionName"), { exact: true })
        .fill(draftName);
      await client
        .getByText(t("routing.editor.advancedClient"), { exact: true })
        .click();
      await client
        .getByLabel(t("routing.editor.clientId"), { exact: true })
        .fill(clientId);
      await matcher
        .getByLabel(t("routing.editor.type"), { exact: true })
        .selectOption("EMAIL");
      await value.fill("invalid-email");
      await submit.click();
      const alert = editor.getByRole("alert").filter({
        hasText: t("routing.errors.rejectedClient", {
          client: `\u2068${clientId}\u2069`,
        }),
      });
      await expect(alert).toBeVisible();
      await expect(value).toHaveValue("invalid-email");
      await expect(value).toHaveAttribute("dir", "ltr");
      expect(posts).toBe(0);
      expect(await versionIds()).toEqual(before);
      await captureViewport(page, alert, [], {
        path: journeyCapturePath(
          "client-routing-email-rejected",
          mailboxJourneyViewports[testInfo.project.name],
          theme,
          locale,
        ),
      });

      await value.fill(email);
      await submit.click();
      await expect(
        main.getByText(t("routing.notice.created"), { exact: true }),
      ).toBeVisible();
      expect(posts).toBe(1);
      expect(createdIds).toEqual([expect.any(String)]);
      const response = await request.get(`${routingPath}/${createdIds[0]}`);
      expect(response.ok()).toBe(true);
      expect(await response.json()).toMatchObject({
        id: createdIds[0],
        state: "DRAFT",
        definition: {
          name: draftName,
          clients: expect.arrayContaining([
            expect.objectContaining({
              id: clientId,
              matchers: expect.arrayContaining([
                expect.objectContaining({ kind: "EMAIL", value: email }),
              ]),
            }),
          ]),
        },
      });
    });
  });
}
