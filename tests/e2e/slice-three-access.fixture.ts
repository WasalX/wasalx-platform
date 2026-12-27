import { expect, test, type Page } from "@playwright/test";
import type { TeamAccessData } from "../../lib/control-plane-data";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { ownerAccessCaptureTitle } from "./journey-captures.mjs";
import { captureOwnerPrivacyDialogs } from "./privacy-settings.fixture";
import { expectTouchTarget } from "./ui-regression.fixture";
import { workspaceAccessJourney } from "./workspace-access.fixture";

const returnsConnection =
  "/api/connections/12000000-0000-4000-8000-000000000002";
const supportRequests = "/api/support-access";
const pendingRequest = "51000000-0000-4000-8000-000000000001";

const teamPath = "/api/team";
const invitationsPath = teamPath + "/invitations";
const inviteEmail = "tablet-invitation@example.test";
const memberEmail = "amal@northstar.example";
const tablet = { tag: ["@tablet", "@tablet-only"] };

async function readTeam(page: Page): Promise<TeamAccessData> {
  const response = await page.request.get(teamPath);
  expect(response.ok(), "read saved workspace team").toBe(true);
  return response.json();
}

export function registerSliceThreeTabletJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  const t = createTranslator(getMessages(locale));
  if (role === "tenant_owner" || role === "tenant_admin") {
    const owner = role === "tenant_owner";
    const title = owner
      ? ownerAccessCaptureTitle
      : "Workspace Access is read-only for administrators";
    test(title, tablet, async ({ page, browser }, testInfo) => {
      await workspaceAccessJourney(page, testInfo, locale, owner);
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
      if (owner) {
        await test.step("Capture the owner-only privacy dialogs", () =>
          captureOwnerPrivacyDialogs(browser, locale));
      }
    });
  }

  if (role === "tenant_admin") {
    test("Team saves invitation and membership changes across reloads", tablet, async ({ page }) => {
      await open(page, "team");
      const team = page.locator(".team-layout");
      const notice = team.locator('.team-feedback[role="status"]');
      const card = team.getByRole("row").filter({ hasText: inviteEmail });
      const panel = page.getByRole("dialog", { name: t("people.invitation.title"), exact: true });
      const openCard = () => card.getByRole("button", { name: t("tenant.team.actions.manage"), exact: true }).click();
      const history = team.locator("details summary");
      const memberRow = team.getByRole("row").filter({ hasText: memberEmail });
      const savedInvitation = async () => (await readTeam(page)).invitations.find(row => row.email === inviteEmail);

      await page.getByRole("button", { name: t("tenant.team.actions.invite"), exact: true }).click();
      const invite = page.getByRole("dialog", { name: t("tenant.team.invite.title"), exact: true });
      await invite.getByRole("textbox", { name: t("tenant.team.invite.email"), exact: true }).fill(inviteEmail);
      await invite.getByRole("combobox", { name: t("tenant.team.invite.role"), exact: true }).selectOption("agent");
      await invite.getByRole("button", { name: t("tenant.team.invite.send"), exact: true }).click();
      await expect(card).toBeVisible();
      const created = await savedInvitation();
      expect(created).toMatchObject({ id: expect.any(String), role: "agent", state: "PENDING", version: 1, delivery_state: "PENDING" });

      await openCard();
      await panel.getByRole("button", { name: t("tenant.team.actions.resend"), exact: true }).click();
      await expect(notice).toContainText(t("tenant.team.notice.resent", { email: `\u2068${inviteEmail}\u2069` }));
      expect(await savedInvitation()).toMatchObject({ id: created?.id, state: "PENDING", version: 2, delivery_state: "PENDING" });

      await openCard();
      await panel.getByRole("button", { name: t("tenant.team.actions.revoke"), exact: true }).click();
      await history.click();
      const revoked = card.getByText(t("tenant.status.revoked"), { exact: true });
      await expect(revoked).toBeVisible();
      expect(await savedInvitation()).toMatchObject({ id: created?.id, state: "REVOKED", version: 3, delivery_state: "CANCELLED" });

      const savedMember = async () => (await readTeam(page)).members.find(row => row.email === memberEmail);
      const before = await savedMember();
      expect(before).toMatchObject({ id: expect.any(String), role: "agent", state: "ACTIVE", version: expect.any(Number) });
      const manage = memberRow.getByRole("button", { name: t("tenant.team.actions.manage"), exact: true });
      await manage.click();
      const member = page.getByRole("dialog", { name: String(before?.display_name), exact: true });
      await member.getByRole("combobox", { name: t("tenant.team.invite.role"), exact: true }).selectOption("supervisor");
      await member.getByRole("button", { name: t("tenant.team.member.save"), exact: true }).click();
      const newRole = memberRow.getByText(t("tenant.role.supervisor"), { exact: true });
      await expect(newRole).toBeVisible();
      expect(await savedMember()).toMatchObject({ id: before?.id, role: "supervisor", state: "ACTIVE", version: Number(before?.version) + 1 });
      await page.reload();
      await expect(newRole).toBeVisible();

      await manage.click();
      await member.getByRole("button", { name: t("tenant.team.member.remove"), exact: true }).click();
      const confirmation = page.getByRole("alertdialog", { name: t("tenant.team.member.removeTitle"), exact: true });
      await confirmation.getByRole("button", { name: t("tenant.team.member.removeAccess"), exact: true }).click();
      await expect(member).toBeHidden();
      expect(await savedMember()).toBeUndefined();
      await page.reload();
      await history.click();
      await expect(revoked).toBeVisible();
      await expect(memberRow).toHaveCount(0);
      expect(await savedInvitation()).toMatchObject({ state: "REVOKED", delivery_state: "CANCELLED" });
      await expect(card.getByRole("button")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
    });
  }

  if (role === "supervisor") {
    test("Team and Workspace Access reject supervisor writes", tablet, async ({ page }) => {
      await open(page, "team");
      const team = page.locator(".team-layout");
      const row = team.getByRole("row").filter({ hasText: memberEmail });
      await expect(row).toBeVisible();
      await expect(team.getByText(t("tenant.team.readOnly"), { exact: true })).toBeVisible();
      await expect(team.getByText(t("tenant.team.invitations.restrictedBody"), { exact: true })).toBeVisible();
      for (const action of ["invite", "manage", "resend", "reviewResend", "revoke"] as const) {
        await expect(page.getByRole("button", { name: t(`tenant.team.actions.${action}`), exact: true })).toHaveCount(0);
      }
      const before = await readTeam(page);
      const member = before.members.find(row => row.email === memberEmail);
      expect(member).toMatchObject({ id: expect.any(String), role: "agent" });
      expect(before.invitations).toEqual([]);
      const invite = await page.request.post(invitationsPath, {
        data: { email: inviteEmail, role: "agent", expiresInDays: 7 },
      });
      const edit = await page.request.patch(`${teamPath}/members/${String(member?.id)}`, {
        data: { role: "supervisor", state: "ACTIVE", expectedVersion: member?.version },
      });
      const enable = await page.request.post(teamPath + "/workspace-access", { data: { action: "enable" } });
      for (const [response, permission] of [[invite, "invite"], [edit, "write"], [enable, "write"]] as const) {
        expect(response.status()).toBe(403);
        expect(await response.json()).toMatchObject({ error: `Role supervisor lacks team:${permission}` });
      }
      expect(await readTeam(page)).toEqual(before);
    });
  }
}

export function registerSliceThreeAccessJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role === "tenant_owner") return;
  const t = createTranslator(getMessages(locale));

  test("a tenant API 401 removes workspace data and offers localized recovery", async ({
    page,
  }, testInfo) => {
    await open(page, "connections");
    expectFailure(page, returnsConnection, 401);
    await page.route("**" + returnsConnection, (route) =>
      route.fulfill({
        status: 401,
        json: { error: "The portal session is invalid or expired" },
      }),
    );
    const response = page.waitForResponse(
      (result) => new URL(result.url()).pathname === returnsConnection,
    );
    await page
      .getByRole("button", {
        name: t("tenant.connections.viewNamed", { name: "Returns desk" }),
        exact: true,
      })
      .click();
    expect((await response).status()).toBe(401);
    await expect(
      page.getByRole("heading", { name: t("tenant.session.expiredTitle") }),
    ).toBeFocused();
    const link = page.getByRole("link", { name: t("tenant.session.signIn") });
    await expect(link).toBeVisible();
    // #1497: the sign-in link is a plain `.button` link in a block section, the markup the tenant access-denied and
    // role-unavailable pages share. It lays out as a box, so it keeps the 24 px desktop floor and a 44 x 44 touch target.
    const touch = testInfo.project.name === "mobile-390";
    expect(
      await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches),
    ).toBe(touch);
    if (touch) await expectTouchTarget(link);
    else
      expect(
        (await readyBoundingBox(link))?.height ?? 0,
        "sign-in link height",
      ).toBeGreaterThanOrEqual(24);
    const recovery = new URL((await link.getAttribute("href"))!, page.url());
    expect(recovery.pathname).toBe("/auth/login");
    const intended = new URL(
      recovery.searchParams.get("return_to")!,
      page.url(),
    );
    expect(intended.pathname).toBe("/app");
    expect(intended.searchParams.get("view")).toBe("connections");
    expect(intended.searchParams.get("connection")).toBe(
      returnsConnection.split("/").at(-1),
    );
    await expect(page.getByRole("main")).toHaveAttribute(
      "dir",
      locale === "ar" ? "rtl" : "ltr",
    );
    await expect(page.locator("[data-application-ready]")).toHaveCount(0);
    await expect(page.getByText("Returns desk", { exact: true })).toHaveCount(
      0,
    );
  });

  const restricted =
    role === "agent"
      ? ["team", "support"]
      : role === "supervisor"
        ? ["support"]
        : [];
  for (const view of restricted) {
    test("direct " + view + " navigation is denied", async ({ page }) => {
      const endpoint = view === "team" ? "/api/team" : supportRequests;
      const requests: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.startsWith(endpoint))
          requests.push(request.method());
      });
      await page.goto("/app?view=" + view);
      await expect(
        page.locator('[data-application-ready="true"]'),
      ).toBeVisible();
      await expect(page).toHaveURL(role === "agent" ? /\/app\?view=inbox$/u : /\/app$/u);
      await expect(
        page.getByRole("heading", {
          name: t(role === "agent" ? "shell.place.inbox" : "shell.place.home"),
          level: 1,
        }),
      ).toHaveCount(1);
      await expect(
        page.locator('nav a[href="/app?view=' + view + '"]'),
      ).toHaveCount(0);
      const denied = await page.request.get(endpoint);
      expect(denied.status()).toBe(403);
      expect(await denied.json()).toMatchObject({
        error: "Role " + role + " lacks " + view + ":read",
      });
      expect(requests).toEqual([]);
    });
  }

  if (role === "auditor") {
    test("auditor reads the support request and cannot change its decision or audit", async ({
      page,
    }) => {
      const before = await page.request.get(supportRequests);
      expect(before.ok()).toBe(true);
      const saved = (await before.json()).find(
        (row: { id: string }) => row.id === pendingRequest,
      );
      expect(saved).toMatchObject({
        state: "PENDING",
        version: 1,
        scope: "OPERATIONAL_METADATA",
      });
      const audit = await page.request.get("/api/audit");
      expect(audit.ok()).toBe(true);
      const events = await audit.json();

      await open(page, "support");
      const request = page.getByRole("article").filter({ hasText: saved.reason });
      await expect(
        request.getByText(t("people.support.ownerOnly"), { exact: true }),
      ).toBeVisible();
      await expect(
        request.getByText(saved.reason, { exact: true }),
      ).toBeVisible();
      for (const action of ["approve", "deny", "revoke"] as const) {
        await expect(
          request.getByRole("button", {
            name: t(`tenant.support.actions.${action}Ellipsis`),
            exact: true,
          }),
        ).toHaveCount(0);
        const denied = await page.request.post(
          supportRequests + "/" + pendingRequest + "/" + action,
          {
            data: {
              expectedVersion: 1,
              reason: "Synthetic denied write",
              durationSeconds: 300,
            },
          },
        );
        expect(denied.status()).toBe(403);
      }

      const after = await page.request.get(supportRequests);
      expect(after.ok()).toBe(true);
      expect(
        (await after.json()).find(
          (row: { id: string }) => row.id === pendingRequest,
        ),
      ).toEqual(saved);
      const auditAfter = await page.request.get("/api/audit");
      expect(auditAfter.ok()).toBe(true);
      expect(await auditAfter.json()).toEqual(events);
    });
  }
}
