import { createHash } from "node:crypto";
import { expect, test, type Page, type Response } from "@playwright/test";
import type {
  InboxArticle,
  InboxDetail,
  InboxTicket,
} from "../../lib/inbox-contract";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";

const inbox = "/api/inbox";
const openedAt = "2026-11-25T09:00:00.000Z";
const changedAt = "2026-11-25T09:01:00.000Z";
const first: InboxTicket = {
  id: "42",
  number: "1042",
  title: "Synthetic delivery update",
  updated_at: openedAt,
  state: "open",
  closed: false,
  team: "Synthetic support",
  team_id: "2",
  owner: null,
  owner_id: "1",
  customer: "Synthetic customer",
  channel: "whatsapp",
};
const older = {
  ...first,
  id: "41",
  number: "1041",
  title: "Synthetic older conversation",
};
const closed = {
  ...first,
  id: "40",
  number: "1040",
  title: "Synthetic closed conversation",
  closed: true,
  state: "closed",
};
const file = {
  id: "70",
  filename: "synthetic-attachment.txt",
  mime_type: "text/plain",
  size: 12,
};

function digest(body: string) {
  return createHash("sha256").update(body).digest("hex");
}

function article(
  id: string,
  body: string,
  sender: string,
  attachments: InboxArticle["attachments"] = [],
): InboxArticle {
  return {
    id,
    body,
    body_complete: true,
    body_sha256: digest(body),
    total_characters: body.length,
    internal: false,
    author: "Synthetic operator",
    sender,
    created_at: openedAt,
    attachments,
  };
}

function isInboxResponse(response: Response, operation: string) {
  return (
    new URL(response.url()).pathname === inbox &&
    response.request().postDataJSON()?.operation === operation
  );
}

async function installInbox(
  page: Page,
  expectedFailure: (path: string, status: number) => void,
) {
  await page.clock.setFixedTime(new Date(changedAt));
  let current = { ...first };
  let stagedCache: string | undefined;
  let conflictedOperation: string | undefined;
  const history = [article("1", "Synthetic incoming message", "Customer")];
  const sends: Array<{ operation_id: string; expected_updated_at: string }> =
    [];
  const pages: string[] = [];

  await page.route("**/api/inbox/upload", async (route) => {
    const request = route.request();
    const body = request.postDataBuffer();
    const multipart = await new globalThis.Response(
      body && Uint8Array.from(body),
      {
        headers: { "content-type": request.headers()["content-type"] },
      },
    ).formData();
    expect(multipart.get("operation")).toBe("TICKET_UPLOAD");
    const upload = multipart.get("file");
    if (!(upload instanceof File))
      throw new Error("An attachment file is required");
    expect(upload.name).toBe(file.filename);
    expect(upload.type).toBe(file.mime_type);
    expect(await upload.text()).toBe("Attachment A");
    const input = JSON.parse(String(multipart.get("input")));
    expect(input).toEqual({
      ticket_id: first.id,
      upload_cache_id: expect.any(String),
    });
    stagedCache = input.upload_cache_id;
    return route.fulfill({ json: { items: [file] } });
  });

  await page.route("**/api/inbox", (route) => {
    const { operation, input } = route.request().postDataJSON();
    if (operation === "CHECK")
      return route.fulfill({ json: { allowed: true } });
    if (operation === "LIST") {
      if (input.ticket_number) {
        return route.fulfill({
          json: {
            items: [current, older, closed].filter(
              (row) => row.number === input.ticket_number,
            ),
            next_cursor: null,
          },
        });
      }
      if (input.before) {
        pages.push(input.before);
        expect(input.before).toBe("synthetic-next");
        expect(input.state).toBe("open");
      }
      const items =
        input.state === "closed"
          ? [closed]
          : input.before
            ? [older]
            : input.state === "open"
              ? [current]
              : [current, older, closed];
      return route.fulfill({
        json: {
          items,
          next_cursor:
            input.state === "open" && !input.before ? "synthetic-next" : null,
        },
      });
    }

    const ticket = [current, older, closed].find(
      ({ id }) => id === input.ticket_id,
    );
    if (!ticket) return route.fallback();
    if (operation === "SHOW") {
      const detail: InboxDetail = {
        ...ticket,
        can_update: true,
        can_reply: !ticket.closed,
        teams: [],
        owners: [],
        states: [],
        owner_team_id: ticket.team_id,
        upload_constraints: {
          accepted: null,
          maximum_file_bytes: 1_024,
          maximum_files: 2,
          maximum_total_bytes: 2_048,
        },
      };
      return route.fulfill({ json: detail });
    }
    if (operation === "ARTICLES")
      return route.fulfill({
        json: {
          items: ticket.closed
            ? [article("3", "Synthetic closed history", "Customer")]
            : [...history].reverse(),
          next_cursor: null,
        },
      });
    if (operation === "PREVIEW") {
      expect(input.expected_updated_at).toBe(current.updated_at);
      return route.fulfill({
        json: {
          draft_sha256: digest(JSON.stringify(input)),
          ticket_updated_at: current.updated_at,
          channel: "whatsapp",
          text: input.body,
          recipient: current.customer,
          team: current.team,
          quoted: false,
          can_send: true,
          handover_required: false,
          routing_notice: "WHATSAPP",
        },
      });
    }
    if (operation === "REPLY") {
      expect(ticket.id).toBe(first.id);
      expect(input.internal).toBe(false);
      sends.push(input);
      if (input.expected_updated_at !== current.updated_at) {
        conflictedOperation = input.operation_id;
        expectedFailure(inbox, 409);
        return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
      }
      if (stagedCache) {
        expect(input.form_id).toBe(stagedCache);
        expect(input.attachment_ids).toEqual([file.id]);
      } else {
        expect(input.attachment_ids).toBeUndefined();
      }
      history.push(
        article("2", input.body, "Agent", stagedCache ? [file] : []),
      );
      return route.fulfill({
        json: {
          state: "APPLIED",
          ticket_id: ticket.id,
          operation_id: input.operation_id,
        },
      });
    }
    if (operation === "RECEIPT") {
      expect(input).toMatchObject({
        ticket_id: first.id,
        operation_id: conflictedOperation,
      });
      return route.fulfill({
        json:
          input.action === "LOOKUP"
            ? { state: "UNKNOWN" }
            : { state: "NOT_APPLIED", terminal: true },
      });
    }
    return route.fallback();
  });

  return {
    history,
    pages,
    sends,
    changeTicket: () => {
      current = { ...current, updated_at: changedAt };
    },
  };
}

export function registerSliceOneInboxJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  const t = createTranslator(getMessages(locale));
  if (role === "auditor") {
    test("direct Inbox URL returns the auditor to Overview", async ({
      page,
    }) => {
      await page.clock.setFixedTime(new Date(changedAt));
      await page.goto("/app?view=inbox");
      await expect(
        page.locator('[data-application-ready="true"]'),
      ).toBeVisible();
      await expect(page).toHaveURL(/\/app$/u);
      await expect(
        page.getByRole("heading", {
          level: 1,
          name: t("tenant.title.overview"),
        }),
      ).toBeVisible();
      await expect(
        page.getByRole("region", { name: t("inbox.title"), exact: true }),
      ).toHaveCount(0);
    });
    return;
  }
  if (!["tenant_admin", "supervisor", "agent"].includes(role)) return;

  const ticket = (page: Page, title = first.title) =>
    page.getByRole("button").filter({ hasText: title });
  const message = (page: Page) => page.locator("#inbox-message");
  const send = (page: Page) =>
    page.getByRole("button", { name: t("inbox.send"), exact: true });
  const preview = async (page: Page, body: string) => {
    await page
      .getByRole("button", { name: t("ticketExtras.preview"), exact: true })
      .click();
    await expect(page.locator(".wx-ticket-preview")).toContainText(body);
  };
  const start = async (page: Page) => {
    await open(page, "inbox");
    await ticket(page).click();
    await expect(
      page.getByRole("heading", { name: first.title, exact: true }),
    ).toBeVisible();
  };

  test.describe("Slice 1 Inbox", () => {
    test.afterEach(async ({ page }) => {
      await page.unrouteAll({ behavior: "wait" });
    });

    test("lists and pages open conversations, then opens the filtered conversation", async ({
      page,
    }) => {
      const fixture = await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      await open(page, "inbox");
      await expect(ticket(page)).toBeVisible();
      await expect(ticket(page, older.title)).toHaveCount(0);
      const more = page.getByRole("button", {
        name: t("inbox.more"),
        exact: true,
      });
      await more.click();
      await expect(ticket(page, older.title)).toBeVisible();
      await expect(more).toHaveCount(0);
      expect(fixture.pages).toEqual(["synthetic-next"]);

      await page
        .getByRole("combobox", { name: t("inbox.filter"), exact: true })
        .selectOption("closed");
      await expect(ticket(page)).toHaveCount(0);
      await expect(ticket(page, older.title)).toHaveCount(0);
      await ticket(page, closed.title).click();
      await expect(page).toHaveURL(/[?&]ticket=1040(?:&|$)/u);
      await expect(
        page.getByRole("heading", { name: closed.title, exact: true }),
      ).toBeVisible();
      await expect(page.locator('[data-article-id="3"]')).toContainText(
        "Synthetic closed history",
      );
    });

    test("saves a reply and its staged attachment in the thread", async ({
      page,
    }) => {
      const fixture = await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      await start(page);
      const reply = "Synthetic reply with attachment";
      await message(page).fill(reply);
      await page.locator("#inbox-files").setInputFiles({
        name: file.filename,
        mimeType: file.mime_type,
        buffer: Buffer.from("Attachment A"),
      });
      await expect(
        page.getByRole("button", {
          name: t("ticketExtras.removeFile", { filename: file.filename }),
          exact: true,
        }),
      ).toBeVisible();
      await preview(page, reply);
      const saved = page.waitForResponse((response) =>
        isInboxResponse(response, "REPLY"),
      );
      await send(page).click();
      expect((await saved).status()).toBe(200);
      await expect(message(page)).toHaveValue("");

      await page.reload();
      const savedArticle = page.locator('[data-article-id="2"]');
      await expect(savedArticle).toContainText(reply);
      await expect(
        savedArticle.getByRole("button", {
          name: t("inbox.download", { filename: file.filename }),
          exact: true,
        }),
      ).toBeVisible();
      expect(fixture.history.slice(1)).toEqual([
        article("2", reply, "Agent", [file]),
      ]);
    });

    test("recovers a stale 409 send and saves exactly one message", async ({
      page,
    }) => {
      const fixture = await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      await start(page);
      const reply = "Synthetic stale reply";
      await message(page).fill(reply);
      await preview(page, reply);
      fixture.changeTicket();
      const stale = page.waitForResponse((response) =>
        isInboxResponse(response, "REPLY"),
      );
      await send(page).click();
      expect((await stale).status()).toBe(409);
      await expect(
        page.getByRole("alert").filter({ hasText: t("inbox.conflict") }),
      ).toBeVisible();
      expect(fixture.history).toHaveLength(1);

      await page
        .getByRole("button", { name: t("inbox.checkSubmission"), exact: true })
        .click();
      await page
        .getByRole("button", {
          name: t("ticketExtras.cancelUnstarted"),
          exact: true,
        })
        .click();
      await expect(
        page.getByText(t("inbox.notApplied"), { exact: true }),
      ).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(/\/app\?view=inbox$/u);
      await ticket(page).click();
      await expect(message(page)).toHaveValue(reply);
      await preview(page, reply);
      await send(page).click();
      await expect(page.locator('[data-article-id="2"]')).toContainText(reply);
      expect(
        fixture.sends.map(({ expected_updated_at }) => expected_updated_at),
      ).toEqual([openedAt, changedAt]);
      expect(fixture.sends[0].operation_id).not.toBe(
        fixture.sends[1].operation_id,
      );
      expect(fixture.history.slice(1)).toEqual([article("2", reply, "Agent")]);
    });

    test("discards an unsent reply on confirmation", async ({ page }) => {
      const fixture = await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      await start(page);
      const draft = "Synthetic reply draft";
      await message(page).fill(draft);
      await expect(message(page)).toHaveValue(draft);

      const nav = page.getByRole("navigation", {
        name: t("tenant.navigation.primary"),
      });
      if ((page.viewportSize()?.width ?? 0) === 390)
        await page
          .getByRole("button", {
            name: t("tenant.sidebar.openNavigation"),
            exact: true,
          })
          .click();
      let confirmation: string | undefined;
      page.once("dialog", async (dialog) => {
        confirmation = dialog.message();
        await dialog.accept();
      });
      await nav
        .getByRole("link", {
          name: t("tenant.navigation.overview"),
          exact: true,
        })
        .click();
      await expect(page).toHaveURL(/\/app$/u);
      expect(confirmation).toBe(t("tenant.settings.confirmLeave"));
      if ((page.viewportSize()?.width ?? 0) === 390)
        await page
          .getByRole("button", {
            name: t("tenant.sidebar.openNavigation"),
            exact: true,
          })
          .click();
      await nav
        .getByRole("link", { name: t("inbox.title"), exact: true })
        .click();
      await ticket(page).click();
      await expect(message(page)).toHaveValue("");
      expect(fixture.sends).toEqual([]);
      expect(fixture.history).toHaveLength(1);
    });

    const kept =
      locale === "ar" ? "ردّ تجريبي محفوظ" : "Synthetic kept reply";
    const draftKeys = (page: Page) =>
      page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) =>
          key.startsWith("wasalx:inbox-draft:"),
        ),
      );
    const heading = (page: Page, title: string) =>
      page.getByRole("heading", { name: title, exact: true });

    test("keeps an unsent reply across a reload and clears it on send", async ({
      page,
    }) => {
      const fixture = await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      await start(page);
      await message(page).fill(kept);
      await expect.poll(() => draftKeys(page)).toHaveLength(1);

      await page.reload();
      await expect(heading(page, first.title)).toBeVisible();
      await expect(message(page)).toHaveValue(kept);
      await preview(page, kept);
      const saved = page.waitForResponse((response) =>
        isInboxResponse(response, "REPLY"),
      );
      await send(page).click();
      expect((await saved).status()).toBe(200);
      await expect(message(page)).toHaveValue("");
      await expect.poll(() => draftKeys(page)).toEqual([]);

      await page.reload();
      await expect(page.locator('[data-article-id="2"]')).toContainText(kept);
      await expect(message(page)).toHaveValue("");
      expect(fixture.history.slice(1)).toEqual([article("2", kept, "Agent")]);
    });

    test("keeps an unsent reply to its own conversation and workspace", async ({
      page,
    }) => {
      const fixture = await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      await start(page);
      await message(page).fill(kept);
      await expect.poll(() => draftKeys(page)).toHaveLength(1);
      const [own] = await draftKeys(page);
      const foreign = own.replace(
        /^(wasalx:inbox-draft:)[^:]+/u,
        "$1synthetic-other-workspace",
      );
      expect(foreign).not.toBe(own);
      const foreignDraft = JSON.stringify({
        [`${older.id}:reply`]: "Synthetic other workspace draft",
        [`${first.id}:reply`]: "Synthetic other workspace draft",
      });
      await page.evaluate(
        ([key, value]) => sessionStorage.setItem(key, value),
        [foreign, foreignDraft],
      );

      await page.goto(`/app?view=inbox&ticket=${older.number}`);
      await expect(heading(page, older.title)).toBeVisible();
      await expect(message(page)).toHaveValue("");
      await page.goto(`/app?view=inbox&ticket=${first.number}`);
      await expect(heading(page, first.title)).toBeVisible();
      await expect(message(page)).toHaveValue(kept);
      expect(
        await page.evaluate((key) => sessionStorage.getItem(key), foreign),
      ).toBe(foreignDraft);
      expect(fixture.sends).toEqual([]);
    });

    test("signing out leaves no unsent reply in the tab", async ({ page }) => {
      await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      const logouts: string[] = [];
      await page.route("**/auth/logout", (route) => {
        logouts.push(route.request().method());
        return route.fulfill({ json: { redirectTo: "/app?view=inbox" } });
      });
      await start(page);
      await message(page).fill(kept);
      await expect.poll(() => draftKeys(page)).toHaveLength(1);

      const confirmations: string[] = [];
      page.on("dialog", async (dialog) => {
        if (dialog.type() === "confirm") confirmations.push(dialog.message());
        await dialog.accept();
      });
      if ((page.viewportSize()?.width ?? 0) === 390)
        await page
          .getByRole("button", {
            name: t("tenant.sidebar.openNavigation"),
            exact: true,
          })
          .click();
      await page
        .getByRole("button", { name: t("tenant.profile.signOut"), exact: true })
        .click();
      await page.waitForURL(/\/app\?view=inbox$/u);
      await expect(
        page.locator('[data-application-ready="true"]'),
      ).toBeVisible();
      expect(confirmations).toEqual([t("tenant.settings.confirmLeave")]);
      expect(logouts).toEqual(["POST"]);
      expect(await draftKeys(page)).toEqual([]);
      await ticket(page).click();
      await expect(heading(page, first.title)).toBeVisible();
      await expect(message(page)).toHaveValue("");
    });

    test("a confirmed sign-out asks once and keeps no reply typed while it runs", async ({
      page,
    }) => {
      await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      const signIn = "/auth/login?return_to=%2Fapp";
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/auth/logout", async (route) => {
        await held;
        await route.fulfill({ json: { redirectTo: signIn } });
      });
      await page.route("**/auth/login?**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<title>Sign in</title>",
        }),
      );
      await start(page);
      await message(page).fill(kept);
      await expect.poll(() => draftKeys(page)).toHaveLength(1);

      const dialogs: Array<{ type: string; message: string }> = [];
      page.on("dialog", async (dialog) => {
        dialogs.push({ type: dialog.type(), message: dialog.message() });
        await dialog.accept();
      });
      if ((page.viewportSize()?.width ?? 0) === 390)
        await page
          .getByRole("button", {
            name: t("tenant.sidebar.openNavigation"),
            exact: true,
          })
          .click();
      const logout = page.waitForRequest("**/auth/logout");
      await page
        .getByRole("button", { name: t("tenant.profile.signOut"), exact: true })
        .click();
      await logout;
      // The phone navigation drawer makes the reply box inert, so only wider layouts can type during sign-out.
      if ((page.viewportSize()?.width ?? 0) !== 390)
        await message(page).fill(`${kept} 2`);
      release();
      await page.waitForURL(/\/auth\/login\?return_to=%2Fapp$/u);
      expect(dialogs).toEqual([
        { type: "confirm", message: t("tenant.settings.confirmLeave") },
      ]);
      expect(await draftKeys(page)).toEqual([]);
    });

    test("replies normally when the tab cannot keep a draft", async ({
      page,
    }) => {
      await page.addInitScript(() => {
        for (const name of ["getItem", "setItem", "removeItem"] as const) {
          const original = Storage.prototype[name] as unknown as (
            this: Storage,
            ...args: string[]
          ) => unknown;
          Object.defineProperty(Storage.prototype, name, {
            configurable: true,
            value(this: Storage, ...args: string[]) {
              if (args[0]?.startsWith("wasalx:inbox-draft:"))
                throw new DOMException("Synthetic blocked storage", "SecurityError");
              return original.apply(this, args);
            },
          });
        }
      });
      const fixture = await installInbox(page, (path, status) =>
        expectFailure(page, path, status),
      );
      await start(page);
      await message(page).fill(kept);
      await page.reload();
      await expect(heading(page, first.title)).toBeVisible();
      await expect(message(page)).toHaveValue("");

      await message(page).fill(kept);
      await preview(page, kept);
      await send(page).click();
      await expect(page.locator('[data-article-id="2"]')).toContainText(kept);
      await expect(message(page)).toHaveValue("");
      expect(fixture.history.slice(1)).toEqual([article("2", kept, "Agent")]);
    });
  });
}
