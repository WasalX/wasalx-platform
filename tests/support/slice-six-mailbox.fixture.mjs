import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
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
            const mailboxTab = page.getByRole("tab", {
              name: copy["tenant.settings.sections.mailboxes"],
              exact: true,
            });
            await mailboxTab.click();
            await expect(mailboxTab).toHaveAttribute("aria-selected", "true");
            await expect(page).toHaveURL(/[?&]tab=mailboxes(?:&|$)/u);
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

export async function assertSignedMailboxTablet(
  page,
  copy,
  { identity, origin, headers },
) {
  const fixture = adminFixture();
  const [mailbox] = fixture.mailboxes;
  const initialVersion = mailbox.version;
  const name = "Synthetic tablet mailbox";
  const previousWorkspace = identity.workspace;
  identity.workspace = ({ operation, input }) => {
    if (
      operation === "MAILBOX_SAVE" &&
      input.expected_version !== mailbox.version
    ) {
      throw Object.assign(new Error("Mailbox version changed"), {
        status: 409,
      });
    }
    return fixture.execute(operation, input);
  };
  const inbox = (operation, input) =>
    page.request.post(origin + "/api/inbox", {
      headers,
      data: { operation, input },
    });
  const region = page.getByRole("region", {
    name: copy["mailboxes.title"],
    exact: true,
  });
  const openMailbox = async () => {
    const settings = await waitForTenantView(page, "settings");
    const mailboxTab = settings.getByRole("tab", {
      name: copy["tenant.settings.sections.mailboxes"],
      exact: true,
    });
    if ((await mailboxTab.getAttribute("aria-selected")) !== "true") {
      await mailboxTab.click();
    }
    await expect(mailboxTab).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(/[?&]tab=mailboxes(?:&|$)/u);
    await settings
      .getByRole("region", { name: copy["mailboxes.title"], exact: true })
      .getByRole("button")
      .filter({ hasText: mailbox.config.email })
      .click();
  };
  const editor = region.getByRole("textbox", {
    name: copy["mailboxes.name"],
    exact: true,
  });

  try {
    await page.goto(origin + "/app?view=settings");
    await openMailbox();
    await expect(editor).toHaveValue(mailbox.config.name);
    await editor.fill(name);
    const [accepted] = await Promise.all([
      page.waitForResponse((response) => {
        const request = response.request();
        return (
          new URL(response.url()).pathname === "/api/inbox" &&
          request.method() === "POST" &&
          request.postDataJSON()?.operation === "MAILBOX_SAVE"
        );
      }),
      region
        .getByRole("button", { name: copy["mailboxes.saveDraft"], exact: true })
        .click(),
    ]);
    assert.equal(accepted.status(), 200);
    await expect(
      region.getByText(copy["mailboxes.saved"], { exact: true }),
    ).toBeVisible();
    const { input } = accepted.request().postDataJSON();
    assert.equal(input.expected_version, initialVersion);
    const stale = await inbox("MAILBOX_SAVE", {
      ...input,
      operation_id: randomUUID(),
      config: { ...input.config, name: "Synthetic stale mailbox" },
    });
    assert.equal(stale.status(), 409);
    assert.match((await stale.json()).error, /changed/u);
    const readback = await inbox("MAILBOX_SHOW", { mailbox_id: mailbox.id });
    assert.equal(readback.status(), 200);
    const saved = await readback.json();
    assert.equal(saved.config.name, name);
    assert.equal(saved.version, String(Number(initialVersion) + 1));
    assert.deepEqual(fixture.writes, [
      {
        operation: "MAILBOX_SAVE",
        operation_id: input.operation_id,
        mailbox_id: mailbox.id,
      },
    ]);
    await page.reload();
    await expect(page).toHaveURL(/[?&]tab=mailboxes(?:&|$)/u);
    await expect(
      page.getByRole("tab", {
        name: copy["tenant.settings.sections.mailboxes"],
        exact: true,
      }),
    ).toHaveAttribute("aria-selected", "true");
    await openMailbox();
    await expect(editor).toHaveValue(name);
  } finally {
    identity.workspace = previousWorkspace;
  }
}
