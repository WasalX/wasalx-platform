import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";

/** Focus is on a visible control or result, never on the page body. */
export async function expectFocusOn(page: Page, target: Locator) {
  await expect(target).toBeFocused();
  await expect(target).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        document.activeElement !== null &&
        document.activeElement !== document.body &&
        document.activeElement !== document.documentElement,
    ),
  ).toBe(true);
}

/**
 * Runs `button` from the keyboard while its answer is held (#1529): it keeps focus, says
 * it is busy and sends once. `settled` then checks the result after the answer arrives.
 */
export async function runHeldAction(
  page: Page,
  button: Locator,
  {
    path,
    method = "POST",
    from = button,
    respond = (route) => route.fallback(),
    settled,
  }: {
    path: string | RegExp;
    method?: string;
    /** A field whose Enter submits the form. */
    from?: Locator;
    respond?: (route: Route) => Promise<void>;
    settled: () => Promise<void>;
  },
) {
  let requests = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const matches = (url: URL) =>
    typeof path === "string" ? url.pathname === path : path.test(url.pathname);
  const hold = async (route: Route) => {
    if (route.request().method() !== method) return route.fallback();
    requests++;
    await held;
    return respond(route);
  };
  // An earlier load of the same path must be answered first, or it is the one held.
  await expect(button).toBeVisible();
  await expect(button).toBeEnabled();
  await page.route(matches, hold);
  try {
    await pressWhenReady(from, "Enter");
    await expect.poll(() => requests).toBe(1);
    await expectFocusOn(page, button);
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    await button.dispatchEvent("click");
    await expectFocusOn(page, button);
  } finally {
    release();
  }
  await settled();
  expect(requests).toBe(1);
  await page.unroute(matches, hold);
}
