import { expect, type Page, type TestInfo } from "@playwright/test";
import { captureViewport } from "./viewport-capture";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages";

export async function verifyDeliveryTimelineKeyboardScroll(
  page: Page,
  testInfo: TestInfo,
  locale: Locale,
) {
  const messages = getMessages(locale);
  await page.locator("html").evaluate((element) => {
    element.style.fontSize = "200%";
  });
  await page.route("**/api/deliveries/*", async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const detail = await response.json();
    await route.fulfill({
      response,
      json: {
        ...detail,
        delivery_attempts: Array.from({ length: 8 }, (_, index) => ({
          ...detail.delivery_attempts[0],
          id: `fixture-attempt-${index + 1}`,
          attempt_number: index + 1,
        })),
      },
    });
  });
  await page
    .getByRole("button", {
      name: messages["tenant.deliveries.actions.inspect"],
      exact: true,
    })
    .first()
    .click();
  const title = messages["tenant.deliveries.detail.title"];
  const drawer = page.getByRole("dialog", { name: title });
  const body = drawer.getByRole("region", { name: title, exact: true });
  await expect(body).toBeVisible();
  const geometry = await body.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
  expect(geometry.scrollHeight).toBeGreaterThan(geometry.clientHeight);
  const close = drawer.getByRole("button", {
    name: messages["tenant.deliveries.detail.close"],
  });
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(body).toBeFocused();

  const top = await body.evaluate((element) => element.scrollTop);
  expect(
    geometry.scrollHeight - geometry.clientHeight - top,
    "ArrowDown needs room to scroll",
  ).toBeGreaterThan(1);
  // Register in the browser before the key press so even an immediate scrollend is captured.
  const scroll = await body.evaluateHandle((element, start) => {
    const controller = new AbortController();
    const ended = new Promise<void>((resolve) => {
      element.addEventListener(
        "scrollend",
        (event) => {
          if (event.target === element && element.scrollTop > start) resolve();
        },
        { signal: controller.signal },
      );
    });
    return { ended, controller };
  }, top);
  try {
    await page.keyboard.press("ArrowDown");
    await expect
      .poll(() => body.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(top);
    await scroll.evaluate(({ ended }) => ended);
  } finally {
    await scroll.evaluate(({ controller }) => controller.abort());
    await scroll.dispose();
  }

  await page.keyboard.press("End");
  await expect
    .poll(
      () =>
        body.evaluate((element) =>
          Math.abs(
            element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        ),
      { message: "End scrolls the delivery timeline to the bottom" },
    )
    .toBeLessThanOrEqual(1);
  await expect(body.locator(":scope > section").last()).toBeInViewport();
  await testInfo.attach("delivery-timeline-keyboard", {
    body: await captureViewport(page, body.locator(":scope > section").last()),
    contentType: "image/png",
  });
}
