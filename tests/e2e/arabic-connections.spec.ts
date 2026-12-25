import { expect, test } from "@playwright/test";
import { arabicMessages } from "../../lib/i18n/messages/ar/index.ts";
import { expectAxeClean } from "../helpers/axe";
import {
  expectBackendError,
  installArabicHooks,
  open,
  role,
} from "./arabic-spec.fixture";
import { registerConnectionAccessJourneys } from "./connection-access.fixture";
import { registerConnectionFieldErrorJourneys } from "./connection-field-errors.fixture";
import { registerConnectionNotFoundJourneys } from "./connection-not-found.fixture";
import {
  registerConnectionRecoveryJourneys,
  registerConnectionTabletJourneys,
} from "./connection-recovery.fixture";
import { registerDialogFocusJourneys } from "./dialog-focus.fixture";

installArabicHooks();

test("Arabic data-service connections keep recovery and read-only states clear", async ({
  page,
}, testInfo) => {
  const canWrite = ["tenant_owner", "tenant_admin"].includes(role);
  const integrations = canWrite
    ? [
        {
          id: "87000000-0000-4000-8000-000000000020",
          provider: "NOTION",
          display_name: "Northstar المالية",
          binding_reference: "secret://configured",
          state: "CONNECTED",
          revision: 2,
        },
        {
          id: "87000000-0000-4000-8000-000000000021",
          provider: "NOTION",
          display_name: "مراجعة العمليات",
          binding_reference: null,
          state: "CONNECTING",
          revision: 1,
        },
        {
          id: "87000000-0000-4000-8000-000000000022",
          provider: "NOTION",
          display_name: "مساحة مؤرشفة",
          binding_reference: null,
          state: "REVOKED",
          revision: 1,
        },
      ]
    : [];
  await page.route("**/api/client-routing/integrations", async (route) => {
    await route.fulfill({ json: integrations });
  });
  await open(page, "connections");
  const connections = page.locator("#main-content").getByRole("region", {
    name: arabicMessages["routing.integrations.title"],
    exact: true,
  });
  await expect(
    connections.getByRole("heading", {
      level: 2,
      name: arabicMessages["routing.integrations.title"],
    }),
  ).toBeVisible();
  if (canWrite) {
    await expect(connections.locator("ul.data-connection-list")).toBeVisible();
    await expect(
      connections.locator(".data-connection-list bdi").first(),
    ).toHaveText("Northstar المالية");
    await expect(
      connections.getByText(arabicMessages["tenant.status.connecting"], {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      connections.getByText(arabicMessages["tenant.status.revoked"], {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      connections.getByRole("button", {
        name: "إعادة الاتصال: مراجعة العمليات",
      }),
    ).toBeVisible();
  } else {
    await expect(
      connections.getByText(
        arabicMessages["routing.integrations.emptyReadOnly"],
        {
          exact: true,
        },
      ),
    ).toBeVisible();
    await expect(
      connections.getByRole("button", {
        name: arabicMessages["routing.integrations.connectNotion"],
      }),
    ).toHaveCount(0);
  }
  if (testInfo.project.name === "mobile-390") {
    await page.locator("html").evaluate((element) => {
      element.style.fontSize = "200%";
    });
    const overflow = await connections.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    );
    expect(
      overflow,
      "Arabic data services must remain bounded at narrow 200% zoom",
    ).toBeLessThanOrEqual(1);
  }
  await expectAxeClean(page);
});

test("generic configuration dialogs are centered on desktop and rise from the bottom edge on a phone in RTL", async ({
  page,
}, testInfo) => {
  test.skip(
    !["tenant_owner", "tenant_admin"].includes(role),
    "writable desktop and mobile projects own modal geometry",
  );
  await open(page, "connections");
  await page
    .getByRole("button", {
      name: arabicMessages["tenant.connections.connect"],
      exact: true,
    })
    .click();
  const dialog = page.getByRole("dialog", {
    name: arabicMessages["tenant.setup.ariaLabel"],
  });
  await expect(dialog).toBeVisible();
  const geometry = await dialog
    .locator(":scope > .modal")
    .evaluate((surface) => {
      const bounds = surface.getBoundingClientRect();
      return {
        horizontalOffset: Math.abs(
          bounds.left + bounds.width / 2 - window.innerWidth / 2,
        ),
        verticalOffset: Math.abs(
          bounds.top + bounds.height / 2 - window.innerHeight / 2,
        ),
        top: bounds.top,
        bottomGap: Math.abs(window.innerHeight - bounds.bottom),
        sideGap: window.innerWidth - bounds.width,
      };
    });
  expect(geometry.horizontalOffset).toBeLessThanOrEqual(2);
  if (testInfo.project.name === "mobile-390") {
    expect(geometry.bottomGap).toBeLessThanOrEqual(1);
    expect(geometry.sideGap).toBeLessThanOrEqual(1);
    expect(geometry.top).toBeGreaterThanOrEqual(0);
  } else {
    expect(geometry.verticalOffset).toBeLessThanOrEqual(2);
  }
  await dialog
    .getByRole("button", { name: arabicMessages["tenant.setup.actions.close"] })
    .click();
  await expect(dialog).toBeHidden();
});

test("tall configuration dialog actions remain visible at short height and 200% zoom in RTL", async ({
  page,
}, testInfo) => {
  test.skip(
    role !== "tenant_owner" || testInfo.project.name !== "desktop",
    "one writable desktop role owns short-height modal geometry",
  );
  await page.setViewportSize({ width: 842, height: 520 });
  await open(page, "connections");
  await page.locator("html").evaluate((element) => {
    element.style.fontSize = "200%";
  });
  await page
    .getByRole("button", {
      name: arabicMessages["tenant.connections.connect"],
      exact: true,
    })
    .click();
  const dialog = page.getByRole("dialog", {
    name: arabicMessages["tenant.setup.ariaLabel"],
  });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("button", {
      name: arabicMessages["tenant.setup.actions.continue"],
      exact: true,
    }),
  ).toBeVisible();
  const geometry = await dialog
    .locator(":scope > .modal")
    .evaluate((surface) => {
      const footer = surface.querySelector<HTMLElement>(
        ":scope > .modal-actions",
      );
      if (!footer) throw new Error("The modal action footer is missing.");
      const surfaceBounds = surface.getBoundingClientRect();
      const footerBounds = footer.getBoundingClientRect();
      return {
        contentOverflows: surface.scrollHeight > surface.clientHeight,
        footerTop: footerBounds.top,
        footerBottom: footerBounds.bottom,
        surfaceTop: surfaceBounds.top,
        surfaceBottom: surfaceBounds.bottom,
        viewportBottom: window.innerHeight,
      };
    });
  expect(
    geometry.contentOverflows,
    "the regression viewport must exercise a tall modal",
  ).toBe(true);
  expect(geometry.footerTop).toBeGreaterThanOrEqual(geometry.surfaceTop - 1);
  expect(geometry.footerBottom).toBeLessThanOrEqual(geometry.surfaceBottom + 1);
  expect(geometry.footerBottom).toBeLessThanOrEqual(geometry.viewportBottom);
});

registerConnectionRecoveryJourneys("ar", role, open, expectBackendError);
registerConnectionAccessJourneys("ar", role, expectBackendError);
registerConnectionTabletJourneys("ar", role, open);
registerConnectionFieldErrorJourneys("ar", role, open, expectBackendError);
registerDialogFocusJourneys("ar", role, open, expectBackendError);
registerConnectionNotFoundJourneys("ar", role, expectBackendError);
