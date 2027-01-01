import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { expect, test } from "@playwright/test";
import { getPublicMessages } from "../../lib/i18n/messages/public.ts";
import { arabic, locale } from "./public-site.fixture";

const copy = getPublicMessages(arabic ? "ar" : "en");
const pages = [
  ["/help", copy["public.help.title"]],
  ["/status", copy["public.status.title"]],
  ["/request-access", copy["public.request.title"]],
  ["/terms", copy["public.navigation.terms"]],
  ["/privacy", copy["public.navigation.privacy"]],
] as const;

test("every public page opens from the footer, fits the screen and passes the accessibility check", async ({
  page,
}) => {
  for (const [path, title] of pages) {
    await page.goto("/");
    await page
      .getByRole("navigation", { name: copy["public.navigation.footer"] })
      .locator(`a[href="${path}"]`)
      .click();
    await expect(
      page.getByRole("heading", { level: 1, name: title, exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${path}$`, "u"));
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      arabic ? "rtl" : "ltr",
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
      path,
    ).toBeLessThanOrEqual(0);
    for (const theme of ["light", "dark"]) {
      await expect(page.locator(".marketing-shell")).toHaveClass(
        new RegExp(`theme-${theme}`, "u"),
      );
      const { violations } = await (
        await axeOnReady(page)
      )
        .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
        .analyze();
      expect(
        violations.map(({ id, nodes }) => [
          id,
          nodes.map((node) => node.target),
        ]),
        `${path} ${theme}`,
      ).toEqual([]);
      await page.locator(".marketing-theme-toggle").click();
    }
  }
});

test("the legal pages show the default text with its date and no gap", async ({
  page,
}) => {
  for (const path of ["/terms", "/privacy"]) {
    await page.goto(path);
    await expect(page.locator("main p").first()).toContainText(
      arabic ? "٢٠٢٦" : "2026",
    );
    await expect(page.locator("main section").first()).toBeVisible();
    await expect(page.locator("main")).not.toContainText(/[[\]{}]/u);
    await expect(
      page.locator('meta[name="robots"][content*="noindex"]'),
    ).toHaveCount(0);
  }
});

test("the status page does not claim that unchecked services work", async ({
  page,
}) => {
  await page.goto("/status");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(
    copy["public.status.overall.unknown"],
  );
  await expect(
    page.getByText(copy["public.status.state.operational"], { exact: true }),
  ).toHaveCount(0);
});

test("public status reflects a component outage, monitoring and recovery with healthy probes", async ({
  page,
}) => {
  const headline = page.locator("#status-overall");
  const checks = page.locator('section[aria-labelledby="status-overall"]');
  const components = page.locator(
    'section[aria-labelledby="status-components"]',
  );
  const incidents = page.locator('section[aria-labelledby="status-incidents"]');
  try {
    for (const [statusPhase, overall] of [
      ["outage", "outage"],
      ["monitoring", "degraded"],
      ["recovered", "operational"],
    ] as const) {
      const reset = await page.request.post("/api/fixture/reset", {
        data: { statusPhase },
      });
      expect(reset.ok()).toBe(true);
      await page.goto("/status");
      await expect(page.locator("html")).toHaveAttribute(
        "dir",
        arabic ? "rtl" : "ltr",
      );
      await expect(headline).toHaveText(
        copy[`public.status.overall.${overall}`],
      );
      await expect(headline).toHaveAttribute("data-state", overall);
      await expect(
        checks.getByText(copy["public.status.state.operational"], {
          exact: true,
        }),
      ).toHaveCount(3);
      await expect(components).toContainText(
        arabic ? "تسليم الملفات" : "File delivery",
      );
      await expect(
        components.getByText(
          copy[
            statusPhase === "outage"
              ? "public.status.component.OUTAGE"
              : "public.status.component.OPERATIONAL"
          ],
          { exact: true },
        ),
      ).toBeVisible();
      if (statusPhase === "recovered") await expect(incidents).toHaveCount(0);
      else {
        await expect(incidents).toContainText(
          arabic ? "تأخر الملفات" : "Delayed files",
        );
        await expect(incidents).toContainText(
          copy[
            statusPhase === "outage"
              ? "public.status.incident.IDENTIFIED"
              : "public.status.incident.MONITORING"
          ],
        );
      }
      await expect(
        page.locator('section[aria-labelledby="status-maintenance"]'),
      ).toContainText(arabic ? "تحديث مجدول" : "Scheduled update");
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      ).toBeLessThanOrEqual(0);
    }
  } finally {
    expect((await page.request.post("/api/fixture/reset")).ok()).toBe(true);
  }
});

test("the request form corrects fields, keeps text after a failure and confirms receipt", async ({
  page,
}) => {
  const sent: Record<string, unknown>[] = [];
  let status = 503;
  await page.route("**/api/access-requests", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status, json: {} });
  });
  await page.goto("/request-access");
  const submit = page.getByRole("button", {
    name: copy["public.request.submit"],
  });
  const name = page.getByLabel(copy["public.request.fullName"]);
  await submit.click();
  await expect(name).toBeFocused();
  await expect(name).toHaveAccessibleDescription(
    copy["public.request.invalid.fullName"],
  );
  await expect(
    page.getByText(copy["public.request.invalid.teamSize"]),
  ).toBeVisible();
  expect(sent).toHaveLength(0);

  await name.fill(arabic ? "شخص تجريبي" : "Synthetic Person");
  await page
    .getByLabel(copy["public.request.email"])
    .fill("person@example.invalid");
  await page.getByLabel(copy["public.request.organization"]).fill("Example");
  await page.getByLabel(copy["public.request.teamSize"]).selectOption("6-20");
  await submit.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "contact@example.invalid" }),
  ).toBeVisible();
  await expect(
    page.getByLabel(copy["public.request.organization"]),
  ).toHaveValue("Example");
  status = 202;
  await submit.click();
  await expect(
    page.getByRole("heading", { name: copy["public.request.done"] }),
  ).toBeFocused();
  expect(sent.at(-1)).toMatchObject({
    email: "person@example.invalid",
    teamSize: "6-20",
    locale,
    website: "",
  });
});
