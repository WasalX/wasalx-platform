import { pressWhenReady, readyBoundingBox } from "../helpers/browser-readiness.mjs";
import {
  expect,
  test,
  type ConsoleMessage,
  type Locator,
  type Page,
  type Request,
  type Route,
} from "@playwright/test";
import type { TeamAccessData } from "../../lib/control-plane-data";
import {
  formatNumber,
  formatPastRelativeTime,
  formatRelativeTime,
} from "../../lib/i18n/format.ts";
import { languageTag } from "../../lib/i18n/locales.ts";
import { pluralCategory } from "../../lib/i18n/translate.ts";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { englishMessages } from "../../lib/i18n/messages/en/index.ts";
import { parseTicketEventFlow } from "../../packages/core/src/ticket-event-flow.ts";
import { adminFixture } from "../helpers/admin-bridge-fixture.mjs";
import { adminCaptureTitle, journeyCapturePath } from "./journey-captures.mjs";
import { conversationPage } from "./conversation-page";
import { captureViewport } from "./viewport-capture";
import { expectArabicMobileFit, expectTouchTarget, keyboardFocus, verifyPortalForcedColors } from "./ui-regression.fixture";

const now = "2026-11-28T12:00:00.000Z";

// An info mark beside wrapping text stays a circle; a flex row must not squash it.
async function expectRoundMark(mark: Locator) {
  await expect(mark).toBeVisible();
  const box = (await readyBoundingBox(mark))!;
  expect(box.width).toBeCloseTo(box.height, 0);
}
const member = {
  id: "32000000-0000-4000-8000-000000000061",
  user_id: "32000000-0000-4000-8000-000000000062",
  email: "team-member@example.test",
  display_name: "Team member fixture",
  role: "agent",
  state: "ACTIVE",
  version: 12,
  created_at: now,
  updated_at: now,
  is_current_user: false,
  whatsapp_numbers: [],
};
const invitation = {
  id: "32000000-0000-4000-8000-000000000063",
  email: "team-invite@example.test",
  display_name: null,
  role: "agent",
  state: "PENDING",
  version: 7,
  created_at: now,
  updated_at: now,
  expires_at: "2026-12-05T12:00:00.000Z",
  delivery_state: "SENT",
};
const unknownInvitation = {
  ...invitation,
  id: "32000000-0000-4000-8000-000000000064",
  email: "team-invite-unknown@example.test",
  delivery_state: "FAILED_TERMINAL",
  delivery_error_code: "INVITATION_DELIVERY_OUTCOME_UNKNOWN",
};
const invitationsPath = "/api/team/invitations";
const rejectedEmail = `${"a".repeat(64)}@${Array(4).fill("b".repeat(63)).join(".")}.test`;
// #1510: the form checks the server's own rule, so a server rejection needs an address the rule accepts.
const serverRejectedEmail = "server-rejects@example.test";
const memberPath = `/api/team/members/${member.id}`;

const groupInboxPrimaryId = "41000000-0000-4000-8000-000000000011";
const groupInboxSecondaryId = "41000000-0000-4000-8000-000000000012";
const groupInboxPrimaryName = "Riyadh · Last mile";
const groupInboxLatestMessage =
  "Shipment 1234567890 needs an updated delivery window.";
const groupInboxMediaCapabilities = {
  accepted: [
    { mime_type: "image/png", maximum_bytes: 5_000_000 },
    { mime_type: "audio/webm", maximum_bytes: 5_000_000 },
  ],
  voice_recording: true,
  maximum_files: 5,
  maximum_total_bytes: 10_000_000,
};
const groupInboxGroups = [
  {
    id: groupInboxPrimaryId,
    name: groupInboxPrimaryName,
    access_scope: "MY",
    unread_count: 0,
    send_available: true,
    reactions_available: true,
    media_capabilities: groupInboxMediaCapabilities,
  },
  {
    id: groupInboxSecondaryId,
    name: "Jeddah · Escalations",
    access_scope: "TEAM",
    unread_count: 2,
    send_available: true,
    reactions_available: true,
    media_capabilities: groupInboxMediaCapabilities,
  },
];
const groupInboxTickets = [
  {
    ticket_number: "10382",
    title: "Delivery window update",
    owner: "Omar Haddad",
    team: "Riyadh Operations",
    state_category: "OPEN",
    links: [{ message_id: "51000000-0000-4000-8000-000000000012" }],
  },
];
function groupInboxMessages(captureTime: number) {
  return [
    {
      id: "51000000-0000-4000-8000-000000000012",
      participant_name: "Ahmed",
      sender_phone: "+12025550142",
      message_text: groupInboxLatestMessage,
      provider_timestamp: new Date(captureTime - 9 * 60_000).toISOString(),
      from_me: false,
      latest_mutation: null,
      quote_allowed: true,
      ticket_creatable: true,
      quoted_message: {
        id: "51000000-0000-4000-8000-000000000011",
        author: "Northstar Dispatch",
        text: "Driver assigned for morning route.",
      },
      delivery_state: null,
      delivery_hold_reason: null,
      reaction_active_emoji: null,
      reaction_delivery_state: null,
      media_kind: null,
      media_filename: null,
      media_mime_type: null,
      media_available: false,
    },
    {
      id: "51000000-0000-4000-8000-000000000011",
      participant_name: "Northstar Dispatch",
      sender_phone: null,
      message_text: "Driver assigned for morning route.",
      provider_timestamp: new Date(captureTime - 24 * 60_000).toISOString(),
      from_me: true,
      latest_mutation: null,
      quote_allowed: true,
      ticket_creatable: false,
      quoted_message: null,
      delivery_state: "DELIVERED",
      delivery_hold_reason: null,
      reaction_active_emoji: null,
      reaction_delivery_state: null,
      media_kind: null,
      media_filename: null,
      media_mime_type: null,
      media_available: false,
    },
  ];
}

const ticketEventFlowId = "f1000000-0000-4000-8000-000000000001";
const ticketEventFamilyId = "f1000000-0000-4000-8000-000000000002";
const ticketEventGroupId = "f1000000-0000-4000-8000-000000000003";
const ticketEventMemberId = "f1000000-0000-4000-8000-000000000004";
const ticketEventFlow = {
  flow_version_id: ticketEventFlowId,
  family_id: ticketEventFamilyId,
  name: "Ticket reference acknowledgment",
  version: 1,
  state: "ACTIVE",
  revision: 2,
  kind: "TICKET_EVENT",
  event: "reference_received",
  assignment_count: 1,
  definition: parseTicketEventFlow({
    schemaVersion: 1,
    kind: "TICKET_EVENT",
    name: "Ticket reference acknowledgment",
    event: "reference_received",
    start: "ack",
    maxSteps: 16,
    nodes: [
      {
        id: "ack",
        type: "send_text",
        text: "Case #{{case.number}} opened for reference {{case.reference}}.",
        quote: "CURRENT",
        missingVariable: "ERROR",
        next: "finish",
      },
      { id: "finish", type: "end" },
    ],
  }),
};
const ticketEventConfiguration = {
  bindings: [
    {
      id: "f1000000-0000-4000-8000-000000000005",
      whatsapp_group_id: null,
      event: "reference_received",
      mode: "CUSTOM",
      flow_version_id: ticketEventFlowId,
      revision: 1,
    },
  ],
  groups: [
    {
      id: ticketEventGroupId,
      display_name: groupInboxPrimaryName,
      provider: "WAHA",
    },
  ],
  members: [
    {
      id: ticketEventMemberId,
      display_name: "Omar Haddad",
      role: "tenant_admin",
    },
  ],
};

const expectedErrors = new WeakMap<Page, { url: string; status: number }>();

export function consumeExpectedTeamActionError(
  page: Page,
  message: ConsoleMessage,
) {
  const error = expectedErrors.get(page);
  if (
    !error ||
    message.type() !== "error" ||
    message.location().url !== error.url ||
    !message.text().startsWith("Failed to load resource:") ||
    message.text().match(/\b(?:400|409|503)\b/u)?.[0] !== String(error.status)
  ) {
    return false;
  }
  expectedErrors.delete(page);
  return true;
}

async function fulfillError(
  page: Page,
  route: Route,
  status: number,
  json: Record<string, string> = {},
) {
  expectedErrors.set(page, { url: route.request().url(), status });
  await route.fulfill({ status, json });
}

function teamData(canManage: boolean): TeamAccessData {
  return {
    members: [member],
    invitations: [invitation],
    capabilities: {
      can_invite: canManage,
      can_manage_members: canManage,
      can_manage_owners: false,
    },
  };
}

export function registerTeamActionJourneys(
  locale: "en" | "ar",
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  const messages = locale === "ar" ? arabicMessages : englishMessages;
  const t = (key: keyof typeof englishMessages) => messages[key];
  const isolation = (value: string) => `\u2068${value}\u2069`;
  const memberRow = (page: Page) =>
    page.getByRole("row").filter({ hasText: member.email });
  const invitationRow = (page: Page, email: string) =>
    page.getByRole("article").filter({ hasText: email });
  const notice = (page: Page) => page.locator('.team-feedback[role="status"]');

  // A rejected field's border and focus outline both take the theme's danger token (issue 919).
  async function expectDangerField(field: Locator) {
    await field.focus();
    const colors = await field.evaluate((input) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--danger)";
      input.parentElement?.appendChild(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(input);
      return { danger, border: style.borderTopColor, outline: style.outlineColor, outlineStyle: style.outlineStyle };
    });
    expect([colors.border, colors.outline, colors.outlineStyle]).toEqual([colors.danger, colors.danger, "solid"]);
  }

  async function openTeam(page: Page, data: TeamAccessData) {
    await page.clock.setFixedTime(new Date(now));
    await page.route("**/api/team", (route) => route.fulfill({ json: data }));
    const writes: Request[] = [];
    page.on("request", (request) => {
      if (
        new URL(request.url()).pathname.startsWith("/api/team/") &&
        request.method() !== "GET"
      ) {
        writes.push(request);
      }
    });
    await open(page, "team");
    return writes;
  }

  async function manageMember(page: Page) {
    await memberRow(page)
      .getByRole("button", {
        name: t("tenant.team.actions.manage"),
        exact: true,
      })
      .click();
    return page.getByRole("dialog", {
      name: `${t("tenant.team.member.title")} ${member.display_name}`,
      exact: true,
    });
  }

  if (role === "supervisor" || role === "auditor") {
    test("Team read-only roles see no invitation or membership actions", async ({
      page,
    }) => {
      const data = teamData(false);
      data.invitations.push(unknownInvitation);
      const writes = await openTeam(page, data);
      await expect(
        memberRow(page).getByText(t("tenant.team.readOnly"), { exact: true }),
      ).toBeVisible();
      const team = page.locator(".team-layout");
      await expect(
        team.getByText(t("tenant.team.invitations.restrictedBody"), {
          exact: true,
        }),
      ).toBeVisible();
      for (const key of [
        "invite",
        "manage",
        "resend",
        "reviewResend",
        "revoke",
      ] as const) {
        await expect(
          team.getByRole("button", {
            name: t(`tenant.team.actions.${key}`),
            exact: true,
          }),
        ).toHaveCount(0);
      }
      expect(writes).toHaveLength(0);
    });
  }

  if (role !== "tenant_admin") return;

  if (locale === "en") {
    test("portal navigation, tabs, switches and dialogs stay visible in forced colors", {
      tag: "@desktop-only",
    }, async ({ page }) => {
      await verifyPortalForcedColors(page, open);
    });
  }

  test("Team tablist with ticket-account attention badge does not overflow the viewport horizontally", async ({
    page,
  }, testInfo) => {
    const data = teamData(true);
    data.members[0] = {
      ...member,
      nativeObservation: {
        state: "DRIFT",
        checkedAt: now,
        revision: 7,
        nativeUserId: "21",
      },
    };
    await page.route("**/api/team/workspace-access", (route) =>
      route.fulfill({
        json: {
          enabled: true,
          members: [
            {
              user_id: member.user_id,
              revision: 7,
              applied_revision: 7,
              native_user_id: "21",
              member_state: "ACTIVE",
              sync_state: "READY",
              nativeObservation: data.members[0].nativeObservation,
            },
          ],
        },
      }),
    );
    await openTeam(page, data);
    const tablist = page.getByRole("tablist", {
      name: t("tenant.team.tabs.label"),
      exact: true,
    });
    const accountsTab = tablist.getByRole("tab", {
      name: t("tenant.team.tabs.accounts"),
    });
    await expect(accountsTab.locator(".team-tab-badge .sr-only")).toHaveText(
      new RegExp(t("tenant.team.tabs.attentionLabel"), "u"),
    );
    const geometry = await page.evaluate(async () => {
      await document.fonts.ready;
      const root = document.documentElement;
      const tabs = document.querySelector<HTMLElement>(".tabs.team-tabs");
      return {
        innerWidth: window.innerWidth,
        clientWidth: root.clientWidth,
        scrollWidth: root.scrollWidth,
        tabsPosition: tabs ? getComputedStyle(tabs).position : null,
      };
    });
    if (testInfo.project.name === "mobile-390") {
      expect(geometry.scrollWidth).toBeLessThanOrEqual(390);
      expect(geometry.innerWidth).toBeLessThanOrEqual(390);
    }
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.innerWidth);
    expect(geometry.tabsPosition).toBe("relative");
  });

  if (locale === "ar") {
    for (const width of [390, 820]) {
      test(`Team panels stay anchored through loading at ${width} px`, {
        tag: ["@tablet", "@tablet-only"],
      }, async ({ page }) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1180 });
        await page.clock.setFixedTime(new Date(now));
        const teamRead = Promise.withResolvers<void>();
        const supportRead = Promise.withResolvers<void>();
        const accessRead = Promise.withResolvers<void>();
        const teams = adminFixture();
        await page.route("**/api/team", async (route) => {
          await teamRead.promise;
          await route.fulfill({ json: teamData(true) });
        });
        await page.route("**/api/team/workspace-access", async (route) => {
          await accessRead.promise;
          await route.fulfill({ json: { enabled: false, members: [] } });
        });
        await page.route("**/api/inbox", async (route) => {
          const { operation, input } = route.request().postDataJSON() ?? {};
          if (operation !== "TEAM_LIST") return route.fallback();
          await supportRead.promise;
          await route.fulfill({ json: teams.execute(operation, input) });
        });

        const team = page.locator(".team-layout");
        const skeleton = team.locator('.team-skeleton[aria-busy="true"]');
        const summary = team.getByRole("region", { name: t("tenant.team.summary.label") });
        const tablist = team.getByRole("tablist", { name: t("tenant.team.tabs.label"), exact: true });
        const membersTab = tablist.getByRole("tab", { name: t("tenant.team.tabs.members") });
        const teamsTab = tablist.getByRole("tab", { name: t("tenant.team.tabs.teams") });
        const accountsTab = tablist.getByRole("tab", { name: t("tenant.team.tabs.accounts") });
        const members = team.locator(".team-panel").filter({
          has: page.getByRole("heading", { name: t("tenant.team.members.title"), exact: true }),
        });
        const invitations = team.locator(".team-panel").filter({
          has: page.getByRole("heading", { name: t("tenant.team.invitations.title"), exact: true }),
        });
        const support = team.getByRole("region", { name: t("teamsAdmin.title"), exact: true });
        const accounts = team.getByRole("region", { name: t("tenant.workspaceAccess.title"), exact: true });
        const top = (target: Locator) => target.evaluate((element) =>
          element.getBoundingClientRect().top + window.scrollY,
        );
        const anchors = () => Promise.all([summary, tablist].map(top));
        const expectAnchored = async (before: number[]) => {
          const after = await anchors();
          for (const [index, position] of before.entries()) {
            expect(Math.abs(after[index]! - position)).toBeLessThanOrEqual(1);
          }
        };

        try {
          await open(page, "team");
          await expect(skeleton).toHaveCSS("min-block-size", width === 390 ? "1184px" : "736px");
          await page.evaluate(() => document.fonts.ready);
          const skeletonTop = await top(skeleton);
          teamRead.resolve();
          await expect(skeleton).toHaveCount(0);
          await expect(memberRow(page)).toBeVisible();
          await expect(invitationRow(page, invitation.email)).toBeVisible();
          await expect(members).toBeVisible();
          await expect(invitations).toBeVisible();
          expect(Math.abs(await top(summary) - skeletonTop)).toBeLessThanOrEqual(1);
          const loading = await anchors();

          await teamsTab.click();
          const supportLoading = support.getByRole("status").filter({ hasText: t("teamsAdmin.loading") });
          await expect(supportLoading).toBeVisible();
          const supportTop = await top(support);
          supportRead.resolve();
          await expect(support.getByRole("button", {
            name: `Synthetic customer support · ${t("teamsAdmin.active")}`,
            exact: true,
          })).toBeVisible();
          await expect(supportLoading).toHaveCount(0);
          await expectAnchored(loading);
          expect(Math.abs(await top(support) - supportTop)).toBeLessThanOrEqual(1);

          await accountsTab.click();
          const accessLoading = accounts.getByRole("status").filter({ hasText: t("tenant.team.loading") });
          await expect(accessLoading).toHaveCSS("min-block-size", width === 390 ? "120px" : "88px");
          const accountsTop = await top(accounts);
          accessRead.resolve();
          await expect(accounts.getByText(t("tenant.workspaceAccess.disabled"), { exact: true })).toBeVisible();
          await expect(accessLoading).toHaveCount(0);
          await expectAnchored(loading);
          expect(Math.abs(await top(accounts) - accountsTop)).toBeLessThanOrEqual(1);
          expect(accountsTop).toBeGreaterThan(loading[1]!);

          await membersTab.click();
        } finally {
          teamRead.resolve();
          supportRead.resolve();
          accessRead.resolve();
        }

        if (width === 390) {
          await expectArabicMobileFit(team);
          for (const control of [
            page.locator('button[aria-controls="primary-navigation"]'),
            page.locator('button[aria-controls="operational-notifications"]'),
          ]) {
            await expectTouchTarget(control);
            await keyboardFocus(control);
            await page.keyboard.press("Enter");
            await expect(control).toHaveAttribute("aria-expanded", "true");
            await page.keyboard.press("Escape");
            await expect(control).toHaveAttribute("aria-expanded", "false");
            await expect(control).toBeFocused();
          }

          await team.getByRole("button", { name: t("tenant.team.actions.invite"), exact: true }).click();
          const dialog = page.getByRole("dialog");
          const close = dialog.getByRole("button", { name: t("tenant.team.invite.close"), exact: true });
          await expectArabicMobileFit(dialog.locator(".modal"));
          await expectTouchTarget(close);
          await keyboardFocus(close);
          await page.keyboard.press("Escape");
          await expect(dialog).toBeHidden();
        }
      });
    }
  }

  for (const theme of ["dark", "light"] as const) {
    test(`${adminCaptureTitle} in ${theme}`, async ({ page }, testInfo) => {
      const captureTime = Date.parse(now);
      await page.clock.setFixedTime(captureTime);
      await page.route("**/api/team", (route) =>
        route.fulfill({ json: teamData(true) }),
      );
      const activeUntil = new Date(captureTime + 6 * 60_000).toISOString();
      await page.route("**/api/support-access", async (route) => {
        const response = await route.fetch();
        const rows = (await response.json()) as Record<string, unknown>[];
        await route.fulfill({
          response,
          json: rows.map((row) => {
            const accessExpiresAt = row.access_expires_at ? activeUntil : null;
            const initialState = accessExpiresAt ? "APPROVED" : "PENDING";
            // The backend can expire its synthetic seed rows before this snapshot.
            return {
              ...row,
              state: row.state === "EXPIRED" ? initialState : row.state,
              requested_at: new Date(captureTime - 9 * 60_000).toISOString(),
              request_expires_at: new Date(captureTime + 23 * 3_600_000).toISOString(),
              access_expires_at: accessExpiresAt,
            };
          }),
        });
      });
      const teams = adminFixture();
      await page.route("**/api/inbox", (route) => {
        const { operation, input } = route.request().postDataJSON() ?? {};
        if (operation === "TEAM_LIST" || operation === "TEAM_SHOW") {
          return route.fulfill({ json: teams.execute(operation, input) });
        }
        if (operation === "GROUP_CHECK") {
          return route.fulfill({ json: { allowed: true } });
        }
        if (operation === "CONVERSATION_LIST") {
          return route.fulfill({
            json: conversationPage(
              [],
              null,
              groupInboxGroups.map((item) => ({
                kind: "group",
                id: item.id,
                ticket_number: null,
                title: item.name,
                name: item.name,
                preview: groupInboxLatestMessage,
                last_sender: "customer",
                last_at: new Date(captureTime).toISOString(),
                waiting_since: null,
                unread: item.unread_count,
                state: null,
                closed: false,
                team: null,
                team_id: null,
                owner: null,
                owner_id: null,
                mine: item.access_scope === "MY",
                bot: false,
                tags: [],
                connection_id: null,
                connection_name: null,
                delivery_failed: false,
              })),
            ),
          });
        }
        if (operation === "SAVED_REPLY_LIST") {
          return route.fulfill({
            json: { items: [], next_cursor: null, can_manage: false },
          });
        }
        if (operation === "GROUP_PARTICIPANTS") {
          return route.fulfill({ json: [] });
        }
        if (operation === "GROUP_SHOW") {
          const selectedGroup =
            groupInboxGroups.find((item) => item.id === input?.group_id) ??
            groupInboxGroups[0];
          return route.fulfill({ json: selectedGroup });
        }
        if (operation === "GROUP_MESSAGES") {
          return route.fulfill({
            json: {
              items: groupInboxMessages(captureTime),
              next_cursor: null,
            },
          });
        }
        if (operation === "GROUP_TICKETS") {
          return route.fulfill({
            json: {
              items: input?.state === "CLOSED" ? [] : groupInboxTickets,
              next_cursor: null,
            },
          });
        }
        if (operation === "GROUP_READ") {
          return route.fulfill({ json: { acknowledged: true } });
        }
        return route.fallback();
      });
      await page.route("**/api/bot-flows**", async (route) => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;
        if (
          request.method() === "GET" &&
          pathname === "/api/bot-flows/catalog"
        ) {
          const response = await route.fetch();
          const data = (await response.json()) as {
            items: Record<string, unknown>[];
            next_cursor: string | null;
          };
          await route.fulfill({
            response,
            json: { ...data, items: [ticketEventFlow, ...data.items] },
          });
          return;
        }
        if (
          request.method() === "GET" &&
          pathname === "/api/bot-flows/ticket-events"
        ) {
          await route.fulfill({ json: ticketEventConfiguration });
          return;
        }
        if (
          request.method() === "GET" &&
          pathname === `/api/bot-flows/${ticketEventFlowId}`
        ) {
          await route.fulfill({
            json: {
              ...ticketEventFlow,
              active_flow_version_id: ticketEventFlowId,
            },
          });
          return;
        }
        await route.fallback();
      });
      await page.route(`**${invitationsPath}`, async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON().email).toBe(serverRejectedEmail);
        await fulfillError(page, route, 400, {
          code: "INVITATION_EMAIL_INVALID",
        });
      });
      const [supportResponse] = await Promise.all([
        page.waitForResponse("**/api/support-access"),
        open(page, "support"),
      ]);
      expect(await supportResponse.json()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            state: "APPROVED",
            access_expires_at: activeUntil,
          }),
        ]),
      );
      if (theme === "light") {
        await page.getByRole("button", {
          name: t("tenant.theme.switchLight"),
          exact: true,
        }).click();
      }
      const application = page.locator('[data-application-ready="true"]');
      const team = application.locator(".team-layout");
      const accountsReady = team.getByText(
        t("tenant.workspaceAccess.disabled"),
        { exact: true },
      );
      const capture = async (
        name: string,
        view: "support" | "team" | "surface",
        subject: Locator,
        ...details: Locator[]
      ) => {
        await expect(application).toHaveAttribute("data-locale", locale);
        await expect(application).toHaveCSS("color-scheme", theme);
        if (view === "team") {
          await expect(
            team.getByText(t("tenant.loading.section"), { exact: true }),
          ).toHaveCount(0);
          if (name !== "support-teams") {
            await expect(
              team.locator(`time[datetime="${member.updated_at}"]`),
            ).toHaveText(formatPastRelativeTime(member.updated_at, locale, captureTime));
            await expect(team.locator(".team-invite-meta small")).toHaveText(
              `${t("tenant.team.invitations.expires")} ${formatRelativeTime(invitation.expires_at, locale, captureTime)}`,
            );
          }
        }
        await captureViewport(page, subject, details, {
          path: journeyCapturePath(name, testInfo.project.name, theme, locale),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        });
      };

      const pendingStatus = t("tenant.status.inProgress");
      const pending = page.getByRole("row").filter({
        has: page.getByText(pendingStatus, { exact: true }),
      });
      const review = pending.getByRole("button", {
        name: t("tenant.support.actions.review"),
        exact: true,
      });
      const pendingLabel = pending.getByText(pendingStatus, { exact: true });
      await pendingLabel.scrollIntoViewIfNeeded();
      const approvedLabel = page
        .locator(".support-requests")
        .getByText(t("tenant.status.approved"), { exact: true });
      await approvedLabel.scrollIntoViewIfNeeded();
      await expect(pendingLabel).toBeInViewport();
      await expect(approvedLabel).toBeInViewport();
      // Avatar initials skip the "·" separator in operator names (#920).
      const supportAvatar = page
        .locator(".support-requests tr", { hasText: "Nora · WasalX Support" })
        .locator(".avatar");
      await expect(supportAvatar).toHaveText("NW");
      await expect(supportAvatar).not.toContainText("·");
      // At 390 px the requests table stacks, so operator, status and Review need no sideways scroll (#934).
      if (testInfo.project.name === "mobile-390") {
        const viewport = page.viewportSize()?.width ?? 0;
        const supportRow = page.locator(".support-requests tr", { hasText: "Nora · WasalX Support" });
        expect(
          await page.locator(".support-requests table").evaluate((table) => (table.parentElement ? table.parentElement.scrollWidth - table.parentElement.clientWidth : -1)),
        ).toBe(0);
        for (const target of [
          supportRow.locator("td").first(),
          supportRow.locator(".status"),
          supportRow.getByRole("button", { name: t("tenant.support.actions.review"), exact: true }),
        ]) {
          const box = await readyBoundingBox(target);
          expect(box !== null && box.x >= 0 && box.x + box.width <= viewport).toBe(true);
        }
        await expectRoundMark(page.locator(".support-origin-note > span"));
      }
      await capture("support-access", "support", pendingLabel, approvedLabel);
      await review.click();
      const reviewDialog = page.getByRole("dialog");
      await expect(
        reviewDialog.getByText(pendingStatus, { exact: true }),
      ).toBeVisible();
      await expect(
        reviewDialog.getByText(t("tenant.support.drawer.readOnly"), { exact: true }),
      ).toBeVisible();
      if (testInfo.project.name === "mobile-390") {
        await expectRoundMark(reviewDialog.locator(".group-config-readonly > span"));
      }
      // Every fact row is full and no cell at the inline end keeps a divider (#920).
      const facts = await reviewDialog.locator(".support-request-facts").evaluate((list) => {
        const box = list.getBoundingClientRect();
        return Array.from(list.children, (cell) => {
          const rect = cell.getBoundingClientRect();
          const style = getComputedStyle(cell);
          const endGap = style.direction === "rtl" ? rect.left - box.left : box.right - rect.right;
          return { top: rect.top, full: Math.abs(rect.width - box.width) < 1, atEnd: Math.abs(endGap) < 1, endBorder: style.borderInlineEndWidth };
        });
      });
      expect(facts.length).toBeGreaterThan(0);
      for (const cell of facts) {
        expect(cell.full || facts.filter((other) => other.top === cell.top).length > 1).toBe(true);
        if (cell.atEnd) expect(cell.endBorder).toBe("0px");
      }
      // Issue 1040: header, body, section headings and evidence cells share the 16 px inset, in operator language.
      const insets = await reviewDialog.locator(".operational-drawer").evaluate((panel) => {
        const start = (element: Element) => getComputedStyle(element).paddingInlineStart;
        return [
          ".group-drawer-head",
          ".operational-drawer-body",
          ".connection-detail-section-head",
          ".support-request-facts > div",
          ".support-metadata-preview > span",
        ].map((selector) => [selector, Array.from(panel.querySelectorAll(selector), start)] as const);
      });
      for (const [selector, values] of insets) {
        expect(values.length, selector).toBeGreaterThan(0);
        expect(values, selector).toEqual(values.map(() => "16px"));
      }
      await expect(reviewDialog.getByText(t("tenant.support.drawer.deliveryHealthBody"), { exact: true })).toBeVisible();
      expect(t("tenant.support.drawer.deliveryHealthBody")).not.toMatch(/\bsafe\b|آمن/u);
      await capture(
        "support-access-review",
        "support",
        reviewDialog.locator(".group-drawer-head"),
        reviewDialog.locator(".support-request-facts"),
      );

      await open(page, "team");
      expect(await page.evaluate(() => Date.now())).toBe(captureTime);
      const teamTabs = team.getByRole("tablist", { name: t("tenant.team.tabs.label"), exact: true });
      await teamTabs.getByRole("tab", { name: t("tenant.team.tabs.accounts") }).click();
      await expect(accountsReady).toBeVisible();
      await teamTabs.getByRole("tab", { name: t("tenant.team.tabs.teams") }).click();
      const supportTeams = page.getByRole("region", {
        name: t("teamsAdmin.title"),
        exact: true,
      });
      const selected = supportTeams.getByRole("button", {
        name: /Synthetic customer support/u,
      });
      await selected.click();
      await expect(selected).toHaveAttribute("aria-current", "true");
      // The edited team carries the accent wash and a full 1 px accent ring (#920).
      const selection = await selected.evaluate((button) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--wx-color-accent)";
        probe.style.backgroundColor = "var(--wx-color-accent-wash)";
        button.appendChild(probe);
        const tokens = getComputedStyle(probe);
        const accent = tokens.color;
        const wash = tokens.backgroundColor;
        probe.remove();
        const style = getComputedStyle(button);
        const ring = ["top", "right", "bottom", "left"].map((side) =>
          ["width", "style", "color"].map((part) => style.getPropertyValue(`border-${side}-${part}`)).join(" "),
        );
        return { accent, wash, background: style.backgroundColor, ring };
      });
      expect(selection.background).toBe(selection.wash);
      expect(selection.ring).toEqual(Array(4).fill(`1px solid ${selection.accent}`));
      const teamName = supportTeams.getByRole("textbox", {
        name: t("teamsAdmin.name"),
        exact: true,
      });
      await expect(teamName).toHaveValue("Synthetic customer support");
      await selected.evaluate((button) =>
        button.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      await expect(selected).toBeInViewport();
      await expect(teamName).toBeInViewport();
      // Issue 1037: single-line fields keep the control height (the 44 px touch target on coarse pointers) in both scripts.
      const controlHeight = await page.evaluate(() => (matchMedia("(any-pointer: coarse)").matches ? 44 : 36));
      const expectControlHeights = async (scope: Locator) => {
        const heights = await scope
          .locator('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select')
          .evaluateAll((fields) => fields.map((field) => Math.round(field.getBoundingClientRect().height)));
        expect(heights.length).toBeGreaterThan(0);
        expect(heights).toEqual(heights.map(() => controlHeight));
      };
      await expectControlHeights(supportTeams.locator("form.settings-form"));
      // Member access is a panel heading at the panel title and body sizes, and no fieldset draws the browser border.
      const typeOf = (target: Locator) =>
        target.evaluate((element) => {
          const style = getComputedStyle(element);
          return [style.fontSize, style.fontWeight, style.lineHeight];
        });
      const accessHeading = supportTeams.getByRole("heading", { name: t("teamsAdmin.access"), exact: true });
      await expect(accessHeading.locator("xpath=../..")).toHaveClass(/(^|\s)panel-heading(\s|$)/u);
      expect(await typeOf(accessHeading)).toEqual(
        await typeOf(supportTeams.getByRole("heading", { name: t("teamsAdmin.title"), exact: true })),
      );
      expect(await typeOf(supportTeams.getByText(t("teamsAdmin.inherited"), { exact: true }))).toEqual(
        await typeOf(supportTeams.getByText(t("teamsAdmin.body"), { exact: true })),
      );
      const fieldsetBorders = await supportTeams
        .locator("fieldset")
        .evaluateAll((sets) => sets.map((set) => getComputedStyle(set).borderTopWidth));
      expect(fieldsetBorders.length).toBeGreaterThan(1);
      expect(fieldsetBorders).toEqual(fieldsetBorders.map(() => "0px"));
      await capture(
        "support-teams",
        "team",
        supportTeams.getByRole("heading", { name: t("teamsAdmin.title"), exact: true }),
      );
      await teamTabs.getByRole("tab", { name: t("tenant.team.tabs.members") }).click();
      // The Members and Invitations panels keep the 16 px section gap.
      const membersPanel = page.locator("section.panel").filter({
        has: page.getByRole("heading", {
          name: t("tenant.team.members.title"),
          exact: true,
        }),
      });
      const invitations = page.locator("section.panel").filter({
        has: page.getByRole("heading", {
          name: t("tenant.team.invitations.title"),
          exact: true,
        }),
      });
      const membersBox = await readyBoundingBox(membersPanel);
      const invitationsBox = await readyBoundingBox(invitations);
      expect(
        Math.round((invitationsBox?.y ?? 0) - ((membersBox?.y ?? 0) + (membersBox?.height ?? 0))),
      ).toBe(16);

      const membersHeading = page.getByRole("heading", {
        name: t("tenant.team.members.title"),
        exact: true,
      });
      await membersHeading.evaluate((heading) =>
        heading.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      const memberName = memberRow(page).getByText(member.display_name, {
        exact: true,
      });
      await expect(membersHeading).toBeInViewport();
      await expect(memberName).toBeInViewport();
      await expect(
        page.getByRole("region", { name: t("tenant.team.summary.label") }).getByText(
          t("tenant.team.summary.identities.one").replace("{count}", new Intl.NumberFormat(languageTag(locale)).format(1)),
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        invitationRow(page, invitation.email).getByText(t("tenant.role.agent"), { exact: true }),
      ).toHaveCount(1);
      if (testInfo.project.name === "mobile-390") {
        const viewport = page.viewportSize()?.width ?? 0;
        const membersTable = page.getByRole("table").filter({ has: memberRow(page) });
        expect(
          await membersTable.evaluate((table) => (table.parentElement ? table.parentElement.scrollWidth - table.parentElement.clientWidth : -1)),
        ).toBe(0);
        for (const target of [
          memberRow(page).locator("td").nth(2),
          memberRow(page).getByRole("button", { name: t("tenant.team.actions.manage"), exact: true }),
        ]) {
          const box = await readyBoundingBox(target);
          expect(box !== null && box.x >= 0 && box.x + box.width <= viewport).toBe(true);
        }
      }
      // Issue 1039: an unverified member's badge and note share the warning tone.
      const tones = await memberRow(page).locator("td").nth(2).evaluate((cell) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--warning)";
        cell.appendChild(probe);
        const warning = getComputedStyle(probe).color;
        probe.remove();
        const badge = cell.querySelector(".status");
        const note = cell.querySelector("[data-native-observation]");
        return {
          warning,
          state: note?.getAttribute("data-native-observation"),
          badge: badge ? getComputedStyle(badge).color : null,
          note: note ? getComputedStyle(note).color : null,
        };
      });
      expect(tones.state).toBe("UNVERIFIED");
      expect([tones.badge, tones.note]).toEqual([tones.warning, tones.warning]);
      // Revoke is a danger button as tall as Resend, with a 24 px target (44 px on coarse pointers).
      const invitationActions = invitationRow(page, invitation.email);
      const buttonLook = (button: Locator) =>
        button.evaluate((element) => {
          const probe = document.createElement("span");
          probe.style.color = "var(--danger)";
          element.appendChild(probe);
          const danger = getComputedStyle(probe).color;
          probe.remove();
          const style = getComputedStyle(element);
          const box = element.getBoundingClientRect();
          return { danger, color: style.color, border: style.borderTopStyle, height: Math.round(box.height), width: Math.round(box.width) };
        });
      const revokeLook = await buttonLook(invitationActions.getByRole("button", { name: t("tenant.team.actions.revoke"), exact: true }));
      const resendLook = await buttonLook(invitationActions.getByRole("button", { name: t("tenant.team.actions.resend"), exact: true }));
      expect([revokeLook.color, revokeLook.border, revokeLook.height]).toEqual([revokeLook.danger, "solid", resendLook.height]);
      const coarsePointer = await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches);
      expect(Math.min(revokeLook.width, revokeLook.height)).toBeGreaterThanOrEqual(coarsePointer ? 44 : 24);
      // The outbound mark mirrors in right-to-left.
      expect(await invitationActions.locator(".team-invite-icon").evaluate((mark) => getComputedStyle(mark).transform)).toBe(
        locale === "ar" ? "matrix(-1, 0, 0, 1, 0, 0)" : "none",
      );
      await capture(
        "team-access-members",
        "team",
        memberName,
      );
      await page
        .getByRole("button", { name: t("tenant.team.actions.invite"), exact: true })
        .click();
      const invite = page.getByRole("dialog", {
        name: t("tenant.team.invite.title"),
      });
      const email = invite.getByRole("textbox", {
        name: t("tenant.team.invite.email"),
        exact: true,
      });
      await expect(email).toBeFocused();
      // Issue 1037: the dialog stays within the 520 px Dialog width, its fields keep the control height,
      // and "Display name (optional)" reads as one label on one line.
      const inviteSurface = invite.locator(".modal");
      expect((await readyBoundingBox(inviteSurface))?.width ?? Infinity).toBeLessThanOrEqual(520);
      await expectControlHeights(inviteSurface);
      expect(t("tenant.team.optional")).toMatch(/^\(.+\)$/u);
      await expect(
        invite.getByRole("textbox", {
          name: `${t("tenant.team.invite.name")} ${t("tenant.team.optional")}`,
          exact: true,
        }),
      ).toBeVisible();
      const hintOffset = await invite.locator('label[for="invite-name"]').evaluate((label) => {
        // Measure from the label's first line (its first node), not its padded box.
        const hint = label.querySelector("small")?.getBoundingClientRect();
        const firstLine = document.createRange();
        if (label.firstChild) firstLine.selectNode(label.firstChild);
        return hint && label.firstChild ? { offset: hint.top - firstLine.getBoundingClientRect().top, height: hint.height } : null;
      });
      expect(hintOffset).not.toBeNull();
      expect(hintOffset?.offset ?? Infinity).toBeLessThan(hintOffset?.height ?? 0);
      await capture(
        "team-access-invite",
        "team",
        email,
        invite.getByRole("textbox", {
          name: `${t("tenant.team.invite.name")} ${t("tenant.team.optional")}`,
          exact: true,
        }),
      );
      await email.fill(serverRejectedEmail);
      await invite.getByRole("button", {
        name: t("tenant.team.invite.send"),
        exact: true,
      }).click();
      // Issue 1037: the copy names the field in running text. #1510: a named server
      // rejection shows under its field, is linked to it and takes focus.
      const alert = invite.locator("#invite-email-error");
      await expect(alert).toHaveText(t("tenant.team.errors.email"));
      await expect(alert).toHaveClass(/field-error/u);
      await expect(email).toHaveAttribute("aria-invalid", "true");
      await expect(email).toHaveAttribute("aria-describedby", "invite-email-error");
      await expect(email).toBeFocused();
      await expectDangerField(email);
      await alert.scrollIntoViewIfNeeded();
      await expect(email).toBeInViewport();
      await capture("team-access-invite-email-rejected", "team", alert, email);

      await open(page, "inbox");
      const groupInbox = application.locator("section.wx-group");
      const primaryGroup = application.locator(
        `[data-conversation="group:${groupInboxPrimaryId}"]`,
      );
      await expect(primaryGroup).toBeVisible();
      await expect(primaryGroup).toContainText(groupInboxPrimaryName);
      await primaryGroup.click();
      await expect(primaryGroup).toHaveAttribute("aria-current", "true");
      await expect(
        groupInbox.getByRole("heading", {
          level: 2,
          name: groupInboxPrimaryName,
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        groupInbox.getByText(groupInboxLatestMessage, { exact: true }),
      ).toBeVisible();
      await expect(groupInbox.locator(".wx-group-conversation")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expect(groupInbox.locator("#wx-group-message")).toBeEnabled();
      await expect(groupInbox.getByRole("alert")).toHaveCount(0);
      await page.evaluate(() =>
        window.scrollTo({ top: 0, behavior: "instant" }),
      );
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await capture(
        "tenant-group-inbox",
        "surface",
        groupInbox.getByRole("heading", {
          level: 2,
          name: groupInboxPrimaryName,
          exact: true,
        }),
        groupInbox.getByText(groupInboxLatestMessage, { exact: true }),
      );

      await open(page, "rules");
      const rulesLayout = application.locator(".rules-layout");
      await expect(
        rulesLayout.getByRole("heading", {
          name: t("tenant.rules.activeSet"),
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        rulesLayout.getByText("Ten-digit shipment ID", { exact: true }),
      ).toBeVisible();
      await expect(
        rulesLayout.getByRole("heading", {
          name: t("tenant.rules.tester.title"),
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        rulesLayout.getByRole("button", {
          name: t("tenant.rules.actions.runTest"),
          exact: true,
        }),
      ).toBeEnabled();
      await page.evaluate(() =>
        window.scrollTo({ top: 0, behavior: "instant" }),
      );
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await capture(
        "tenant-rules",
        "surface",
        rulesLayout.getByRole("heading", {
          name: t("tenant.rules.activeSet"),
          exact: true,
        }),
        rulesLayout.getByText("Ten-digit shipment ID", { exact: true }),
      );

      if (testInfo.project.name === "desktop") {
        const quickJumpTrigger = page.getByRole("button", {
          name: t("tenant.quickJump.trigger"),
          exact: true,
        });
        await expect(quickJumpTrigger).toBeVisible();
        await expect(quickJumpTrigger).toBeEnabled();
        await quickJumpTrigger.click();
        const quickJumpDialog = page.getByRole("dialog", {
          name: t("tenant.quickJump.title"),
          exact: true,
        });
        await expect(quickJumpDialog).toBeVisible();
        const quickJumpInput = quickJumpDialog.getByRole("combobox", {
          name: t("tenant.quickJump.searchLabel"),
          exact: true,
        });
        await expect(quickJumpInput).toBeFocused();
        const quickJumpOptions = quickJumpDialog.getByRole("option");
        await expect(quickJumpOptions.first()).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await capture(
          "tenant-quick-jump",
          "surface",
          quickJumpInput,
          quickJumpOptions.first(),
        );
        await page.keyboard.press("Escape");
        await expect(quickJumpDialog).toHaveCount(0);
      }

      await open(page, "automation");
      const ticketWorkflowsTab = page.getByRole("tab", {
        name: t("ticketEvent.workspace.tab"),
        exact: true,
      });
      await ticketWorkflowsTab.click();
      await expect(ticketWorkflowsTab).toHaveAttribute("aria-selected", "true");
      const ticketWorkflows = page.locator("#bot-panel-ticket-events");
      await expect(ticketWorkflows).toBeVisible();
      await expect(
        ticketWorkflows.locator(".bot-version-list").getByRole("button", {
          name: new RegExp(ticketEventFlow.name, "u"),
        }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        ticketWorkflows
          .locator("section.panel.bot-flow-detail")
          .getByRole("heading", { name: ticketEventFlow.name, exact: true }),
      ).toBeVisible();
      await expect(
        ticketWorkflows.getByRole("region", {
          name: t("ticketEvent.preview.title"),
          exact: true,
        }),
      ).toBeVisible();
      const ticketBindings = ticketWorkflows.getByRole("region", {
        name: t("ticketEvent.workspace.bindings"),
        exact: true,
      });
      await expect(
        ticketBindings.getByRole("combobox", {
          name: t("ticketEvent.workspace.mode"),
          exact: true,
        }),
      ).toHaveValue("CUSTOM");
      await expect(
        ticketWorkflows.getByText(t("bot.loading"), { exact: true }),
      ).toHaveCount(0);
      await expect(ticketWorkflows.getByRole("alert")).toHaveCount(0);
      await page.evaluate(() =>
        window.scrollTo({ top: 0, behavior: "instant" }),
      );
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
      await capture(
        "tenant-ticket-workflows",
        "surface",
        ticketWorkflows
          .locator("section.panel.bot-flow-detail")
          .getByRole("heading", { name: ticketEventFlow.name, exact: true }),
      );
    });
  }

  test("Team shows zero members and the empty invitation state", async ({
    page,
  }) => {
    const data = teamData(true);
    data.members = [];
    data.invitations = [];
    await openTeam(page, data);

    const summary = page.getByRole("region", {
      name: t("tenant.team.summary.label"),
    });
    const zero = new Intl.NumberFormat(languageTag(locale)).format(0);
    await expect(
      summary.getByText(
        t(`tenant.team.summary.identities.${pluralCategory(locale, 0)}`).replace("{count}", zero),
        { exact: true },
      ),
    ).toBeVisible();
    const members = page.locator("section").filter({
      has: page.getByRole("heading", {
        name: t("tenant.team.members.title"),
        exact: true,
      }),
    });
    await expect(members.getByRole("table")).toBeVisible();
    await expect(members.getByRole("row")).toHaveCount(1);

    const invitations = page.locator("section").filter({
      has: page.getByRole("heading", {
        name: t("tenant.team.invitations.title"),
        exact: true,
      }),
    });
    for (const key of [
      "tenant.team.invitations.emptyTitle",
      "tenant.team.invitations.emptyBody",
    ] as const) {
      await expect(invitations.getByText(t(key), { exact: true })).toBeVisible();
    }
    await expect(invitations.getByRole("article")).toHaveCount(0);
  });

  test("Team invitation blocks invalid email in the named field", async ({
    page,
  }) => {
    const writes = await openTeam(page, teamData(true));
    await page
      .getByRole("button", { name: t("tenant.team.actions.invite"), exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.team.invite.title"),
    });
    const email = dialog.getByRole("textbox", {
      name: t("tenant.team.invite.email"),
      exact: true,
    });
    const send = dialog.getByRole("button", {
      name: t("tenant.team.invite.send"),
    });
    // #1510: Send stays enabled; pressing it names each rejected field, links the error first and focuses the first one.
    const expiry = dialog.getByRole("spinbutton", {
      name: t("tenant.team.invite.expiry"),
      exact: true,
    });
    const emailError = dialog.locator("#invite-email-error");
    const expiryError = dialog.locator("#invite-expiry-error");
    const expectFieldError = async (field: Locator, error: Locator, id: string, text: string) => {
      await expect(error).toHaveText(text);
      await expect(error).toBeVisible();
      expect(await error.evaluate((node) => getComputedStyle(node).direction)).toBe(
        locale === "ar" ? "rtl" : "ltr",
      );
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(field).toHaveAttribute("aria-describedby", id);
      await expect(field).toHaveAccessibleDescription(text);
    };
    for (const [id, key] of [
      ["invite-email-label", "tenant.team.invite.email"],
      ["invite-expiry-label", "tenant.team.invite.expiry"],
    ] as const) {
      await expect(dialog.locator(`#${id}`)).toHaveText(`${t(key)} ${t("common.forms.required")}`);
    }
    await expect(email).toBeFocused();
    expect(
      await email.evaluate((input) => (input as HTMLInputElement).validity.valueMissing),
    ).toBe(true);
    await expect(dialog.locator(".field-error")).toHaveCount(0);
    await expect(send).toBeEnabled();
    await pressWhenReady(email, "Enter");
    await expectFieldError(email, emailError, "invite-email-error", t("tenant.team.invite.fieldErrors.emailRequired"));
    await expect(email).toBeFocused();

    await email.fill("not-an-email");
    expect(
      await email.evaluate((input) => (input as HTMLInputElement).validity.typeMismatch),
    ).toBe(true);
    await expectFieldError(email, emailError, "invite-email-error", t("tenant.team.invite.fieldErrors.emailFormat"));
    await expiry.fill("31");
    await expectFieldError(
      expiry,
      expiryError,
      "invite-expiry-error",
      t("tenant.team.invite.fieldErrors.expiryRange")
        .replace("{min}", formatNumber(1, locale))
        .replace("{max}", formatNumber(30, locale)),
    );
    // #1510 review: the form rejects what the server rejects, before any request.
    await email.fill("name@support_team.example");
    await expectFieldError(email, emailError, "invite-email-error", t("tenant.team.invite.fieldErrors.emailFormat"));
    await email.fill(rejectedEmail);
    await expectFieldError(email, emailError, "invite-email-error", t("tenant.team.invite.fieldErrors.emailFormat"));
    await expiry.fill("1.5");
    await expectFieldError(
      expiry,
      expiryError,
      "invite-expiry-error",
      t("tenant.team.invite.fieldErrors.expiryRange")
        .replace("{min}", formatNumber(1, locale))
        .replace("{max}", formatNumber(30, locale)),
    );
    // #1510 review: a display name with a tab or another control character, which the server rejects, is named under it.
    const displayName = dialog.locator("#invite-name");
    const nameError = dialog.locator("#invite-name-error");
    for (const typed of locale === "ar" ? ["قائد\tالدعم", "قائد\u0007الدعم"] : ["Support\tlead", "Support\u0007lead"]) {
      await displayName.fill(typed);
      await expect(displayName).toHaveValue(typed);
      await expectFieldError(displayName, nameError, "invite-name-error", t("tenant.team.invite.fieldErrors.nameControl"));
    }
    await expiry.focus();
    await send.click();
    await expect(email).toBeFocused();
    await pressWhenReady(email, "Enter");
    await expect(dialog).toBeVisible();
    expect(writes).toHaveLength(0);

    await email.fill("valid@example.test");
    await expect(emailError).toHaveCount(0);
    await expect(email).not.toHaveAttribute("aria-invalid", "true");
    await send.click();
    await expect(displayName).toBeFocused();
    expect(writes).toHaveLength(0);
    await displayName.fill(locale === "ar" ? "قائد الدعم" : "Support lead");
    await expect(nameError).toHaveCount(0);
    await expect(displayName).not.toHaveAttribute("aria-invalid", "true");
    await send.click();
    await expect(expiry).toBeFocused();
    await expiry.fill("7");
    await expect(expiryError).toHaveCount(0);
    expect(writes).toHaveLength(0);
    await expect(send).toBeEnabled();
  });

  for (const field of ["email", "name", "role", "expiry"] as const) {
    test(`Team server rejection names the ${field} field`, async ({ page }) => {
      await page.route(`**${invitationsPath}`, async (route) => {
        const body = route.request().postDataJSON();
        if (field === "email") {
          expect(body.email).toBe(serverRejectedEmail);
        } else if (field === "name") {
          expect(body.displayName).toBe("Support lead");
        } else if (field === "role") {
          expect(body.role).toBe("unknown_role");
        } else {
          expect(body.expiresInDays).toBe(7);
        }
        await fulfillError(page, route, 400, {
          code: {
            email: "INVITATION_EMAIL_INVALID",
            name: "INVITATION_DISPLAY_NAME_INVALID",
            role: "WORKSPACE_ROLE_INVALID",
            expiry: "INVITATION_EXPIRY_INVALID",
          }[field],
        });
      });
      await openTeam(page, teamData(true));
      await page
        .getByRole("button", { name: t("tenant.team.actions.invite"), exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: t("tenant.team.invite.title") });
      const email = dialog.getByRole("textbox", { name: t("tenant.team.invite.email") });
      const role = dialog.getByRole("combobox", { name: t("tenant.team.invite.role") });
      const send = dialog.getByRole("button", { name: t("tenant.team.invite.send") });
      const expiry = dialog.getByRole("spinbutton", { name: t("tenant.team.invite.expiry"), exact: true });
      const displayName = dialog.locator("#invite-name");
      if (field === "email") {
        await email.fill(serverRejectedEmail);
      } else if (field === "name") {
        await email.fill("invitee@example.test");
        await displayName.fill("Support lead");
      } else if (field === "expiry") {
        await email.fill("invitee@example.test");
      } else {
        await email.fill("invitee@example.test");
        await role.evaluate((select) => {
          if (!(select instanceof HTMLSelectElement)) throw new Error("role is not a select");
          select.add(new Option("Unknown role", "unknown_role"));
        });
        await role.selectOption("unknown_role");
      }
      await send.click();
      // #1510: the named rejection shows under its field, linked first, and takes focus; no generic alert.
      const fieldError = dialog.locator(`#invite-${field}-error`);
      await expect(fieldError).toHaveText(
        field === "expiry"
          ? t("tenant.team.invite.fieldErrors.expiryRange")
              .replace("{min}", formatNumber(1, locale))
              .replace("{max}", formatNumber(30, locale))
          : t(field === "name" ? "tenant.team.errors.displayName" : `tenant.team.errors.${field}`),
      );
      await expect(fieldError).toHaveClass(/field-error/u);
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      const rejected = { email, name: displayName, role, expiry }[field];
      await expect(rejected).toHaveAttribute("aria-invalid", "true");
      await expect(rejected).toHaveAttribute("aria-describedby", `invite-${field}-error`);
      await expect(rejected).toHaveAccessibleDescription(await fieldError.innerText());
      await expect(rejected).toBeFocused();
      await expectDangerField(rejected);
      if (field === "email") await email.fill("invitee@example.test");
      else if (field === "name") await displayName.fill("Support team");
      else if (field === "role") await role.selectOption("agent");
      else await expiry.fill("8");
      await expect(rejected).not.toHaveAttribute("aria-invalid");
      await expect(rejected).not.toHaveAttribute("aria-describedby");
    });
  }

  test.describe("Team in the operator's browser time zone", () => {
    const timeZone = "America/New_York";
    test.use({ timezoneId: timeZone });

    test("Team renders local change and expiry times with UTC instants", async ({
      page,
    }) => {
      const updatedAt = "2026-11-28T00:30:00.000Z";
      const expiresAt = "2026-12-05T00:15:00.000Z";
      const format = new Intl.DateTimeFormat(languageTag(locale), {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone,
      });
      const data = teamData(true);
      data.members = [{ ...member, updated_at: updatedAt }];
      data.invitations = [{ ...invitation, expires_at: expiresAt }];
      await openTeam(page, data);

      for (const [row, instant] of [
        [memberRow(page), updatedAt],
        [invitationRow(page, invitation.email), expiresAt],
      ] as const) {
        const timestamp = row.locator("time");
        await expect(timestamp).toBeVisible();
        await expect(timestamp).toHaveAttribute("datetime", instant);
        await expect(timestamp).toHaveAttribute(
          "title",
          format.format(new Date(instant)),
        );
      }
    });
  });

  test("Team resend reuses its key on retry and verifies unknown delivery", async ({
    page,
  }) => {
    const data = teamData(true);
    data.invitations.push(unknownInvitation);
    const resendPath = `${invitationsPath}/${invitation.id}/resend`;
    const unknownPath = `${invitationsPath}/${unknownInvitation.id}/resend`;
    let attempts = 0;
    await page.route(`**${resendPath}`, async (route) => {
      if (++attempts === 1) return fulfillError(page, route, 503);
      data.invitations[0] = {
        ...invitation,
        version: 8,
        delivery_state: "PENDING",
      };
      await route.fulfill({ json: data.invitations[0] });
    });
    await page.route(`**${unknownPath}`, async (route) => {
      data.invitations[1] = {
        ...unknownInvitation,
        version: 8,
        delivery_state: "PENDING",
        delivery_error_code: null,
      };
      await route.fulfill({ json: data.invitations[1] });
    });
    const writes = await openTeam(page, data);
    const resend = invitationRow(page, invitation.email).getByRole("button", {
      name: t("tenant.team.actions.resend"),
      exact: true,
    });
    await resend.click();
    await expect(page.locator('.team-feedback[role="alert"]')).toContainText(
      t("common.errors.unavailable"),
    );
    await expect(notice(page)).toHaveCount(0);
    await resend.click();
    await expect(notice(page)).toContainText(
      t("tenant.team.notice.resent").replace(
        "{email}",
        isolation(invitation.email),
      ),
    );
    expect(writes).toHaveLength(2);
    const key = writes[0].headers()["idempotency-key"];
    expect(key).toBeTruthy();
    expect(writes[1].headers()["idempotency-key"]).toBe(key);
    for (const request of writes) {
      expect(new URL(request.url()).pathname).toBe(resendPath);
      expect(request.method()).toBe("POST");
      expect(request.postDataJSON()).toEqual({
        expiresInDays: 7,
        confirmUnknownDelivery: false,
      });
    }

    await invitationRow(page, unknownInvitation.email)
      .getByRole("button", {
        name: t("tenant.team.actions.reviewResend"),
        exact: true,
      })
      .click();
    const confirmation = page.getByRole("alertdialog", {
      name: t("tenant.team.resendConfirmation.title"),
    });
    await expect(confirmation).toBeVisible();
    const verifiedResend = confirmation.getByRole("button", {
      name: t("tenant.team.actions.verifiedResend"),
    });
    await expect(verifiedResend).toBeDisabled();
    expect(writes).toHaveLength(2);
    await confirmation
      .getByRole("textbox")
      .fill(t("tenant.team.resendConfirmation.token"));
    await verifiedResend.click();
    await expect(notice(page)).toContainText(
      t("tenant.team.notice.resent").replace(
        "{email}",
        isolation(unknownInvitation.email),
      ),
    );
    expect(writes).toHaveLength(3);
    expect(new URL(writes[2].url()).pathname).toBe(unknownPath);
    expect(writes[2].method()).toBe("POST");
    expect(writes[2].postDataJSON()).toEqual({
      expiresInDays: 7,
      confirmUnknownDelivery: true,
    });
  });

  test("Team revokes the current invitation and keeps its revoked history", async ({
    page,
  }) => {
    const data = teamData(true);
    const revokePath = `${invitationsPath}/${invitation.id}/revoke`;
    await page.route(`**${revokePath}`, async (route) => {
      data.invitations[0] = {
        ...invitation,
        state: "REVOKED",
        version: 8,
        delivery_state: "CANCELLED",
      };
      await route.fulfill({ json: data.invitations[0] });
    });
    const writes = await openTeam(page, data);
    const row = invitationRow(page, invitation.email);
    const revoke = row.getByRole("button", {
      name: t("tenant.team.actions.revoke"),
      exact: true,
    });
    await revoke.click();
    await expect(notice(page)).toContainText(
      t("tenant.team.notice.revoked").replace(
        "{email}",
        isolation(invitation.email),
      ),
    );
    await expect(
      row.getByText(t("tenant.status.revoked"), { exact: true }),
    ).toBeVisible();
    await expect(revoke).toHaveCount(0);
    await expect(
      row.getByRole("button", {
        name: t("tenant.team.actions.resend"),
        exact: true,
      }),
    ).toHaveCount(0);
    expect(writes).toHaveLength(1);
    expect(new URL(writes[0].url()).pathname).toBe(revokePath);
    expect(writes[0].method()).toBe("POST");
    expect(writes[0].postDataJSON()).toEqual({
      expectedVersion: invitation.version,
    });
  });

  test("Team updates a role and keeps a conflicted suspend open", async ({
    page,
  }) => {
    const data = teamData(true);
    const owner = {
      ...member,
      id: "32000000-0000-4000-8000-000000000065",
      user_id: "32000000-0000-4000-8000-000000000066",
      email: "team-owner@example.test",
      display_name: "Team owner fixture",
      role: "tenant_owner",
    };
    data.members.push(owner);
    const updated = { ...member, role: "supervisor", version: 13 };
    await page.route(`**${memberPath}`, async (route) => {
      if (data.members[0] === updated) return fulfillError(page, route, 409);
      data.members[0] = updated;
      await route.fulfill({ json: updated });
    });
    const writes = await openTeam(page, data);
    const ownerRow = page.getByRole("row").filter({ hasText: owner.email });
    await expect(
      ownerRow.getByText(t("tenant.team.ownerOnly"), { exact: true }),
    ).toBeVisible();
    await expect(
      ownerRow.getByRole("button", {
        name: t("tenant.team.actions.manage"),
        exact: true,
      }),
    ).toHaveCount(0);
    await page.getByRole("tab", { name: t("tenant.team.tabs.accounts") }).click();
    const onboardingSize = await page
      .getByText(t("tenant.workspaceAccess.onboarding"), { exact: true })
      .evaluate((element) => getComputedStyle(element).fontSize);
    await page.getByRole("tab", { name: t("tenant.team.tabs.members") }).click();
    const dialog = await manageMember(page);
    // The protection note matches its sibling notices: a line icon and the notice text size.
    const note = dialog.locator(".team-access-note");
    await expect(
      note.locator('svg.marketing-icon[aria-hidden="true"]'),
    ).toHaveCount(1);
    const noteSize = await note
      .getByText(t("tenant.team.member.protection"), { exact: true })
      .evaluate((element) => getComputedStyle(element).fontSize);
    expect(noteSize).toBe(onboardingSize);
    const roles = dialog.getByRole("combobox", {
      name: t("tenant.team.invite.role"),
    });
    await expect(roles.locator('option[value="tenant_owner"]')).toHaveCount(0);
    await roles.selectOption({ label: t("tenant.role.supervisor") });
    const save = dialog.getByRole("button", {
      name: t("tenant.team.member.save"),
    });
    await save.click();
    const updatedMessage = t("tenant.team.notice.updated").replace(
      "{name}",
      isolation(member.display_name),
    );
    await expect(notice(page)).toContainText(updatedMessage);
    await expect(dialog).toHaveCount(0);
    await expect(
      memberRow(page).getByText(t("tenant.role.supervisor"), { exact: true }),
    ).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0].postDataJSON()).toEqual({
      role: "supervisor",
      state: "ACTIVE",
      expectedVersion: member.version,
      whatsappNumbers: [],
    });

    // Start a fresh view so any success notice would come from this PATCH.
    await open(page, "team");
    await manageMember(page);
    await dialog
      .getByRole("combobox", { name: t("tenant.team.member.state") })
      .selectOption({ label: t("tenant.team.member.stateSuspended") });
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText(
      t("common.errors.conflict"),
    );
    await expect(dialog).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    expect(writes).toHaveLength(2);
    expect(writes[1].postDataJSON()).toEqual({
      role: "supervisor",
      state: "SUSPENDED",
      expectedVersion: updated.version,
      whatsappNumbers: [],
    });
    for (const request of writes) {
      expect(new URL(request.url()).pathname).toBe(memberPath);
      expect(request.method()).toBe("PATCH");
    }
  });

  test("Team removal keeps the member until confirmed and sends its version", async ({
    page,
  }) => {
    const data = teamData(true);
    await page.route(`**${memberPath}`, async (route) => {
      data.members = [];
      await route.fulfill({ json: { removed: true } });
    });
    const writes = await openTeam(page, data);
    const dialog = await manageMember(page);
    const remove = dialog.getByRole("button", {
      name: t("tenant.team.member.remove"),
      exact: true,
    });
    const confirmation = page.getByRole("alertdialog", {
      name: t("tenant.team.member.removeTitle"),
    });
    await remove.click();
    await expect(confirmation).toBeVisible();
    expect(writes).toHaveLength(0);
    await confirmation
      .getByRole("button", { name: t("tenant.team.member.keep") })
      .click();
    await expect(confirmation).toHaveCount(0);
    await expect(remove).toBeVisible();
    expect(writes).toHaveLength(0);

    await remove.click();
    await confirmation
      .getByRole("button", { name: t("tenant.team.member.removeAccess") })
      .click();
    await expect(notice(page)).toContainText(
      t("tenant.team.notice.removed").replace(
        "{name}",
        isolation(member.display_name),
      ),
    );
    await expect(memberRow(page)).toHaveCount(0);
    expect(writes).toHaveLength(1);
    expect(new URL(writes[0].url()).pathname).toBe(memberPath);
    expect(writes[0].method()).toBe("DELETE");
    expect(writes[0].postDataJSON()).toEqual({
      expectedVersion: member.version,
    });
  });
}
