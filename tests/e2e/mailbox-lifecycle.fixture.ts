import {
  expect,
  type Dialog,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages, type MessageKey } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import type { MailboxConfig } from "../../lib/mailbox-contract";
import {
  adminFixture,
  syntheticCredentials,
} from "../helpers/admin-bridge-fixture.mjs";
import {
  openSettingsSection,
  tenantWorkspace,
  waitForTenantView,
} from "./tenant-view-ready";
import { captureInBothThemes } from "./theme-capture";

const email = "delivery@example.invalid";
const created: MailboxConfig = {
  email,
  name: "Synthetic delivery mailbox",
  team_id: "3",
  // The servers and usernames the form suggests for the address.
  inbound: {
    host: "imap.example.invalid",
    port: 993,
    user: email,
    folder: "INBOX",
    security: "TLS",
  },
  outbound: {
    host: "smtp.example.invalid",
    port: 587,
    user: email,
    security: "STARTTLS",
  },
};
const edited: MailboxConfig = {
  ...created,
  name: "Synthetic delivery desk",
  inbound: { ...created.inbound, port: 1993 },
};
const committed: MailboxConfig = {
  ...edited,
  name: "Synthetic desk with a lost answer",
};
const reads = /_(?:LIST|SHOW|VERIFY_STATUS)$/u;

/**
 * One address from an empty list to a paged one, on a simulated help desk. Each
 * saved result is checked in the fixture's store, then read again after a
 * reload. Mailboxes need `settings:write`, so only a tenant owner opens them.
 */
export async function verifyMailboxLifecycle(
  page: Page,
  viewport: string,
  locale: Locale,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));
  const fixture = adminFixture();
  const seeded = fixture.mailboxes.splice(0);
  const stored = () =>
    fixture.mailboxes.find((row) => row.config.email === email);
  const sent: { operation: string; input: Record<string, unknown> }[] = [];
  let loseAnswer = false;
  const serve = async (route: Route) => {
    const { operation, input } = route.request().postDataJSON();
    if (!(
      operation.startsWith("MAILBOX_") ||
      (operation === "TEAM_LIST" && input.limit === 100)
    ))
      return route.fallback();
    if (!reads.test(operation) || input.before) sent.push({ operation, input });
    const json = fixture.execute(operation, input);
    if (loseAnswer && operation === "MAILBOX_SAVE") {
      // The help desk applied the change, but its answer never reached the page.
      loseAnswer = false;
      expectFailure(page, "/api/inbox", 503);
      return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
    }
    return route.fulfill({ json });
  };
  // Only a pending change asks before the page reloads.
  const leave = (dialog: Dialog) =>
    void (dialog.type() === "beforeunload"
      ? dialog.accept()
      : dialog.dismiss());

  const workspace = tenantWorkspace(page);
  const section = workspace.locator(
    'section[aria-labelledby="mailboxes-heading"]',
  );
  const button = (key: MessageKey, scope: Locator = section) =>
    scope.getByRole("button", { name: t(key), exact: true });
  const textbox = (key: MessageKey, scope: Locator = section) =>
    scope.getByRole("textbox", { name: t(key), exact: true });
  const server = (direction: "inbound" | "outbound") =>
    section.getByRole("group", {
      name: t(`mailboxes.${direction}`),
      exact: true,
    });
  const line = (address: string) =>
    section.getByRole("listitem").filter({
      has: page.getByRole("button", { name: address, exact: true }),
    });
  // These two stand beside the page title, outside the section.
  const create = button("mailboxes.create", workspace);
  const save = button("mailboxes.saveDraft", workspace);
  const address = textbox("mailboxes.address");
  const name = textbox("mailboxes.name");
  const port = server("inbound").getByRole("spinbutton", {
    name: t("mailboxes.port"),
    exact: true,
  });
  const saved = section.getByText(t("mailboxes.saved"), { exact: true });
  const band = section.locator("[data-test-state]");
  const activate = button("mailboxes.activate", band);
  const notReady = section.getByText(t("mailboxes.templateReview"), {
    exact: true,
  });

  const capture = (name: string, subject: Locator, ...shown: Locator[]) =>
    captureInBothThemes(page, {
      name,
      viewport,
      locale,
      subject,
      shown: [subject, ...shown],
    });
  const reload = async () => {
    await page.reload();
    await waitForTenantView(page, "settings");
  };
  /** Opens the address from a freshly loaded list and compares the form with the saved settings. */
  const reopen = async (expected: MailboxConfig) => {
    await reload();
    await line(email).getByRole("button").click();
    await expectForm(expected);
  };
  const expectForm = async (expected: MailboxConfig) => {
    await expect(address).toHaveValue(expected.email);
    await expect(name).toHaveValue(expected.name);
    await expect(port).toHaveValue(String(expected.inbound.port));
    await expect(
      section.getByRole("combobox", { name: t("mailboxes.team"), exact: true }),
    ).toHaveValue(expected.team_id);
  };
  const expectTest = (state: string) =>
    expect(band).toHaveAttribute("data-test-state", state);
  /** The result stays unknown to the page until it is asked for. */
  const finishTest = async (result: "UNKNOWN" | "VERIFIED", state: string) => {
    await expectTest("checking");
    await expect(activate).toHaveCount(0);
    fixture.control.verification = result;
    await button("emailSetup.checkAgain", band).click();
    await expectTest(state);
  };

  await page.route("**/api/inbox", serve);
  page.on("dialog", leave);
  try {
    await openSettingsSection(page, "mailboxes");
    const empty = section.getByText(t("mailboxes.empty"), { exact: true });
    await expect(empty).toBeVisible();
    await expect(section.getByRole("listitem")).toHaveCount(0);
    await expect(button("mailboxes.more")).toHaveCount(0);
    await expect(create).toBeEnabled();
    await capture("mailbox-empty", empty);

    await create.click();
    await address.fill(email);
    await section
      .getByRole("combobox", { name: t("mailboxes.team"), exact: true })
      .selectOption(created.team_id);
    await name.fill(created.name);
    for (const direction of ["inbound", "outbound"] as const)
      await server(direction)
        .getByLabel(t("mailboxes.password"), { exact: true })
        .fill(syntheticCredentials[direction]);
    await save.click();
    await expect(saved).toBeVisible();
    expect(stored()).toMatchObject({
      config: created,
      version: "1",
      active: false,
      verification: "NOT_VERIFIED",
      inbound_credential_configured: true,
      outbound_credential_configured: true,
    });
    await expect(save).toBeEnabled();
    await reopen(created);
    // A saved password is never sent back to the page.
    for (const direction of ["inbound", "outbound"] as const)
      await expect(
        server(direction).getByLabel(t("mailboxes.password"), { exact: true }),
      ).toHaveValue("");

    await name.fill(edited.name);
    await port.fill(String(edited.inbound.port));
    await save.click();
    await expect(saved).toBeVisible();
    expect(sent.at(-1)).toMatchObject({
      operation: "MAILBOX_SAVE",
      input: { expected_version: "1", config: edited, credentials: {} },
    });
    expect(stored()).toMatchObject({ config: edited, version: "2" });
    await expect(save).toBeEnabled();
    await reopen(edited);
    await capture("mailbox-editor", name, address);

    // Mail is ready here, so only the missing test keeps the address off.
    await expect(notReady).toHaveCount(0);
    await expectTest("notTested");
    await expect(activate).toHaveCount(0);
    fixture.control.verification = "RUNNING";
    await button("mailboxes.verify", band).click();
    await finishTest("UNKNOWN", "unknown");
    const firstTest = stored()?.verification_operation_id;
    expect(stored()).toMatchObject({
      verification: "UNKNOWN",
      verification_operation_id: expect.any(String),
      verification_version: null,
    });
    await reopen(edited);
    await expectTest("unknown");
    await expect(activate).toHaveCount(0);
    const recheck = button("mailboxes.recheck", band);
    await capture("mailbox-test-unknown", band, recheck);

    // The test passes, but the mail templates are not ready.
    fixture.control.verification = "RUNNING";
    fixture.control.setupReady = false;
    await recheck.click();
    await finishTest("VERIFIED", "passed");
    expect(stored()).toMatchObject({
      active: false,
      verification: "VERIFIED",
      verification_version: "2",
    });
    expect(stored()?.verification_operation_id).not.toBe(firstTest);
    await reopen(edited);
    await expectTest("passed");
    await expect(band.locator("time")).toHaveAttribute(
      "datetime",
      stored()!.verification_completed_at!,
    );
    await expect(notReady).toBeVisible();
    await expect(activate).toBeDisabled();
    await capture("mailbox-mail-not-ready", notReady);
    await capture("mailbox-activation-blocked", band, activate);

    fixture.control.setupReady = true;
    await reopen(edited);
    await expect(notReady).toHaveCount(0);
    await activate.click();
    await expectTest("working");
    expect(stored()).toMatchObject({ config: edited, active: true });
    await expect(button("mailboxes.pause", band)).toBeEnabled();
    await reload();
    await expect(line(email)).toContainText(t("mailboxes.active"));
    await line(email).getByRole("button").click();
    await expectTest("working");
    // A working address is read-only until it is paused.
    await expect(address).toBeDisabled();
    await expect(save).toHaveCount(0);
    const pause = button("mailboxes.pause", band);
    await capture("mailbox-working", band, pause);
    await pause.click();
    await expectTest("passed");
    expect(stored()).toMatchObject({ config: edited, active: false });
    await expect(save).toBeEnabled();
    await reload();
    await expect(line(email)).toContainText(t("mailboxes.paused"));

    // A save whose answer is lost is checked after a reload and never sent again.
    await line(email).getByRole("button").click();
    await expectForm(edited);
    await name.fill(committed.name);
    loseAnswer = true;
    await save.click();
    const unknown = section
      .getByRole("alert")
      .filter({ hasText: t("mailboxes.unknown") });
    const check = button("mailboxes.check");
    await expect(unknown).toBeVisible();
    await expect(check).toBeEnabled();
    await expect(save).toBeDisabled();
    await expect(saved).toHaveCount(0);
    expect(stored()).toMatchObject({ config: committed, version: "3" });
    await capture(
      "mailbox-outcome-unknown",
      unknown,
      check,
      button("mailboxes.cancelMissing"),
    );
    const lost = sent.at(-1)!.input;
    await reload();
    await expect(line(email).getByRole("button")).toBeDisabled();
    await check.click();
    await expect(saved).toBeVisible();
    await expect(check).toHaveCount(0);
    await expectForm(committed);
    expect(sent.at(-1)).toMatchObject({
      operation: "MAILBOX_RECEIPT",
      input: { operation_id: lost.operation_id, cancel_if_missing: false },
    });
    expect(stored()).toMatchObject({ config: committed, version: "3" });

    // The signature belongs to the team, and replacing its old formatting needs a confirmation.
    await reload();
    const team = section.getByRole("combobox", {
      name: t("emailSetup.signatureTeam"),
      exact: true,
    });
    const body = textbox("mailboxes.signatureHelp");
    const saveSignature = button("mailboxes.saveSignature");
    await team.selectOption(created.team_id);
    await expect(body).toHaveValue("Synthetic legacy signature");
    const signature =
      locale === "ar" ? "فريق التوصيل التجريبي" : "Synthetic delivery team";
    await body.fill(signature);
    await expect(saveSignature).toBeDisabled();
    await section
      .getByRole("checkbox", {
        name: t("mailboxes.replaceFormatting"),
        exact: true,
      })
      .check();
    await saveSignature.click();
    await expect(saved).toBeVisible();
    expect(fixture.signatures.get(created.team_id)).toEqual({
      team_id: created.team_id,
      version: "2",
      body: signature,
      requires_plain_replacement: false,
    });
    await expect(team).toBeEnabled();
    await reload();
    await team.selectOption(created.team_id);
    await expect(body).toHaveValue(signature);
    await expect(saveSignature).toBeDisabled();
    await capture("mailbox-signature", body, saveSignature);

    // Two addresses to a page: the new one is on the second.
    fixture.mailboxes.unshift(...seeded);
    await reload();
    const listed = section.getByRole("listitem");
    await expect(listed).toHaveCount(2);
    await expect(line(email)).toHaveCount(0);
    const more = button("mailboxes.more");
    await more.click();
    await expect(listed).toHaveCount(4);
    for (const row of fixture.mailboxes)
      await expect(line(row.config.email)).toHaveCount(1);
    await expect(more).toHaveCount(0);
    expect(sent.at(-1)).toEqual({
      operation: "MAILBOX_LIST",
      input: { before: seeded[1]!.id },
    });
    await capture("mailbox-paged", line(email), line(seeded[2]!.config.email));

    // Every change left the page once, in this order, including the one with the lost answer.
    const changes = [
      "MAILBOX_CREATE",
      "MAILBOX_SAVE",
      "MAILBOX_VERIFY_START",
      "MAILBOX_VERIFY_RECHECK",
      "MAILBOX_ACTIVATE",
      "MAILBOX_PAUSE",
      "MAILBOX_SAVE",
      "MAILBOX_SIGNATURE_SAVE",
    ];
    expect(
      sent
        .map(({ operation }) => operation)
        .filter((operation) => !/_(?:LIST|RECEIPT)$/u.test(operation)),
    ).toEqual(changes);
    expect(fixture.writes.map(({ operation }) => operation)).toEqual(changes);
  } finally {
    page.off("dialog", leave);
    await page.unroute("**/api/inbox", serve);
  }
}
