import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { openNumberSections } from "../helpers/number-sections";
import { expect, test, type Page } from "@playwright/test";
import type { MetaGroupsCapability } from "../../lib/control-plane-data";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";

const returnsId = "12000000-0000-4000-8000-000000000002";
const metaId = "12000000-0000-4000-8000-000000000091";
const metaPath = `/api/connections/${metaId}`;
const groupsPath = `${metaPath}/meta/groups`;
const metaName = "Simulated official account";

type ExpectedFailure = (page: Page, path: string, status: number) => void;

export function registerConnectionAccessJourneys(
  locale: Locale,
  role: string,
  expectFailure: ExpectedFailure,
) {
  if (role === "tenant_owner") return;
  const t = createTranslator(getMessages(locale));
  const dialog = (page: Page) =>
    page.getByRole("dialog", {
      name: t("tenant.connection.detailsLabel"),
      exact: true,
    });
  const metaGroups = (page: Page) =>
    dialog(page).getByRole("region", {
      name: t("tenant.connection.officialGroups.title"),
      exact: true,
    });

  if (role === "tenant_admin") {
    test("the number page folds Meta setup, marks a hidden problem, and keeps an open section across a reload", async ({
      page,
    }) => {
      await simulateMetaGroups(page, false);
      await page.route(`**${metaPath}/meta/capabilities`, (route) => {
        expectFailure(page, `${metaPath}/meta/capabilities`, 503);
        return route.fulfill({ status: 503, json: {} });
      });
      await page.goto(`/app?view=connections&connection=${metaId}`);
      const fold = dialog(page).locator('[data-number-section="groups"]');
      const summary = fold.locator("> summary");
      await expect(fold).not.toHaveAttribute("open");
      await expect(metaGroups(page)).toBeHidden();
      // The page opens on its overview, and the tab in front of the problem says so.
      const account = dialog(page).getByRole("tab", {
        name: `${t("number.tab.account")} ${t("number.needsAttention")}`,
        exact: true,
      });
      await account.click();
      await expect(
        dialog(page).getByRole("tab", {
          name: t("number.tab.account"),
          exact: true,
        }),
      ).toHaveAttribute("aria-selected", "true");
      // The check already ran inside the closed section, and its failure shows on the title.
      await expect(summary).toContainText(t("number.official.groups"));
      await expect(
        summary.getByText(t("number.needsAttention"), { exact: true }),
      ).toBeVisible();
      await pressWhenReady(summary, "Enter");
      await expect(metaGroups(page).getByRole("alert")).toBeVisible();
      await expect(
        summary.getByText(t("number.needsAttention"), { exact: true }),
      ).toBeHidden();
      await page.reload();
      await expect(metaGroups(page).getByRole("alert")).toBeVisible();
    });

    test("a refused disconnect explains itself inside the question and keeps the typed word", async ({
      page,
    }) => {
      const path = `/api/connections/${returnsId}/disconnect`;
      const keys: string[] = [];
      await page.route(`**${path}`, (route) => {
        keys.push(route.request().headers()["idempotency-key"]!);
        expectFailure(page, path, 503);
        return route.fulfill({ status: 503, json: {} });
      });
      await page.goto(`/app?view=connections&connection=${returnsId}`);
      await dialog(page)
        .getByRole("button", {
          name: t("tenant.connection.disconnect.open"),
          exact: true,
        })
        .click();
      const question = page.getByRole("dialog", {
        name: t("number.disconnect.title", { name: "Returns desk" }),
        exact: true,
      });
      await question.getByRole("textbox").fill("DISCONNECT");
      await question
        .getByRole("button", {
          name: t("tenant.connection.disconnect.confirm"),
          exact: true,
        })
        .click();
      const alert = question.getByRole("alert");
      await expect(alert).toBeVisible();
      await expect(question.getByRole("textbox")).toHaveValue("DISCONNECT");
      const retry = alert.getByRole("button", {
        name: t("tenant.actions.retrySameRequest"),
        exact: true,
      });
      const retryResponse = page.waitForResponse(
        (response) =>
          response.url().includes(path) &&
          response.request().method() === "POST",
      );
      await retry.click();
      await retryResponse;
      await expect.poll(() => keys.length).toBe(2);
      expect(keys[1]).toBe(keys[0]);
      await expect(alert).toBeVisible();
      await expect(retry).not.toHaveAttribute("aria-busy", "true");
      // Escape leaves only the question, and nothing asks to discard it.
      await page.keyboard.press("Escape");
      await expect(question).toHaveCount(0);
      await expect(dialog(page)).toBeVisible();
      await expect(
        dialog(page).getByRole("button", {
          name: t("tenant.connection.disconnect.open"),
          exact: true,
        }),
      ).toBeFocused();
    });
  }

  if (role === "tenant_admin") {
    test("Meta Groups create recovers from a conflict and saves one corrected request", async ({
      page,
    }) => {
      const requests: Array<{ key: string; body: unknown }> = [];
      const accepted = new Map<string, unknown>();
      const requestId = "12000000-0000-4000-8000-000000000092";
      const actionId = "12000000-0000-4000-8000-000000000093";
      await simulateMetaGroups(page);
      await page.route(`**${groupsPath}`, async (route) => {
        const request = route.request();
        expect(request.method()).toBe("POST");
        const key = request.headers()["idempotency-key"];
        expect(key).toMatch(/^[0-9a-f-]{36}$/u);
        const body = request.postDataJSON();
        requests.push({ key, body });
        if (requests.length === 1) {
          expectFailure(page, groupsPath, 409);
          return route.fulfill({ status: 409, json: { code: "CONFLICT" } });
        }
        accepted.set(key, body);
        return route.fulfill({
          status: 202,
          json: { requestId, actionId, duplicate: false },
        });
      });
      await page.goto(`/app?view=connections&connection=${metaId}`);
      const section = metaGroups(page);
      const subject = section.getByRole("textbox", {
        name: t("tenant.connection.officialGroups.subject"),
        exact: true,
      });
      const create = section.getByRole("button", {
        name: t("tenant.connection.officialGroups.create"),
        exact: true,
      });
      // #1510: Create stays enabled; pressing it with no subject names the field, links the error first and focuses it.
      const subjectError = section.locator("#meta-group-subject-error");
      await expect(section.locator("#meta-group-subject-label")).toHaveText(
        `${t("tenant.connection.officialGroups.subject")} ${t("common.forms.required")}`,
      );
      await expect(subject).toHaveAttribute("required", "");
      await expect(subjectError).toHaveCount(0);
      await expect(create).toBeEnabled();
      await create.click();
      await expect(subjectError).toHaveText(
        t("tenant.connection.officialGroups.subjectRequired"),
      );
      await expect(subjectError).toBeVisible();
      expect(
        await subjectError.evaluate((node) => getComputedStyle(node).direction),
      ).toBe(locale === "ar" ? "rtl" : "ltr");
      await expect(subject).toHaveAttribute("aria-invalid", "true");
      await expect(subject).toHaveAttribute(
        "aria-describedby",
        "meta-group-subject-error",
      );
      await expect(subject).toHaveAccessibleDescription(
        t("tenant.connection.officialGroups.subjectRequired"),
      );
      await expect(subject).toBeFocused();
      expect(requests).toHaveLength(0);
      // The server's group-text rule also rejects a pasted control character; the form names it first.
      await subject.fill("Simulated\u0007group");
      await expect(subjectError).toHaveText(t("common.forms.controlCharacters"));
      await create.click();
      await expect(subject).toBeFocused();
      expect(requests).toHaveLength(0);
      await subject.fill("Simulated support group");
      await expect(subjectError).toHaveCount(0);
      await expect(subject).not.toHaveAttribute("aria-invalid", "true");
      await create.click();
      await expect(section.getByRole("alert")).toContainText(
        t("common.errors.conflict"),
      );
      await expect(subject).toHaveValue("Simulated support group");
      expect(accepted.size).toBe(0);

      const corrected =
        locale === "ar" ? "فريق الدعم التجريبي" : "Simulated aftercare group";
      await subject.fill(corrected);
      const receipt = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === groupsPath &&
          response.status() === 202,
      );
      await create.click();
      await expect(
        section.getByRole("status").filter({
          hasText: t("tenant.connection.officialGroups.newAccepted"),
        }),
      ).toBeVisible();
      await expect(subject).toHaveValue("");
      expect(await (await receipt).json()).toEqual({
        requestId,
        actionId,
        duplicate: false,
      });
      expect(requests).toHaveLength(2);
      expect(requests[1].key).not.toBe(requests[0].key);
      expect([...accepted.values()]).toEqual([
        { subject: corrected, joinApprovalMode: "approval_required" },
      ]);
    });
    return;
  }

  test("read-only roles cannot operate a linked device by control or direct URL", async ({
    page,
  }) => {
    const detailPath = `/api/connections/${returnsId}`;
    const initial = await page.request.get(detailPath);
    expect(initial.status()).toBe(200);
    const before = await initial.json();
    await page.goto(`/app?view=connections&connection=${returnsId}`);
    const detail = dialog(page);
    await expect(
      detail.getByRole("heading", { name: "Returns desk", exact: true }),
    ).toBeVisible();
    await expect(
      detail.getByText(t("tenant.connection.lifecycle.readOnly"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      detail.getByText(t("tenant.connection.authorization.ownerRequired"), {
        exact: true,
      }),
    ).toBeVisible();
    for (const key of [
      "tenant.connection.lifecycle.action.start",
      "tenant.connection.lifecycle.action.restart",
      "number.pauseSending",
      "tenant.connection.disconnect.open",
      "tenant.connection.authorization.qr.show",
      "tenant.connection.authorization.pairing.useInstead",
      "tenant.connection.authorization.pairing.request",
      "tenant.connection.authorization.qr.refresh",
    ] as const) {
      await expect(
        detail.getByRole("button", { name: t(key), exact: true }),
      ).toHaveCount(0);
    }

    const actions = [
      { suffix: "start", method: "POST", permission: "connection:write" },
      { suffix: "restart", method: "POST", permission: "connection:write" },
      { suffix: "pause", method: "POST", permission: "connection:write" },
      {
        suffix: "disconnect",
        method: "POST",
        permission: "connection:disconnect",
        body: { confirmation: "DISCONNECT" },
      },
      { suffix: "auth/qr", method: "GET", permission: "connection:write" },
      {
        suffix: "auth/pairing-code",
        method: "POST",
        permission: "connection:write",
        body: { phoneNumber: "+12025550142" },
      },
    ];
    for (const { suffix, method, permission, body } of actions) {
      const path = `${detailPath}/${suffix}`;
      expectFailure(page, path, 403);
      const denied = await page.evaluate(
        async ({ path, method, body }) => {
          const response = await fetch(path, {
            method,
            ...(method === "POST" && {
              headers: {
                "content-type": "application/json",
                "idempotency-key": crypto.randomUUID(),
              },
              body: JSON.stringify(body ?? {}),
            }),
          });
          return { status: response.status, body: await response.json() };
        },
        { path, method, body },
      );
      expect(denied, suffix).toEqual({
        status: 403,
        body: { error: `Role ${role} lacks ${permission}` },
      });
    }
    const after = await page.request.get(detailPath);
    expect(after.status()).toBe(200);
    expect(await after.json()).toEqual(before);

    const services = page.getByRole("region", {
      name: t("routing.integrations.title"),
      exact: true,
    });
    await detail.getByRole("button", { name: t("shell.place.channels"), exact: true }).click();
    await expect(services.getByText(t("automation.common.readOnly"), { exact: true })).toBeVisible();
    await expect(services.getByRole("button", { name: t("routing.integrations.addZoho"), exact: true })).toHaveCount(0);
    await expect(services.getByRole("link", { name: t("routing.integrations.reauthenticate"), exact: true })).toHaveCount(0);
    const credentialPath = "/api/client-routing/integrations/credential";
    const deniedCredential = await page.request.post(credentialPath, {
      headers: { "idempotency-key": "synthetic-read-only-data-service" },
      data: { provider: "ZOHO", displayName: "Read-only CRM", credential: "synthetic-fixture-value" },
    });
    expect(deniedCredential.status()).toBe(403);
    expect(await deniedCredential.json()).toEqual({ error: `Role ${role} lacks bot:write` });
  });

  test("read-only roles can review Meta Groups eligibility without write controls", async ({
    page,
  }) => {
    await simulateMetaGroups(page);
    const writes: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith(groupsPath) && request.method() !== "GET")
        writes.push(path);
    });
    await page.goto(`/app?view=connections&connection=${metaId}`);
    const section = metaGroups(page);
    await expect(
      section.getByText(t("tenant.connection.officialGroups.inviteOnly"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      section.getByText(t("tenant.connection.officialGroups.readOnly"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      section.getByRole("button", {
        name: t("tenant.connection.officialGroups.create"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(section.getByRole("textbox")).toHaveCount(0);
    expect(writes).toEqual([]);
  });
}

async function simulateMetaGroups(page: Page, open = true) {
  if (open) await openNumberSections(page);
  const capability: MetaGroupsCapability = {
    eligible: true,
    state: "AVAILABLE",
    evidence: "provider_probe",
    checkedAt: "2026-01-01T00:00:00.000Z",
    constraints: {
      officialBusinessAccountRequired: true,
      inviteOnly: true,
      maxParticipants: 8,
      maxGroupsPerNumber: 10_000,
      unavailableForBusinessAppNumbers: true,
      unavailableForMultiSolutionConversations: true,
    },
    documentationUrl: "https://example.com/meta-groups",
  };
  await page.route(`**${metaPath}/meta/capabilities`, (route) =>
    route.fulfill({ json: capability }),
  );
  await page.route(`**${metaPath}`, (route) =>
    route.fulfill({
      json: {
        id: metaId,
        name: metaName,
        provider: "META",
        state: "WORKING",
        provider_session_state: "WORKING",
        provider_state: "WORKING",
        webhook_state: "ACTIVE",
        group_count: 0,
        latest_operation_state: "SUCCEEDED",
      },
    }),
  );
}
