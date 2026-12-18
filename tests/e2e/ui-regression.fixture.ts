import { expect, type Locator, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales";
import { getMessages } from "../../lib/i18n/messages/index";
import { formatNumber } from "../../lib/i18n/format.ts";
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

// DESIGN.md: at least 44 x 44 px on a coarse pointer, inside the 390 px phone viewport.
export async function expectTouchTarget(target: Locator) {
  const box = await readyBoundingBox(target);
  expect(box).not.toBeNull();
  const { x, width, height } = box!;
  expect(width).toBeGreaterThanOrEqual(44);
  expect(height).toBeGreaterThanOrEqual(44);
  expect(x).toBeGreaterThanOrEqual(0);
  expect(x + width).toBeLessThanOrEqual(390);
}

// #1514: a button drawn over a field's inline end (such as a combobox clear button) meets the
// touch target, stays inside the field's box and leaves the field's text area uncovered.
export async function expectFieldEndButton(field: Locator, button: Locator) {
  await expectTouchTarget(button);
  const geometry = await field.evaluate((input, target) => {
    const style = getComputedStyle(input);
    const box = input.getBoundingClientRect();
    const hit = target!.getBoundingClientRect();
    const px = (value: string) => Number.parseFloat(value) || 0;
    return {
      field: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
      button: { left: hit.left, right: hit.right, top: hit.top, bottom: hit.bottom },
      textStart: box.left + px(style.borderLeftWidth) + px(style.paddingLeft),
      textEnd: box.right - px(style.borderRightWidth) - px(style.paddingRight),
    };
  }, await button.elementHandle());
  const { field: outer, button: inner, textStart, textEnd } = geometry;
  expect(inner.left, JSON.stringify(geometry)).toBeGreaterThanOrEqual(outer.left - 0.5);
  expect(inner.right, JSON.stringify(geometry)).toBeLessThanOrEqual(outer.right + 0.5);
  expect(inner.top, JSON.stringify(geometry)).toBeGreaterThanOrEqual(outer.top - 0.5);
  expect(inner.bottom, JSON.stringify(geometry)).toBeLessThanOrEqual(outer.bottom + 0.5);
  expect(inner.right <= textStart + 0.5 || inner.left >= textEnd - 0.5, JSON.stringify(geometry)).toBe(true);
}

// #1514: a tenant-text field and the control around it take the direction the HTML dir="auto" algorithm gives
// the value (a probe input with the same value is the oracle), and an empty field follows the page direction.
export async function expectValueDirection(field: Locator) {
  const directions = await field.evaluate((input) => {
    const value = (input as HTMLInputElement).value;
    const probe = document.createElement("input");
    probe.dir = "auto";
    probe.value = value;
    probe.style.display = "none";
    document.body.appendChild(probe);
    const expected = value ? getComputedStyle(probe).direction : getComputedStyle(document.documentElement).direction;
    probe.remove();
    return {
      value,
      expected,
      field: getComputedStyle(input).direction,
      control: getComputedStyle(input.parentElement!).direction,
    };
  });
  expect(directions.field, JSON.stringify(directions)).toBe(directions.expected);
  expect(directions.control, JSON.stringify(directions)).toBe(directions.expected);
}

// #1514: the 28 px tablet rail pin keeps a centred 44 x 44 hit area inside the 72 px rail that covers no other control.
export async function expectRailPinHitArea(pin: Locator) {
  await expect(pin).toBeVisible();
  const geometry = await pin.evaluate((element) => {
    const rail = element.closest(".sidebar")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const area = { left: x - 22, right: x + 22, top: y - 22, bottom: y + 22 };
    const lands = ([pointX, pointY]: number[]) => {
      const target = document.elementFromPoint(pointX!, pointY!);
      return target !== null && (target === element || element.contains(target));
    };
    const corners = [[x, y], [x - 21, y - 21], [x + 21, y - 21], [x - 21, y + 21], [x + 21, y + 21]];
    const covered = [...document.querySelectorAll("a[href],button,input,select,textarea,summary,[tabindex]:not([tabindex='-1'])")]
      .filter((other) => other !== element && !element.contains(other) && !other.contains(element))
      .filter((other) => {
        const r = other.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left < area.right && r.right > area.left && r.top < area.bottom && r.bottom > area.top;
      })
      .map((other) => other.outerHTML.slice(0, 120));
    return { rail: { left: rail.left, right: rail.right, width: rail.width }, area, landed: corners.map(lands), covered };
  });
  expect(Math.round(geometry.rail.width)).toBe(72);
  expect(geometry.area.left, JSON.stringify(geometry)).toBeGreaterThanOrEqual(geometry.rail.left - 0.5);
  expect(geometry.area.right, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.rail.right + 0.5);
  expect(geometry.landed, JSON.stringify(geometry)).toEqual([true, true, true, true, true]);
  expect(geometry.covered).toEqual([]);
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
  const colors = await forcedColorsPalette(page);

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

  await open(page, "connections");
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
  await expect(dialog.getByText(t("tenant.setup.name.help", { max: formatNumber(100, locale) }), { exact: true })).toBeVisible();
}
