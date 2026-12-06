import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { tenantName } from "./signed-platform-fixture.mjs";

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
            name: copy["platform.hero.title"],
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
          await expect(
            page.getByText(tenantName, { exact: true }).first(),
          ).toBeVisible();
          await expect(boundary).toHaveCount(0);
          await expect(page).toHaveURL(portalOrigin + "/platform");
        } finally {
          await context.close();
        }
      },
    );
  }
}
