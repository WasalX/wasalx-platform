import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { platformTenantCell, sha256 } from "./signed-platform-fixture.mjs";
import { withPostgresClock } from "./postgres-clock.mjs";

const overview = "app.operator_platform_operations_overview(text,text)";
const platformRole = "wasalx_platform_operations_client";

export async function assertSignedOperatorEmptyQueue(
  t,
  { resources, portalOrigin, signIn },
) {
  const { admin, browser } = resources;
  const receipts = await admin.query(
    "SELECT count(*)::integer AS count FROM meta_deletion_receipts",
  );
  assert.equal(receipts.rows[0].count, 0);

  for (const locale of ["en", "ar"]) {
    await t.test(
      "signed operator reads an empty deletion-review queue (" + locale + ")",
      async () => {
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
        });
        try {
          const page = await context.newPage();
          await signIn(context, page);
          await context.addCookies([
            { name: "wasalx_locale", value: locale, url: portalOrigin },
          ]);
          await page.goto(portalOrigin + "/platform#meta-deletion");
          // Fragment navigation keeps the sign-in document and its original locale.
          await page.reload();
          const copy = getMessages(locale);
          const panel = page
            .locator("#meta-deletion")
            .filter({ visible: true });
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            locale === "ar" ? "rtl" : "ltr",
          );
          const [response] = await Promise.all([
            page.waitForResponse(
              (value) =>
                new URL(value.url()).pathname ===
                "/api/platform-console/meta-deletion",
            ),
            panel
              .getByRole("button", {
                name: copy["platform.deletion.refresh"],
                exact: true,
              })
              .click(),
          ]);
          assert.equal(response.status(), 200);
          const result = await response.json();
          assert.deepEqual(result.items, []);
          assert.equal(result.nextCursor, null);
          await expect(
            panel.getByText(copy["platform.deletion.empty"], { exact: true }),
          ).toBeVisible();
          await expect(panel.locator("article")).toHaveCount(0);
          await expect(
            panel.getByRole("button", {
              name: copy["platform.deletion.more"],
              exact: true,
            }),
          ).toHaveCount(0);
          await expect(panel.getByRole("alert")).toHaveCount(0);
        } finally {
          await context.close();
        }
      },
    );
  }
}

export async function assertSignedOperatorDeletionReview({
  admin,
  context,
  page,
  portalOrigin,
  session,
  locale,
}) {
  const fixtureId = randomUUID();
  const locator = sha256(`fixture-locator:${fixtureId}`);
  await admin.query(
    `SELECT app.accept_meta_deletion_receipt(
       $1, $2, $3, $4, $5, floor(extract(epoch FROM clock_timestamp()))::bigint, 0, 300, 30
     )`,
    [
      "900000000000001",
      sha256(`fixture-subject:${fixtureId}`),
      sha256(`fixture-payload:${fixtureId}`),
      sha256("fixture-deletion-key-fingerprint"),
      locator,
    ],
  );
  const {
    rows: [{ id }],
  } = await admin.query(
    "SELECT id FROM public.meta_deletion_receipts WHERE locator = $1",
    [locator],
  );

  const copy = getMessages(locale);
  await context.addCookies([
    { name: "wasalx_locale", value: locale, url: portalOrigin },
  ]);
  await page.goto(`${portalOrigin}/platform#meta-deletion`);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  const panel = page.getByRole("main").locator("#meta-deletion");
  const button = (key) =>
    panel.getByRole("button", {
      name: copy[`platform.deletion.${key}`],
      exact: true,
    });
  const listUrl = `${portalOrigin}/api/platform-console/meta-deletion`;
  const [listed] = await Promise.all([
    page.waitForResponse((response) => response.url() === listUrl),
    button("refresh").click(),
  ]);
  assert.equal(listed.status(), 200);
  const { items } = await listed.json();
  assert.deepEqual(
    items.map(({ id, state, version }) => ({ id, state, version })),
    [{ id, state: "SCOPE_REVIEW_REQUIRED", version: 1 }],
  );
  const receipt = panel.locator("article");
  await expect(receipt).toContainText(
    copy["operatorTools.deletion.state.SCOPE_REVIEW_REQUIRED"],
  );
  await receipt
    .getByRole("button")
    .filter({ hasText: copy["operatorTools.review"] })
    .click();
  await panel
    .getByRole("combobox", { name: copy["platform.deletion.disposition"] })
    .selectOption("HELD");
  const evidence = Buffer.from("Synthetic signed deletion review evidence");
  await panel
    .getByLabel(copy["platform.deletion.evidence"], { exact: true })
    .setInputFiles({
      name: "synthetic-review.txt",
      mimeType: "text/plain",
      buffer: evidence,
    });

  const reviewUrl = `${listUrl}/${id}/review`;
  const [applied] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === reviewUrl && response.request().method() === "POST",
    ),
    button("saveReview").click(),
  ]);
  assert.equal(applied.status(), 201);
  const result = {
    id,
    state: "HELD",
    reason: "OUTCOME_UNRESOLVED",
    version: 2,
    refusalPolicyUrl: null,
  };
  assert.deepEqual(await applied.json(), result);
  await expect(receipt).toContainText(copy["operatorTools.deletion.state.HELD"]);

  const request = applied.request();
  const key = request.headers()["idempotency-key"];
  const body = request.postDataJSON();
  const evidenceSha256 = sha256(evidence);
  assert.match(key, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(body, {
    expectedVersion: 1,
    state: result.state,
    reason: result.reason,
    evidenceSha256,
  });

  const replay = await context.request.post(reviewUrl, {
    data: body,
    headers: {
      origin: portalOrigin,
      "x-wasalx-platform-csrf": session.value.csrfToken,
      "idempotency-key": key,
    },
  });
  assert.equal(replay.status(), 201);
  assert.deepEqual(await replay.json(), result);

  const persisted = await admin.query(
    `SELECT state, version::integer, review_reason, review_evidence_sha256,
            reviewed_at IS NOT NULL AS reviewed
       FROM public.meta_deletion_receipts WHERE id = $1`,
    [id],
  );
  assert.deepEqual(persisted.rows, [
    {
      state: result.state,
      version: result.version,
      review_reason: result.reason,
      review_evidence_sha256: evidenceSha256,
      reviewed: true,
    },
  ]);
  const operations = await admin.query(
    `SELECT operator_subject, idempotency_key, result
       FROM public.meta_deletion_review_operations WHERE receipt_id = $1`,
    [id],
  );
  const operator = session.value.subject;
  assert.deepEqual(operations.rows, [
    { operator_subject: operator, idempotency_key: key, result },
  ]);
  const audit = await admin.query(
    `SELECT operator_subject, target_type, safe_metadata
       FROM public.platform_operations_audit_events
      WHERE target_id = $1 AND action = 'meta.deletion.review'`,
    [id],
  );
  assert.deepEqual(audit.rows, [
    {
      operator_subject: operator,
      target_type: "meta.deletion.receipt",
      safe_metadata: {
        state: result.state,
        reason: result.reason,
        version: result.version,
      },
    },
  ]);
  return { id, locator };
}

export async function withSignedPublicDeletionClock(admin, receiptId, run) {
  const expired = sha256("synthetic-expired-deletion-locator");
  const {
    rows: [{ expires_at: expiry }],
  } = await admin.query(
    `INSERT INTO public.meta_deletion_receipts (
       app_id, subject_digest, payload_sha256, verification_key_fingerprint,
       issued_seconds, locator, received_at, expires_at, replay_until
     )
     SELECT app_id, subject_digest, $2, verification_key_fingerprint,
       issued_seconds, $3, received_at, received_at + interval '1 day', replay_until
       FROM public.meta_deletion_receipts WHERE id = $1
     RETURNING expires_at::text`,
    [receiptId, sha256("synthetic-expired-deletion-payload"), expired],
  );

  return withPostgresClock(
    admin,
    "app.meta_deletion_receipt_status(text)",
    async (advance) => {
      // One receipt expires at this instant while the existing held receipt stays valid.
      await advance(expiry);
      return run(expired);
    },
  );
}

export async function assertSignedOperatorBoundary(
  t,
  { resources, portalOrigin, signIn },
) {
  const { admin, browser } = resources;
  for (const locale of ["en", "ar"]) {
    await t.test(
      "signed operator recovers from the platform route error boundary (" +
        locale +
        ")",
      async () => {
        const copy = getMessages(locale);
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
        });
        try {
          const page = await context.newPage();
          await signIn(context, page);
          await context.addCookies([
            { name: "wasalx_locale", value: locale, url: portalOrigin },
          ]);
          await page.goto(portalOrigin + "/platform");
          const consoleTitle = page.getByRole("heading", {
            name: copy["platform.navigation.tenants"],
            exact: true,
          });
          await expect(consoleTitle).toBeVisible();

          // Take only the read function offline in this disposable database.
          await admin.query(
            "REVOKE EXECUTE ON FUNCTION " + overview + " FROM " + platformRole,
          );
          const boundary = page
            .locator("main[data-boundary-recovery]")
            .filter({ visible: true });
          try {
            await page.reload();
            await expect(
              boundary.getByRole("heading", {
                name: copy["platform.error.heading"],
                exact: true,
              }),
            ).toBeVisible();
            await expect(boundary).toHaveAttribute(
              "dir",
              locale === "ar" ? "rtl" : "ltr",
            );
            await expect(consoleTitle).toHaveCount(0);
          } finally {
            await admin.query(
              "GRANT EXECUTE ON FUNCTION " + overview + " TO " + platformRole,
            );
          }

          await boundary
            .getByRole("button", {
              name: copy["platform.error.retry"],
              exact: true,
            })
            .click();
          await expect(consoleTitle).toBeVisible();
          await expect(platformTenantCell(page)).toBeVisible();
          await expect(boundary).toHaveCount(0);
          await expect(page).toHaveURL(portalOrigin + "/platform");
        } finally {
          await context.close();
        }
      },
    );
  }
}
