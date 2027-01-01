import { setTheme } from "./shell";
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
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { scopedRoleMessages } from "../../lib/i18n/messages/scoped-roles.ts";
import { englishMessages } from "../../lib/i18n/messages/en/index.ts";
import { parseTicketEventFlow } from "../../packages/core/src/ticket-event-flow.ts";
import { adminFixture } from "../helpers/admin-bridge-fixture.mjs";
import { adminCaptureTitle, journeyCapturePath } from "./journey-captures.mjs";
import { conversationPage } from "./conversation-page";
import { captureViewport } from "./viewport-capture";
import { captureTableAtTablet } from "./tablet-table-capture";
import { expectArabicMobileFit, expectTouchTarget, keyboardFocus, verifyPortalForcedColors } from "./ui-regression.fixture";
import { expectFieldError as sharedFieldError } from "./field-errors";

const now = "2026-11-28T12:00:00.000Z";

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
const groupInboxPrimaryName = "Riyadh · Field team";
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
  const labels = scopedRoleMessages[locale];
  const messages = locale === "ar" ? arabicMessages : englishMessages;
  const t = (key: keyof typeof englishMessages) => messages[key];
  const isolation = (value: string) => `\u2068${value}\u2069`;
  const memberRow = (page: Page) =>
    page.getByRole("row").filter({ hasText: member.email });
  const invitationRow = (page: Page, email: string) =>
    page.getByRole("row").filter({ hasText: email });
  // An invitation opens from its row in the People list; its actions are in the panel.
  const openInvitation = async (page: Page, email: string) => {
    await invitationRow(page, email)
      .getByRole("button", { name: t("tenant.team.actions.manage"), exact: true })
      .click();
    const panel = page.getByRole("dialog", { name: t("people.invitation.title"), exact: true });
    await expect(panel.getByText(email, { exact: true })).toBeVisible();
    return panel;
  };
  const inviteButton = (page: Page) =>
    page.getByRole("button", { name: t("tenant.team.actions.invite"), exact: true });
  const toolbarButton = (page: Page, key: "people.accounts") =>
    page.getByRole("navigation", { name: t("people.more"), exact: true }).getByRole("button", { name: t(key) });
  const backToPeople = (page: Page) =>
    page.locator("#main-content").getByRole("button", { name: t("people.back"), exact: true });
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
      name: member.display_name,
      exact: true,
    });
  }

  if (role === "supervisor" || role === "auditor") {
    test("Scoped role management stays private for read-only accounts", async ({ page }) => {
      const requests: string[] = [];
      page.on("request", request => {
        if (request.url().includes("/api/team/roles")) requests.push(request.url());
      });
      await page.goto("/app?view=team&tab=roles");
      await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
      await expect(page.getByText(labels.scopedRoles, { exact: true })).toHaveCount(0);
      expect(requests).toEqual([]);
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
        page.locator(".team-layout").getByText(t("tenant.team.readOnly"), { exact: true }),
      ).toBeVisible();
      const team = page.locator(".team-layout");
      await expect(memberRow(page)).toBeVisible();
      // Rows a read-only role sees carry no control, and an invitation it may not see is not listed.
      await expect(team.getByRole("table").getByRole("button")).toHaveCount(0);
      await expect(invitationRow(page, invitation.email)).toHaveCount(0);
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
          page.getByRole("button", {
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

  test("Team toolbar with the case-account attention count does not overflow the viewport horizontally", async ({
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
    const accountsButton = toolbarButton(page, "people.accounts");
    await expect(accountsButton.locator(".team-account-attention .sr-only")).toContainText(
      t("people.accountsAttention"),
    );
    await expect(accountsButton).toContainText(formatNumber(1, locale));
    const geometry = await page.evaluate(async () => {
      await document.fonts.ready;
      const root = document.documentElement;
      return {
        innerWidth: window.innerWidth,
        clientWidth: root.clientWidth,
        scrollWidth: root.scrollWidth,
      };
    });
    if (testInfo.project.name === "mobile-390") {
      expect(geometry.scrollWidth).toBeLessThanOrEqual(390);
      expect(geometry.innerWidth).toBeLessThanOrEqual(390);
    }
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.innerWidth);
    const box = await readyBoundingBox(toolbarButton(page, "people.accounts"));
    expect(box !== null && box.x >= 0 && box.x + box.width <= geometry.clientWidth).toBe(true);
  });

  test("People shows each person's teams and access, matched by account and never in part", async ({ page }) => {
    const namesake = { ...member, id: "32000000-0000-4000-8000-000000000065", user_id: "32000000-0000-4000-8000-000000000066", email: "namesake@example.test" };
    const data = teamData(true);
    data.members.push(namesake);
    const names = ["Support fixture", "Billing fixture", "Escalations fixture"];
    // The namesake is only in the first team; the help desk's own name and address for a person are not used.
    const access: Record<string, string[][]> = {
      [member.user_id]: [["read", "create", "change", "overview"], ["read", "overview"], []],
      [namesake.user_id]: [["read"], [], []],
    };
    let cutOff = false;
    const reads: string[] = [];
    await page.route("**/api/inbox", (route) => {
      const { operation, input } = route.request().postDataJSON() ?? {};
      const team = (index: number) => ({ id: String(index + 1), name: names[index]!, note: "", active: true, version: "1" });
      if (operation === "TEAM_LIST") {
        reads.push(operation);
        return route.fulfill({ json: { items: names.map((_, index) => team(index)), next_cursor: cutOff ? "3" : null } });
      }
      if (operation !== "TEAM_SHOW") return route.fallback();
      reads.push(operation);
      const index = Number(input.team_id) - 1;
      return route.fulfill({
        json: {
          ...team(index), can_manage: true, can_grant: true, members_next_cursor: null,
          members: Object.entries(access).map(([id, rows]) => ({ id, name: "Another name", email: "another@example.test", version: "1", direct_access: [], effective_access: rows[index], editable: true })),
        },
      });
    });
    await openTeam(page, data);
    const two = (messages as Readonly<Record<string, string>>)[`workspaceSetup.targets.teams.${locale === "ar" ? "two" : "other"}`]!
      .replace("{count}", formatNumber(2, locale));
    await expect(memberRow(page).getByRole("cell", { name: two, exact: true })).toBeVisible();
    await expect(page.getByRole("row").filter({ hasText: namesake.email }).getByRole("cell", { name: names[0]!, exact: true })).toBeVisible();
    expect(reads.filter((operation) => operation === "TEAM_SHOW").length % names.length, "one read per team, none per person").toBe(0);

    const panel = await manageMember(page);
    const row = (name: string) => panel.locator("dl > div").filter({ hasText: name });
    await expect(row(names[0]!)).toContainText(t("people.access.readAndReply"));
    await expect(row(names[1]!).locator("dd")).toHaveText(t("teams.readShort"));
    await expect(row(names[2]!)).toHaveCount(0);
    await panel.getByRole("button", { name: t("people.back"), exact: true }).click();

    cutOff = true;
    reads.length = 0;
    await page.reload();
    await expect(memberRow(page)).toBeVisible();
    await expect.poll(() => reads).toContain("TEAM_LIST");
    await expect(page.getByRole("columnheader", { name: t("teamsAdmin.title"), exact: true })).toHaveCount(0);
    await expect(memberRow(page)).not.toContainText(two);
    expect(reads).not.toContain("TEAM_SHOW");
  });

  const REPLY = ["read", "create", "change", "overview"];
  const teamNames = ["Support fixture", "Billing fixture"];
  // Two teams; the member is in the first one until a change adds the second.
  async function helpDeskTeams(page: Page, options: { invitedTeams: boolean }) {
    const access: string[][] = [REPLY, []];
    const calls: { operation: string; input: Record<string, unknown> }[] = [];
    let answer: (route: Route, input: Record<string, unknown>) => Promise<void> | void = (route) =>
      route.fulfill({ json: { state: "APPLIED" } });
    await page.route("**/api/inbox", (route) => {
      const { operation, input } = route.request().postDataJSON() ?? {};
      const team = (index: number) => ({ id: String(index + 1), name: teamNames[index]!, note: "", active: true, version: "1" });
      if (operation === "TEAM_LIST") {
        return route.fulfill({
          json: { items: teamNames.map((_, index) => team(index)), next_cursor: null, ...(options.invitedTeams ? { invited_teams: true } : {}) },
        });
      }
      if (operation === "TEAM_SHOW") {
        const index = Number(input.team_id) - 1;
        const row = { id: member.user_id, name: member.display_name, email: member.email, version: "31", direct_access: access[index], effective_access: access[index], editable: true };
        return route.fulfill({ json: { ...team(index), can_manage: true, can_grant: true, members_next_cursor: null, members: [row] } });
      }
      if (operation === "TEAM_GRANT_SAVE") {
        calls.push({ operation, input });
        return answer(route, input);
      }
      if (operation === "TEAM_RECEIPT") {
        calls.push({ operation, input });
        return route.fulfill({ json: { state: "APPLIED" } });
      }
      return route.fallback();
    });
    return {
      access,
      calls,
      answerWith: (next: typeof answer) => { answer = next; },
    };
  }

  test("An invitation carries its teams, and the People list shows them", async ({ page }) => {
    await helpDeskTeams(page, { invitedTeams: true });
    const data = teamData(true);
    data.capabilities.can_invite_to_teams = true;
    data.invitations = [];
    const writes = await openTeam(page, data);
    await page.route(`**${invitationsPath}`, async (route) => {
      const { teams } = route.request().postDataJSON();
      data.invitations = [{ ...invitation, teams }];
      await route.fulfill({ status: 201, json: data.invitations[0] });
    });
    await inviteButton(page).click();
    const dialog = page.getByRole("dialog", { name: t("tenant.team.invite.title") });
    await dialog.getByRole("textbox", { name: t("tenant.team.invite.email") }).fill(invitation.email);
    const field = dialog.getByRole("group", { name: t("teamsAdmin.title") });
    const teams = field.getByRole("combobox", { name: t("teams.team"), exact: true });
    const access = (index: number) =>
      field.getByRole("combobox", { name: t("people.invite.accessIn").replace("{team}", teamNames[index]!), exact: true });
    await teams.first().selectOption("1");
    await expect(access(0)).toHaveValue("reply");
    await field.getByRole("button", { name: t("people.invite.anotherTeam"), exact: true }).click();
    await expect(teams.nth(1)).toBeFocused();
    // A team is chosen once.
    await expect(teams.nth(1).locator('option[value="1"]')).toHaveCount(0);
    await teams.nth(1).selectOption("2");
    await access(1).selectOption("read");

    // Administrators manage every team and an auditor has no help desk account.
    const inviteRole = dialog.getByRole("combobox", { name: t("tenant.team.invite.role") });
    for (const value of ["auditor", "tenant_admin"]) {
      await inviteRole.selectOption(value);
      await expect(field).toHaveCount(0);
    }
    await inviteRole.selectOption("agent");
    await expect(access(1)).toHaveValue("read");
    await dialog.getByRole("button", { name: t("tenant.team.invite.send") }).click();
    await expect(dialog).toHaveCount(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.postDataJSON().teams).toEqual([
      { team_id: "1", access: REPLY },
      { team_id: "2", access: ["read", "overview"] },
    ]);

    await expect(invitationRow(page, invitation.email)).toContainText(t("reports.allTeams"));
    const panel = await openInvitation(page, invitation.email);
    for (const name of teamNames) await expect(panel.getByText(name, { exact: true })).toBeVisible();
    await expect(panel).toContainText(t("people.access.readAndReply"));
  });

  for (const older of ["server", "help desk"] as const) {
    test(`An older ${older} gets an invitation without the teams field`, async ({ page }) => {
      await helpDeskTeams(page, { invitedTeams: older === "server" });
      const data = teamData(true);
      if (older === "help desk") data.capabilities.can_invite_to_teams = true;
      const writes = await openTeam(page, data);
      await page.route(`**${invitationsPath}`, (route) => route.fulfill({ status: 201, json: invitation }));
      await inviteButton(page).click();
      const dialog = page.getByRole("dialog", { name: t("tenant.team.invite.title") });
      await dialog.getByRole("textbox", { name: t("tenant.team.invite.email") }).fill("older@example.test");
      await expect(dialog.getByRole("group", { name: t("teamsAdmin.title") })).toHaveCount(0);
      await dialog.getByRole("button", { name: t("tenant.team.invite.send") }).click();
      await expect(dialog).toHaveCount(0);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.postDataJSON()).not.toHaveProperty("teams");
    });
  }

  test("A team is added from the person's panel, and an unknown result is checked before anything else", async ({ page }) => {
    const helpDesk = await helpDeskTeams(page, { invitedTeams: true });
    await openTeam(page, teamData(true));
    const panel = await manageMember(page);
    const add = panel.getByRole("button", { name: t("people.member.addTeam"), exact: true });
    const dialog = page.getByRole("dialog", {
      name: t("people.member.addTeamTo").replace("{name}", isolation(member.display_name)),
      exact: true,
    });
    const team = dialog.getByRole("combobox", { name: t("teams.team"), exact: true });
    const save = dialog.getByRole("button", { name: t("teams.add"), exact: true });
    const records = () => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("wasalx:team-operation:")).length);
    await add.click();
    await expect(team.locator('option[value="2"]')).toHaveCount(1);
    await expect(team.locator('option[value="1"]')).toHaveCount(0);

    // Someone changed the person first: nothing was saved and nothing waits.
    helpDesk.answerWith((route) => fulfillError(page, route, 409, { code: "CONFLICT" }));
    await team.selectOption("2");
    await save.click();
    await expect(dialog.getByRole("alert")).toContainText(t("teamsAdmin.failed"));
    expect(await records()).toBe(0);

    helpDesk.answerWith((route) => fulfillError(page, route, 503, { code: "WORKSPACE_OUTCOME_UNKNOWN" }));
    await save.click();
    await expect(dialog.getByText(t("teamsAdmin.unknown"), { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    expect(await records()).toBe(1);
    const sent = helpDesk.calls.at(-1)!;
    expect(sent.input).toEqual({
      operation_id: expect.any(String), team_id: "2", member_id: member.user_id, expected_version: "31", access: REPLY,
    });

    helpDesk.access[1] = REPLY;
    await dialog.getByRole("button", { name: t("teamsAdmin.check"), exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(helpDesk.calls.at(-1)).toEqual({
      operation: "TEAM_RECEIPT",
      input: { operation_id: sent.input.operation_id, kind: "TEAM_GRANT_SAVE", team_id: "2", member_id: member.user_id, cancel_if_missing: false },
    });
    expect(helpDesk.calls.filter(({ operation }) => operation === "TEAM_GRANT_SAVE"), "never sent twice by itself").toHaveLength(2);
    expect(await records()).toBe(0);
    await expect(panel.locator("dl > div").filter({ hasText: teamNames[1]! })).toContainText(t("people.access.readAndReply"));
  });

  test("Scoped role creation and assignment use authorized choices", async ({ page }) => {
    await helpDeskTeams(page, { invitedTeams: true });
    await page.route("**/api/team", route => route.fulfill({ json: teamData(true) }));
    const writes: unknown[] = [];
    const id = "32000000-0000-4000-8000-000000000088";
    const name = locale === "ar" ? "مشرف الدعم" : "Support lead";
    await page.route("**/api/team/roles", async route => {
      const request = route.request();
      if (request.method() === "GET") {
        await route.fulfill({ json: { items: [], next_cursor: null } });
        return;
      }
      const body = request.postDataJSON();
      writes.push(body);
      if (writes.length === 1) return fulfillError(page, route, 409, { error: "PRIVATE_DETAIL" });
      await route.fulfill({ json: { ...body, id } });
    });
    await page.goto("/app?view=team&tab=roles");
    await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
    await page.getByText(labels.scopedRoles, { exact: true }).click();
    const panel = page.getByRole("region", { name: labels.scopedRoles });
    await expect(panel).toHaveCSS("direction", locale === "ar" ? "rtl" : "ltr");
    await expect(panel.getByRole("checkbox", { name: t("people.roles.may.settings:write") })).toHaveCount(0);
    const input = panel.getByRole("textbox", { name: labels.roleName });
    await input.fill(name);
    const create = panel.getByRole("button", { name: labels.createRole });
    await expect(create).toBeDisabled();
    await panel.getByRole("checkbox", { name: t("people.roles.may.team:invite") }).check();
    await create.click();
    await expect(panel.getByRole("alert")).toHaveText(labels.roleSaveFailed);
    await expect(input).toHaveValue(name);
    await create.click();
    await expect(panel.getByRole("status")).toHaveText(labels.roleCreated);
    expect(writes[1]).toEqual({ action: "create", name, permissions: ["team:invite"] });
    await panel.getByRole("combobox", { name: t("teams.person"), exact: true }).selectOption(member.user_id);
    const scope = panel.getByRole("combobox", { name: labels.scope, exact: true });
    await expect(scope.locator('option[value="MAILBOX"]')).toHaveCount(0);
    const assign = panel.getByRole("button", { name: labels.assignRole });
    await expect(assign).toBeDisabled();
    await panel.getByRole("combobox", { name: t("teams.team"), exact: true }).selectOption("2");
    await assign.click();
    await expect(panel.getByRole("status")).toHaveText(labels.roleAssigned);
    expect(writes[2]).toEqual({ action: "assign", role_id: id, user_id: member.user_id, scope: "TEAM", scope_id: "2" });
    await scope.selectOption("TENANT");
    await panel.getByRole("combobox", { name: t("teams.person"), exact: true }).selectOption(member.user_id);
    await assign.click();
    await expect(panel.getByRole("status")).toHaveText(labels.roleAssigned);
    expect(writes[3]).toEqual({ action: "assign", role_id: id, user_id: member.user_id, scope: "TENANT", scope_id: null });
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  });

  test("a link to the roles opens them as their own section, with a way to People", async ({ page }) => {
    await page.goto("/app?view=team&tab=roles");
    const main = page.locator("#main-content");
    await expect(main.getByRole("heading", { level: 1, name: t("shell.settings.roles"), exact: true })).toBeVisible();
    await expect(page).toHaveURL(/[?&]tab=roles(?:&|$)/u);
    await expect(toolbarButton(page, "people.accounts")).toHaveCount(0);
    await main.getByRole("button", { name: t("people.roles.change"), exact: true }).click();
    await expect(toolbarButton(page, "people.accounts")).toBeVisible();
    await expect(page).toHaveURL(/\?view=team$/u);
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
          if (operation === "TARGET_LIST") {
            return route.fulfill({ json: { items: [], next_cursor: null, can_manage: true } });
          }
          if (operation === "TEAM_SHOW") {
            return route.fulfill({ json: teams.execute(operation, input) });
          }
          if (operation !== "TEAM_LIST") return route.fallback();
          await supportRead.promise;
          await route.fulfill({ json: teams.execute(operation, input) });
        });

        const team = page.locator(".team-layout");
        const skeleton = team.locator('.team-skeleton[aria-busy="true"]');
        const people = team.locator(".team-panel");
        const support = team.getByRole("region", { name: t("teamsAdmin.title"), exact: true });
        const accounts = team.getByRole("region", { name: t("tenant.workspaceAccess.title"), exact: true });
        const top = (target: Locator) => target.evaluate((element) =>
          element.getBoundingClientRect().top + window.scrollY,
        );
        try {
          await open(page, "team");
          await expect(skeleton).toHaveCSS("min-block-size", "480px");
          await page.evaluate(() => document.fonts.ready);
          const skeletonTop = await top(skeleton);
          teamRead.resolve();
          await expect(skeleton).toHaveCount(0);
          await expect(memberRow(page)).toBeVisible();
          await expect(invitationRow(page, invitation.email)).toBeVisible();
          await expect(people).toBeVisible();
          // The first thing in the layout takes the skeleton's place.
          expect(
            Math.abs(await top(team.locator(":scope > *").first()) - skeletonTop),
          ).toBeLessThanOrEqual(1);

          const panel = await manageMember(page);
          await panel.getByRole("button", { name: t("people.member.teams"), exact: true }).click();
          await expect(panel).toHaveCount(0);
          await expect(people).toHaveCount(0);
          const supportLoading = support.getByRole("status").filter({ hasText: t("teamsAdmin.loading") });
          await expect(supportLoading).toBeVisible();
          const supportTop = await top(support);
          supportRead.resolve();
          await expect(support.getByRole("button", {
            name: "Synthetic customer support",
            exact: true,
          })).toBeVisible();
          await expect(supportLoading).toHaveCount(0);
          expect(Math.abs(await top(support) - supportTop)).toBeLessThanOrEqual(1);

          await page.goBack();
          await expect(people).toBeVisible();
          await toolbarButton(page, "people.accounts").click();
          const accessLoading = accounts.getByRole("status").filter({ hasText: t("tenant.team.loading") });
          await expect(accessLoading).toHaveCSS("min-block-size", width === 390 ? "120px" : "88px");
          const accountsTop = await top(accounts);
          accessRead.resolve();
          await expect(accounts.getByText(t("tenant.workspaceAccess.disabled"), { exact: true })).toBeVisible();
          await expect(accessLoading).toHaveCount(0);
          expect(Math.abs(await top(accounts) - accountsTop)).toBeLessThanOrEqual(1);

          await backToPeople(page).click();
          await expect(people).toBeVisible();
        } finally {
          teamRead.resolve();
          supportRead.resolve();
          accessRead.resolve();
        }

        if (width === 390) {
          await expectArabicMobileFit(team);
          // The section's back button leads to the Settings list, which carries the shell's own controls.
          const back = page.getByRole("button", { name: t("shell.back"), exact: true });
          await expectTouchTarget(back);
          await keyboardFocus(back);
          await page.keyboard.press("Enter");
          const people = page
            .getByRole("navigation", { name: t("shell.place.settings"), exact: true })
            .getByRole("link", { name: t("shell.settings.people"), exact: true });
          await expectTouchTarget(people);
          const control = page.locator('button[aria-controls="notifications"]');
          await expectTouchTarget(control);
          await keyboardFocus(control);
          await page.keyboard.press("Enter");
          await expect(control).toHaveAttribute("aria-expanded", "true");
          await page.keyboard.press("Escape");
          await expect(control).toHaveAttribute("aria-expanded", "false");
          await expect(control).toBeFocused();
          await people.click();

          await inviteButton(page).click();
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
          json: [...rows, { ...rows[0], id: "51000000-0000-4000-8000-0000000000ff", state: "DENIED", access_expires_at: null }].map((row) => {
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
        if (operation === "TARGET_LIST") {
          return route.fulfill({ json: { items: [], next_cursor: null, can_manage: true } });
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
        await setTheme(page, "light");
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
            await expect(invitationRow(page, invitation.email).locator("small").last()).toHaveText(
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

      const requests = page.locator(".support-layout").getByRole("article");
      const pending = requests.filter({ hasText: t("people.support.requestExpires") });
      const approved = requests.filter({ hasNotText: t("people.support.requestExpires") });
      await expect(pending).toHaveCount(1);
      await expect(approved).toHaveCount(1);
      const pendingLabel = pending.getByRole("heading", { level: 2 });
      const approvedLabel = approved.getByRole("heading", { level: 2 });
      await expect(pendingLabel).toContainText("Nora · WasalX Support");
      await expect(pending.locator(`time[datetime="${new Date(captureTime + 23 * 3_600_000).toISOString()}"]`)).toBeVisible();
      await expect(approved.locator(`time[datetime="${activeUntil}"]`)).toHaveText(
        formatRelativeTime(activeUntil, locale, captureTime),
      );
      // Avatar initials skip the "·" separator in operator names (#920).
      const earlier = page.getByRole("region", { name: t("people.support.earlier"), exact: true });
      const supportAvatar = earlier.getByRole("listitem").locator('[aria-hidden="true"]').first();
      await expect(supportAvatar).toHaveText("NW");
      await expect(supportAvatar).not.toContainText("·");
      // At 390 px who, why and the time left need no sideways scroll (#934).
      if (testInfo.project.name === "mobile-390") {
        const viewport = page.viewportSize()?.width ?? 0;
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport);
        for (const target of [pendingLabel, pending.locator("time"), pending.locator("dl")]) {
          const box = await readyBoundingBox(target);
          expect(box !== null && box.x >= 0 && box.x + box.width <= viewport).toBe(true);
        }
      }
      await pendingLabel.scrollIntoViewIfNeeded();
      await capture("support-access", "support", pendingLabel);
      // Only an owner decides: an administrator reads both requests and gets no decision button.
      for (const request of [pending, approved]) {
        await expect(request.getByText(t("people.support.ownerOnly"), { exact: true })).toBeVisible();
        await expect(request.getByRole("button")).toHaveCount(0);
        // The privacy boundary is stated on every request.
        await expect(request.getByText(t("people.support.neverSeesList"), { exact: true })).toBeVisible();
        await expect(request.getByText(t("people.support.scope.operational_metadata"), { exact: true })).toBeVisible();
      }
      // Every fact row is full width, and the head, facts and note share one inline start (#920, #1040).
      const card = await approved.evaluate((article) => {
        const list = article.querySelector("dl")!;
        const box = list.getBoundingClientRect();
        const start = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return Math.round(getComputedStyle(article).direction === "rtl" ? rect.right : rect.left);
        };
        return {
          full: Array.from(list.children, (row) => Math.abs(row.getBoundingClientRect().width - box.width) < 1),
          starts: Array.from(article.children, start),
        };
      });
      expect(card.full).toEqual([true, true, true]);
      expect(new Set(card.starts).size).toBe(1);
      await capture("support-access-review", "support", approvedLabel, approved.locator("dl"));

      await open(page, "team");
      expect(await page.evaluate(() => Date.now())).toBe(captureTime);
      await toolbarButton(page, "people.accounts").click();
      await expect(accountsReady).toBeVisible();
      await backToPeople(page).click();
      const memberPanel = await manageMember(page);
      await expect(memberPanel.locator(`time[datetime="${member.updated_at}"]`)).toHaveText(
        formatPastRelativeTime(member.updated_at, locale, captureTime),
      );
      await memberPanel.getByRole("button", { name: t("people.member.teams"), exact: true }).click();
      const supportTeams = page.getByRole("region", {
        name: t("teamsAdmin.title"),
        exact: true,
      });
      const line = supportTeams.getByRole("listitem").filter({ hasText: "Synthetic customer support" });
      await expect(line.getByText(t("teamsAdmin.active"), { exact: true })).toBeVisible();
      await line.getByRole("button", { name: "Synthetic customer support", exact: true }).click();
      // The open team takes the place of the list and focus moves to its name.
      const openTeam = page.locator("#main-content").getByRole("heading", { name: "Synthetic customer support", exact: true });
      await expect(openTeam).toBeFocused();
      await expect(line).toHaveCount(0);
      const teamName = supportTeams.getByRole("textbox", {
        name: t("teamsAdmin.name"),
        exact: true,
      });
      await expect(teamName).toHaveValue("Synthetic customer support");
      await openTeam.scrollIntoViewIfNeeded();
      await expect(teamName).toBeInViewport();
      // Issue 1037: single-line fields keep one height in both scripts: 44 px in the team form, the control height (44 px on coarse pointers) elsewhere.
      const controlHeight = await page.evaluate(() => (matchMedia("(any-pointer: coarse)").matches ? 44 : 36));
      const expectControlHeights = async (scope: Locator, height = controlHeight) => {
        const heights = await scope
          .locator('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select')
          .evaluateAll((fields) => fields.map((field) => Math.round(field.getBoundingClientRect().height)));
        expect(heights.length).toBeGreaterThan(0);
        expect(heights).toEqual(heights.map(() => height));
      };
      await expectControlHeights(supportTeams.locator("form#team-form"), 44);
      // People is a section heading, and no fieldset draws the browser border.
      const accessHeading = supportTeams.getByRole("heading", { name: t("teamsAdmin.access"), exact: true });
      await expect(accessHeading).toBeVisible();
      await expect(supportTeams.getByRole("switch", {
        name: t("teams.accessFor").replace("{name}", "Synthetic agent").replace("{access}", t("teams.replyShort")),
        exact: true,
      })).toBeVisible();
      await supportTeams.getByRole("button", { name: t("teams.exact").replace("{name}", "Synthetic agent"), exact: true }).click();
      const fieldsetBorders = await supportTeams
        .locator("fieldset")
        .evaluateAll((sets) => sets.map((set) => getComputedStyle(set).borderTopWidth));
      expect(fieldsetBorders.length).toBeGreaterThan(1);
      expect(fieldsetBorders).toEqual(fieldsetBorders.map(() => "0px"));
      await capture(
        "support-teams",
        "team",
        openTeam,
      );
      await page.goBack();
      // Back leaves Teams entirely: the title names the list below it.
      await expect(page.getByRole("heading", { level: 1, name: t("shell.settings.people"), exact: true })).toBeVisible();
      // People and waiting invitations share one list.
      const membersTable = page.getByRole("table").filter({ has: memberRow(page) });
      await expect(membersTable).toHaveCount(1);
      await expect(membersTable.getByRole("row").filter({ hasText: invitation.email })).toHaveCount(1);
      await memberRow(page).evaluate((row) =>
        row.scrollIntoView({ block: "center", behavior: "instant" }),
      );
      const memberName = memberRow(page).getByText(member.display_name, {
        exact: true,
      });
      await expect(memberName).toBeInViewport();
      await expect(
        invitationRow(page, invitation.email).getByText(t("tenant.role.agent"), { exact: true }),
      ).toHaveCount(1);
      if (testInfo.project.name === "mobile-390") {
        const viewport = page.viewportSize()?.width ?? 0;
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
        probe.style.color = "var(--wx-hue-amber-text)";
        cell.appendChild(probe);
        const warning = getComputedStyle(probe).color;
        probe.remove();
        const badge = cell.querySelector(".status");
        const note = cell.querySelector("[data-native-observation] small");
        return {
          warning,
          state: cell.querySelector("[data-native-observation]")?.getAttribute("data-native-observation"),
          badge: badge ? getComputedStyle(badge).color : null,
          note: note ? getComputedStyle(note).color : null,
        };
      });
      expect(tones.state).toBe("UNVERIFIED");
      expect([tones.badge, tones.note]).toEqual([tones.warning, tones.warning]);
      // Revoke is a danger button as tall as Resend, with a 24 px target (44 px on coarse pointers).
      const invitationActions = await openInvitation(page, invitation.email);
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
      await invitationActions.getByRole("button", { name: t("people.back"), exact: true }).click();
      await expect(invitationActions).toHaveCount(0);
      // The mark that opens a row mirrors in right-to-left.
      expect(
        await invitationRow(page, invitation.email)
          .getByRole("button", { name: t("tenant.team.actions.manage"), exact: true })
          .locator("svg")
          .evaluate((mark) => getComputedStyle(mark).transform),
      ).toBe(locale === "ar" ? "matrix(-1, 0, 0, 1, 0, 0)" : "none");
      await capture(
        "team-access-members",
        "team",
        memberName,
      );
      await captureTableAtTablet(page, testInfo, {
        name: "team-access-members",
        theme,
        locale,
        region: membersTable,
      });
      await inviteButton(page).click();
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
        rulesLayout.getByText("Ten-digit reference", { exact: true }),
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
        rulesLayout.getByText("Ten-digit reference", { exact: true }),
      );

      if (testInfo.project.name === "desktop") {
        const quickJumpTrigger = page.getByRole("button", {
          name: t("shell.search"),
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
      const rule = ticketWorkflows
        .getByRole("listitem")
        .filter({ hasText: ticketEventFlow.name });
      await expect(
        rule.getByText(t("eventRules.on"), { exact: true }),
      ).toBeVisible();
      await rule
        .getByRole("button", { name: ticketEventFlow.name, exact: true })
        .click();
      await expect(
        ticketWorkflows.getByRole("heading", {
          name: ticketEventFlow.name,
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        ticketWorkflows.getByRole("region", {
          name: t("eventRules.test"),
          exact: true,
        }),
      ).toBeVisible();
      const ticketBindings = ticketWorkflows.getByRole("region", {
        name: t("eventRules.groups"),
        exact: true,
      });
      await expect(
        ticketBindings.getByText(t("eventRules.groups.all"), { exact: true }),
      ).toBeVisible();
      await ticketBindings
        .getByRole("button", { name: t("eventRules.groups.change") })
        .click();
      await expect(
        ticketBindings.getByRole("combobox", {
          name: t("eventRules.groups.mode"),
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
        ticketWorkflows.getByRole("heading", {
          name: ticketEventFlow.name,
          exact: true,
        }),
      );
    });
  }

  test("Team shows an empty people list and no invitation history", async ({
    page,
  }) => {
    const data = teamData(true);
    data.members = [];
    data.invitations = [];
    await openTeam(page, data);

    const people = page.getByRole("region", { name: t("people.list"), exact: true });
    await expect(people.getByText(t("people.empty"), { exact: true })).toBeVisible();
    await expect(people.getByRole("row")).toHaveCount(0);
    await expect(page.getByRole("button", { name: t("tenant.team.search.clear"), exact: true })).toHaveCount(0);
    await expect(page.getByText(t("people.invited"), { exact: true })).toHaveCount(0);
    await expect(page.locator(".team-layout details")).toHaveCount(0);
    await expect(inviteButton(page)).toBeEnabled();
  });

  test("Team invitation blocks invalid email in the named field", async ({
    page,
  }) => {
    const writes = await openTeam(page, teamData(true));
    await inviteButton(page).click();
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
    const expectFieldError = (field: Locator, id: string, text: string) =>
      sharedFieldError(locale, dialog, field, id, text);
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
    await expectFieldError(email, "invite-email-error", t("tenant.team.invite.fieldErrors.emailRequired"));
    await expect(email).toBeFocused();

    await email.fill("not-an-email");
    expect(
      await email.evaluate((input) => (input as HTMLInputElement).validity.typeMismatch),
    ).toBe(true);
    await expectFieldError(email, "invite-email-error", t("tenant.team.invite.fieldErrors.emailFormat"));
    await expiry.fill("31");
    await expectFieldError(
      expiry,
      "invite-expiry-error",
      t("tenant.team.invite.fieldErrors.expiryRange")
        .replace("{min}", formatNumber(1, locale))
        .replace("{max}", formatNumber(30, locale)),
    );
    // #1510 review: the form rejects what the server rejects, before any request.
    await email.fill("name@support_team.example");
    await expectFieldError(email, "invite-email-error", t("tenant.team.invite.fieldErrors.emailFormat"));
    await email.fill(rejectedEmail);
    await expectFieldError(email, "invite-email-error", t("tenant.team.invite.fieldErrors.emailFormat"));
    await expiry.fill("1.5");
    await expectFieldError(
      expiry,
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
      await expectFieldError(displayName, "invite-name-error", t("tenant.team.invite.fieldErrors.nameControl"));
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
      await inviteButton(page).click();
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

      const expectInstant = async (scope: Locator, instant: string) => {
        const timestamp = scope.locator("time");
        await expect(timestamp).toBeVisible();
        await expect(timestamp).toHaveAttribute("datetime", instant);
        await expect(timestamp).toHaveAttribute(
          "title",
          format.format(new Date(instant)),
        );
      };
      await expectInstant(invitationRow(page, invitation.email), expiresAt);
      await expectInstant(await manageMember(page), updatedAt);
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
    const panel = await openInvitation(page, invitation.email);
    const resend = panel.getByRole("button", {
      name: t("tenant.team.actions.resend"),
      exact: true,
    });
    await resend.click();
    await expect(panel.getByRole("alert")).toContainText(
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

    await expect(panel).toHaveCount(0);
    await (await openInvitation(page, unknownInvitation.email))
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
    const revoke = (await openInvitation(page, invitation.email)).getByRole("button", {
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
    // It leaves the people list and stays in the history, with nothing left to do on it.
    await expect(row).toHaveCount(0);
    await page.locator(".team-layout details summary").click();
    await expect(
      row.getByText(t("tenant.status.revoked"), { exact: true }),
    ).toBeVisible();
    await expect(revoke).toHaveCount(0);
    await expect(row.getByRole("button")).toHaveCount(0);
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
    const self = {
      ...member,
      id: "32000000-0000-4000-8000-000000000067",
      user_id: "32000000-0000-4000-8000-000000000068",
      email: "team-self@example.test",
      display_name: "Team self fixture",
      role: "tenant_admin",
      is_current_user: true,
    };
    data.members.push(owner, self);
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
    // No one can demote, suspend or remove their own access; the panel says why.
    await page.getByRole("row").filter({ hasText: self.email })
      .getByRole("button", { name: t("tenant.team.actions.manage"), exact: true })
      .click();
    const own = page.getByRole("dialog", { name: self.display_name, exact: true });
    await expect(own.getByText(t("people.member.self"), { exact: true })).toBeVisible();
    await expect(own.locator("#member-role")).toBeDisabled();
    await expect(own.locator("#member-state")).toBeDisabled();
    await expect(own.getByRole("button", { name: t("tenant.team.member.remove"), exact: true })).toBeDisabled();
    await own.getByRole("button", { name: t("people.back"), exact: true }).click();
    await expect(own).toHaveCount(0);
    const dialog = await manageMember(page);
    await expect(dialog.getByText(t("people.member.self"), { exact: true })).toHaveCount(0);
    const roles = dialog.getByRole("combobox", {
      name: t("tenant.team.invite.role"),
    });
    await expect(roles.locator('option[value="tenant_owner"]')).toHaveCount(0);
    await roles.selectOption({ label: t("tenant.role.supervisor") });
    const save = dialog.getByRole("button", {
      name: t("tenant.team.member.save"),
      exact: true,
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
    await dialog.getByRole("button", { name: t("people.member.suspend"), exact: true }).click();
    const suspension = page.getByRole("alertdialog", { name: t("people.member.suspendTitle") });
    await expect(suspension).toBeVisible();
    expect(writes).toHaveLength(1);
    await suspension
      .getByRole("button", { name: t("people.member.suspendConfirm"), exact: true })
      .click();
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
