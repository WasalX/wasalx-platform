import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";

const returnsConnection =
  "/api/connections/12000000-0000-4000-8000-000000000002";
const supportRequests = "/api/support-access";
const pendingRequest = "51000000-0000-4000-8000-000000000001";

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
  }) => {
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
      await expect(page).toHaveURL(/\/app$/u);
      await expect(
        page.getByRole("heading", {
          name: t("tenant.title.overview"),
          level: 1,
        }),
      ).toBeVisible();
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
      const row = page.getByRole("row").filter({ hasText: saved.reason });
      await row
        .getByRole("button", {
          name: t("tenant.support.actions.review"),
          exact: true,
        })
        .click();
      const dialog = page.getByRole("dialog");
      await expect(
        dialog.getByText(t("tenant.support.drawer.readOnly"), { exact: true }),
      ).toBeVisible();
      await expect(
        dialog.getByText(saved.reason, { exact: true }),
      ).toBeVisible();
      for (const action of ["approve", "deny", "revoke"] as const) {
        await expect(
          dialog.getByRole("button", {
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
