import { expect, type Locator, type Page } from "@playwright/test";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";

export async function keyboardFocus(target: Locator) {
  // Select keyboard modality before focusing controls that are far apart.
  await target.page().keyboard.press("Tab");
  await target.focus();
  await expect(target).toBeFocused();
  const ring = await target.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      visible: element.matches(":focus-visible"),
      style: style.outlineStyle,
      width: parseFloat(style.outlineWidth),
      color: style.outlineColor,
    };
  });
  expect(ring.visible).toBe(true);
  expect(ring.style).toBe("solid");
  expect(ring.width).toBeGreaterThanOrEqual(2);
  expect(ring.color).not.toMatch(/^(transparent|rgba\(.*?, 0\))$/u);
  return ring.color;
}

export async function expectTouchTarget(target: Locator) {
  const box = await readyBoundingBox(target);
  expect(box).not.toBeNull();
  const { x, width, height } = box!;
  expect(width).toBeGreaterThanOrEqual(24);
  expect(height).toBeGreaterThanOrEqual(44);
  expect(x).toBeGreaterThanOrEqual(0);
  expect(x + width).toBeLessThanOrEqual(390);
}

export async function expectArabicMobileFit(scope: Locator) {
  await expect(scope).toBeVisible();
  const layout = await scope.evaluate(async (element) => {
    await document.fonts.ready;
    const root = document.documentElement;
    return {
      language: root.lang,
      direction: getComputedStyle(element).direction,
      coarse: matchMedia("(any-pointer: coarse)").matches,
      viewport: root.clientWidth,
      overflow: {
        page: root.scrollWidth - root.clientWidth,
        scope: element.scrollWidth - element.clientWidth,
      },
    };
  });
  expect(layout).toMatchObject({
    language: "ar",
    direction: "rtl",
    coarse: true,
    viewport: 390,
  });
  expect(layout.overflow).toEqual({ page: 0, scope: 0 });
}

export async function verifyPortalForcedColors(
  page: Page,
  open: (page: Page, view: string) => Promise<void>,
) {
  await page.emulateMedia({ forcedColors: "active" });
  await open(page, "inbox");
  const colors = await page.evaluate(() => {
    if (!matchMedia("(forced-colors: active)").matches) {
      throw new Error("Expected Chromium forced colors");
    }
    const probe = document.createElement("span");
    probe.style.forcedColorAdjust = "none";
    document.body.appendChild(probe);
    const palette = Object.fromEntries(
      ["Highlight", "HighlightText", "Canvas", "CanvasText", "GrayText"].map(
        (name) => {
          probe.style.color = name;
          return [name, getComputedStyle(probe).color];
        },
      ),
    );
    probe.remove();
    return palette;
  });

  const primary = page.getByRole("navigation", { name: "Primary navigation" });
  const inbox = primary.getByRole("link", { name: "Inbox", exact: true });
  const overview = primary.getByRole("link", { name: "Overview", exact: true });
  const tabs = page.getByRole("navigation", { name: "Conversation workspace" });
  const selected = tabs.getByRole("button", { pressed: true });
  const unselected = tabs.getByRole("button", { pressed: false });
  await expect(inbox).toHaveAttribute("aria-current", "page");
  for (const [active, inactive] of [
    [inbox, overview],
    [selected, unselected],
  ]) {
    await expect(active).toHaveCSS("background-color", colors.Highlight);
    await expect(active).toHaveCSS("color", colors.HighlightText);
    await expect(inactive).not.toHaveCSS("background-color", colors.Highlight);
  }
  expect(await keyboardFocus(inbox)).toBe(colors.Highlight);
  expect(await keyboardFocus(selected)).toBe(colors.HighlightText);
  await expect(selected).toHaveCSS("outline-offset", "-4px");

  await open(page, "groups");
  const automation = page.locator("button.switch");
  const on = automation.and(
    page.getByRole("button", { name: /Riyadh .* Last mile/u, pressed: true }),
  );
  const off = automation.and(
    page.getByRole("button", { name: /VIP customers/u, pressed: false }),
  );
  await expect(on).toBeEnabled();
  await expect(on).toHaveCSS("background-color", colors.Highlight);
  await expect(on).toHaveCSS("border-top-color", colors.Highlight);
  await expect(on.locator("span")).toHaveCSS(
    "background-color",
    colors.HighlightText,
  );
  await expect(off).toBeDisabled();
  await expect(off).toHaveCSS("background-color", colors.Canvas);
  await expect(off).toHaveCSS("border-top-color", colors.GrayText);
  await expect(off.locator("span")).toHaveCSS(
    "background-color",
    colors.GrayText,
  );
  expect(await keyboardFocus(on)).toBe(colors.Highlight);

  await page
    .getByRole("button", { name: "Connect number", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  const surface = dialog.locator(":scope > .modal");
  await expect(surface).toHaveCSS("border-top-color", colors.CanvasText);
  await expect(surface).toHaveCSS("border-top-style", "solid");
  await expect(surface).toHaveCSS("box-shadow", "none");
  const close = dialog.locator(".modal-head > button");
  expect(await keyboardFocus(close)).toBe(colors.Highlight);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}
