import { expect, test } from "@playwright/test";
import { arabicTenantMessages } from "../../lib/i18n/messages/ar/tenant";
import { englishTenantMessages } from "../../lib/i18n/messages/en/tenant";
import { can, isTenantRole } from "../../lib/tenant-permissions";
import { waitForTenantView } from "./tenant-view-ready";

const requestedRole = process.env.WASALX_E2E_ROLE ?? "tenant_owner";
const role = isTenantRole(requestedRole) ? requestedRole : null;
const locale = process.env.WASALX_E2E_LOCALE ?? "en";
const messages: Readonly<Record<string, string>> =
  locale === "ar" ? arabicTenantMessages : englishTenantMessages;

// The Connections view loads on demand (#1429) and vinext links a lazy module's
// stylesheet only with its chunk. Holding every client chunk leaves only the
// server HTML, its stylesheets and React's inline stream scripts, which is what
// the operator sees at first paint.
test("a direct Connections load paints the Meta cost panel styled and keeps it in place after hydration", async ({
  page,
}) => {
  expect(role, `${requestedRole} is a tenant role`).not.toBeNull();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let heldChunks = 0;
  await page.route("**/_next/static/chunks/**", async (route) => {
    heldChunks++;
    await released;
    await route.continue();
  });

  await page.goto("/app?view=connections", { waitUntil: "commit" });
  const summary = page.locator("#main-content details > summary:visible", {
    hasText: messages["cost.title"],
  });

  if (!can(role!, "billing:read")) {
    release();
    const workspace = await waitForTenantView(page, "connections");
    await expect(
      workspace.locator("details > summary", {
        hasText: messages["cost.title"],
      }),
    ).toHaveCount(0);
    expect(errors).toEqual([]);
    return;
  }

  await expect(summary).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => heldChunks).toBeGreaterThan(0);
  const panelStyle = () =>
    summary.evaluate((node) => {
      const details = getComputedStyle(node.parentElement!);
      return {
        borderStyle: details.borderTopStyle,
        borderWidth: details.borderTopWidth,
        radius: details.borderTopLeftRadius,
        padding: getComputedStyle(node).paddingTop,
      };
    });
  const firstPaint = await panelStyle();
  expect(firstPaint.borderStyle).toBe("solid");
  expect(firstPaint.borderWidth).toBe("1px");
  expect(firstPaint.radius).not.toBe("0px");
  expect(firstPaint.padding).not.toBe("0px");
  // The panel's own box must not change; its page offset follows the rows above it.
  const box = async (locator: typeof summary) => {
    const rect = await locator.evaluate((node) =>
      node.parentElement!.getBoundingClientRect().toJSON(),
    );
    return { x: rect.x, width: rect.width, height: rect.height };
  };
  const before = await box(summary);

  release();
  const workspace = await waitForTenantView(page, "connections");
  const hydrated = workspace.locator("details > summary", {
    hasText: messages["cost.title"],
  });
  await expect(hydrated).toBeVisible();
  expect(await box(hydrated)).toEqual(before);
  expect(
    await hydrated.evaluate(
      (node) => getComputedStyle(node.parentElement!).borderTopStyle,
    ),
  ).toBe(firstPaint.borderStyle);
  expect(errors).toEqual([]);
});
