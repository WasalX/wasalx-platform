import { expect, test } from "@playwright/test";
import type {
  MessageTemplateSubmission,
  MessageTemplateView,
} from "../../packages/core/src/message-template-contract";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { openNumberSections } from "../helpers/number-sections";
import { installMetaTemplateListFixture } from "./meta-routing.fixture";
import { captureViewport } from "./viewport-capture";

const id = (n: number) =>
  `95000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const role = process.env.WASALX_E2E_ROLE ?? "tenant_admin";

// Browser behavior against mocked HTTP. Nothing reaches Meta.
test("templates are written, sent and followed for each number", async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const t = createTranslator(getMessages(locale));
  const writable = ["tenant_owner", "tenant_admin"].includes(role);
  const [here, other] = [id(1), id(2)];
  const names = { [here]: "Support", [other]: "Sales" };
  let items: MessageTemplateView[] = [];
  let sequence = 10;
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  const submission = (
    connectionId: string,
    changed: Partial<MessageTemplateSubmission>,
  ): MessageTemplateSubmission => ({
    connectionId,
    state: "SUBMITTED",
    current: true,
    status: "PENDING",
    category: "UTILITY",
    reason: null,
    quality: null,
    error: null,
    checkedAt: "2026-12-20T09:00:00.000Z",
    ...changed,
  });
  if (!writable)
    items = [
      {
        id: id(9),
        name: "order_ready",
        language: "en",
        category: "UTILITY",
        content: {
          header: null,
          body: "Order {{1}} is ready to collect.",
          examples: ["1042"],
          footer: null,
          buttons: [],
        },
        revision: 1,
        updatedAt: "2026-12-20T09:00:00.000Z",
        submissions: [
          submission(here, { status: "REJECTED", reason: "INVALID_FORMAT" }),
        ],
      },
    ];

  await openNumberSections(page, "templates");
  await installMetaTemplateListFixture(page);
  await page.route(`**/api/connections/${here}`, (route) =>
    route.fulfill({
      json: {
        id: here,
        name: names[here],
        provider: "META",
        state: "ACTIVE",
        provider_session_state: "WORKING",
        group_count: 0,
        latest_operation_type: "PROVISION",
        latest_operation_state: "SUCCEEDED",
      },
    }),
  );
  await page.route("**/api/message-templates**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice(
      "/api/message-templates".length,
    );
    if (request.method() === "GET")
      return route.fulfill({
        json: {
          numbers: [
            {
              id: other,
              name: names[other],
              phone: "+966500000002",
              ready: true,
            },
            {
              id: here,
              name: names[here],
              phone: "+966500000001",
              ready: true,
            },
          ],
          items,
          next_cursor: null,
        },
      });
    expect(writable).toBe(true);
    const body = request.postDataJSON();
    writes.push({ method: request.method(), path, body });
    const [, target, action] = path.split("/");
    if (!target) {
      const { name, language, category, content } = body;
      const created: MessageTemplateView = {
        id: id(++sequence),
        name,
        language,
        category,
        content,
        revision: 1,
        updatedAt: "2026-12-20T09:00:00.000Z",
        submissions: [],
      };
      items = [created, ...items];
      return route.fulfill({ status: 201, json: created });
    }
    const current = items.find((item) => item.id === target)!;
    const next: MessageTemplateView = action
      ? {
          ...current,
          submissions: [
            ...current.submissions.filter(
              (item) => item.connectionId !== body.connectionId,
            ),
            submission(body.connectionId, {
              status:
                action === "check"
                  ? "REJECTED"
                  : current.submissions.length
                    ? "APPROVED"
                    : "PENDING",
              reason: action === "check" ? "PROMOTIONAL" : null,
            }),
          ],
        }
      : {
          ...current,
          category: body.category,
          content: body.content,
          revision: current.revision + 1,
          submissions: current.submissions.map((item) => ({
            ...item,
            current: false,
          })),
        };
    items = items.map((item) => (item.id === target ? next : item));
    return route.fulfill({ json: next });
  });
  await page.goto(`/app?view=connections&connection=${here}`);
  const card = page.getByRole("region", {
    name: t("messageTemplates.title"),
    exact: true,
  });
  await expect(card).toBeVisible();
  const state = (word: "draft" | "review" | "approved" | "rejected") =>
    t(`messageTemplates.state.${word}`);
  const row = (name: string) =>
    card
      .getByRole("listitem")
      .filter({ has: page.locator("summary", { hasText: name }) });

  if (!writable) {
    await expect(row("Order ready")).toContainText(state("rejected"));
    await row("Order ready").locator("summary").click();
    await expect(card).toContainText(
      t("messageTemplates.reason.INVALID_FORMAT"),
    );
    await expect(card.getByRole("button")).toHaveCount(0);
    expect(errors).toEqual([]);
    return;
  }

  await expect(card).toContainText(t("messageTemplates.empty"));
  await card
    .getByRole("button", { name: t("messageTemplates.new"), exact: true })
    .click();
  const dialog = page
    .getByRole("dialog")
    .filter({
      has: page.locator("form[data-template-editor]"),
    })
    .last();
  const field = (key: "name" | "language" | "body" | "footer" | "buttonText") =>
    dialog.getByLabel(t(`messageTemplates.editor.${key}`), { exact: true });
  const save = dialog.getByRole("button", {
    name: t("messageTemplates.editor.save"),
    exact: true,
  });
  // Nothing leaves the page until the message meets Meta's rules.
  await save.click();
  await expect(field("name")).toBeFocused();
  await expect(field("body")).toHaveAttribute("aria-invalid", "true");
  await field("name").pressSequentially("Order Ready");
  await expect(field("name")).toHaveValue("order_ready");
  await field("language").selectOption(locale);
  const words =
    locale === "ar"
      ? {
          start: "طلبك ",
          end: " جاهز للاستلام.",
          footer: "متجر الواحة",
          button: "شكرًا",
        }
      : {
          start: "Order ",
          end: " is ready to collect.",
          footer: "Oasis Store",
          button: "Thanks",
        };
  await field("body").fill(words.start);
  await dialog
    .getByRole("button", {
      name: t("messageTemplates.editor.addBlank"),
      exact: true,
    })
    .click();
  await expect(dialog).toContainText(
    t("messageTemplates.problem.BLANK_AT_EDGE"),
  );
  await field("body").fill(`${words.start}{{2}}${words.end}`);
  await expect(dialog).toContainText(t("messageTemplates.problem.BLANK_ORDER"));
  await field("body").fill(`${words.start}{{1}}${words.end}`);
  await dialog
    .getByLabel(t("messageTemplates.editor.sample", { blank: "{{1}}" }), {
      exact: true,
    })
    .fill("1042");
  await field("footer").fill(words.footer);
  await dialog
    .getByRole("button", {
      name: t("messageTemplates.editor.addReply"),
      exact: true,
    })
    .click();
  await field("buttonText").fill(words.button);
  await expect(
    dialog.getByRole("group", {
      name: t("messageTemplates.editor.preview"),
      exact: true,
    }),
  ).toContainText(`${words.start}1042${words.end}`);
  await expect(dialog.locator('[aria-invalid="true"]')).toHaveCount(0);
  expect(
    (await (await axeOnReady(page, "form[data-template-editor]")).analyze())
      .violations,
  ).toEqual([]);
  await captureViewport(page, field("name"), [], {
    path: info.outputPath("message-template-editor.png"),
  });
  expect(writes).toEqual([]);
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(writes.at(-1)).toEqual({
    method: "POST",
    path: "",
    body: {
      name: "order_ready",
      language: locale,
      category: "UTILITY",
      content: {
        header: null,
        body: `${words.start}{{1}}${words.end}`,
        examples: ["1042"],
        footer: words.footer,
        buttons: [{ type: "QUICK_REPLY", text: words.button }],
      },
    },
  });

  // Saving is not sending. Each number is sent on its own.
  const item = row("Order ready");
  await expect(item).toContainText(state("draft"));
  await item.locator("summary").click();
  const values = { template: "Order ready", number: names[here]! };
  await item
    .getByRole("button", {
      name: t("messageTemplates.sendNamed", values),
      exact: true,
    })
    .click();
  await expect(item.locator("summary")).toContainText(state("review"));
  expect(writes.at(-1)).toMatchObject({
    path: `/${id(11)}/submit`,
    body: { connectionId: here, expectedRevision: 1 },
  });
  await expect(
    item.getByRole("button", {
      name: t("messageTemplates.sendNamed", {
        ...values,
        number: names[other]!,
      }),
      exact: true,
    }),
  ).toBeVisible();
  await item
    .getByRole("button", {
      name: t("messageTemplates.checkNamed", values),
      exact: true,
    })
    .click();
  await expect(item.locator("summary")).toContainText(state("rejected"));
  await expect(item).toContainText(t("messageTemplates.reason.PROMOTIONAL"));
  expect(
    (await (await axeOnReady(page, "[data-written-templates]")).analyze())
      .violations,
  ).toEqual([]);
  await captureViewport(page, item.locator("summary"), [], {
    path: info.outputPath("message-templates.png"),
  });

  // A rejected template keeps its name and goes back as a change.
  await item
    .getByRole("button", {
      name: t("messageTemplates.editNamed", { name: "Order ready" }),
      exact: true,
    })
    .click();
  await expect(field("name")).toHaveAttribute("readonly", "");
  await expect(field("language")).toBeDisabled();
  await dialog
    .getByText(t("messageTemplates.category.MARKETING"), { exact: true })
    .click();
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(item).toContainText(t("messageTemplates.changed"));
  await item
    .getByRole("button", {
      name: t("messageTemplates.sendChangeNamed", values),
      exact: true,
    })
    .click();
  await expect(item.locator("summary")).toContainText(state("approved"));
  expect(writes.at(-1)).toMatchObject({
    path: `/${id(11)}/submit`,
    body: { connectionId: here, expectedRevision: 2 },
  });
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
});
