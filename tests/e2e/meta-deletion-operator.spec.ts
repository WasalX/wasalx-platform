import { createHash } from "node:crypto";
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { languageTag } from "../../lib/i18n/locales.ts";
import { openPlatformAccount } from "../support/platform-console.mjs";
import { requireSignedOperatorFixture } from "./fixture-prerequisites.mjs";
import {
  deletionReviewCaptureTitle,
  journeyCapturePath,
} from "./journey-captures.mjs";
import { registerPublicDeletionReceiptCaptures } from "./meta-deletion.fixture";
import { captureViewport } from "./viewport-capture";

const locale = process.env.WASALX_E2E_LOCALE === "ar" ? "ar" : "en";
const copy = getMessages(locale);
const platformUrl = process.env.WASALX_E2E_PLATFORM_URL;
const listPath = "/api/platform-console/meta-deletion";
const receiptId = "64000000-0000-4000-8000-000000000531";
const reviewPath = `${listPath}/${receiptId}/review`;
const evidence = Buffer.from("Synthetic scope review evidence", "utf8");
const original = {
  id: receiptId,
  receivedAt: "2026-11-25T22:15:00.000Z",
  expiresAt: "2026-12-25T22:15:00.000Z",
  state: "SCOPE_REVIEW_REQUIRED",
  version: 7,
};
const decision = {
  expectedVersion: original.version,
  state: "HELD",
  reason: "OUTCOME_UNRESOLVED",
  evidenceSha256: createHash("sha256").update(evidence).digest("hex"),
};

const timezoneId = "America/Los_Angeles";
test.use({ timezoneId });
test.beforeAll(() => requireSignedOperatorFixture());

async function captureReview(
  page: Page,
  info: TestInfo,
  name: string,
  subject: Locator,
  details: Locator[],
  currentTheme: "dark" | "light",
) {
  const nextTheme = currentTheme === "dark" ? "light" : "dark";
  for (const theme of [currentTheme, nextTheme]) {
    if (theme !== currentTheme) {
      await openPlatformAccount(page);
      await page
        .getByRole("button", {
          name: copy[
            theme === "light"
              ? "platform.theme.useLightLabel"
              : "platform.theme.useDarkLabel"
          ],
          exact: true,
        })
        .click();
      // The open account menu would cover the subject, which an in-viewport check cannot see.
      await page.keyboard.press("Escape");
      await expect(page.locator("#platform-account")).toBeHidden();
    }
    await expect(page.locator("#platform-main")).toHaveCSS(
      "color-scheme",
      theme,
    );
    await captureViewport(page, subject, details, {
      path: journeyCapturePath(name, info.project.name, theme, locale),
      animations: "disabled",
      caret: "hide",
      scale: "css",
    });
  }
}

for (const scenario of [
  {
    title: deletionReviewCaptureTitle,
    result: 201,
  },
  {
    title: "refreshes the receipt after a stale-version conflict",
    result: 409,
  },
  { title: "shows a denied review without recording a decision", result: 403 },
  {
    title:
      "reconciles a lost response with the original decision and no duplicate write",
    result: 502,
  },
] as const) {
  test(
    `Meta deletion review ${scenario.title}`,
    { tag: scenario.result === 502 ? "@tablet" : [] },
    async ({ page }, info) => {
      const origin = new URL(platformUrl!).origin;
      await page
        .context()
        .addCookies([{ name: "wasalx_locale", value: locale, url: origin }]);
      await page.clock.setFixedTime(new Date("2026-11-26T12:00:00.000Z"));

      let receipt = original;
      let reads = 0;
      let writes = 0;
      const attempts: {
        method: string;
        key: string | undefined;
        body: unknown;
        hasCsrf: boolean;
      }[] = [];
      await page.route(`**${listPath}`, (route) => {
        reads++;
        return route.fulfill({
          json: { items: [receipt], nextCursor: null, refusalAvailable: false },
        });
      });
      await page.route(`**${reviewPath}`, (route) => {
        const request = route.request();
        const attempt = {
          method: request.method(),
          key: request.headers()["idempotency-key"],
          body: request.postDataJSON(),
          hasCsrf: Boolean(request.headers()["x-wasalx-platform-csrf"]),
        };
        attempts.push(attempt);
        if (scenario.result === 409) {
          receipt = {
            ...original,
            state: "NEEDS_INFORMATION",
            version: original.version + 1,
          };
          return route.fulfill({
            status: 409,
            json: { error: "Receipt version changed" },
          });
        }
        if (scenario.result === 403) {
          return route.fulfill({
            status: 403,
            json: { error: "Review authority revoked" },
          });
        }
        const replay = attempts.length > 1 && attempt.key === attempts[0].key;
        if (!replay) {
          writes++;
          receipt = { ...receipt, state: "HELD", version: receipt.version + 1 };
          if (scenario.result === 502) {
            return route.fulfill({
              status: 502,
              json: { error: "Synthetic lost response" },
            });
          }
        }
        return route.fulfill({
          status: 201,
          json: {
            id: receipt.id,
            state: receipt.state,
            version: receipt.version,
          },
        });
      });

      await page.goto(`${origin}/platform#meta-deletion`);
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        locale === "ar" ? "rtl" : "ltr",
      );
      const panel = page.getByRole("main").locator("#meta-deletion");
      await expect(
        panel.getByRole("heading", {
          name: copy["platform.deletion.reviewTitle"],
        }),
      ).toBeVisible();
      const refresh = panel.getByRole("button", {
        name: copy["platform.deletion.refresh"],
        exact: true,
      });
      // Opening the place reads the list once; Refresh reads it again.
      await expect(panel.locator("article")).toContainText(
        copy["operatorTools.deletion.state.SCOPE_REVIEW_REQUIRED"],
      );
      expect(reads).toBe(1);
      await refresh.click();
      await expect.poll(() => reads).toBe(2);
      await expect(refresh).toBeEnabled();
      const displayTime = new Intl.DateTimeFormat(languageTag(locale), {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: timezoneId,
      }).format(new Date(original.receivedAt));
      await expect(panel.locator("article")).toContainText(displayTime);
      expect(reads).toBe(2);
      await panel
        .locator("article")
        .getByRole("button")
        .filter({ hasText: copy["operatorTools.review"] })
        .click();
      const disposition = panel.getByRole("combobox", {
        name: copy["platform.deletion.disposition"],
      });
      await disposition.selectOption("HELD");
      await panel.locator('input[type="file"]').setInputFiles({
        name: "scope-proof.txt",
        mimeType: "text/plain",
        buffer: evidence,
      });
      expect(attempts).toEqual([]);

      const save = panel.getByRole("button", {
        name: copy["platform.deletion.saveReview"],
        exact: true,
      });
      if (scenario.result === 201) {
        await captureReview(
          page,
          info,
          "platform-meta-deletion-before-review",
          disposition.locator("xpath=ancestor::form[1]"),
          [
            disposition,
            panel.getByText("scope-proof.txt", { exact: true }),
            save,
          ],
          "dark",
        );
      }
      const review = page.waitForResponse(
        (response) => new URL(response.url()).pathname === reviewPath,
      );
      await save.click();
      expect((await review).status()).toBe(scenario.result);
      expect(attempts).toEqual([
        {
          method: "POST",
          key: expect.stringMatching(/^[0-9a-f-]{36}$/u),
          body: decision,
          hasCsrf: true,
        },
      ]);

      if (scenario.result !== 201) {
        await expect(panel.getByRole("alert")).toHaveText(
          copy["platform.deletion.reviewFailed"],
        );
      }
      const reconcile = panel.getByRole("button", {
        name: copy["platform.deletion.retry"],
        exact: true,
      });
      if (scenario.result === 409) {
        await expect(save).toHaveCount(0);
        await expect(reconcile).toHaveCount(0);
        await expect(panel.locator("article")).toContainText(
          copy["operatorTools.deletion.state.NEEDS_INFORMATION"],
        );
        expect(reads).toBe(3);
        expect(writes).toBe(0);
        expect(attempts).toHaveLength(1);
        return;
      }
      if (scenario.result === 403) {
        await expect(reconcile).toHaveCount(0);
        await expect(
          panel.getByRole("button", {
            name: copy["platform.deletion.cancel"],
            exact: true,
          }),
        ).toBeEnabled();
        await expect(panel.locator("article")).toContainText(
          copy["operatorTools.deletion.state.SCOPE_REVIEW_REQUIRED"],
        );
        expect(writes).toBe(0);
        expect(attempts).toHaveLength(1);
        return;
      }
      if (scenario.result === 502) {
        // A refresh can observe the committed decision while the original submission remains pending.
        await expect(reconcile).toBeEnabled();
        await refresh.click();
        await expect(panel.locator("article")).toContainText(
          copy["operatorTools.deletion.state.HELD"],
        );
        expect(attempts).toHaveLength(1);
        expect(writes).toBe(1);
        await reconcile.click();
        await expect(reconcile).toHaveCount(0);
        expect(attempts).toEqual([attempts[0], attempts[0]]);
      }
      await expect(save).toHaveCount(0);
      await expect(panel.locator("article")).toContainText(
        copy["operatorTools.deletion.state.HELD"],
      );
      expect(writes).toBe(1);

      if (scenario.result === 201) {
        const row = panel.locator("article");
        await captureReview(
          page,
          info,
          "platform-meta-deletion-after-review",
          row,
          [
            row.getByText(copy["operatorTools.deletion.state.HELD"], {
              exact: true,
            }),
            row
              .getByRole("button")
              .filter({ hasText: copy["operatorTools.review"] }),
          ],
          "light",
        );
        await test.step("Load deletion receipts through row 201", async () => {
          const receipts = Array.from({ length: 201 }, (_, index) => ({
            ...original,
            id:
              "64000000-0000-4000-8000-" + String(index + 1).padStart(12, "0"),
            state: index === 200 ? "NEEDS_INFORMATION" : original.state,
          }));
          const cursors: (string | null)[] = [];
          await page.route(
            (url) => url.pathname === listPath,
            (route) => {
              const cursor = new URL(route.request().url()).searchParams.get(
                "cursor",
              );
              cursors.push(cursor);
              const offset = cursor
                ? receipts.findIndex((row) => row.id === cursor) + 1
                : 0;
              expect(Boolean(offset)).toBe(Boolean(cursor));
              return route.fulfill({
                json: {
                  items: receipts.slice(offset, offset + 100),
                  nextCursor: receipts[offset + 100]
                    ? receipts[offset + 99].id
                    : null,
                  refusalAvailable: false,
                },
              });
            },
          );
          await refresh.click();
          const articles = panel.locator("article");
          const more = panel.getByRole("button", {
            name: copy["platform.deletion.more"],
            exact: true,
          });
          for (const count of [100, 200]) {
            await expect(articles).toHaveCount(count);
            await more.click();
          }
          await expect(articles).toHaveCount(201);
          await expect(articles.last()).toContainText(
            copy["operatorTools.deletion.state.NEEDS_INFORMATION"],
          );
          await expect(more).toHaveCount(0);
          expect(cursors).toEqual([null, receipts[99].id, receipts[199].id]);
        });
      }
    },
  );
}

test(
  "Cancelling Meta deletion review sends no write and preserves the listed version",
  { tag: "@desktop-only" },
  async ({ page }) => {
    const origin = new URL(platformUrl!).origin;
    await page
      .context()
      .addCookies([{ name: "wasalx_locale", value: locale, url: origin }]);
    await page.clock.setFixedTime(new Date("2026-11-26T12:00:00.000Z"));
    await page.goto(`${origin}/platform#meta-deletion`);
    const panel = page.getByRole("main").locator("#meta-deletion");
    const button = (key: "refresh" | "saveReview" | "cancel") =>
      panel.getByRole("button", {
        name: copy[`platform.deletion.${key}`],
        exact: true,
      });
    const list = async () => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (value) => new URL(value.url()).pathname === listPath,
        ),
        button("refresh").click(),
      ]);
      expect(response.status()).toBe(200);
      return (await response.json()).items as (typeof original)[];
    };
    const listed = await list();
    const heldState = copy["operatorTools.deletion.state.HELD"];
    const row = panel.locator("article").filter({ hasText: heldState });
    const held = listed.filter(({ state }) => state === "HELD");
    expect(held).toHaveLength(1);
    expect(held[0].version).toBe(2);

    const reviewWrites: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        request.method() === "POST" &&
        path.startsWith(`${listPath}/`) &&
        path.endsWith("/review")
      ) {
        reviewWrites.push(path);
      }
    });
    await row
      .getByRole("button")
      .filter({ hasText: copy["operatorTools.review"] })
      .click();
    await panel
      .getByRole("combobox", { name: copy["platform.deletion.disposition"] })
      .selectOption("HELD");
    await panel
      .getByLabel(copy["platform.deletion.evidence"], { exact: true })
      .setInputFiles({
        name: "synthetic-cancelled-review.txt",
        mimeType: "text/plain",
        buffer: evidence,
      });
    await expect(button("saveReview")).toBeEnabled();
    await button("cancel").click();
    await expect(button("saveReview")).toHaveCount(0);
    const refreshed = await list();
    expect.soft(reviewWrites).toEqual([]);
    expect(refreshed.find(({ id }) => id === held[0].id)).toEqual(held[0]);
    await expect(row).toBeVisible();
    await expect(panel.getByRole("alert")).toHaveCount(0);
  },
);

registerPublicDeletionReceiptCaptures(locale);
