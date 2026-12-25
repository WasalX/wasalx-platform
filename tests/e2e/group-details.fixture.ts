import { expect, test, type Page } from "@playwright/test";
import type { Conversation } from "../../lib/conversations-contract";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { conversationPage, emptyConversationExtras } from "./conversation-page";

const stamp = "2026-12-01T09:00:00.000Z";
export const groupId = "41000000-0000-4000-8000-000000000001";
const row: Conversation = {
  kind: "group",
  id: groupId,
  ticket_number: null,
  title: "Synthetic branches",
  name: "Synthetic branches",
  preview: "Synthetic message",
  last_sender: "customer",
  last_at: stamp,
  waiting_since: stamp,
  unread: 0,
  state: null,
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: null,
  mine: false,
  bot: false,
  tags: ["VIP", "شريك"],
  connection_id: "c1",
  connection_name: "Synthetic line",
  delivery_failed: false,
};
const details = {
  owner: "Synthetic Owner",
  tags: ["VIP", "شريك"],
  note: "Call the branch first.\nاتصل بالفرع أولًا.",
};
/** What the Inbox answers for one synthetic group. */
export const groupAnswers: Record<string, unknown> = {
  CHECK: { allowed: true },
  GROUP_CHECK: { allowed: true },
  TAG_LIST: {
    items: ["VIP", "Late", "شريك"].map((name, index) => ({
      id: String(index + 1),
      name,
      used: 0,
      version: "1",
    })),
    next_cursor: null,
    can_manage: true,
  },
  CONVERSATION_LIST: conversationPage([], null, [row]),
  GROUP_SHOW: {
    id: groupId,
    name: row.name,
    access_scope: "MY",
    unread_count: 0,
    participant_count: 2,
    send_available: true,
    reactions_available: true,
    media_capabilities: {
      accepted: [],
      voice_recording: false,
      maximum_files: 5,
      maximum_total_bytes: 1_000_000,
    },
    details,
  },
  GROUP_MESSAGES: { items: [], next_cursor: null },
  GROUP_TICKETS: { items: [], next_cursor: null },
  GROUP_PARTICIPANTS: [],
  GROUP_TEAMS: [],
};

export function registerGroupDetailsJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  // Owners and admins hold the same group permission; the admin shards have room.
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));

  test.describe("Group owner, tags and note", () => {
    test.beforeEach(async ({ page }) => {
      await page.route("**/api/inbox", (route) => {
        const { operation } = route.request().postDataJSON() as {
          operation: string;
        };
        const json =
          groupAnswers[operation] ?? emptyConversationExtras(operation);
        return json ? route.fulfill({ json }) : route.fallback();
      });
    });

    test("are saved with the group and shown again", async ({ page }) => {
      // Each project gets its own group: they share one sample workspace.
      const name =
        test.info().project.name === "desktop"
          ? "Dammam · Visits"
          : "Returns approvals";
      const about = page.getByRole("region", {
        name: t("groupSetup.about.title"),
        exact: true,
      });
      const openGroup = async () => {
        await open(page, "groups");
        await page
          .getByRole("button", {
            name: t("tenant.group.configureNamed", { name }),
            exact: true,
          })
          .click();
        await expect(about).toBeVisible();
      };
      const owner = about.getByLabel(t("groupSetup.about.owner"));
      const note = about.getByLabel(t("groupSetup.about.note"));
      await openGroup();
      await owner.selectOption({ label: "Omar Haddad" });
      await about
        .getByRole("button", { name: t("details.editTags"), exact: true })
        .click();
      await about.getByRole("checkbox", { name: "شريك" }).check();
      await note.fill(details.note);
      await page
        .getByRole("dialog", { name, exact: true })
        .getByRole("button", { name: t("common.actions.save"), exact: true })
        .click();
      await expect(
        page
          .getByText(t("tenant.group.configuration.footer.saved"), {
            exact: true,
          })
          .first(),
      ).toBeVisible();

      await openGroup();
      await expect(owner.locator("option:checked")).toHaveText("Omar Haddad");
      await expect(about.getByText("شريك", { exact: true })).toBeVisible();
      await expect(note).toHaveValue(details.note);
    });

    test("are shown to people who read the group in the Inbox", async ({
      page,
    }) => {
      await page.goto(`/app?view=inbox&group=${groupId}`);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        textDirection(locale),
      );
      // The panel is a column on a desktop and a dialog on a phone.
      const phone = test.info().project.name !== "desktop";
      const panel = page.getByRole(phone ? "dialog" : "complementary", {
        name: t("groupChat.details"),
        exact: true,
      });
      if (phone)
        await page
          .getByRole("button", {
            name: t("conversationPieces.header.details"),
            exact: true,
          })
          .filter({ visible: true })
          .click();
      await expect(
        panel.getByText(details.owner, { exact: true }),
      ).toBeVisible();
      for (const tag of details.tags)
        await expect(panel.getByText(tag, { exact: true })).toBeVisible();
      await expect(panel.getByText(details.note)).toBeVisible();
    });
  });
}
