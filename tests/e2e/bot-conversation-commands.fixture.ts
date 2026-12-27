import { expect, test, type Page } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
import { serveRetiredBotVersion } from "./bot-navigation.fixture";
import { openBotConversations } from "./handoff-retry.fixture";

type Locale = "en" | "ar";
type Row = Record<string, unknown> & { id: string };

const listPath = "/api/bot-flows/conversations";
const commandPath = (id: string) => `${listPath}/${id}/command`;

// Three seeded conversations, each eligible for the command it receives.
const resume = {
  id: "85000000-0000-4000-8000-000000000001",
  ticket: "10421",
  action: "RESUME_BOT",
  token: 2,
  state: "BOT",
  button: "bot.command.resume",
  title: "bot.command.resumeTitle",
  notice: "bot.notice.resume",
  tag: "botList.chat.state.bot",
  offersAfter: [],
} as const;
const handoff = {
  id: "85000000-0000-4000-8000-000000000002",
  ticket: "10422",
  action: "HANDOFF_TO_HUMAN",
  token: 3,
  state: "HUMAN",
  button: "bot.command.handoff",
  title: "bot.command.handoffTitle",
  notice: "bot.notice.handoff",
  tag: "botList.chat.state.person",
  offersAfter: ["bot.command.resume", "bot.command.close"],
} as const;
const close = {
  id: "85000000-0000-4000-8000-000000000003",
  ticket: "10423",
  action: "CLOSE",
  token: 6,
  state: "RESOLVED",
  button: "bot.command.close",
  title: "bot.command.closeTitle",
  notice: "bot.notice.closed",
  tag: "botList.chat.state.closed",
  offersAfter: [],
} as const;
const commands = [resume, handoff, close];
const commandButtons = [
  "bot.command.resume",
  "bot.command.close",
  "bot.command.handoff",
  "bot.command.retry",
  "bot.conversations.retryHandoff",
] as const;

const shellReads = ["WAITING_SUMMARY", "AVAILABILITY_SHOW"];

/** Every conversation the server holds, by id, with all recorded fields. */
async function storedConversations(page: Page) {
  const response = await page.request.get(`${listPath}?limit=100`);
  expect(response.ok()).toBe(true);
  const { items } = (await response.json()) as { items: Row[] };
  return new Map(items.map((row) => [row.id, row]));
}

const article = (page: Page, id: string) =>
  page.locator(`.bot-conversation-list [data-conversation-id="${id}"]`);

export function registerBotConversationCommandJourneys(
  locale: Locale,
  role: string,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));

  const openConversation = async (page: Page, id: string, ticket: string) => {
    await article(page, id)
      .getByRole("button", {
        name: t("bot.conversations.viewExecution"),
        exact: true,
      })
      .click();
    const chat = page.getByRole("dialog", { name: new RegExp(ticket, "u") });
    await expect(chat).toContainText(t("botList.chat.happened"));
    return chat;
  };
  const expectOffers = async (
    chat: ReturnType<Page["getByRole"]>,
    offers: readonly string[],
  ) => {
    for (const button of commandButtons)
      await expect(
        chat.getByRole("button", { name: t(button), exact: true }),
      ).toHaveCount(offers.includes(button) ? 1 : 0);
  };
  const postedWrites = (page: Page) => {
    const posted: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "GET") return;
      const path = new URL(request.url()).pathname;
      // The shell reads its Inbox count and the person's status with POST.
      if (
        path === "/api/inbox" &&
        shellReads.includes(request.postDataJSON()?.operation)
      )
        return;
      posted.push(path);
    });
    return posted;
  };

  // The owner shards keep their time (#527), and an administrator has the
  // same permission, so neither registers these cases. Desktop only keeps the
  // supervisor on the last administrator and supervisor shard.
  if (role === "supervisor" || role === "agent") {
    test("confirmed resume, handoff and close of a bot conversation survive a reload @desktop-only", async ({
      page,
    }) => {
      const posted = postedWrites(page);
      await serveRetiredBotVersion(page);
      const before = await storedConversations(page);
      await openBotConversations(page, locale);
      for (const command of commands) {
        const chat = await openConversation(page, command.id, command.ticket);
        await chat
          .getByRole("button", { name: t(command.button), exact: true })
          .click();
        const dialog = page.getByRole("dialog", {
          name: t(command.title),
          exact: true,
        });
        const answered = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === commandPath(command.id),
        );
        await dialog
          .getByRole("button", { name: t(command.button), exact: true })
          .click();
        const response = await answered;
        expect(response.request().postDataJSON()).toEqual({
          action: command.action,
          expectedFencingToken: command.token,
        });
        expect(response.request().headers()["idempotency-key"]).toBeTruthy();
        expect(response.status()).toBe(200);
        await expect(dialog).toHaveCount(0);
        await expect(
          page.getByText(t(command.notice), { exact: true }),
        ).toBeVisible();
        await expectOffers(chat, command.offersAfter);
        await page.keyboard.press("Escape");
        await expect(chat).toHaveCount(0);
      }
      expect(posted).toEqual(commands.map(({ id }) => commandPath(id)));

      const listed = page
        .waitForResponse(
          (response) => new URL(response.url()).pathname === listPath,
        )
        .then((response) => response.json() as Promise<{ items: Row[] }>);
      await openBotConversations(page, locale);
      const shown = await listed;
      const stored = await storedConversations(page);
      expect(stored.size).toBe(before.size);
      for (const command of commands) {
        const saved = {
          state: command.state,
          fencing_token: command.token + 1,
        };
        expect(before.get(command.id)).toMatchObject({
          fencing_token: command.token,
        });
        expect(shown.items.find(({ id }) => id === command.id)).toMatchObject(
          saved,
        );
        expect(stored.get(command.id)).toMatchObject(saved);
        await expect(article(page, command.id)).toContainText(command.ticket);
        await expect(
          article(page, command.id).getByText(t(command.tag), { exact: true }),
        ).toBeVisible();
        const chat = await openConversation(page, command.id, command.ticket);
        await expectOffers(chat, command.offersAfter);
        await page.keyboard.press("Escape");
        await expect(chat).toHaveCount(0);
      }
      expect(posted).toHaveLength(commands.length);
    });
  }

  if (role === "supervisor") {
    test("a stale bot conversation command is refused and changes nothing @desktop-only", async ({
      page,
    }) => {
      const posted = postedWrites(page);
      await openBotConversations(page, locale);
      const chat = await openConversation(page, resume.id, resume.ticket);
      await chat
        .getByRole("button", { name: t(close.button), exact: true })
        .click();
      const dialog = page.getByRole("dialog", {
        name: t(close.title),
        exact: true,
      });
      await expect(dialog).toBeVisible();
      // A colleague gives the conversation back first, so the open dialog
      // still holds the token it was opened with.
      const colleague = await page.request.post(commandPath(resume.id), {
        headers: { "idempotency-key": "colleague-resume" },
        data: { action: resume.action, expectedFencingToken: resume.token },
      });
      expect(colleague.status()).toBe(200);
      const before = await storedConversations(page);
      expect(before.get(resume.id)).toMatchObject({
        state: resume.state,
        fencing_token: resume.token + 1,
      });

      expectFailure(page, commandPath(resume.id), 409);
      const answered = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === commandPath(resume.id),
      );
      await dialog
        .getByRole("button", { name: t(close.button), exact: true })
        .click();
      const refused = await answered;
      expect(refused.request().postDataJSON()).toEqual({
        action: close.action,
        expectedFencingToken: resume.token,
      });
      expect(refused.status()).toBe(409);
      await expect(dialog.getByRole("alert")).toBeVisible();
      await expect(
        page.getByText(t(close.notice), { exact: true }),
      ).toHaveCount(0);
      expect(await storedConversations(page)).toEqual(before);

      await openBotConversations(page, locale);
      await expect(
        article(page, resume.id).getByText(t(resume.tag), { exact: true }),
      ).toBeVisible();
      await expectOffers(
        await openConversation(page, resume.id, resume.ticket),
        resume.offersAfter,
      );
      expect(await storedConversations(page)).toEqual(before);
      expect(posted).toEqual([commandPath(resume.id)]);
    });
  }

  if (role === "auditor") {
    test("an auditor cannot resume, hand off or close a bot conversation @desktop-only", async ({
      page,
    }) => {
      const posted = postedWrites(page);
      await serveRetiredBotVersion(page);
      const before = await storedConversations(page);
      await openBotConversations(page, locale);
      for (const command of commands) {
        const chat = await openConversation(page, command.id, command.ticket);
        await expectOffers(chat, []);
        await page.keyboard.press("Escape");
        await expect(chat).toHaveCount(0);
        // The current token, so only the role can refuse the command.
        expect(before.get(command.id)).toMatchObject({
          fencing_token: command.token,
        });
        const denied = await page.request.post(commandPath(command.id), {
          headers: { "idempotency-key": `auditor-${command.ticket}` },
          data: { action: command.action, expectedFencingToken: command.token },
        });
        expect(denied.status()).toBe(403);
        expect(await denied.json()).toEqual({
          error: "Role auditor lacks bot:operate",
        });
      }
      await openBotConversations(page, locale);
      await expect(article(page, close.id)).toBeVisible();
      expect(await storedConversations(page)).toEqual(before);
      expect(posted).toEqual([]);
    });
  }
}
