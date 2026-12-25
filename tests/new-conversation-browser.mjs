// Synthetic UI interaction proof only; native/backend/provider acceptance is a separate gate.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { arabicMessages } from "../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../lib/i18n/messages/en/index.ts";
import { interpolateMessage } from "../lib/i18n/translate.ts";
import { axeOnReady } from "./helpers/browser-readiness.mjs";
import { syntheticBrowserTrace } from "./helpers/synthetic-browser-trace.mjs";

const base = process.env.WASALX_STORYBOOK_URL ?? "http://127.0.0.1:6227";
const output =
  process.env.WASALX_SYNTHETIC_UI_OUTPUT ??
  "output/playwright/new-conversation";
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  ...(process.env.WASALX_VISUAL_BROWSER_PATH
    ? { executablePath: process.env.WASALX_VISUAL_BROWSER_PATH }
    : {}),
  headless: true,
});
const trace = syntheticBrowserTrace(browser, base, output);

const startKey = "wasalx:conversation-start:storybook";
const caseKey = "wasalx:inbox-create:storybook";
const refusal = (reason) => ({
  state: "NOT_APPLIED",
  effect: "NONE",
  terminal: true,
  reason,
});
const startOptions = (locale) => ({
  connections: [
    { id: "c1", name: "Main line", phone: "+966550100100", templates: true },
    { id: "c2", name: "Second line", phone: null, templates: false },
  ],
  connection_id: "c1",
  templates_state: "READY",
  templates: [
    {
      id: "1.a",
      name: locale === "ar" ? "تذكير بالموعد" : "Appointment reminder",
      language: locale,
      body:
        locale === "ar"
          ? "مرحبًا {{1}}، موعدك {{2}}. اكتب لنا هنا لتغييره."
          : "Hello {{1}}, your appointment is {{2}}. Reply here to change it.",
      variables: 2,
    },
    {
      id: "2.b",
      name: "Hello",
      language: locale,
      body: "Hello.",
      variables: 0,
    },
  ],
  teams: [
    { id: "2", name: "Riyadh Support" },
    { id: "3", name: "Accounts" },
  ],
});
const caseOptions = {
  can_create: true,
  groups: [{ id: "2", name: "Riyadh Support" }],
  owners: [{ id: "12", name: "Maya" }],
  states: [{ id: "2", name: "open", closed: false }],
  customers: [{ id: "20", name: "Huda", email: "huda@example.invalid" }],
  channels: { note: true, email: true },
  upload_constraints: {
    accepted: null,
    maximum_file_bytes: 1000,
    maximum_files: 3,
    maximum_total_bytes: 3000,
  },
};

try {
  for (const locale of ["en", "ar"]) {
    const messages = locale === "ar" ? arabicMessages : englishMessages;
    const t = (key, values) => interpolateMessage(messages[key], values);
    const n = (key, values) => t(`newConversation.${key}`, values);
    const context = await trace.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    page.on("filechooser", () => undefined);
    const calls = [];
    // One answer for each operation; a function or a status can stand in for a body.
    let answers;
    const reset = () => {
      calls.length = 0;
      answers = {
        CONVERSATION_START_OPTIONS: startOptions(locale),
        CREATE_OPTIONS: caseOptions,
      };
    };
    const sent = (operation) =>
      calls.filter((call) => call.operation === operation);
    await page.route("**/api/inbox", async (route) => {
      const { operation, input } = route.request().postDataJSON();
      calls.push({ operation, input });
      let answer = answers[operation];
      if (typeof answer === "function") answer = await answer(input);
      if (answer === "LOST") return route.abort();
      if (typeof answer === "number")
        return route.fulfill({ status: answer, json: {} });
      return route.fulfill({ json: answer ?? {} });
    });
    await page.route("**/api/inbox/upload", (route) =>
      route.fulfill({
        json: {
          items: [
            { id: "70", filename: "a.txt", mime_type: "text/plain", size: 4 },
          ],
        },
      }),
    );
    const dialog = page.getByRole("dialog", { name: n("title") });
    const button = (name) => dialog.getByRole("button", { name, exact: true });
    const opener = page.locator("#open");
    const open = async () => {
      await page.goto(
        `${base}/iframe.html?id=product-new-conversation--${locale === "ar" ? "arabic" : "english"}&viewMode=story`,
      );
      await opener.click();
      await expect(dialog).toBeVisible();
    };
    const fill = async () => {
      await page.locator("#new-conversation-to").fill("00966 55 010 0142");
      await page.locator("#new-conversation-template").selectOption("1.a");
      await page.locator("#new-conversation-value-1").fill("Noura");
      await page.locator("#new-conversation-value-2").fill(" tomorrow ");
      await page.locator("#new-conversation-team").selectOption("2");
    };
    const stored = (key) =>
      page.evaluate((name) => sessionStorage.getItem(name), key);

    // Rejected fields: the button stays enabled, focus goes to the first one, nothing is sent.
    reset();
    await open();
    const phone = page.locator("#new-conversation-to");
    await expect(phone).toBeFocused();
    await button(n("send")).click();
    await expect(phone).toBeFocused();
    await expect(phone).toHaveAttribute("aria-invalid", "true");
    await expect(phone).toHaveAccessibleDescription(
      n("error.phone", {
        example: "\u2068+966\u00a055\u00a0010\u00a00142\u2069",
      }),
    );
    await expect(page.locator("#new-conversation-template")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await expect(page.locator("#new-conversation-team")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await phone.fill("+966 55 010 0100");
    await expect(phone).toHaveAccessibleDescription(n("error.ownNumber"));
    assert.equal(sent("CONVERSATION_START").length, 0);

    // Escape asks before a draft is lost, and focus returns to the button that opened the dialog.
    await page.keyboard.press("Escape");
    const keep = button(t("ticketExtras.keepDraft"));
    await expect(keep).toBeFocused();
    await keep.click();
    await expect(phone).toHaveValue("+966 55 010 0100");
    await page.keyboard.press("Escape");
    await button(t("ticketExtras.closeDraft")).click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();

    // Applied: a double press sends once, and the new conversation opens.
    await open();
    await fill();
    await expect(
      dialog.getByRole("group", { name: n("preview") }),
    ).toContainText("Noura");
    const axe = await (
      await axeOnReady(page, "dialog")
    )
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    assert.deepEqual(
      axe.violations.map((row) => ({
        id: row.id,
        nodes: row.nodes.map((node) => node.target),
      })),
      [],
    );
    const gate = Promise.withResolvers();
    answers.CONVERSATION_START = async () => {
      await gate.promise;
      return {
        state: "APPLIED",
        ticket_id: "42",
        ticket_number: "1042",
        delivery_state: "PENDING",
      };
    };
    await page
      .locator("form")
      .first()
      .evaluate((form) => {
        form.requestSubmit();
        form.requestSubmit();
      });
    await expect.poll(() => sent("CONVERSATION_START").length).toBe(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    gate.resolve();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("output")).toHaveText("1042");
    assert.equal(sent("CONVERSATION_START").length, 1);
    const { operation_id, ...applied } = sent("CONVERSATION_START")[0].input;
    assert.match(operation_id, /^[0-9a-f-]{36}$/u);
    assert.deepEqual(applied, {
      connection_id: "c1",
      to: "+966550100142",
      template_id: "1.a",
      variables: ["Noura", "tomorrow"],
      team_id: "2",
    });
    assert.equal(await stored(startKey), null);

    // Existing: says so, sends nothing more, and opens that conversation.
    reset();
    answers.CONVERSATION_START = {
      state: "EXISTING",
      ticket_id: "7",
      ticket_number: "1007",
    };
    await open();
    await fill();
    await button(n("send")).click();
    await expect(dialog.getByText(n("existing"))).toBeFocused();
    await button(n("openExisting")).click();
    await expect(page.locator("output")).toHaveText("1007");

    // Every refusal is final and keeps the draft; a new attempt is a new operation.
    reset();
    await open();
    await fill();
    for (const reason of [
      "NUMBER_UNAVAILABLE",
      "CONTACT_UNAVAILABLE",
      "CONVERSATION_EXISTS",
      "PAYMENT_RESPONSIBILITY_REQUIRED",
      "ACCOUNT_RETIRED",
      "WINDOW_NOT_CLOSED",
      "REFUSED",
      "UNAVAILABLE",
      "NOT_ADMITTED",
      "CANCELLED",
      "TEMPLATE_CHANGED",
    ]) {
      answers.CONVERSATION_START = refusal(reason);
      await button(n("send")).click();
      await expect(dialog.getByRole("alert")).toHaveText(
        n(`refused.${reason}`),
      );
    }
    await expect(phone).toHaveValue("00966 55 010 0142");
    await expect(page.locator("#new-conversation-template")).toHaveValue("");
    await expect
      .poll(() => sent("CONVERSATION_START_OPTIONS").length)
      .toBeGreaterThan(1);

    // Lost answer: the reference survives a reload, and only its receipt is asked for.
    reset();
    answers.CONVERSATION_START = "LOST";
    answers.CONVERSATION_START_RECEIPT = { state: "UNKNOWN" };
    await open();
    await fill();
    await button(n("send")).click();
    await expect(dialog.getByText(n("unknown"))).toBeVisible();
    await expect(button(n("send"))).toHaveCount(0);
    const lost = sent("CONVERSATION_START")[0].input.operation_id;
    assert.deepEqual(JSON.parse(await stored(startKey)), {
      operation_id: lost,
    });
    await button(n("checkAgain")).click();
    await expect(dialog.getByText(n("stillUnknown"))).toBeVisible();
    await open();
    await expect(dialog.getByText(n("unknown"))).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(n("pending"))).toBeVisible();
    await page.getByRole("button", { name: n("review"), exact: true }).click();
    answers.CONVERSATION_START_RECEIPT = refusal("CANCELLED");
    await button(n("stop")).click();
    await expect(dialog.getByRole("alert")).toHaveText(n("refused.CANCELLED"));
    await expect(page.locator("#new-conversation-to")).toBeVisible();
    assert.equal(sent("CONVERSATION_START").length, 1);
    assert.deepEqual(
      sent("CONVERSATION_START_RECEIPT").map((call) => call.input),
      [
        { operation_id: lost, action: "LOOKUP" },
        { operation_id: lost, action: "CANCEL_IF_UNADMITTED" },
      ],
    );
    assert.equal(await stored(startKey), null);
    await expect(page.getByText(n("pending"))).toHaveCount(0);

    // Without an official number one line explains it and the case form is open.
    for (const [answer, reason] of [
      [
        {
          connections: [],
          connection_id: null,
          templates_state: "UNAVAILABLE",
          templates: [],
          teams: [],
        },
        "noNumber",
      ],
      [
        {
          ...startOptions(locale),
          templates_state: "UNAVAILABLE",
          templates: [],
        },
        "templatesUnavailable",
      ],
      [404, "templatesUnavailable"],
    ]) {
      reset();
      answers.CONVERSATION_START_OPTIONS = answer;
      await open();
      await expect(dialog.getByText(n(reason))).toBeVisible();
      await expect(page.locator("#wx-ticket-create-team")).toBeVisible();
      await expect(button(n("whatsapp"))).toHaveCount(0);
    }

    // The case form: field errors, a file, one lost answer, then the same operation is confirmed.
    await button(n("createCase")).click();
    await expect(page.locator("#wx-ticket-create-team")).toBeFocused();
    await expect(page.locator("#wx-ticket-title")).toHaveAccessibleDescription(
      n("error.subject"),
    );
    await page.locator("#wx-ticket-create-team").selectOption("2");
    await expect(page.locator("#wx-ticket-customer")).toBeEnabled();
    await page.locator("#wx-ticket-customer").selectOption("20");
    await page.locator("#wx-ticket-title").fill("Call about an order");
    await page.locator("#inbox-create-files").setInputFiles({
      name: "a.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("test"),
    });
    await expect(dialog.getByText("a.txt").first()).toBeVisible();
    answers.CREATE_TICKET = "LOST";
    await button(n("createCase")).click();
    await expect(dialog.getByText(n("unknownCase"))).toBeVisible();
    await expect(button(n("createCase"))).toHaveCount(0);
    const created = sent("CREATE_TICKET")[0].input;
    assert.deepEqual(created.attachment_ids, ["70"]);
    assert.equal(created.customer_id, "20");
    assert.deepEqual(JSON.parse(await stored(caseKey)), {
      operation_id: created.operation_id,
    });
    answers.CREATE_RECEIPT = refusal("CANCELLED");
    await button(n("stopCase")).click();
    await expect(dialog.getByText(n("caseNotCreated"))).toBeVisible();
    await expect(page.locator("#wx-ticket-title")).toHaveValue(
      "Call about an order",
    );
    answers.CREATE_TICKET = (input) => ({
      state: "APPLIED",
      operation_id: input.operation_id,
      ticket_number: "1050",
      article_id: "9",
    });
    await button(n("createCase")).click();
    await expect(page.locator("output")).toHaveText("1050");
    const operations = sent("CREATE_TICKET").map(
      (call) => call.input.operation_id,
    );
    assert.equal(new Set(operations).size, 2);
    assert.equal(await stored(caseKey), null);
    await trace.closeContext(context);
  }
  console.log(
    "Synthetic new conversation: EN and AR results, recovery, drafts and Axe checks passed.",
  );
} catch (error) {
  await trace.retainFailure();
  throw error;
} finally {
  await browser.close();
}
