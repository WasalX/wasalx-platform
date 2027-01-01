import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import {
  assertDenialCsv,
  assertDenialList,
  permissionDenied as action,
  verifyDenialHistory,
} from "./operator-denial-assertions.mjs";

export async function assertSignedOperatorDenial({
  resources: { admin, identity },
  controlOrigin,
  portalOrigin,
  page,
  locale,
}) {
  const subject = `unassigned-${randomUUID()}`;
  const deny = async (requestId, expectedStatus, amr, extraHeaders) => {
    const token = await identity.signAccessToken(
      subject,
      "wasalx-platform-api",
      {
        jti: requestId,
        platform_role: "platform_operator",
        auth_time: Math.floor(Date.now() / 1000),
        amr,
        email: "private-profile@example.test",
        name: "Private denial profile",
      },
    );
    const response = await fetch(
      `${controlOrigin}/platform/v1/audit-events?operator=forged`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          "x-request-id": requestId,
          "x-operator-subject": "forged",
          ...extraHeaders,
        },
        signal: AbortSignal.timeout(5000),
      },
    );
    assert.equal(response.status, expectedStatus);
    await response.body?.cancel();
  };
  const { denials } = await verifyDenialHistory(admin, subject, deny);

  const copy = getMessages(locale);
  await page.goto(`${portalOrigin}/platform#audit`);
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    locale === "ar" ? "rtl" : "ltr",
  );
  const panel = page.getByRole("main").locator("#audit");
  const field = (key) => panel.getByLabel(copy[key], { exact: true });
  await field("operatorAudit.operator").selectOption(subject);
  await field("tenant.privacy.detail.state").selectOption("DENIED");
  const [listed] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/platform-console/audit-events" &&
        url.searchParams.get("operator") === subject &&
        url.searchParams.get("outcome") === "DENIED" &&
        url.searchParams.get("action") === action
      );
    }),
    field("operatorAudit.field.action").fill(action),
  ]);
  assert.equal(listed.status(), 200);
  const { items } = await listed.json();
  assertDenialList(items, denials);
  const rows = panel.locator("[data-audit-row]");
  await expect(rows).toHaveCount(2);
  for (const [index, event] of denials.entries()) {
    const details = rows.nth(index).locator("details");
    await details.locator("summary").click();
    for (const text of [subject, action, "DENIED", event.request_id])
      await expect(details.getByText(text, { exact: true })).toBeVisible();
  }

  for (const format of ["csv", "json"]) {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      panel
        .getByRole("button", {
          name: copy[
            format === "csv"
              ? "operatorAudit.export"
              : "operatorAudit.exportJson"
          ],
          exact: true,
        })
        .click(),
    ]);
    const body = await readFile(await download.path(), "utf8");
    assert.doesNotMatch(
      body,
      /private-profile|Private denial profile|forged|Bearer|eyJ/u,
    );
    if (format === "json") {
      assert.deepEqual(JSON.parse(body), { items, truncated: false });
    } else {
      assertDenialCsv(body, items);
    }
  }
  const receipts = await admin.query(
    `SELECT safe_metadata->>'rows' AS count FROM platform_operations_audit_events
      WHERE action='platform.audit_exported' AND safe_metadata @> $1::jsonb`,
    [
      {
        operator_filter: subject,
        action_filter: action,
        outcome_filter: "DENIED",
      },
    ],
  );
  assert.deepEqual(receipts.rows, [{ count: "2" }, { count: "2" }]);
}
