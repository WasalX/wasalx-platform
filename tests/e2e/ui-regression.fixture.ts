import { expect, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { createTranslator } from "../../lib/i18n/translate";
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
  locale: Locale = "en",
) {
  const t = createTranslator(getMessages(locale));
  await page.emulateMedia({ forcedColors: "active" });
  await open(page, "inbox");
  const colors = await forcedColorsPalette(page);

  const primary = page.getByRole("navigation", { name: t("tenant.navigation.primary") });
  const inbox = primary.getByRole("link", { name: t("inbox.title"), exact: true });
  const overview = primary.getByRole("link", { name: t("tenant.navigation.overview"), exact: true });
  const tabs = page.getByRole("navigation", { name: t("inbox.workspace") });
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

  await open(page, "connections");
  await page
    .getByRole("button", { name: t("tenant.connections.connect"), exact: true })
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

async function forcedColorsPalette(page: Page) {
  return page.evaluate(() => {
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
}

export async function verifyConnectionsProviderPickerForcedColors(
  page: Page,
  locale: Locale,
  open: (page: Page, view: string) => Promise<void>,
) {
  const t = createTranslator(getMessages(locale));
  const direction = locale === "ar" ? "rtl" : "ltr";
  await page.emulateMedia({ forcedColors: "active" });
  await open(page, "connections");
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  const colors = await forcedColorsPalette(page);

  await page.getByRole("button", { name: t("tenant.connections.connect"), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: t("tenant.setup.ariaLabel"), exact: true });
  const linked = dialog.getByRole("radio", { name: t("tenant.setup.providers.linkedTitle") });
  const meta = dialog.getByRole("radio", { name: t("tenant.setup.providers.metaTitle") });
  await dialog.getByRole("button", { name: t("tenant.setup.actions.close"), exact: true }).focus();

  for (const [key, selected, other] of [["Tab", linked, meta], ["ArrowDown", meta, linked]] as const) {
    await page.keyboard.press(key);
    await expect(selected).toBeFocused();
    const card = selected.locator("..");
    await expect(selected).toBeChecked();
    await expect(other).not.toBeChecked();
    await expect(card).toBeInViewport();
    await expect(card).toHaveCSS("direction", direction);
    await expect(card).toHaveCSS("background-color", colors.Highlight);
    await expect(card).toHaveCSS("border-top-color", colors.Highlight);
    await expect(card).toHaveCSS("color", colors.HighlightText);
    await expect(card.locator("small")).toHaveCSS("color", colors.HighlightText);
    await expect(card.locator("em")).toHaveCSS("color", colors.HighlightText);
    await expect(card.locator("i")).toHaveCSS("opacity", "1");
    await expect(card.locator(".provider-big")).toHaveCSS("border-top-color", colors.HighlightText);
    await expect(card).toHaveCSS("outline-style", "solid");
    await expect(card).toHaveCSS("outline-width", "2px");
    await expect(card).toHaveCSS("outline-color", colors.Highlight);
    await expect(card).toHaveCSS("outline-offset", "2px");
    await expect(other.locator("..")).not.toHaveCSS("background-color", colors.Highlight);
    await expect(other.locator("..")).toHaveCSS("outline-style", "none");
  }
  await expect(dialog.getByText(t("tenant.metaSignup.nameHelp"), { exact: true })).toBeVisible();
}
