import { expect, test, type Page } from "@playwright/test";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { groupAnswers, groupId, groupPath } from "./group-details.fixture";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { emptyConversationExtras } from "./conversation-page";

const message = (id: string, text: string, minute: number) => ({
  id,
  participant_name: "Synthetic customer",
  sender_phone: "12025550142",
  message_text: text,
  provider_timestamp: `2026-12-01T09:${minute}:00.000Z`,
  from_me: false,
  latest_mutation: null,
  quote_allowed: true,
  ticket_creatable: false,
  quoted_message: null,
  delivery_state: null,
  delivery_hold_reason: null,
  reaction_active_emoji: null,
  reaction_delivery_state: null,
  media_kind: null,
  media_filename: null,
  media_mime_type: null,
  media_available: false,
});
type Call = { operation: string; input: Record<string, unknown> };
type Note = { id: string; author: string; text: string; created_at: string };
const earlier: Note = {
  id: "61000000-0000-4000-8000-000000000001",
  author: "Synthetic colleague",
  text: "The branch opens at ten.",
  created_at: "2026-12-01T09:15:00.000Z",
};

export function registerGroupNoteJourneys(
  locale: Locale,
  role: string,
  expectFailure: (page: Page, path: string, status: string) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));

  const openChat = async (
    page: Page,
    { supported = true, sendAvailable = true } = {},
  ) => {
    const calls: Call[] = [];
    const notes = [earlier];
    const state = { calls, failNote: false };
    await page.route("**/api/inbox", (route) => {
      const { operation, input } = route.request().postDataJSON() as Call;
      calls.push({ operation, input });
      if (operation === "GROUP_NOTE") {
        const id = String(input.request_token);
        if (!notes.some((note) => note.id === id))
          notes.unshift({
            id,
            author: "Synthetic writer",
            text: String(input.text),
            created_at: "2026-12-01T09:30:00.000Z",
          });
        // The note is saved, but the answer is lost.
        if (state.failNote) {
          state.failNote = false;
          return route.abort("failed");
        }
        return route.fulfill({ json: { note: notes[0] } });
      }
      if (operation === "GROUP_SEND")
        return route.fulfill({ json: { accepted: true } });
      if (operation === "GROUP_READ")
        return route.fulfill({ json: { acknowledged: true } });
      if (operation === "GROUP_MESSAGES")
        return route.fulfill({
          json: {
            items: [
              message("m2", "Second question", 20),
              message("m1", "First question", 10),
            ],
            next_cursor: null,
            ...(supported ? { notes } : {}),
          },
        });
      const answer = groupAnswers[operation];
      const json =
        operation === "GROUP_SHOW"
          ? { ...(answer as object), send_available: sendAvailable }
          : (answer ?? emptyConversationExtras(operation));
      return json ? route.fulfill({ json }) : route.fallback();
    });
    await page.route(groupPath, (route) =>
      route.fulfill({ json: { id: groupId } }),
    );
    await page.goto(`/app?view=inbox&group=${groupId}`);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      textDirection(locale),
    );
    await expect(page.getByText("Second question").last()).toBeVisible();
    return Object.assign(state, {
      of: (operation: string) =>
        calls.filter((call) => call.operation === operation),
    });
  };
  const phone = () => test.info().project.name !== "desktop";
  const button = (page: Page, key: Parameters<typeof t>[0]) =>
    page.locator(".wx-group-foot").getByRole("button", {
      name: t(key),
      exact: true,
    });
  const field = (page: Page, key: "groups.message" | "inbox.note") =>
    page.getByRole("textbox", { name: t(key), exact: true });
  const openNote = async (page: Page) => {
    if (phone()) await button(page, "conversationPieces.composer.add").click();
    await button(page, "conversationPieces.composer.note").click();
    await expect(field(page, "inbox.note")).toBeFocused();
  };
  const thread = (page: Page) =>
    page.locator(".wx-group-messages > li:not(.wx-group-marker)");

  test.describe("Notes in a group chat", () => {
    test("are written in their own mode, stand at their time and are never sent", async ({
      page,
    }) => {
      const state = await openChat(page);
      await expect(thread(page)).toHaveCount(3);
      await expect(thread(page).nth(1)).toContainText(earlier.text);
      await expect(
        thread(page)
          .nth(1)
          .getByText(
            t("conversationPieces.author.noteBy", { name: earlier.author }),
          ),
      ).toBeVisible();

      await field(page, "groups.message").fill("Reply for the customer");
      await openNote(page);
      const note = field(page, "inbox.note");
      await expect(note).toHaveValue("");
      await expect(field(page, "groups.message")).toHaveCount(0);
      if (phone())
        await expect(
          page.getByText(t("conversationPieces.composer.teamOnly")),
        ).toBeVisible();
      else
        await expect(
          button(page, "conversationPieces.composer.note"),
        ).toHaveAttribute("aria-pressed", "true");
      await expect(button(page, "groups.mention")).toHaveCount(0);
      await expect(button(page, "attachments.choose")).toHaveCount(0);
      await note.fill("Ask about @12 first");
      await expect(page.getByRole("listbox")).toHaveCount(0);

      // The answer is lost: the text stays, and adding it again is the same request.
      state.failNote = true;
      expectFailure(page, "/api/inbox", "ERR_FAILED");
      await button(page, "conversationPieces.composer.addNote").click();
      await expect(
        page.getByText(t("groupChat.noteUnconfirmed")),
      ).toBeVisible();
      await expect(note).toHaveValue("Ask about @12 first");
      if (phone())
        await button(page, "conversationPieces.composer.addNote").click();
      else await pressWhenReady(note, "Enter", { alreadyFocused: true });
      await expect(note).toHaveValue("");
      await expect(thread(page)).toHaveCount(4);
      await expect(thread(page).last()).toContainText("Ask about @12 first");
      const [first, second] = state.of("GROUP_NOTE");
      expect(state.of("GROUP_NOTE")).toHaveLength(2);
      expect(second!.input).toEqual(first!.input);
      expect(Object.keys(first!.input).sort()).toEqual([
        "group_id",
        "request_token",
        "text",
      ]);
      expect(state.of("GROUP_SEND")).toEqual([]);

      // The reply waited unchanged, and only it goes to the customer.
      await button(
        page,
        phone()
          ? "conversationPieces.composer.backToReply"
          : "conversationPieces.composer.reply",
      ).click();
      await expect(field(page, "groups.message")).toHaveValue(
        "Reply for the customer",
      );
      await button(page, "conversationPieces.composer.send").click();
      await expect.poll(() => state.of("GROUP_SEND").length).toBe(1);
      expect(state.of("GROUP_SEND")[0]!.input.message).toBe(
        "Reply for the customer",
      );
      expect(state.of("GROUP_NOTE")).toHaveLength(2);
    });

    test("can be written with the keyboard, and Reply with a quote goes back to the reply", async ({
      page,
    }) => {
      const state = await openChat(page);
      const choice = button(page, "conversationPieces.composer.note");
      if (phone()) await openNote(page);
      else {
        await pressWhenReady(choice, "Space");
        await expect(choice).toHaveAttribute("aria-pressed", "true");
        await expect(choice).toBeFocused();
      }
      const note = field(page, "inbox.note");
      await note.focus();
      await page.keyboard.type("One line");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("two lines");
      // Enter breaks the line on a phone; the shortcut adds the note everywhere.
      await page.keyboard.press(phone() ? "Control+Enter" : "Enter");
      await expect.poll(() => state.of("GROUP_NOTE").length).toBe(1);
      expect(state.of("GROUP_NOTE")[0]!.input.text).toBe("One line\ntwo lines");

      await expect(note).toHaveValue("");
      await note.fill("Unfinished note");
      const row = thread(page).filter({ hasText: "First question" });
      // A phone opens the menu from the message itself.
      if (phone()) await row.getByText("First question").click();
      else {
        await row.hover();
        await row
          .getByRole("button", {
            name: t("conversationPieces.message.actions"),
            exact: true,
          })
          .click();
      }
      await page
        .getByRole("menuitem", { name: t("groups.quoteReply"), exact: true })
        .click();
      await expect(field(page, "groups.message")).toBeFocused();
      await expect(field(page, "groups.message")).toHaveValue("");
      await openNote(page);
      await expect(note).toHaveValue("Unfinished note");
      expect(state.of("GROUP_SEND")).toEqual([]);
    });

    test("stay possible while the number is offline", async ({ page }) => {
      const state = await openChat(page, { sendAvailable: false });
      await expect(field(page, "groups.message")).toBeDisabled();
      await openNote(page);
      await field(page, "inbox.note").fill("The number is offline");
      await button(page, "conversationPieces.composer.addNote").click();
      await expect(thread(page).last()).toContainText("The number is offline");
      expect(state.of("GROUP_SEND")).toEqual([]);
    });

    test("are not offered by an older service", async ({ page }) => {
      await openChat(page, { supported: false });
      await expect(field(page, "groups.message")).toBeEnabled();
      if (phone())
        await button(page, "conversationPieces.composer.add").click();
      await expect(
        button(page, "conversationPieces.composer.note"),
      ).toHaveCount(0);
    });
  });
}
