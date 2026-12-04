import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { adminFixture } from "../helpers/admin-bridge-fixture.mjs";

export async function assertSignedMailboxPaging(
  t,
  { browser, context, identity, origin },
) {
  const {
    mailboxes: [template],
    teams,
  } = adminFixture();
  const mailboxes = Array.from({ length: 201 }, (_, index) => ({
    ...template,
    id: String(index + 1),
    config: { ...template.config, email: `mailbox-${index + 1}@example.test` },
    editable: false,
  }));
  // Repeat a boundary row on each later page to exercise the UI's de-duplication.
  const pages = new Map([
    [
      undefined,
      { items: mailboxes.slice(0, 100), next_cursor: mailboxes[99].id },
    ],
    [
      mailboxes[99].id,
      { items: mailboxes.slice(99, 199), next_cursor: mailboxes[198].id },
    ],
    [mailboxes[198].id, { items: mailboxes.slice(198), next_cursor: null }],
  ]);
  const previousWorkspace = identity.workspace;
  identity.workspace = ({ operation, input }) => {
    if (operation === "TEAM_LIST") return { items: teams, next_cursor: null };
    assert.equal(operation, "MAILBOX_LIST");
    const page = pages.get(input.before);
    assert.ok(page, "Unexpected mailbox cursor");
    return { ...page, can_create: false, mail_ready: true };
  };

  try {
    for (const locale of ["en", "ar"]) {
      await t.test(
        `${locale}: signed owner pages Mailbox settings through row 201`,
        async () => {
          const copy = getMessages(locale);
          const localized = await browser.newContext({
            locale: languageTag(locale),
            storageState: await context.storageState(),
          });
          try {
            await localized.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const page = await localized.newPage();
            await page.clock.setFixedTime(new Date("2026-11-28T23:30:00.000Z"));
            await page.goto(origin + "/app?view=settings");
            await expect(page.locator("html")).toHaveAttribute("lang", locale);
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              textDirection(locale),
            );
            const mailboxSettings = page.getByRole("region", {
              name: copy["mailboxes.title"],
              exact: true,
            });
            const rows = mailboxSettings
              .getByRole("list")
              .getByRole("listitem");
            const more = mailboxSettings.getByRole("button", {
              name: copy["mailboxes.more"],
              exact: true,
            });
            await expect(rows).toHaveCount(100);
            for (const count of [199, 201]) {
              await more.click();
              await expect(rows).toHaveCount(count);
            }
            await expect(rows.locator("bdi")).toHaveText(
              mailboxes.map((row) => row.config.email),
            );
            await expect(more).toHaveCount(0);
          } finally {
            await localized.close();
          }
        },
      );
    }
  } finally {
    identity.workspace = previousWorkspace;
  }
}
