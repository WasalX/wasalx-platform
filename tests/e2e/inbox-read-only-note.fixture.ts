import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { InboxDetail, InboxTicket } from "../../lib/inbox-contract";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { readStableLayout } from "../helpers/browser-readiness.mjs";

const changedAt = "2026-11-25T09:01:00.000Z";
const ticket: InboxTicket = {
  id: "52",
  number: "1052",
  title: "Synthetic read-only conversation",
  updated_at: "2026-11-25T09:00:00.000Z",
  state: "open",
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: "1",
  customer: "Synthetic customer",
  channel: "whatsapp",
};
const body = "Synthetic message the operator may read";

// The exact copy, so a catalogue edit that drops the role or the permission fails here.
const copy: Record<Locale, string> = {
  en: "You can read this conversation but not change it. A Tenant owner or Tenant administrator can give you the Change tickets permission for its support team in Team & access.",
  ar: "يمكنك قراءة هذه المحادثة دون تعديلها. يستطيع مالك المستأجر أو مسؤول المستأجر منحك صلاحية «تعديل التذاكر» لفريق الدعم المسؤول عنها من «الفريق والصلاحيات».",
};

async function installReadOnlyInbox(page: Page) {
  await page.clock.setFixedTime(new Date(changedAt));
  const writes: string[] = [];
  await page.route("**/api/inbox", (route) => {
    const { operation, input = {} } = route.request().postDataJSON() as {
      operation: string;
      input?: Record<string, unknown>;
    };
    if (operation === "CHECK")
      return route.fulfill({ json: { allowed: true } });
    if (operation === "LIST")
      return route.fulfill({
        json: {
          items:
            !input.ticket_number || input.ticket_number === ticket.number
              ? [ticket]
              : [],
          next_cursor: null,
        },
      });
    if (input.ticket_id !== ticket.id) return route.fallback();
    if (operation === "SHOW") {
      const detail: InboxDetail = {
        ...ticket,
        can_update: false,
        can_reply: true,
        teams: [{ id: ticket.team_id, name: ticket.team }],
        owners: [],
        states: [{ id: "2", name: "open", closed: false }],
        owner_team_id: ticket.team_id,
        upload_constraints: {
          accepted: null,
          maximum_file_bytes: 1_024,
          maximum_files: 1,
          maximum_total_bytes: 1_024,
        },
      };
      return route.fulfill({ json: detail });
    }
    if (operation === "ARTICLES")
      return route.fulfill({
        json: {
          items: [
            {
              id: "1",
              body,
              body_complete: true,
              body_sha256: createHash("sha256").update(body).digest("hex"),
              total_characters: body.length,
              internal: false,
              author: "Synthetic customer",
              sender: "Customer",
              created_at: ticket.updated_at,
              attachments: [],
            },
          ],
          next_cursor: null,
        },
      });
    if (["UPDATE", "REPLY", "UPLOAD"].includes(operation))
      writes.push(operation);
    return route.fallback();
  });
  return writes;
}

/** #1487: the read-only reason sits above the disabled assignment fields and describes each one (WCAG 2.2 SC 3.3.2, 1.3.1). */
export function registerInboxReadOnlyNoteJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  // Auditors never reach the Inbox; owner shards are at their time budget (#527), and tenant_admin covers the same team-managing path.
  if (!["tenant_admin", "supervisor", "agent"].includes(role)) return;
  const t = createTranslator(getMessages(locale));
  const expected = t("inbox.readOnly", {
    owner: t("tenant.role.tenant_owner"),
    admin: t("tenant.role.tenant_admin"),
    access: t("teamsAdmin.change"),
    team: t("tenant.navigation.team"),
  });
  const canManageTeam = role === "tenant_admin";

  test.describe("Inbox read-only note", () => {
    test.afterEach(async ({ page }) => {
      await page.unrouteAll({ behavior: "wait" });
    });

    test(`${locale} read-only conversation explains its disabled fields above them for ${role}`, async ({
      page,
    }, testInfo) => {
      expect(expected).toBe(copy[locale]);
      const writes = await installReadOnlyInbox(page);
      await open(page, "inbox");
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      await page.getByRole("button").filter({ hasText: ticket.title }).click();
      const heading = page.getByRole("heading", {
        level: 2,
        name: ticket.title,
        exact: true,
      });
      await expect(heading).toBeVisible();
      await expect(page.locator(`[data-article-id="1"]`)).toContainText(body);

      const note = page.locator("#inbox-read-only-note");
      await expect(note).toBeVisible();
      await expect(note).toHaveText(expected);
      // The old note under the transcript is gone, so the reason is announced once.
      await expect(page.getByText(expected, { exact: true })).toHaveCount(1);
      await expect(page.locator("#inbox-message")).toHaveCount(0);

      const fields = ["#inbox-team", "#inbox-owner", "#inbox-state"].map((id) =>
        page.locator(id),
      );
      for (const field of fields) {
        await expect(field).toBeDisabled();
        await expect(field).toHaveAttribute(
          "aria-describedby",
          "inbox-read-only-note",
        );
        await expect(field).toHaveAccessibleDescription(expected);
      }

      const teamAccess = note.locator("xpath=..").getByRole("button", {
        name: t("tenant.actions.openTeamAccess"),
        exact: true,
      });
      await expect(teamAccess).toHaveCount(canManageTeam ? 1 : 0);

      // The note is the first element under the conversation header and sits above every disabled field.
      const layout = await readStableLayout(page, () =>
        note.evaluate((element) => {
          const box = element.parentElement!;
          const header = box.previousElementSibling!;
          const rect = (node: Element) => node.getBoundingClientRect();
          return {
            follows: header.tagName,
            headerBottom: Math.round(rect(header).bottom),
            noteTop: Math.round(rect(box).top),
            noteBottom: Math.round(rect(box).bottom),
            fieldTops: ["inbox-team", "inbox-owner", "inbox-state"].map((id) =>
              Math.round(rect(document.getElementById(id)!).top),
            ),
          };
        }),
      );
      expect(layout.follows).toBe("HEADER");
      expect(layout.noteTop).toBeGreaterThanOrEqual(layout.headerBottom - 1);
      for (const top of layout.fieldTops)
        expect(layout.noteBottom).toBeLessThanOrEqual(top);

      const appShell = page.locator('[data-application-ready="true"]');
      const pane = heading.locator("xpath=ancestor::*[@aria-busy][1]");
      for (const theme of ["dark", "light"] as const) {
        if (theme === "light")
          await page
            .getByRole("button", {
              name: t("tenant.theme.switchLight"),
              exact: true,
            })
            .click();
        await expect(appShell).toHaveClass(`theme-${theme}`);
        // WCAG 1.4.3: the note text keeps 4.5:1 on its own opaque surface in each theme.
        const contrast = await note.evaluate((element) => {
          const channels = (value: string) =>
            value
              .match(/[\d.]+/gu)!
              .slice(0, 4)
              .map(Number);
          const luminance = (value: string) => {
            const [r, g, b] = channels(value)
              .slice(0, 3)
              .map((channel) => {
                const c = channel / 255;
                return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
              });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          };
          const fill = getComputedStyle(element.parentElement!).backgroundColor;
          if ((channels(fill)[3] ?? 1) !== 1)
            throw new Error(`The note surface is not opaque: ${fill}`);
          const [light, dark] = [
            luminance(getComputedStyle(element).color),
            luminance(fill),
          ].sort((a, b) => b - a);
          return (light + 0.05) / (dark + 0.05);
        });
        expect(contrast).toBeGreaterThanOrEqual(4.5);
        await testInfo.attach(`inbox-read-only-${locale}-${theme}-${role}`, {
          body: await pane.screenshot(),
          contentType: "image/png",
        });
      }
      expect(writes).toEqual([]);
    });
  });
}
