import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages, type MessageKey } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { expectAxeClean } from "../helpers/axe";
import { expectFieldError } from "./field-errors";
import { expectFocusOn, runHeldAction } from "./held-action";

// Issues 1516 and 1529 on Deliveries review reprocess and CaseLifecycle paging/detach.
// Runs as tenant_admin so owner shards keep their headroom (#527).
const reviewId = "91000000-0000-4000-8000-000000000001";
const ruleId = "92000000-0000-4000-8000-000000000001";
const observedAt = "2026-12-01T09:00:00Z";

function makeCaseRow(index: number) {
  const suffix = String(index).padStart(4, "0");
  return {
    id: `93000000-0000-4000-8000-00000000${suffix}`,
    normalized_reference: `CASE-${suffix}`,
    zammad_ticket_id: String(7000 + index),
    zammad_ticket_number: `80${suffix}`,
    state: "OPEN",
    generation: 1,
    version: 1,
    group_name: "Synthetic Support Group",
    provider: "waha",
    zammad_group_id: "1",
    created_at: observedAt,
    updated_at: observedAt,
  };
}

export function registerDeliveryCaseFormJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(getMessages(locale));
  const button = (scope: Page | Locator, key: MessageKey) =>
    scope.getByRole("button", { name: t(key), exact: true });

  test("deliveries review reprocess validates fields and keeps focus while busy", async ({
    page,
  }) => {
    const writes: Array<Record<string, unknown>> = [];
    const item = {
      id: reviewId,
      group_name: "Synthetic review group",
      reason_code: "IDENTIFIER_LIMIT_EXCEEDED",
      source_kind: "INBOUND",
      state: "OPEN",
      version: 3,
      created_at: observedAt,
      rule_options: [{ id: ruleId, name: "Synthetic routing rule" }],
    };
    await page.route("**/api/reviews", (route) =>
      route.fulfill({ json: [item] }),
    );
    await page.route(`**/api/reviews/${reviewId}`, (route) =>
      route.fulfill({ json: item }),
    );
    await page.route(`**/api/reviews/${reviewId}/reprocess`, async (route) => {
      writes.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        status: 202,
        json: { ...item, state: "REPROCESS_QUEUED", version: 4 },
      });
    });

    await open(page, "deliveries");
    await page
      .getByRole("button", { name: t("tenant.deliveries.operatorReview") })
      .click();
    await page
      .getByRole("row")
      .filter({ hasText: "Synthetic review group" })
      .getByRole("button", {
        name: t("tenant.deliveries.review.review"),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.deliveries.review.reason.identifier_limit_exceeded"),
    });
    const rule = dialog.getByLabel(t("tenant.deliveries.review.activeRule"), {
      exact: true,
    });
    const reference = dialog.getByLabel(
      t("tenant.deliveries.review.correctedReference"),
      { exact: true },
    );
    const submit = button(
      dialog,
      "tenant.deliveries.review.validateReprocess",
    ).or(button(dialog, "tenant.deliveries.review.queuing"));

    await expect(submit).toBeEnabled();
    await rule.selectOption("");
    await submit.click();
    await expectFieldError(
      locale,
      dialog,
      rule,
      "review-reprocess-rule-error",
      t("tenant.deliveries.review.ruleRequired"),
    );
    await expectFieldError(
      locale,
      dialog,
      reference,
      "review-reprocess-reference-error",
      t("tenant.deliveries.review.referenceRequired"),
    );
    await expectFocusOn(page, rule);
    await expectAxeClean(page);
    expect(writes).toEqual([]);

    await rule.selectOption(ruleId);
    const overlong = "R".repeat(257);
    await reference.fill(overlong);
    await expect(reference).toHaveValue(overlong);
    await submit.click();
    await expect(rule).not.toHaveAttribute("aria-invalid");
    await expectFieldError(
      locale,
      dialog,
      reference,
      "review-reprocess-reference-error",
      t("tenant.deliveries.review.referenceTooLong", {
        max: formatNumber(256, locale),
      }),
    );
    await expectFocusOn(page, reference);
    expect(writes).toEqual([]);

    await reference.fill("  CASE-401  ");
    await expect(reference).not.toHaveAttribute("aria-invalid");
    await runHeldAction(page, submit, {
      path: `/api/reviews/${reviewId}/reprocess`,
      settled: async () => {
        await expect(dialog).toHaveCount(0);
      },
    });
    expect(writes).toEqual([
      { expectedVersion: 3, ruleId, normalizedReference: "CASE-401" },
    ]);
  });

  test("cases paging and detach keep focus while busy on a multi-page list", async ({
    page,
  }) => {
    const firstPage = Array.from({ length: 200 }, (_, i) => makeCaseRow(i + 1));
    const finalPage = [makeCaseRow(201)];
    const detachWrites: Array<Record<string, unknown>> = [];
    await page.route("**/api/cases**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/detach")) {
        detachWrites.push(
          route.request().postDataJSON() as Record<string, unknown>,
        );
        return route.fulfill({ json: { ...firstPage[0], state: "DETACHED" } });
      }
      if (url.searchParams.has("before")) {
        return route.fulfill({ json: finalPage });
      }
      return route.fulfill({ json: firstPage });
    });

    await open(page, "cases");
    const loadOlder = button(page, "cases.loadOlder").or(
      button(page, "cases.loadingOlder"),
    );
    await expect(loadOlder).toBeVisible();
    await runHeldAction(page, loadOlder, {
      path: "/api/cases",
      method: "GET",
      settled: async () => {
        await expect(loadOlder).toHaveCount(0);
        await expectFocusOn(page, page.locator(".table-scroll").first());
      },
    });

    await page
      .getByRole("button", { name: t("cases.action.start") })
      .first()
      .click();
    const dialog = page.getByRole("alertdialog", {
      name: t("cases.dialog.title"),
    });
    const confirm = dialog
      .getByRole("button", {
        name: t("cases.dialog.confirm", {
          generation: formatNumber(2, locale),
        }),
        exact: true,
      })
      .or(button(dialog, "cases.dialog.starting"));
    await runHeldAction(page, confirm, {
      path: `/api/cases/${firstPage[0]!.id}/detach`,
      settled: async () => {
        await expect(dialog).toHaveCount(0);
      },
    });
    expect(detachWrites).toEqual([
      { expectedVersion: 1, confirmation: "START_NEW_CASE" },
    ]);
  });
}
