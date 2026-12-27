// Working hours, reply targets, saved replies, tags and fields, and customer rating in the real portal
// against a synthetic workspace. No native acceptance.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { interpolateMessage } from "../../lib/i18n/translate.ts";
import { axeOnReady, pressWhenReady } from "../helpers/browser-readiness.mjs";
import { setupWorkspace } from "../helpers/setup-workspace.mjs";
import { installMetaRoutingReadFixture } from "./meta-routing.fixture";
import { waitForTenantView } from "./tenant-view-ready";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const role = process.env.WASALX_E2E_ROLE ?? "tenant_admin";
const messages: Record<string, string> = getMessages(locale);
const t = (key: string, values?: Record<string, string>) => {
  if (!messages[key]) throw new Error(`Missing message ${key}`);
  return interpolateMessage(messages[key], values);
};
const adminTest = role === "tenant_admin" ? test : test.skip;
// Agents have no settings:read, and the inbox service refuses auditors, so these screens do not open for them.
const readerTest = ["agent", "auditor"].includes(role) ? test.skip : test;
const agentTest = role === "agent" ? test : test.skip;
const billing = locale === "ar" ? "الفواتير" : "Billing";
type Server = ReturnType<typeof setupWorkspace>;

const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("pageerror", (error) => errors.push(error.message));
  await installMetaRoutingReadFixture(page);
  await installWorkspaceReadFixture(page, role);
});
test.afterEach(({ page }) => {
  expect(pageErrors.get(page)).toEqual([]);
});

async function open(page: Page, tab: string, server: Server) {
  await page.route("**/api/inbox", (route) => server.route(route));
  await page.goto(`/app?view=settings&tab=${tab}`);
  return waitForTenantView(page, "settings");
}
const button = (scope: Page | Locator, key: string) =>
  scope.getByRole("button", { name: t(key), exact: true });
const dialogOf = (page: Page) => page.getByRole("dialog");
const nameField = (page: Page) =>
  dialogOf(page).getByLabel(t("conversationSetup.name"), { exact: true });
const save = (scope: Page | Locator) => button(scope, "common.actions.save");

/** How each screen edits its first record, and what it says. The rating has one record and no dialog. */
const screens = [
  {
    tab: "hours",
    kind: "HOURS",
    saveOperation: "HOURS_SAVE",
    words: "workspaceSetup",
    conflict: "workspaceSetup.hours.conflict",
    latest: "workspaceSetup.conflict.latest",
    dialog: false,
  },
  {
    tab: "targets",
    kind: "TARGET",
    saveOperation: "TARGET_SAVE",
    words: "workspaceSetup",
    conflict: "workspaceSetup.targets.conflict",
    latest: "workspaceSetup.conflict.discard",
    dialog: true,
  },
  {
    tab: "replies",
    kind: "SAVED_REPLY",
    saveOperation: "SAVED_REPLY_SAVE",
    words: "conversationSetup",
    conflict: "conversationSetup.conflict.changed",
    latest: "conversationSetup.conflict.latest",
    dialog: true,
  },
  {
    tab: "tags",
    kind: "TAG",
    saveOperation: "TAG_SAVE",
    words: "conversationSetup",
    conflict: "conversationSetup.conflict.changed",
    latest: "conversationSetup.conflict.latest",
    dialog: true,
  },
  {
    tab: "rating",
    kind: "RATING",
    saveOperation: "RATING_SAVE",
    words: "conversationSetup",
    conflict: "conversationSetup.conflict.changed",
    latest: "conversationSetup.conflict.latest",
    dialog: false,
  },
] as const;
type Screen = (typeof screens)[number];

const question = (page: Page) =>
  page.getByLabel(t("conversationSetup.rating.question.en"));
/** Changes the first record to `value` without saving. */
async function change(
  page: Page,
  screen: Screen,
  server: Server,
  value: string,
) {
  if (screen.tab === "rating") return question(page).fill(value);
  if (screen.tab === "hours")
    await button(page, "workspaceSetup.hours.details").click();
  else
    await page
      .getByRole("button", {
        name: server.rows[screen.kind][0].name,
        exact: true,
      })
      .first()
      .click();
  await nameField(page).fill(value);
  if (screen.tab === "hours")
    await button(dialogOf(page), "workspaceSetup.hours.done").click();
}
const saveIn = (page: Page, screen: Screen) =>
  save(screen.dialog ? dialogOf(page) : page);
/** What the screen shows for the record that `change` edits. */
const shown = (page: Page, screen: Screen, value: string) =>
  screen.tab === "rating"
    ? expect(question(page)).toHaveValue(value)
    : expect(
        page.locator("#main-content").getByText(value).first(),
      ).toBeVisible();

for (const screen of screens) {
  adminTest(
    `setup ${screen.tab} is accessible and stays inside the page`,
    { tag: "@tablet" },
    async ({ page }) => {
      const main = await open(page, screen.tab, setupWorkspace({ locale }));
      await expect(
        main.getByText(
          t(
            screen.words === "workspaceSetup"
              ? "workspaceSetup.state.loading"
              : "conversationSetup.load.loading",
          ),
        ),
      ).toHaveCount(0);
      const { violations } = await (
        await axeOnReady(page, "#main-content")
      )
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        violations.map(({ id, nodes }) => [
          id,
          nodes.map(({ target }) => target),
        ]),
      ).toEqual([]);
      const outside = await main.evaluate((element) =>
        [
          ...element.querySelectorAll(
            "section, table, button, input, select, textarea",
          ),
        ]
          .filter((item) => {
            const box = item.getBoundingClientRect();
            return (
              box.width > 1 && (box.left < -1 || box.right > innerWidth + 1)
            );
          })
          .map((item) => `${item.tagName} ${item.textContent?.slice(0, 40)}`),
      );
      expect(outside).toEqual([]);
    },
  );

  adminTest(
    `setup ${screen.tab} keeps the draft when someone else saved first`,
    async ({ page }) => {
      const server = setupWorkspace({ locale });
      await open(page, screen.tab, server);
      await change(page, screen, server, "Mine");
      server.changeElsewhere(
        screen.kind,
        "1",
        screen.kind === "RATING"
          ? { question_en: "Theirs" }
          : { name: "Theirs" },
      );
      await saveIn(page, screen).click();
      await expect(page.getByText(t(screen.conflict))).toBeVisible();
      expect(server.writes).toEqual([]);
      await button(page, `${screen.words}.conflict.keep`).click();
      await saveIn(page, screen).click();
      await expect(dialogOf(page)).toHaveCount(0);
      await shown(page, screen, "Mine");
      expect(server.writes).toHaveLength(1);
      expect(server.writes[0].operation).toBe(screen.saveOperation);
      expect(server.writes[0].input.expected_version).toBe("2");

      // The other choice drops the draft and shows the latest version.
      await change(page, screen, server, "Mine again");
      server.changeElsewhere(
        screen.kind,
        "1",
        screen.kind === "RATING"
          ? { question_en: "Theirs again" }
          : { name: "Theirs again" },
      );
      await saveIn(page, screen).click();
      await button(page, screen.latest).click();
      if (screen.tab === "replies" || screen.tab === "tags")
        await expect(nameField(page)).toHaveValue("Theirs again");
      else await shown(page, screen, "Theirs again");
      expect(server.writes).toHaveLength(1);
    },
  );

  adminTest(
    `setup ${screen.tab} checks an unknown outcome and never sends it twice`,
    async ({ page }) => {
      const server = setupWorkspace({ locale });
      const [unknown, check, cancel] =
        screen.words === "workspaceSetup"
          ? ["recovery.unknown", "recovery.check", "recovery.cancel"]
          : ["unknown.body", "unknown.check", "unknown.cancel"];
      const word = (key: string) => `${screen.words}.${key}`;
      await open(page, screen.tab, server);

      // Saved, but the answer was lost. The question survives a reload.
      await change(page, screen, server, "Lost answer");
      server.failNextWrite("after");
      await saveIn(page, screen).click();
      await expect(page.getByText(t(word(unknown)))).toBeVisible();
      await expect(saveIn(page, screen)).toBeDisabled();
      const kept = await page.evaluate(() =>
        Object.entries(sessionStorage).filter(([key]) => /setup/u.test(key)),
      );
      expect(kept).toHaveLength(1);
      expect(kept[0][1]).not.toContain("Lost answer");
      page.once("dialog", (prompt) => void prompt.accept());
      await page.reload();
      await waitForTenantView(page, "settings");
      await expect(page.getByText(t(word(unknown)))).toBeVisible();
      await button(page, word(check)).click();
      await expect(page.getByText(t(word(unknown)))).toHaveCount(0);
      await shown(page, screen, "Lost answer");
      expect(server.writes).toHaveLength(1);

      // Never arrived. Stopping it keeps the form, which can then be saved.
      await change(page, screen, server, "Second try");
      server.failNextWrite("before");
      await saveIn(page, screen).click();
      await button(page, word(check)).click();
      await button(page, word(cancel)).click();
      await expect(button(page, word(check))).toHaveCount(0);
      expect(server.writes).toHaveLength(1);
      await saveIn(page, screen).click();
      await expect(dialogOf(page)).toHaveCount(0);
      await shown(page, screen, "Second try");
      expect(server.writes).toHaveLength(2);
    },
  );

  adminTest(
    `setup ${screen.tab} says why a save was refused and asks for a new sign-in`,
    async ({ page }) => {
      const server = setupWorkspace({ locale });
      await open(page, screen.tab, server);
      await change(page, screen, server, "Refused");
      server.failNextWrite({ status: 422, code: "INVALID" });
      await saveIn(page, screen).click();
      await expect(
        page.getByText(
          t(
            screen.words === "workspaceSetup"
              ? "workspaceSetup.problem.invalid"
              : "conversationSetup.problem.rejected",
          ),
        ),
      ).toBeVisible();
      server.failNextWrite({ status: 403, code: "REAUTHENTICATION_REQUIRED" });
      await saveIn(page, screen).click();
      await expect(
        page.getByRole("link", {
          name: t(
            screen.words === "workspaceSetup"
              ? "tenant.session.signIn"
              : "conversationSetup.signIn",
          ),
        }),
      ).toHaveAttribute(
        "href",
        `/auth/login?step_up=privileged&return_to=${encodeURIComponent(`/app?view=settings&tab=${screen.tab}`)}`,
      );
      expect(server.writes).toEqual([]);
      await saveIn(page, screen).click();
      await expect(dialogOf(page)).toHaveCount(0);
      await shown(page, screen, "Refused");
      expect(server.writes).toHaveLength(1);
    },
  );

  readerTest(
    `setup ${screen.tab} is read only without permission to change it`,
    async ({ page }) => {
      const server = setupWorkspace({ locale, canManage: false });
      const main = await open(page, screen.tab, server);
      await expect(
        main
          .getByText(
            screen.kind === "RATING"
              ? t("conversationSetup.rating.enabled")
              : server.rows[screen.kind][0].name,
          )
          .first(),
      ).toBeVisible();
      for (const control of [
        "switch",
        "textbox",
        "combobox",
        "checkbox",
        "radio",
      ] as const)
        await expect(main.getByRole(control)).toHaveCount(0);
      for (const key of [
        "common.actions.save",
        "conversationSetup.add",
        "conversationSetup.tags.add",
        "conversationSetup.fields.add",
        "conversationSetup.replies.new",
        "workspaceSetup.hours.details",
        "workspaceSetup.targets.new",
      ])
        await expect(button(page, key)).toHaveCount(0);
      expect(server.writes).toEqual([]);
    },
  );

  readerTest(
    `setup ${screen.tab} never shows a failed or denied read as empty`,
    async ({ page }) => {
      const server = setupWorkspace({ locale });
      server.failReads({ status: 503, code: "UNAVAILABLE" });
      const main = await open(page, screen.tab, server);
      const [failed, denied] =
        screen.words === "workspaceSetup"
          ? ["workspaceSetup.state.failed", "workspaceSetup.state.denied"]
          : [
              "conversationSetup.load.unavailable",
              "conversationSetup.load.denied",
            ];
      await expect(main.getByText(t(failed)).first()).toBeVisible();
      await expect(save(page)).toHaveCount(0);
      server.failReads(null);
      await button(main, "common.actions.retry").first().click();
      await expect(
        screen.kind === "RATING"
          ? question(page)
          : main.getByText(server.rows[screen.kind][0].name).first(),
      ).toBeVisible();
      server.failReads({ status: 403, code: "FORBIDDEN" });
      await page.reload();
      await expect(main.getByText(t(denied)).first()).toBeVisible();
    },
  );
}

agentTest(
  "an agent is sent to the Inbox and reads no setup",
  async ({ page }) => {
    const server = setupWorkspace({ locale, canManage: false });
    const operations: string[] = [];
    await page.route("**/api/inbox", (route) => {
      operations.push(route.request().postDataJSON().operation);
      return server.route(route);
    });
    for (const { tab } of screens) {
      await page.goto(`/app?view=settings&tab=${tab}`);
      await waitForTenantView(page, "inbox");
    }
    for (const operation of [
      "HOURS_LIST",
      "TARGET_LIST",
      "TARGET_ALERTS_SHOW",
      "FIELD_LIST",
      "RATING_SHOW",
    ])
      expect(operations).not.toContain(operation);
  },
);

const alertsCard = (page: Page) =>
  page.getByRole("region", {
    name: t("workspaceSetup.targets.alerts.title"),
    exact: true,
  });
const alertsField = (page: Page, key: "warn" | "tell") =>
  alertsCard(page).getByLabel(t(`workspaceSetup.targets.alerts.${key}`), {
    exact: true,
  });

adminTest(
  "reply target alerts start off, save both choices and keep them on a conflict",
  async ({ page }) => {
    const server = setupWorkspace({ locale });
    await open(page, "targets", server);
    const card = alertsCard(page);
    await expect(alertsField(page, "warn")).toHaveValue("");
    await expect(alertsField(page, "tell")).toHaveValue("");
    await expect(save(card)).toHaveCount(0);
    await alertsField(page, "warn").selectOption("10");
    await alertsField(page, "tell").selectOption({ label: billing });
    await expect(
      card.getByText(t("workspaceSetup.targets.alerts.readers")),
    ).toBeVisible();
    await save(card).click();
    await expect(
      card.getByText(t("conversationSetup.notice.saved")),
    ).toBeVisible();
    expect(server.writes.map(({ operation }) => operation)).toEqual([
      "TARGET_ALERTS_SAVE",
    ]);
    expect(server.writes[0].input).toMatchObject({
      warn_minutes: 10,
      missed_team_id: "3",
      expected_version: "0",
    });
    await page.reload();
    await expect(alertsField(page, "warn")).toHaveValue("10");
    await expect(alertsField(page, "tell")).toHaveValue("3");

    server.changeElsewhere("TARGET_ALERTS", "", { warn_minutes: 45 });
    await alertsField(page, "tell").selectOption("");
    await save(card).click();
    await expect(
      card.getByText(t("conversationSetup.conflict.changed")),
    ).toBeVisible();
    expect(server.writes).toHaveLength(1);
    await button(card, "conversationSetup.conflict.latest").click();
    await expect(alertsField(page, "warn")).toHaveValue("45");
    await expect(alertsField(page, "tell")).toHaveValue("3");
  },
);

adminTest(
  "an unknown save of reply target alerts is checked and never sent twice",
  async ({ page }) => {
    const server = setupWorkspace({ locale });
    await open(page, "targets", server);
    const card = alertsCard(page);
    await alertsField(page, "warn").selectOption("30");
    server.failNextWrite("after");
    await save(card).click();
    await expect(
      card.getByText(t("conversationSetup.unknown.body")),
    ).toBeVisible();
    await expect(alertsField(page, "warn")).toBeDisabled();
    page.once("dialog", (question) => question.accept());
    await page.reload();
    await button(card, "conversationSetup.unknown.check").click();
    await expect(
      card.getByText(t("conversationSetup.notice.saved")),
    ).toBeVisible();
    await expect(alertsField(page, "warn")).toHaveValue("30");
    expect(server.writes).toHaveLength(1);
  },
);

readerTest(
  "reply target alerts are read only without the right and absent on an older help desk",
  async ({ page }) => {
    const server = setupWorkspace({ locale, canManage: false });
    server.changeElsewhere("TARGET_ALERTS", "", {
      warn_minutes: 15,
      missed_team_id: "3",
    });
    await open(page, "targets", server);
    const card = alertsCard(page);
    await expect(card.getByText(billing, { exact: true })).toBeVisible();
    await expect(card.getByRole("combobox")).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    const main = await open(
      page,
      "targets",
      setupWorkspace({ locale, targetAlerts: false }),
    );
    await expect(
      main.getByRole("region", { name: t("workspaceSetup.targets.list") }),
    ).toBeVisible();
    await expect(card).toHaveCount(0);
  },
);

adminTest("working hours are added, changed and deleted", async ({ page }) => {
  const server = setupWorkspace({ locale });
  const main = await open(page, "hours", server);
  const dialog = dialogOf(page);
  const schedules = main.getByRole("region", {
    name: t("workspaceSetup.hours.schedules"),
  });

  await button(schedules, "workspaceSetup.hours.add").click();
  await button(dialog, "workspaceSetup.hours.setTimes").click();
  await expect(
    dialog.getByText(t("workspaceSetup.name.required")),
  ).toBeVisible();
  await nameField(page).fill("Night team");
  await button(dialog, "workspaceSetup.hours.setTimes").click();
  await expect(
    schedules.getByText(t("workspaceSetup.hours.unsaved")),
  ).toBeVisible();
  expect(server.writes).toEqual([]);

  const day = (index: number) =>
    new Intl.DateTimeFormat(locale === "ar" ? "ar-SA" : "en", {
      weekday: "long",
      timeZone: "UTC",
    }).format(Date.UTC(1970, 0, 4 + index));
  await main.getByRole("switch", { name: day(0), exact: true }).click();
  await main
    .getByLabel(t("workspaceSetup.week.opens", { day: day(1) }), {
      exact: true,
    })
    .selectOption("22:00");
  await main
    .getByLabel(t("workspaceSetup.week.closes", { day: day(1) }), {
      exact: true,
    })
    .selectOption("06:00");
  await expect(
    main.getByText(t("workspaceSetup.week.overnight")),
  ).toBeVisible();
  await button(main, "workspaceSetup.week.split").click();
  await expect(main.getByText(t("workspaceSetup.week.overnight"))).toHaveCount(
    0,
  );

  const daysOff = main.getByRole("region", {
    name: t("workspaceSetup.holiday.title"),
  });
  await button(daysOff, "workspaceSetup.holiday.add").click();
  await button(dialog, "workspaceSetup.holiday.addDay").click();
  await expect(
    dialog.getByText(t("workspaceSetup.holiday.required")),
  ).toBeVisible();
  await dialog.getByLabel(t("workspaceSetup.holiday.date")).fill("2030-02-22");
  await button(dialog, "workspaceSetup.holiday.addDay").click();
  await save(page).click();
  await expect(
    page.getByText(t("workspaceSetup.state.saved"), { exact: true }),
  ).toBeVisible();
  const { input } = server.writes[0];
  expect(input).toMatchObject({
    name: "Night team",
    timezone: "Asia/Riyadh",
    holidays: [{ date: "2030-02-22" }],
  });
  expect(input.days.sun.active).toBe(true);
  expect(input.days.mon.ranges).toEqual([["22:00", "23:59"]]);
  expect(input.days.tue.ranges).toEqual([
    ["00:00", "06:00"],
    ["09:00", "17:00"],
  ]);
  expect(input).not.toHaveProperty("default");

  // The new hours stay open after saving and can be deleted, because nothing uses them.
  await button(main, "workspaceSetup.hours.details").click();
  await button(dialog, "workspaceSetup.hours.delete").click();
  await expect(
    dialog.getByText(
      t("workspaceSetup.hours.deleteTitle", { name: "Night team" }),
    ),
  ).toBeVisible();
  await button(dialog, "workspaceSetup.hours.delete").click();
  await expect(dialog).toHaveCount(0);
  await expect(schedules.getByText("Night team")).toHaveCount(0);
  expect(server.writes.map(({ operation }) => operation)).toEqual([
    "HOURS_CREATE",
    "HOURS_DELETE",
  ]);

  // The default hours name what still uses them and offer no deletion.
  await button(main, "workspaceSetup.hours.details").click();
  await button(dialog, "workspaceSetup.hours.delete").click();
  await expect(
    dialog.getByText(t("workspaceSetup.hours.deleteDefault")),
  ).toBeVisible();
  await expect(
    dialog.getByText(
      t("workspaceSetup.hours.usedByTarget", {
        name: server.rows.TARGET[0].name,
      }),
    ),
  ).toBeVisible();
  await expect(button(dialog, "workspaceSetup.hours.delete")).toHaveCount(0);
});

adminTest("reply targets are added and deleted", async ({ page }) => {
  const server = setupWorkspace({ locale });
  const main = await open(page, "targets", server);
  const dialog = dialogOf(page);
  await button(page, "workspaceSetup.targets.new").click();
  await expect(
    dialog.getByLabel(t("workspaceSetup.targets.hours"), { exact: true }),
  ).toHaveValue("1");
  await save(dialog).click();
  await expect(
    dialog.getByText(t("workspaceSetup.name.required")),
  ).toBeVisible();
  await expect(
    dialog.getByText(t("workspaceSetup.targets.noTeams")),
  ).toBeVisible();
  await nameField(page).fill("Fast");
  await dialog
    .getByLabel(t("workspaceSetup.targets.nextReply"), { exact: true })
    .selectOption("other");
  const amount = dialog.getByLabel(
    t("workspaceSetup.targets.amount", {
      time: t("workspaceSetup.targets.nextReply"),
    }),
  );
  await amount.fill("1.5");
  await dialog.getByLabel(billing).check();
  await save(dialog).click();
  await expect(amount).toBeFocused();
  expect(server.writes).toEqual([]);
  await amount.fill("45");
  await dialog
    .getByLabel(
      t("workspaceSetup.targets.unit", {
        time: t("workspaceSetup.targets.nextReply"),
      }),
    )
    .selectOption("minutes");
  await save(dialog).click();
  await expect(dialog).toHaveCount(0);
  await expect(main.getByRole("row", { name: "Fast" })).toContainText(billing);
  expect(server.writes[0].input).toMatchObject({
    name: "Fast",
    hours_id: "1",
    first_reply_minutes: 30,
    update_minutes: 45,
    close_minutes: null,
    team_ids: ["3"],
  });

  await main.getByRole("button", { name: "Fast", exact: true }).click();
  await button(dialog, "workspaceSetup.targets.delete").click();
  await button(dialog, "workspaceSetup.targets.delete").click();
  await expect(dialog).toHaveCount(0);
  await expect(main.getByText("Fast", { exact: true })).toHaveCount(0);
  expect(server.writes.map(({ operation }) => operation)).toEqual([
    "TARGET_CREATE",
    "TARGET_DELETE",
  ]);
});

adminTest("saved replies are added, found and deleted", async ({ page }) => {
  const server = setupWorkspace({ locale });
  const main = await open(page, "replies", server);
  const dialog = dialogOf(page);
  await button(page, "conversationSetup.replies.new").click();
  // Any change makes the form savable; the empty fields are then named.
  await dialog
    .getByLabel(t("conversationSetup.replies.shortcut"))
    .fill("/welcome");
  await save(dialog).click();
  await expect(
    dialog.getByText(t("conversationSetup.field.required")),
  ).toHaveCount(2);
  await nameField(page).fill("Welcome");
  const text = dialog.getByLabel(t("conversationSetup.replies.text"));
  await text.fill("Hello ");
  await button(dialog, "conversationSetup.placeholder.customer").click();
  await expect(text).toHaveValue("Hello {customer}");
  await save(dialog).click();
  await expect(dialog).toHaveCount(0);
  expect(server.writes[0].input).toMatchObject({
    name: "Welcome",
    shortcut: "welcome",
    body: "Hello {customer}",
    language: null,
    team_ids: [],
    active: true,
  });
  await main.getByRole("searchbox").fill("welc");
  await expect(main.getByText(server.rows.SAVED_REPLY[0].name)).toHaveCount(0);
  await main.getByRole("button", { name: "Welcome", exact: true }).click();
  await button(dialog, "conversationSetup.delete").click();
  const confirm = page.getByRole("alertdialog");
  await expect(button(confirm, "conversationSetup.keep")).toBeFocused();
  await button(confirm, "conversationSetup.delete").click();
  await expect(
    main.getByText(t("conversationSetup.replies.noMatch")),
  ).toBeVisible();
  expect(server.writes.map(({ operation }) => operation)).toEqual([
    "SAVED_REPLY_CREATE",
    "SAVED_REPLY_DELETE",
  ]);
});

adminTest(
  "tags and fields are added, changed and deleted",
  async ({ page }) => {
    const server = setupWorkspace({ locale });
    const main = await open(page, "tags", server);
    const dialog = dialogOf(page);
    const confirm = page.getByRole("alertdialog");
    const [, , prices] = server.rows.TAG;
    await button(main, "conversationSetup.tags.add").click();
    const input = main.getByLabel(t("conversationSetup.tags.name"));
    await input.fill(prices.name);
    await pressWhenReady(input, "Enter");
    await expect(
      main.getByText(t("conversationSetup.field.duplicate")),
    ).toBeVisible();
    await input.fill("Urgent");
    await pressWhenReady(input, "Enter");
    await expect(
      main.getByRole("button", { name: "Urgent", exact: true }),
    ).toBeVisible();
    await expect(input).toHaveValue("");
    await input.press("Escape");
    await main.getByRole("button", { name: prices.name, exact: true }).click();
    await button(dialog, "conversationSetup.delete").click();
    await expect(confirm).toContainText(
      t("conversationSetup.tags.deleteBody", {
        count: formatNumber(14, locale),
      }),
    );
    await button(confirm, "conversationSetup.delete").click();
    await expect(dialog).toHaveCount(0);

    await button(main, "conversationSetup.fields.add").click();
    await nameField(page).fill("Branch");
    await dialog
      .getByLabel(t("conversationSetup.fields.type"), { exact: true })
      .selectOption("choice");
    await save(dialog).click();
    const choices = dialog.getByLabel(t("conversationSetup.fields.choices"));
    await expect(choices).toBeFocused();
    await choices.fill("North\nSouth");
    await save(dialog).click();
    await expect(dialog).toHaveCount(0);
    await main.getByRole("button", { name: "Branch", exact: true }).click();
    await dialog
      .getByRole("switch", { name: t("conversationSetup.fields.required") })
      .click();
    await save(dialog).click();
    await expect(dialog).toHaveCount(0);
    await main.getByRole("button", { name: "Branch", exact: true }).click();
    await button(dialog, "conversationSetup.delete").click();
    await button(confirm, "conversationSetup.delete").click();
    await expect(main.getByText("Branch")).toHaveCount(0);
    expect(server.writes.map(({ operation }) => operation)).toEqual([
      "TAG_CREATE",
      "TAG_DELETE",
      "FIELD_CREATE",
      "FIELD_SAVE",
      "FIELD_DELETE",
    ]);
    expect(server.writes[3].input).toMatchObject({
      choices: ["North", "South"],
      required: true,
      expected_version: "1",
    });
  },
);

adminTest(
  "the customer rating question, wait and teams are saved",
  async ({ page }) => {
    const server = setupWorkspace({ locale });
    const main = await open(page, "rating", server);
    await question(page).fill("");
    await save(page).click();
    await expect(question(page)).toBeFocused();
    await expect(
      main.getByText(t("conversationSetup.field.required")),
    ).toBeVisible();
    await question(page).fill("Rate us 1 to 5");
    await expect(
      main.getByRole("group", { name: t("conversationSetup.preview") }).last(),
    ).toContainText("Rate us 1 to 5");
    await main.getByLabel(t("conversationSetup.rating.when")).selectOption("5");
    await main.getByLabel(t("conversationSetup.teams.some")).check();
    await save(page).click();
    await expect(
      main.getByText(t("conversationSetup.field.chooseTeam")),
    ).toBeVisible();
    expect(server.writes).toEqual([]);
    await main.getByLabel(billing).check();
    await main
      .getByRole("switch", { name: t("conversationSetup.rating.enabled") })
      .click();
    await save(page).click();
    await expect(save(page)).toBeDisabled();
    await expect(
      main.getByText(t("conversationSetup.notice.saved")),
    ).toBeVisible();
    expect(server.writes[0].input).toMatchObject({
      enabled: false,
      question_en: "Rate us 1 to 5",
      delay_minutes: 5,
      team_ids: ["3"],
      expected_version: "1",
    });
  },
);
