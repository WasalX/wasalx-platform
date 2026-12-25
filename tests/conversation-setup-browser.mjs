// Settings screens for saved replies, tags, fields and customer rating against a synthetic workspace. No native acceptance.
import { axeOnReady } from "./helpers/browser-readiness.mjs";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { interpolateMessage } from "../lib/i18n/translate.ts";

const output =
  process.env.WASALX_SYNTHETIC_UI_OUTPUT ??
  "output/playwright/conversation-setup";
const base = process.env.WASALX_STORYBOOK_URL ?? "http://127.0.0.1:6227";
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  ...(process.env.WASALX_VISUAL_BROWSER_PATH
    ? { executablePath: process.env.WASALX_VISUAL_BROWSER_PATH }
    : {}),
  headless: true,
});

const id = { TAG: "tag_id", FIELD: "field_id", SAVED_REPLY: "reply_id" };

/** Versioned rows, idempotent writes and receipts, like the server contract. */
function workspace() {
  const state = {
    manage: true,
    teams: [
      { id: "1", name: "Customer care", active: true },
      { id: "2", name: "Billing", active: true },
      { id: "3", name: "Old team", active: false },
    ],
    SAVED_REPLY: [
      {
        id: "1",
        name: "In progress",
        shortcut: "progress",
        body: "Hello {customer}, your request {case} is in progress.",
        language: "en",
        team_ids: [],
        active: true,
        version: "1",
      },
      {
        id: "2",
        name: "Closed for today",
        shortcut: "",
        body: "We answer from 8 AM.",
        language: null,
        team_ids: [],
        active: false,
        version: "1",
      },
      {
        id: "3",
        name: "تم استلام طلبك",
        shortcut: "استلام",
        body: "أهلًا {customer}، استلمنا طلبك.",
        language: "ar",
        team_ids: ["2"],
        active: true,
        version: "1",
      },
    ],
    TAG: ["Request", "VIP", "Prices", "Billing", "Complaint"].map(
      (name, index) => ({
        id: String(index + 1),
        name,
        used: index * 7,
        version: "1",
      }),
    ),
    FIELD: [
      {
        id: "1",
        name: "Reference number",
        type: "text",
        choices: [],
        required: true,
        active: true,
        version: "1",
      },
      {
        id: "2",
        name: "City",
        type: "choice",
        choices: ["Riyadh", "Jeddah"],
        required: false,
        active: true,
        version: "1",
      },
      {
        id: "3",
        name: "Appointment date",
        type: "date",
        choices: [],
        required: false,
        active: false,
        version: "1",
      },
    ],
    rating: {
      enabled: true,
      question_en: "How did we do? Reply 1 to 5.",
      question_ar: "كيف كانت خدمتنا؟ أرسل رقمًا من 1 إلى 5.",
      delay_minutes: 60,
      team_ids: [],
      version: "1",
    },
  };
  const receipts = new Map();
  const writes = [];
  const failures = [];
  const respond = (status, json) => ({ status, json });
  const apply = (operation, input) => {
    if (receipts.has(input.operation_id))
      return respond(409, { code: "WORKSPACE_CONFLICT" });
    const conflict = respond(409, { message: "Conflict" });
    const { operation_id, expected_version, ...values } = input;
    if (operation === "RATING_SAVE") {
      if (expected_version !== state.rating.version) return conflict;
      state.rating = {
        ...values,
        version: String(Number(expected_version) + 1),
      };
    } else {
      const [, kind, verb] = /^(.+)_(CREATE|SAVE|DELETE)$/u.exec(operation);
      const { [id[kind]]: target, ...row } = values;
      const rows = state[kind];
      const current = rows.find((item) => item.id === target);
      if (verb !== "CREATE" && current?.version !== expected_version)
        return conflict;
      if (
        kind !== "SAVED_REPLY" &&
        verb !== "DELETE" &&
        rows.some(
          (item) =>
            item !== current &&
            item.name.toLowerCase() === row.name.toLowerCase(),
        )
      )
        return conflict;
      if (verb === "CREATE")
        rows.push({
          used: 0,
          ...row,
          id: String(rows.length + 20),
          version: "1",
        });
      else if (verb === "SAVE")
        Object.assign(current, row, {
          version: String(Number(current.version) + 1),
        });
      else rows.splice(rows.indexOf(current), 1);
    }
    receipts.set(operation_id, { state: "APPLIED", id: "1" });
    writes.push({ operation, input });
    return respond(200, receipts.get(operation_id));
  };
  const answer = (operation, input) => {
    if (operation === "TEAM_LIST")
      return respond(200, { items: state.teams, next_cursor: null });
    if (operation === "RATING_SHOW")
      return respond(200, { ...state.rating, can_manage: state.manage });
    if (operation === "SETUP_RECEIPT") {
      assert.deepEqual(Object.keys(input).sort(), [
        "cancel_if_missing",
        "kind",
        "operation_id",
      ]);
      if (input.kind === "RATING_SAVE" && state.noRatingReceipt)
        return respond(400, {});
      if (!receipts.has(input.operation_id) && input.cancel_if_missing)
        receipts.set(input.operation_id, { state: "CANCELLED" });
      return respond(
        200,
        receipts.get(input.operation_id) ?? { state: "UNKNOWN" },
      );
    }
    if (operation.endsWith("_LIST")) {
      const query = input.query?.toLowerCase() ?? "";
      return respond(200, {
        items: state[operation.slice(0, -5)].filter((row) =>
          `${row.name} ${row.shortcut ?? ""}`.toLowerCase().includes(query),
        ),
        next_cursor: null,
        can_manage: state.manage,
      });
    }
    return apply(operation, input);
  };
  return {
    state,
    writes,
    /** "before": the request never arrives. "after": it is saved but the answer is lost. Or a refusal. */
    failNext: (failure) => failures.push(failure),
    async route(route) {
      const { operation, input } = route.request().postDataJSON();
      const write = /_(?:CREATE|SAVE|DELETE)$/u.test(operation);
      const failure = write ? failures.shift() : undefined;
      if (failure === "before") return route.abort("failed");
      if (failure && failure !== "after")
        return route.fulfill({ status: failure.status, json: failure.json });
      const result = answer(operation, input);
      return failure === "after"
        ? route.abort("failed")
        : route.fulfill(result);
    },
  };
}

for (const locale of ["en", "ar"]) {
  const messages = getMessages(locale);
  const t = (key, values) => {
    const message =
      messages[
        (key.includes(".") && key.startsWith("common")) ||
        key.startsWith("tenant")
          ? key
          : `conversationSetup.${key}`
      ];
    assert.ok(message, key);
    return interpolateMessage(message, values);
  };
  const number = (value) =>
    new Intl.NumberFormat(locale === "ar" ? "ar-SA" : "en").format(value);

  const open = async (
    screen,
    { phone = false, theme = "light", server = workspace() } = {},
  ) => {
    const context = await browser.newContext({
      viewport: phone
        ? { width: 390, height: 844 }
        : { width: 1100, height: 900 },
      hasTouch: phone,
      isMobile: phone,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/inbox", (route) => server.route(route));
    await page.goto(
      `${base}/iframe.html?${new URLSearchParams({
        id: `product-conversation-setup--${screen}`,
        viewMode: "story",
        globals: `auditTheme:${theme};auditLocale:${locale}`,
      })}`,
      { waitUntil: "networkidle" },
    );
    await expect(page.getByText(t("load.loading"))).toHaveCount(0);
    const button = (key, scope = page) =>
      scope.getByRole("button", { name: t(key), exact: true });
    return {
      page,
      server,
      button,
      dialog: page.getByRole("dialog"),
      async close() {
        assert.deepEqual(errors, []);
        await context.close();
      },
      async audit(name) {
        const { violations } = await (
          await axeOnReady(page, "#storybook-root")
        )
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        assert.deepEqual(
          violations.map((item) => [
            item.id,
            item.nodes.map((node) => node.target),
          ]),
          [],
          name,
        );
        const width = await page.evaluate(() => [
          document.documentElement.scrollWidth,
          innerWidth,
        ]);
        assert.ok(width[0] <= width[1], `${name} scrolls sideways`);
        // Right-to-left overflow does not widen the page, so measure the controls and cards themselves.
        const outside = await page.evaluate(() =>
          [
            ...document.querySelectorAll(
              "main section, main label, main button, dialog :is(input, textarea, select, button)",
            ),
          ]
            .filter((element) => {
              const box = element.getBoundingClientRect();
              return box.width && (box.left < -1 || box.right > innerWidth + 1);
            })
            .map(
              (element) =>
                `${element.tagName} ${element.textContent?.slice(0, 60)}`,
            ),
        );
        assert.deepEqual(outside, [], `${name} stays inside the viewport`);
        const slash = await page.evaluate(() => {
          const sign = document.querySelector("dialog i[aria-hidden]");
          return (
            !sign ||
            sign.getBoundingClientRect().right <=
              sign.nextElementSibling.getBoundingClientRect().left +
                Number.parseFloat(
                  getComputedStyle(sign.nextElementSibling).paddingLeft,
                )
          );
        });
        assert.ok(slash, "the shortcut slash does not cover the text");
        await page.screenshot({
          path: `${output}/${name}-${locale}-${phone ? "phone" : "desktop"}-${theme}.png`,
          animations: "disabled",
          fullPage: true,
        });
      },
    };
  };

  try {
    // Every screen and its editor: accessible, inside the viewport, light and dark, desktop and phone.
    for (const [phone, theme] of [
      [false, "light"],
      [true, "light"],
      [false, "dark"],
    ]) {
      const replies = await open("replies", { phone, theme });
      await replies.audit("replies");
      await replies.page.getByRole("button", { name: "In progress" }).click();
      await expect(
        replies.dialog.getByLabel(t("name"), { exact: true }),
      ).toBeFocused();
      await replies.audit("reply-editor");
      await replies.close();
      const tags = await open("tags", { phone, theme });
      await tags.audit("tags");
      await tags.page.getByRole("button", { name: "City" }).click();
      await tags.audit("field-editor");
      await tags.close();
      const rating = await open("rating", { phone, theme });
      await rating.audit("rating");
      await rating.close();
    }

    // Saved reply: field errors, placeholder at the cursor, preview, then the exact write.
    {
      const { page, server, button, dialog, close } = await open("replies");
      await button("replies.new").click();
      await dialog.getByLabel(t("replies.language")).selectOption("ar");
      await button("common.actions.save", dialog).click();
      await expect(dialog.getByLabel(t("name"), { exact: true })).toBeFocused();
      await expect(dialog.getByText(t("field.required"))).toHaveCount(2);
      assert.equal(server.writes.length, 0);
      await dialog.getByLabel(t("name"), { exact: true }).fill("Welcome");
      await dialog.getByLabel(t("replies.shortcut")).fill("/welcome");
      const body = dialog.getByLabel(t("replies.text"));
      await body.fill("Hi !");
      await body.evaluate((field) => field.setSelectionRange(3, 3));
      await button("placeholder.customer", dialog).click();
      await expect(body).toHaveValue("Hi {customer}!");
      await expect(
        dialog.getByRole("group", { name: t("preview") }),
      ).toHaveText(`Hi ${t("placeholder.customer")}!`);
      await dialog.getByLabel(t("teams.some")).check();
      await button("common.actions.save", dialog).click();
      await expect(dialog.getByText(t("field.chooseTeam"))).toBeVisible();
      assert.equal(
        server.writes.length,
        0,
        "no team chosen never means every team",
      );
      await expect(dialog.getByLabel("Old team")).toHaveCount(0);
      await dialog.getByLabel("Billing").check();
      await button("common.actions.save", dialog).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole("status")).toHaveText(t("notice.saved"));
      const { operation_id, ...input } = server.writes[0].input;
      assert.match(operation_id, /^[0-9a-f-]{36}$/u);
      assert.deepEqual(input, {
        name: "Welcome",
        shortcut: "welcome",
        body: "Hi {customer}!",
        language: "ar",
        team_ids: ["2"],
        active: true,
      });
      assert.equal(await page.evaluate(() => sessionStorage.length), 0);
      await page.getByRole("searchbox").fill("welc");
      await expect(page.getByRole("listitem")).toHaveCount(1);
      await page.getByRole("searchbox").fill("nothing");
      await expect(page.getByText(t("replies.noMatch"))).toBeVisible();
      await close();
    }

    // Conflict: the draft stays, nothing is overwritten until the person decides.
    {
      const { page, server, button, dialog, close } = await open("replies");
      const change = (name) =>
        Object.assign(server.state.SAVED_REPLY[0], {
          name,
          version: String(Number(server.state.SAVED_REPLY[0].version) + 1),
        });
      await page.getByRole("button", { name: "In progress" }).click();
      const name = dialog.getByLabel(t("name"), { exact: true });
      await name.fill("Mine");
      change("Theirs");
      await button("common.actions.save", dialog).click();
      await expect(dialog.getByText(t("conflict.changed"))).toBeVisible();
      await expect(name).toHaveValue("Mine");
      await expect(button("common.actions.save", dialog)).toBeDisabled();
      assert.equal(server.writes.length, 0);
      await button("conflict.latest", dialog).click();
      await expect(name).toHaveValue("Theirs");
      await name.fill("Mine again");
      change("Theirs again");
      await button("common.actions.save", dialog).click();
      await button("conflict.keep", dialog).click();
      await button("common.actions.save", dialog).click();
      await expect(dialog).toHaveCount(0);
      assert.equal(server.writes[0].input.expected_version, "3");
      assert.equal(server.state.SAVED_REPLY[0].name, "Mine again");
      await page.getByRole("button", { name: "Mine again" }).click();
      await name.fill("Late");
      server.state.SAVED_REPLY.shift();
      await button("common.actions.save", dialog).click();
      await expect(dialog.getByText(t("conflict.gone"))).toBeVisible();
      await close();
    }

    // Unknown outcome: never sent twice, survives a reload, and the receipt settles it.
    {
      const { page, server, button, dialog, close } = await open("replies");
      await button("replies.new").click();
      await dialog.getByLabel(t("name"), { exact: true }).fill("Lost answer");
      await dialog.getByLabel(t("replies.text")).fill("Hello");
      server.failNext("after");
      await button("common.actions.save", dialog).click();
      await expect(dialog.getByText(t("unknown.body"))).toBeVisible();
      await expect(button("common.actions.save", dialog)).toBeDisabled();
      const stored = await page.evaluate(() => Object.entries(sessionStorage));
      assert.equal(stored.length, 1);
      assert.equal(
        stored[0][0],
        "wasalx:conversation-setup:replies:storybook:synthetic",
      );
      assert.deepEqual(
        Object.keys(JSON.parse(stored[0][1])).sort(),
        ["kind", "operation_id"],
        "no text is stored",
      );
      page.on("dialog", (prompt) => prompt.accept());
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.getByText(t("unknown.body"))).toBeVisible();
      await button("unknown.check").click();
      await expect(page.getByRole("status")).toHaveText(t("notice.saved"));
      assert.equal(server.writes.length, 1);
      assert.equal(await page.evaluate(() => sessionStorage.length), 0);

      await page.getByRole("button", { name: "Lost answer" }).click();
      await dialog.getByLabel(t("replies.text")).fill("Changed");
      server.failNext("before");
      await button("common.actions.save", dialog).click();
      await expect(button("unknown.cancel", dialog)).toHaveCount(0);
      await button("unknown.check", dialog).click();
      await expect(dialog.getByText(t("unknown.missing"))).toBeVisible();
      await button("unknown.cancel", dialog).click();
      await expect(dialog.getByText(t("notice.cancelled"))).toBeVisible();
      await expect(dialog.getByLabel(t("replies.text"))).toHaveValue("Changed");
      await button("common.actions.save", dialog).click();
      await expect(dialog).toHaveCount(0);
      assert.equal(server.writes.length, 2);
      await close();
    }

    // Recent sign-in is required: the draft stays and the link comes back to this tab.
    {
      const { page, server, button, dialog, close } = await open("replies");
      await page.getByRole("button", { name: "In progress" }).click();
      await dialog.getByLabel(t("name"), { exact: true }).fill("Kept");
      server.failNext({
        status: 403,
        json: { code: "REAUTHENTICATION_REQUIRED" },
      });
      await button("common.actions.save", dialog).click();
      const link = dialog.getByRole("link", { name: t("signIn") });
      await expect(link).toHaveAttribute(
        "href",
        "/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dsettings%26tab%3Dreplies",
      );
      await expect(dialog.getByLabel(t("name"), { exact: true })).toHaveValue(
        "Kept",
      );
      assert.equal(await page.evaluate(() => sessionStorage.length), 0);
      await page.keyboard.press("Escape");
      await expect(
        dialog.getByText(t("tenant.dialog.discard.title")),
      ).toBeVisible();
      await close();
    }

    // Tags: add inline, refuse a duplicate, rename, and delete only after the count was shown.
    {
      const { page, server, button, dialog, close } = await open("tags");
      await button("tags.add").click();
      const name = page.getByLabel(t("tags.name"));
      await expect(name).toBeFocused();
      await name.fill("vip");
      await page.keyboard.press("Enter");
      await expect(page.getByText(t("field.duplicate"))).toBeVisible();
      assert.equal(server.writes.length, 0);
      await name.fill("Urgent");
      await button("add", page.locator("form")).click();
      await expect(page.getByRole("button", { name: "Urgent" })).toBeVisible();
      await expect(page.getByLabel(t("tags.name"))).toHaveValue("");
      await expect(page.getByLabel(t("tags.name"))).toBeFocused();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Prices" }).click();
      await dialog.getByLabel(t("name"), { exact: true }).fill("Costs");
      await button("common.actions.save", dialog).click();
      await expect(page.getByRole("button", { name: "Costs" })).toBeVisible();
      await page.getByRole("button", { name: "Costs" }).click();
      await button("delete", dialog).click();
      const confirm = page.getByRole("alertdialog");
      await expect(confirm).toContainText(
        t("tags.deleteBody", { count: number(14) }),
      );
      await expect(button("keep", confirm)).toBeFocused();
      await button("keep", confirm).click();
      assert.equal(server.writes.length, 2);
      await button("delete", dialog).click();
      await button("delete", confirm).click();
      await expect(page.getByRole("button", { name: "Costs" })).toHaveCount(0);
      assert.deepEqual(
        server.writes.map((write) => write.operation),
        ["TAG_CREATE", "TAG_SAVE", "TAG_DELETE"],
      );
      await close();
    }

    // Fields: a choice list needs choices, and a type with answers cannot change.
    {
      const { page, server, button, dialog, close } = await open("tags");
      await button("fields.add").click();
      await dialog.getByLabel(t("name"), { exact: true }).fill("Branch");
      await dialog.getByLabel(t("fields.type")).selectOption("choice");
      await button("common.actions.save", dialog).click();
      await expect(dialog.getByLabel(t("fields.choices"))).toBeFocused();
      await dialog.getByLabel(t("fields.choices")).fill("North\n\n South \n");
      await dialog.getByRole("switch", { name: t("fields.required") }).click();
      await button("common.actions.save", dialog).click();
      await expect(page.getByRole("button", { name: "Branch" })).toBeVisible();
      const { operation_id, ...input } = server.writes[0].input;
      assert.ok(operation_id);
      assert.deepEqual(input, {
        name: "Branch",
        type: "choice",
        choices: ["North", "South"],
        required: true,
        active: true,
      });
      await page.getByRole("button", { name: "City" }).click();
      await dialog.getByLabel(t("fields.type")).selectOption("text");
      server.failNext({ status: 409, json: {} });
      await button("common.actions.save", dialog).click();
      await expect(dialog.getByText(t("conflict.type"))).toBeVisible();
      await close();
    }

    // Rating: validation, preview, save, conflict and a server without a rating receipt.
    {
      const { page, server, button, close } = await open("rating");
      const save = button("common.actions.save");
      await expect(save).toBeDisabled();
      const question = page.getByLabel(t("rating.question.en"));
      await question.fill("");
      await save.click();
      await expect(question).toBeFocused();
      await expect(page.getByText(t("field.required"))).toBeVisible();
      await question.fill("Rate us\nfrom 1 to 5");
      await expect(question).toHaveValue("Rate us from 1 to 5");
      await expect(
        page.getByRole("group", { name: t("preview") }).last(),
      ).toContainText("Rate us from 1 to 5");
      await page.getByLabel(t("rating.when")).selectOption("5");
      await save.click();
      await expect(page.getByRole("status")).toHaveText(t("notice.saved"));
      assert.equal(server.writes[0].input.question_en, "Rate us from 1 to 5");
      assert.equal(server.writes[0].input.delay_minutes, 5);
      assert.equal(server.writes[0].input.expected_version, "1");

      const toggle = page.getByRole("switch", { name: t("rating.enabled") });
      await expect(save).toBeDisabled();
      await toggle.click();
      server.state.rating = {
        ...server.state.rating,
        delay_minutes: 30,
        version: "9",
      };
      await save.click();
      await expect(page.getByText(t("conflict.changed"))).toBeVisible();
      await expect(toggle).not.toBeChecked();
      await button("conflict.keep").click();
      server.state.noRatingReceipt = true;
      server.failNext("after");
      await save.click();
      await button("unknown.check").click();
      await expect(page.getByText(t("unknown.body"))).toHaveCount(0);
      await expect(toggle).not.toBeChecked();
      await expect(save).toBeDisabled();
      assert.equal(server.writes.length, 2);
      assert.equal(server.writes[1].input.expected_version, "9");
      await close();
    }

    // Read-only people see the same content without one control that changes it.
    for (const screen of ["replies", "tags", "rating"]) {
      const server = workspace();
      server.state.manage = false;
      const { page, audit, close } = await open(screen, { server });
      for (const role of ["switch", "textbox", "combobox", "radio", "checkbox"])
        await expect(page.getByRole(role), `${screen} ${role}`).toHaveCount(0);
      // The rating preview keeps its language choice.
      await expect(page.getByRole("button")).toHaveCount(
        screen === "rating" ? 2 : 0,
      );
      await audit(`${screen}-read-only`);
      await close();
    }

    // Unavailable and denied reads say so and never show an empty list.
    for (const [status, key] of [
      [404, "load.unavailable"],
      [403, "load.denied"],
    ]) {
      const { page, close } = await open("replies", {
        server: { route: (route) => route.fulfill({ status, json: {} }) },
      });
      await expect(page.getByText(t(key))).toBeVisible();
      await expect(page.getByText(t("replies.empty"))).toHaveCount(0);
      await close();
    }
    console.log(`conversation setup ${locale}: ok`);
  } catch (error) {
    await browser.close();
    throw error;
  }
}
await browser.close();
