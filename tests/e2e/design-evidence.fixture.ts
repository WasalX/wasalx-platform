import { closeAccount, openAccount } from "./shell";
import { openSettingsSection, tenantWorkspace } from "./tenant-view-ready";
import { readyBoundingBox } from "../helpers/browser-readiness.mjs";
import {
  expect,
  type Locator,
  type Page,
  type Route,
  type TestInfo,
} from "@playwright/test";
import { formatNativeDateValue } from "../../lib/i18n/format";
import { getMessages } from "../../lib/i18n/messages";
import { listPageResponse } from "../../lib/list-page.ts";
import { LIST_CURSOR_HEADER } from "../../packages/core/src/list-page.ts";
import { journeyCapturePath } from "./journey-captures.mjs";
import { frameDateFields } from "./native-date-frame";
import { captureViewport } from "./viewport-capture";
import { captureTableAtTablet } from "./tablet-table-capture";

// Whether each element is set in the mono font.
const usesMono = (target: Locator) =>
  target.evaluateAll((elements) =>
    elements.map((element) =>
      /mono/iu.test(getComputedStyle(element).fontFamily),
    ),
  );

// A native date field repeats its value once below it in the page locale, as its description (#1445, DESIGN.md Inputs).
// A field with help text is described by the help first, then the value line (#1480).
async function expectNativeDateValue(
  page: Page,
  field: Locator,
  locale: "en" | "ar",
  help?: string,
) {
  const value = await field.inputValue();
  expect(value).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  const line = formatNativeDateValue(value, "date", locale);
  expect(line).toMatch(locale === "ar" ? /[٠-٩]/u : /\d/u);
  await expect(field).toHaveAccessibleDescription(
    help ? `${help} ${line}` : line,
  );
  const ids = (await field.getAttribute("aria-describedby"))!.split(" ");
  expect(ids).toHaveLength(help ? 2 : 1);
  const shown = page.locator(`[id="${ids.at(-1)}"]`);
  await expect(shown).toHaveText(line);
  return shown;
}

// Interface labels use the sans stack, which is the Arabic font under [lang="ar"], and Arabic letters keep joined (DESIGN.md Typography).
export async function expectInterfaceFont(
  locale: "en" | "ar",
  targets: Record<string, Locator>,
) {
  for (const [name, target] of Object.entries(targets)) {
    const fonts = await target.evaluateAll((elements) =>
      elements.map((element) => {
        const style = getComputedStyle(element);
        return { family: style.fontFamily, spacing: style.letterSpacing };
      }),
    );
    expect(fonts.length, name).toBeGreaterThan(0);
    for (const font of fonts) {
      expect(font.family, name).not.toMatch(/mono/iu);
      if (locale === "ar") {
        expect(font.family, name).toMatch(/Noto Sans Arabic/u);
        expect(font.spacing, name).toBe("normal");
      }
    }
  }
}

// Each matched element whose text spans more than one line, by the tops of its text boxes. An element whose text
// draws no box (hidden or empty) is reported too, so it cannot pass as a single line.
const wrappedText = (target: Locator) =>
  target.evaluateAll((elements) =>
    elements.flatMap((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const rects = [...range.getClientRects()].filter(
        (rect) => rect.width > 0,
      );
      if (!rects.length)
        return [`${element.outerHTML.slice(0, 80)} draws no text`];
      const tops = rects.map((rect) => rect.top);
      const lineHeight = Math.min(...rects.map((rect) => rect.height));
      return Math.max(...tops) - Math.min(...tops) > lineHeight / 2
        ? [(element as HTMLElement).innerText]
        : [];
    }),
  );

// Every element `target` matches renders on one line, except those whose text is listed in `wraps`. It first
// requires at least one match, so a selector that matches nothing fails instead of passing on an empty list. A short
// seeded value may fit on one line even without its rule, so unless `wraps` lists allowed wraps, each element must
// also compute `nowrap`: removing the rule then fails however much room the column has.
async function expectSingleLine(
  target: Locator,
  label: string,
  wraps: string[] = [],
) {
  expect(await target.count(), `${label} matches no element`).toBeGreaterThan(
    0,
  );
  expect(await wrappedText(target), `${label} wraps`).toEqual(wraps);
  if (wraps.length) return;
  for (const mode of await target.evaluateAll((elements) =>
    elements.map((element) => {
      const style = getComputedStyle(element);
      return style.getPropertyValue("text-wrap-mode") || style.whiteSpace;
    }),
  ))
    expect(mode, `${label} keeps one line by rule`).toBe("nowrap");
}

// For each tenant free-text element: its cap, whether it lays out as a block, and the width and overflow of each box
// that holds it. The enclosing table cell (or card cell) is always measured, because an inline element reports zero
// widths; the element itself is measured too wherever it is a block. Self-contained, so a browser can run it.
export function measureFreeTextCells(elements: Element[]) {
  return elements.map((element) => {
    const style = getComputedStyle(element);
    const block = style.display !== "inline";
    const cell = element.closest("td");
    return {
      cap: style.maxWidth,
      block,
      boxes: [cell, ...(block ? [element] : [])].map((box) => ({
        name: box === cell ? "cell" : "element",
        width: box?.clientWidth ?? 0,
        overflow: box ? box.scrollWidth - box.clientWidth : 0,
      })),
    };
  });
}

// Tables stack into cards at 760 px and below (`@media(max-width:760px)` in app/globals.css). The table rules each
// check expects follow from the current viewport width, not the project name, so a rule moved to another breakpoint
// fails at whichever width the check runs.
const STACKED_MAX_WIDTH = 760;
const stackedAt = (page: Page) =>
  page.viewportSize()!.width <= STACKED_MAX_WIDTH;

// Tenant free text in a table cell keeps its ink inside its cell. Above 760 px it is capped (a block with a max
// width); on a card at 760 px and below it has no cap and wraps across the card (DESIGN.md "Tables"). Every measured
// box must be laid out (a width above 0), so a box that is not drawn cannot pass the overflow comparison.
export async function expectFreeTextCells(
  page: Page,
  target: Locator,
  label: string,
) {
  expect(await target.count(), `${label} matches no element`).toBeGreaterThan(
    0,
  );
  const stacked = stackedAt(page);
  for (const cell of await target.evaluateAll(measureFreeTextCells)) {
    if (stacked) expect(cell.cap, `${label} is capped on a card`).toBe("none");
    else {
      expect(cell.cap, `${label} has a width cap`).not.toBe("none");
      expect(
        cell.block,
        `${label} lays out as a block, so its cap applies`,
      ).toBe(true);
    }
    for (const box of cell.boxes) {
      expect(box.width, `${label} ${box.name} is laid out`).toBeGreaterThan(0);
      expect(
        box.overflow,
        `${label} overflows its ${box.name}`,
      ).toBeLessThanOrEqual(1);
    }
  }
}

// Each long free-text value that `target` matches wraps onto two or more lines spaced at `--wx-line-height-default`
// (font size times the token), at every width. An inline value on a phone card takes its line spacing from its parent,
// so a parent left at `normal` (which follows the font, looser in Arabic) fails here.
export async function expectTokenLineSpacing(target: Locator, label: string) {
  expect(await target.count(), `${label} matches no element`).toBeGreaterThan(
    0,
  );
  for (const value of await target.evaluateAll((elements) =>
    elements.map((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const tops = [...range.getClientRects()]
        .filter((rect) => rect.width > 0)
        .map((rect) => rect.top)
        .sort((a, b) => a - b)
        .filter((top, index, all) => index === 0 || top - all[index - 1] > 0.5);
      const token = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--wx-line-height-default",
        ),
      );
      return {
        lines: tops.length,
        expected: parseFloat(getComputedStyle(element).fontSize) * token,
        spacings: tops.slice(1).map((top, index) => top - tops[index]),
      };
    }),
  )) {
    expect(value.lines, `${label} wraps onto several lines`).toBeGreaterThan(1);
    expect(
      value.expected,
      `${label} has the line-height token`,
    ).toBeGreaterThan(0);
    for (const spacing of value.spacings)
      expect(
        Math.abs(spacing - value.expected),
        `${label} line spacing ${spacing}px, token ${value.expected}px`,
      ).toBeLessThanOrEqual(1);
  }
}

// Stubs a list endpoint from the page it really returns, read and rebuilt with the app's own paging contract (a bare
// JSON array, with the next cursor in a header), so the stub cannot drift from the shape the app reads.
export async function fulfillListPage(
  route: Route,
  change: (items: Record<string, unknown>[]) => void,
) {
  const response = await route.fetch();
  if (!response.ok()) return route.fulfill({ response });
  const items = (await response.json()) as Record<string, unknown>[];
  change(items);
  const page = listPageResponse({
    items,
    next_cursor: response.headers()[LIST_CURSOR_HEADER.toLowerCase()] ?? null,
  });
  await route.fulfill({
    status: response.status(),
    headers: Object.fromEntries(page.headers),
    body: await page.text(),
  });
}

// Before a table capture: each key cell (status, primary value, row actions) is wholly on screen, every relative
// time stays on one line, and on a phone neither the table nor the page scrolls sideways, so a stacked card that
// breaks fails (#1458). Above 760 px each `desktopSingleLine` selector (such as row actions) stays on one line.
export async function expectTableKeyCellsOnScreen(
  page: Page,
  name: string,
  region: Locator,
  keyCells: Locator[],
  desktopSingleLine: string[] = [],
) {
  for (const cell of keyCells)
    await expect(cell, `${name} key cell`).toBeInViewport({ ratio: 1 });
  await expectSingleLine(region.locator("tbody time"), `${name} relative time`);
  if (!stackedAt(page))
    for (const selector of desktopSingleLine)
      await expectSingleLine(region.locator(selector), `${name} ${selector}`);
  if (!stackedAt(page)) return;
  const overflow = await region.evaluate((element) => ({
    width: element.clientWidth,
    table: element.scrollWidth - element.clientWidth,
    page:
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  }));
  expect(overflow.width, `${name} table region is laid out`).toBeGreaterThan(0);
  expect(overflow.table, `${name} table scrolls sideways`).toBeLessThanOrEqual(
    1,
  );
  expect(overflow.page, `${name} page scrolls sideways`).toBeLessThanOrEqual(1);
}

export async function captureTenantDesign(
  page: Page,
  testInfo: TestInfo,
  locale: "en" | "ar",
  open: (page: Page, view: string) => Promise<void>,
) {
  const messages = getMessages(locale);
  const groupName = "Riyadh \u00b7 Field team";
  const pausedGroupName = "VIP customers";
  const pausedRow = page
    .getByRole("row")
    .filter({ has: page.getByText(pausedGroupName, { exact: true }) });
  const ready = {
    inbox: page.getByText(messages["inboxList.empty"], { exact: true }),
    cases: page.getByRole("row", { name: /1234567890.*10382/u }),
    settings: page.getByRole("region", {
      name: messages["tenant.settings.sections.general"],
      exact: true,
    }),
    groups: page.getByRole("row").filter({
      has: page.getByText(groupName, { exact: true }),
    }),
  };
  await open(page, "overview");
  for (const theme of ["dark", "light"]) {
    const capture = (
      name: string,
      subject: Locator,
      details: Locator[] = [],
      viewport = testInfo.project.name,
    ) =>
      captureViewport(page, subject, details, {
        path: journeyCapturePath(name, viewport, theme, locale),
        animations: "disabled",
      });
    await page.evaluate(
      (value) => localStorage.setItem("wasalx.theme", value),
      theme,
    );
    for (const view of [
      "overview",
      "inbox",
      "cases",
      "settings",
      "groups",
    ] as const) {
      await open(page, view);
      if (view !== "overview") await expect(ready[view]).toBeVisible();
      if (view === "overview") {
        // The search and notification buttons draw shared line icons, never text glyphs.
        for (const button of [
          page.getByRole("button", {
            name: messages["shell.search"],
            exact: true,
          }),
          page.locator(".notification-center > button"),
        ]) {
          await expect(
            button.locator('svg.marketing-icon[aria-hidden="true"]'),
          ).toHaveCount(1);
          await expect(button).toHaveText("");
        }
      }
      if (view === "settings") {
        await expect(
          ready.settings.getByRole("textbox", {
            name: messages["tenant.settings.general.name"],
            exact: true,
          }),
        ).toHaveValue("Northstar Services");
        await expect(
          page.locator('section[aria-labelledby="mailboxes-heading"]'),
          "Customer email lives in its own Settings section, not detached below General",
        ).toHaveCount(0);
        await expect(ready.settings.locator("#workspace-slug")).toHaveCSS(
          "direction",
          "ltr",
        );
        // The short name opens nothing, so it is not shown as a web address.
        await expect(ready.settings).not.toContainText("wasalx.app/");
        await expect(page.locator('button b[dir="auto"]')).toHaveCSS(
          "direction",
          "ltr",
        );
      }
      if (view === "groups") {
        const table = page
          .locator(".table-scroll")
          .filter({ has: ready.groups });
        const selectVisible = messages["tenant.group.selection.selectVisible"];
        const selectLabel = table
          .locator("thead label")
          .getByText(selectVisible, { exact: true });
        // One fixed name per switch; only aria-pressed carries its state (WCAG 4.1.2).
        const switchName = (name: string) =>
          messages["tenant.group.automationNamed"].replace("{name}", name);
        const toggle = ready.groups.getByRole("button", {
          name: switchName(groupName),
          exact: true,
        });
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        const pausedToggle = pausedRow.getByRole("button", {
          name: switchName(pausedGroupName),
          exact: true,
        });
        await expect(pausedToggle).toHaveAttribute("aria-pressed", "false");
        const bulkCheckbox = table.getByRole("checkbox", {
          name: selectVisible,
          exact: true,
        });
        const rowCheckbox = ready.groups.getByRole("checkbox", {
          name: messages["tenant.group.selection.selectNamed"].replace(
            "{name}",
            groupName,
          ),
          exact: true,
        });
        await expect(bulkCheckbox).not.toBeChecked();
        const minimumTarget = testInfo.project.name === "mobile-390" ? 44 : 24;
        for (const checkbox of [bulkCheckbox, rowCheckbox]) {
          const label = checkbox.locator("xpath=ancestor::label[1]");
          await expect(label).toBeVisible();
          const box = (await readyBoundingBox(label))!;
          expect(box.width).toBeGreaterThanOrEqual(minimumTarget);
          expect(box.height).toBeGreaterThanOrEqual(minimumTarget);
        }
        const cellCaption = (button: Locator) =>
          button.evaluate(
            (element) =>
              getComputedStyle(element.closest("td")!, "::before").content,
          );
        const caption = await cellCaption(toggle);
        if (testInfo.project.name === "mobile-390") {
          // Beside its warning note the paused switch keeps its full 42 x 24 track.
          await pausedToggle.scrollIntoViewIfNeeded();
          const pausedBox = (await readyBoundingBox(pausedToggle))!;
          expect(pausedBox.width).toBeCloseTo(42, 0);
          expect(pausedBox.height).toBeCloseTo(24, 0);
          // Phone captions name the state, not the toast event; the empty alt text keeps them out of the
          // accessibility tree because each switch's aria-pressed already announces that state.
          const stateCaption = (key: keyof typeof messages) =>
            `"${messages[key]}" / ""`;
          expect.soft(caption).toBe(stateCaption("tenant.group.state.active"));
          const pausedCaption = await cellCaption(pausedToggle);
          expect
            .soft(pausedCaption)
            .toBe(stateCaption("tenant.group.state.paused"));
          await expect(selectLabel).toBeVisible();
          await selectLabel.click();
          const clearVisible = messages["tenant.group.selection.clearVisible"];
          await expect(
            table.getByRole("checkbox", { name: clearVisible, exact: true }),
          ).toBeChecked();
          await expect(rowCheckbox).toBeChecked();
          const clearLabel = table
            .locator("thead label")
            .getByText(clearVisible, { exact: true });
          await clearLabel.click();
          await expect(
            table.getByRole("checkbox", { name: selectVisible, exact: true }),
          ).not.toBeChecked();
          await expect(rowCheckbox).not.toBeChecked();
        } else {
          expect(caption).toBe("none");
          await expect(selectLabel).toBeHidden();
          await expect(
            table.getByRole("columnheader", {
              name: messages["tenant.group.columns.active"],
              exact: true,
            }),
          ).toBeVisible();
        }
        // A chip is one pill that holds its whole label and stays inside its cell, at every width.
        const spilledChips = await table
          .locator("td [data-hue]")
          .evaluateAll((tags) =>
            tags
              .filter((tag) => {
                const box = tag.getBoundingClientRect();
                const cell = tag.closest("td")!.getBoundingClientRect();
                return (
                  tag.getClientRects().length !== 1 ||
                  [tag, ...tag.querySelectorAll("bdi")].some(
                    (part) => part.scrollWidth > part.clientWidth + 1,
                  ) ||
                  box.left < cell.left - 1 ||
                  box.right > cell.right + 1
                );
              })
              .map((tag) => (tag as HTMLElement).innerText),
          );
        expect(spilledChips).toEqual([]);
        if (testInfo.project.name === "mobile-390") {
          // Phones stack each group into a card with no sideways scroll; Configure stands
          // beside the name at the inline end and the switch on the last row, in both directions.
          const cards = await table.evaluate((region) => ({
            overflow: region.scrollWidth - region.clientWidth,
            rows: [...region.querySelectorAll("tbody tr")]
              .filter((row) => row.querySelector(".switch"))
              .map((row) => {
                const style = getComputedStyle(row);
                const box = row.getBoundingClientRect();
                const control = row
                  .querySelector(".group-activation-control")!
                  .getBoundingClientRect();
                const action = row
                  .querySelector(".group-row-action button")!
                  .getBoundingClientRect();
                const name = row
                  .querySelector("td b")!
                  .getBoundingClientRect();
                const details = [...row.querySelectorAll("td [data-hue]")].map(
                  (detail) => detail.getBoundingClientRect(),
                );
                return {
                  grid: style.display === "grid",
                  besideName:
                    action.top < name.bottom && name.top < action.bottom,
                  lastRow:
                    control.top >= action.bottom - 1 &&
                    details.every(
                      (detail) =>
                        control.top >= detail.bottom ||
                        control.left >= detail.right ||
                        control.right <= detail.left,
                    ),
                  gap:
                    style.direction === "rtl"
                      ? action.left - box.left - parseFloat(style.paddingLeft)
                      : box.right -
                        parseFloat(style.paddingRight) -
                        action.right,
                };
              }),
          }));
          expect(cards.overflow).toBeLessThanOrEqual(0);
          expect(cards.rows.length).toBeGreaterThan(0);
          for (const card of cards.rows) {
            expect(card).toMatchObject({
              grid: true,
              besideName: true,
              lastRow: true,
            });
            expect(Math.abs(card.gap)).toBeLessThanOrEqual(1);
          }
        }
      }
      await expect(page.locator('[data-application-ready="true"]')).toHaveClass(
        `theme-${theme}`,
      );
      if (view === "overview") {
        // Initials avatars are interface marks, not copyable values, so they follow the locale sans stack.
        await expectInterfaceFont(locale, {
          accountAvatar: page
            .getByRole("button", {
              name: messages["shell.account"],
              exact: true,
            })
            .locator("span")
            .first(),
        });
        await openAccount(page);
        await expect(page.locator(".workspace-avatar")).toBeVisible();
        await expectInterfaceFont(locale, {
          workspaceAvatar: page.locator(".workspace-avatar"),
        });
        await closeAccount(page);
      }
      if (view === "overview" || view === "cases") {
        // Durations, states and counts use the interface font; mono is only for values an operator copies.
        const counts =
          view === "overview"
            ? [tenantWorkspace(page).locator("dl dd > b")]
            : [
                ready.cases.locator("time"),
                page
                  .getByRole("group", {
                    name: messages["cases.filter.label"],
                    exact: true,
                  })
                  .getByRole("button"),
              ];
        for (const target of counts) {
          const mono = await usesMono(target);
          expect(mono.length).toBeGreaterThan(0);
          expect(mono).not.toContain(true);
        }
      }
      if (view === "cases") {
        const references = await usesMono(ready.cases.locator(".mono"));
        expect(references.length).toBeGreaterThan(0);
        expect(references).not.toContain(false);
        const casesRegion = page
          .locator(".table-scroll")
          .filter({ has: ready.cases });
        const caseState = ready.cases.locator("td").nth(3).locator("span");
        const caseAction = ready.cases.getByRole("button", {
          name: messages["cases.action.start"],
        });
        await expectTableKeyCellsOnScreen(page, "tenant-cases", casesRegion, [
          caseState,
          caseAction,
        ]);
        if (testInfo.project.name === "mobile-390") {
          const cardCheck = await ready.cases.evaluate((row) => {
            const style = getComputedStyle(row);
            const box = row.getBoundingClientRect();
            const badge = row
              .querySelector("td:nth-child(4) span")!
              .getBoundingClientRect();
            const gap =
              style.direction === "rtl"
                ? badge.left - box.left - parseFloat(style.paddingLeft)
                : box.right - parseFloat(style.paddingRight) - badge.right;
            return { display: style.display, gap };
          });
          expect(cardCheck.display).toBe("grid");
          expect(Math.abs(cardCheck.gap)).toBeLessThanOrEqual(1);
        }
      }
      if (view === "cases" || view === "groups") {
        // A visible table header band spans its whole scroll wrapper between its insets, with no empty scrollbar gutter at the inline end.
        // Phone cards keep their header row only for screen readers, clipped to 1 px.
        const shortfalls = await page
          .locator(".table-scroll")
          .evaluateAll((wrappers) =>
            wrappers.flatMap((wrapper) => {
              const head = wrapper.querySelector("thead");
              if (!head || head.getBoundingClientRect().height <= 1) return [];
              return [
                wrapper.getBoundingClientRect().width -
                  2 * parseFloat(getComputedStyle(wrapper).paddingLeft) -
                  head.querySelector("tr")!.getBoundingClientRect().width,
              ];
            }),
          );
        if (testInfo.project.name === "desktop")
          expect(shortfalls.length).toBeGreaterThan(0);
        for (const shortfall of shortfalls)
          expect(shortfall).toBeLessThanOrEqual(1);
      }
      if (view === "groups") {
        // The list filter shortcut hint shows "/" while Ctrl+K opens the global Quick-Jump palette.
        const hint = page.locator(".search kbd");
        await expect(hint).toHaveText("/");
        await expectInterfaceFont(locale, { hint });
        // The input can shrink, so it never pushes the hint out of the search box.
        await expect(page.locator(".search input")).toHaveCSS(
          "min-width",
          "0px",
        );
        if (testInfo.project.name === "mobile-390") {
          // A touch phone has no shortcut key, so the hint is hidden in both languages.
          await expect(hint).toBeHidden();
          // The select-all bar above the cards is one plain strip between the card's insets, closed by a line.
          const bar = await page
            .locator(".table-scroll")
            .filter({ has: ready.groups })
            .locator("thead tr")
            .evaluate((row) => ({
              gap:
                row.closest(".table-scroll")!.clientWidth -
                2 *
                  parseFloat(
                    getComputedStyle(row.closest(".table-scroll")!).paddingLeft,
                  ) -
                row.getBoundingClientRect().width,
              line: [
                getComputedStyle(row).borderBottomWidth,
                ...[...row.children].map(
                  (cell) => getComputedStyle(cell).borderBottomWidth,
                ),
                getComputedStyle(
                  row.closest("table")!.querySelector("tbody tr")!,
                ).borderTopWidth,
              ].some((width) => parseFloat(width) >= 1),
              bar: getComputedStyle(row).backgroundColor,
              cell: getComputedStyle(row.querySelector("th.select-column")!)
                .backgroundColor,
            }));
          expect(Math.abs(bar.gap)).toBeLessThanOrEqual(1);
          expect(bar.line).toBe(true);
          expect(bar.bar).toBe(bar.cell);
        } else {
          // The hint sits whole inside the search box at its inline end, in both directions.
          const [box, key] = await Promise.all(
            [page.locator(".search"), hint].map(
              async (target) => (await readyBoundingBox(target))!,
            ),
          );
          expect(key.x).toBeGreaterThanOrEqual(box.x);
          expect(key.x + key.width).toBeLessThanOrEqual(box.x + box.width);
          const [left, right] = [
            key.x - box.x,
            box.x + box.width - key.x - key.width,
          ];
          const [startGap, endGap] =
            locale === "ar" ? [right, left] : [left, right];
          expect(endGap).toBeLessThan(startGap);
        }
      }
      const screen = view === "overview" ? "shell" : view;
      await capture(
        `tenant-${screen}`,
        view === "overview"
          ? tenantWorkspace(page).locator("h1")
          : ready[view],
      );
      if (view === "cases" || view === "groups") {
        await captureTableAtTablet(page, testInfo, {
          name: `tenant-${screen}`,
          theme,
          locale,
          region: page.getByRole("table").filter({ has: ready[view] }),
        });
      }
      if (view === "groups" && testInfo.project.name === "mobile-390") {
        await capture("tenant-groups-paused", pausedRow, [
          pausedRow.getByRole("button", {
            name: messages["tenant.group.automationNamed"].replace(
              "{name}",
              pausedGroupName,
            ),
            exact: true,
          }),
        ]);
      }
      if (view === "overview" && testInfo.project.name === "desktop") {
        const desktopViewport = page.viewportSize()!;
        await page.setViewportSize({ width: 390, height: 844 });
        const places = page.getByRole("navigation", {
          name: messages["tenant.navigation.primary"],
          exact: true,
        });
        await expect(places).toBeVisible();
        await capture("tenant-shell-menu-open", places, [], "mobile-390");
        // WCAG 2.4.11: a control that Tab reaches below the fold is never left under the fixed bottom bar.
        const parked = await page.evaluate(() => {
          scrollTo(0, 0);
          // Home fits one screen, so its content starts below the fold here; the cleanup below puts it back.
          document.getElementById("main-content")!.style.paddingTop = "100vh";
          const focusable = [
            ...document.querySelectorAll<HTMLElement>(
              "a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex='-1'])",
            ),
          ].filter((element) => element.getClientRects().length > 0);
          const index = focusable.findIndex(
            (element) => element.getBoundingClientRect().top > innerHeight,
          );
          if (index < 1)
            return `no control below the fold (index ${index} of ${focusable.length})`;
          const target = focusable[index]!;
          target.dataset.focusProbe = "";
          // Scroll room on a short page (en); the cleanup below removes it before the next capture.
          document.body.style.paddingBottom = "100vh";
          focusable[index - 1]!.focus({ preventScroll: true });
          // Park the target 8 px above the viewport end, where only scroll padding moves it clear of the bar.
          scrollBy(0, target.getBoundingClientRect().bottom - innerHeight + 8);
          const gap = innerHeight - target.getBoundingClientRect().bottom;
          return Math.abs(gap - 8) <= 1
            ? "parked"
            : `target parked ${gap} above the end`;
        });
        expect(parked).toBe("parked");
        await page.keyboard.press("Tab");
        const probe = page.locator("[data-focus-probe]");
        await expect(probe).toBeFocused();
        const [bar, focused] = await Promise.all(
          [places, probe].map(
            async (target) => (await readyBoundingBox(target))!,
          ),
        );
        expect(focused.y + focused.height).toBeLessThanOrEqual(bar.y);
        await probe.evaluate((element) => {
          element.removeAttribute("data-focus-probe");
          element.blur();
          document.body.style.removeProperty("padding-bottom");
          document
            .getElementById("main-content")!
            .style.removeProperty("padding-top");
          scrollTo(0, 0);
        });
        await page.setViewportSize({ width: 820, height: 1_180 });
        await expect(places).toHaveCSS("width", "820px");
        await capture(
          "tenant-shell-collapsed-rail",
          places,
          [tenantWorkspace(page).locator("h1")],
          "tablet-820",
        );
        await page.setViewportSize(desktopViewport);
      }
      if (view === "settings") {
        const general = (await readyBoundingBox(ready.settings))!;
        // A tenant may type a scope value up to 512 characters (#1458). Each privacy table gets one more row, copied
        // from a seeded one, with a long readback (and, for the hold, a long reason), so the frames prove a long value
        // wraps inside its cap while the row's status and actions stay on screen.
        // Its last part is one 64-character run with no break opportunity, wider than a 390 px card, so only the
        // wrap rule keeps it inside its cell.
        const longReadback =
          "CUSTOMER-ESCALATION-2026-11-RIYADH-LASTMILE-000123-9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08";
        const longRows = [
          [
            "/api/privacy/holds",
            (row: Record<string, unknown>) => row.state === "ACTIVE",
            {
              reason: `Escalation hold for ${longReadback} pending regulator review`,
            },
          ],
          [
            "/api/privacy/requests",
            (row: Record<string, unknown>) => row.scope_value === "ABC1234567",
            {},
          ],
        ] as const;
        const addLongRow =
          (
            pick: (row: Record<string, unknown>) => boolean,
            extra: Record<string, unknown>,
          ) =>
          async (route: Route) => {
            if (route.request().method() !== "GET") return route.fallback();
            await fulfillListPage(route, (items) => {
              const index = items.findIndex(pick);
              if (index >= 0)
                items.splice(index + 1, 0, {
                  ...items[index],
                  id: `${String(items[index].id)}-long`,
                  scope_type: "REFERENCE",
                  scope_value: longReadback,
                  ...extra,
                });
            });
          };
        const longRowRoutes = longRows.map(
          ([path, pick, extra]) =>
            [
              (url: URL) => url.pathname === path,
              addLongRow(pick, extra),
            ] as const,
        );
        for (const [match, handler] of longRowRoutes)
          await page.route(match, handler);
        const privacy = await openSettingsSection(page, "privacy");
        await expect(
          privacy.getByRole("heading", {
            name: messages["tenant.privacy.requests.title"],
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.locator('section[aria-labelledby="mailboxes-heading"]'),
        ).toHaveCount(0);
        const panel = (await readyBoundingBox(privacy))!;
        // Every Settings section fills the same column, so General is as wide as Privacy & retention.
        expect(Math.abs(general.x - panel.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(general.width - panel.width)).toBeLessThanOrEqual(1);
        await capture("tenant-settings-privacy", privacy);
        // Each privacy list keeps a seeded row's and the long row's status and actions on screen, and a long value wraps
        // inside its row, never the page.
        for (const [name, title, rowText, actions] of [
          [
            "tenant-settings-privacy-holds",
            "tenant.privacy.holds.title",
            "Active customer dispute and evidence-preservation request",
            ["tenant.privacy.action.release"],
          ],
          [
            "tenant-settings-privacy-requests",
            "tenant.privacy.requests.title",
            "ABC1234567",
            ["tenant.privacy.action.download"],
          ],
        ] as const) {
          const section = privacy.getByRole("region", {
            name: messages[title],
            exact: true,
          });
          const rows = [rowText, longReadback].map((text) =>
            section.getByRole("listitem").filter({ hasText: text }),
          );
          const rowRules = async () => {
            const width = page.viewportSize()!.width;
            for (const row of rows) {
              await row.scrollIntoViewIfNeeded();
              const box = (await readyBoundingBox(row))!;
              expect(
                await row.evaluate(
                  (element) => element.scrollWidth - element.clientWidth,
                ),
                `${name} row overflow`,
              ).toBeLessThanOrEqual(1);
              for (const action of actions) {
                const button = row.getByRole("button", {
                  name: messages[action],
                  exact: true,
                });
                await expect(button).toBeInViewport({ ratio: 1 });
                const control = (await readyBoundingBox(button))!;
                expect(control.x).toBeGreaterThanOrEqual(
                  Math.max(0, box.x - 1),
                );
                expect(control.x + control.width).toBeLessThanOrEqual(
                  Math.min(width, box.x + box.width + 1),
                );
              }
              await expectSingleLine(row.locator("time"), `${name} time`);
            }
            await expectTokenLineSpacing(
              rows[1]!
                .locator(".privacy-readback")
                .filter({ hasText: longReadback }),
              `${name} long value`,
            );
            expect(
              await page.evaluate(
                () =>
                  document.documentElement.scrollWidth -
                  document.documentElement.clientWidth,
              ),
              `${name} page scrolls sideways`,
            ).toBeLessThanOrEqual(1);
          };
          await rowRules();
          await capture(name, rows[1]!, [rows[0]!]);
          if (testInfo.project.name === "desktop") {
            const size = page.viewportSize()!;
            await page.setViewportSize({ width: 820, height: 1_180 });
            await rowRules();
            if (name === "tenant-settings-privacy-requests")
              await capture(
                "tenant-settings-privacy-requests-narrow",
                rows[1]!,
                [rows[0]!],
                "tablet-820",
              );
            await page.setViewportSize(size);
          }
        }
        for (const [match, handler] of longRowRoutes)
          await page.unroute(match, handler);
        await privacy
          .getByRole("button", {
            name: messages["tenant.privacy.action.createHold"],
          })
          .click();
        const hold = page.getByRole("dialog", {
          name: messages["tenant.privacy.holdDialog.title"],
          exact: true,
        });
        const expiryName = messages["tenant.privacy.holdDialog.optionalExpiry"];
        const expiryHelp = messages["tenant.privacy.holdDialog.expiryHelp"];
        const expiry = hold.getByLabel(expiryName, { exact: true });
        // The field's name is its label alone; its help text is the description, not part of the name (#1480).
        await expect(expiry).toHaveAccessibleName(expiryName);
        // An empty field shows only its own help text, never a placeholder date.
        await expect(expiry).toHaveValue("");
        await expect(expiry).toHaveAccessibleDescription(expiryHelp);
        await expect(hold.locator(".native-date-value")).toHaveCount(0);
        await expiry.fill((await expiry.getAttribute("min"))!);
        await expect(expiry).toHaveAccessibleName(expiryName);
        const expiryLine = await expectNativeDateValue(
          page,
          expiry,
          locale,
          expiryHelp,
        );
        // The input and its value line are both whole in the frame (ratio 1).
        await frameDateFields(expiryLine.locator(".."), [expiry, expiryLine]);
        await capture("tenant-privacy-hold-expiry", expiryLine, [expiry]);
        // Clearing the only change leaves a clean draft, so the dialog closes without a discard prompt.
        await expiry.fill("");
        await expect(hold.locator(".native-date-value")).toHaveCount(0);
        await expect(expiry).toHaveAccessibleDescription(expiryHelp);
        await hold
          .getByRole("button", {
            name: messages["tenant.privacy.holdDialog.closeAria"],
            exact: true,
          })
          .click();
        await expect(hold).toHaveCount(0);
        const mailboxPanel = await openSettingsSection(page, "mailboxes");
        const mailbox = mailboxPanel.locator(
          'section[aria-labelledby="mailboxes-heading"]',
        );
        await expect(
          mailbox.getByText(messages["mailboxes.empty"], { exact: true }),
        ).toBeVisible();
        const [card, note] = await Promise.all(
          [
            mailbox,
            mailbox.getByText(messages["mailboxes.empty"], { exact: true }),
          ].map(async (target) => (await readyBoundingBox(target))!),
        );
        expect(Math.abs(card.x - general.x)).toBeLessThanOrEqual(1);
        expect(
          Math.abs(card.x + card.width - general.x - general.width),
        ).toBeLessThanOrEqual(1);
        expect(note.x - card.x).toBeGreaterThanOrEqual(12);
        expect(
          card.x + card.width - note.x - note.width,
        ).toBeGreaterThanOrEqual(12);
        const emptyNote = mailbox.getByText(messages["mailboxes.empty"], {
          exact: true,
        });
        await capture("tenant-settings-mailboxes", mailbox, [emptyNote]);
        await expect(emptyNote, "whole empty note").toBeInViewport({ ratio: 1 });
        await openSettingsSection(page, "general");
        await expect(ready.settings).toBeVisible();
      }
    }
    await open(page, "audit");
    await tenantWorkspace(page)
      .locator("#page-actions")
      .getByRole("button", {
        name: messages["tenant.audit.export.open"],
        exact: true,
      })
      .click();
    const auditExport = page.getByRole("dialog", {
      name: messages["tenant.audit.export.title"],
      exact: true,
    });
    const exportParts: Locator[] = [];
    for (const key of [
      "tenant.audit.export.from",
      "tenant.audit.export.through",
    ] as const) {
      const field = auditExport.getByLabel(messages[key], { exact: true });
      exportParts.push(field, await expectNativeDateValue(page, field, locale));
    }
    // Both inputs and both value lines are whole in the frame (ratio 1).
    await frameDateFields(
      auditExport.locator(".audit-export-fields"),
      exportParts,
    );
    await capture(
      "tenant-audit-export",
      exportParts[3],
      exportParts.slice(0, 3),
    );
    await auditExport
      .getByRole("button", {
        name: messages["tenant.audit.export.close"],
        exact: true,
      })
      .click();
    await expect(auditExport).toHaveCount(0);
  }
}

export async function verifyRuleModalLabels(
  page: Page,
  testInfo: TestInfo,
  locale: "en" | "ar",
) {
  const messages: Readonly<Record<string, string>> = getMessages(locale);
  const t = (key: string) => messages[`tenant.rules.${key}`]!;
  await page
    .getByRole("button", { name: t("new") })
    .first()
    .click();
  const dialog = page.getByRole("region", {
    name: messages["library.rule.newTitle"]!,
    exact: true,
  });
  await expect(dialog).toHaveCSS("direction", locale === "ar" ? "rtl" : "ltr");
  for (const label of [
    "modal.name",
    "modal.matcherType",
    "teamPolicy",
    "modal.digitLength",
    "modal.representativeMessage",
  ]) {
    // Steps are regions named by their headings, so ask for the field itself.
    await expect(
      dialog
        .getByLabel(t(label), { exact: label === "modal.name" })
        .and(dialog.locator("input, select, textarea")),
    ).toBeVisible();
  }
  const matcher = dialog.getByRole("combobox", {
    name: t("modal.matcherType"),
    exact: true,
  });
  await matcher.selectOption("prefix_length");
  await expect(
    dialog.getByRole("textbox", { name: t("modal.prefix"), exact: true }),
  ).toBeVisible();
  await matcher.selectOption("advanced");
  await expect(
    dialog.getByRole("textbox", { name: t("modal.safeExpression") }),
  ).toBeVisible();
  await dialog.getByRole("switch", { name: t("command.enable") }).check();
  await expect(
    dialog.getByRole("combobox", { name: t("command.action") }),
  ).toBeVisible();
  for (const label of [
    "modal.literalPattern",
    "command.inputKey",
    "command.inputValue",
    "command.successReply",
    "command.failureReply",
  ]) {
    await expect(
      dialog.getByLabel(t(label)).and(dialog.locator("input, select, textarea")),
    ).toBeVisible();
  }
  // The two fields sit in different steps; a phone shows one step at a time, so each gets its own picture.
  const action = dialog.getByRole("combobox", { name: t("command.action") });
  const phone = testInfo.project.name === "mobile-390";
  await testInfo.attach(`rule-modal-${locale}-${testInfo.project.name}`, {
    body: await captureViewport(page, matcher, phone ? [] : [action], {
      animations: "disabled",
    }),
    contentType: "image/png",
  });
  if (phone)
    await testInfo.attach(`rule-modal-action-${locale}-mobile-390`, {
      body: await captureViewport(page, action, [], { animations: "disabled" }),
      contentType: "image/png",
    });
  await dialog
    .getByRole("button", { name: messages["library.rule.back"]!, exact: true })
    .click();
  await dialog
    .getByRole("button", {
      name: messages["tenant.dialog.discard.confirm"]!,
      exact: true,
    })
    .click();
  await expect(dialog).toHaveCount(0);
  await verifyRuleVersionRows(page, locale, t);
}

async function verifyRuleVersionRows(
  page: Page,
  locale: "en" | "ar",
  t: (key: string) => string,
) {
  // Cover every Arabic plural category without creating or changing any rule sets.
  const examples = [
    { count: 1, en: "1 rule", ar: "قاعدة واحدة" },
    { count: 0, en: "0 rules", ar: "لا توجد قواعد" },
    { count: 2, en: "2 rules", ar: "قاعدتان" },
    { count: 3, en: "3 rules", ar: "٣ قواعد" },
    { count: 11, en: "11 rules", ar: "١١ قاعدة" },
    { count: 100, en: "100 rules", ar: "١٠٠ قاعدة" },
  ];
  const versions = examples.map(({ count }, index) => ({
    id: `version-${index}`,
    family_id: "references",
    name: "References",
    // The last version is long enough to outgrow the chip's minimum width.
    version: index === examples.length - 1 ? 1_000 : index + 1,
    revision: 2,
    state: index === 0 ? "ACTIVE" : "DRAFT",
    rules: Array.from({ length: count }, (_, i) => ({
      name: `Reference ${i + 1}`,
    })),
  }));
  await page.route(
    (url) => url.pathname === "/api/rule-sets",
    (route) => route.fulfill({ json: versions }),
    { times: 1 },
  );
  await page
    .getByRole("button", { name: t("compareVersions"), exact: true })
    .click();
  const history = page.getByRole("dialog", {
    name: t("governance.title"),
    exact: true,
  });
  const rows = history.locator(".rule-version-list > article");
  await expect(rows).toHaveCount(examples.length);
  await expect(
    history.getByRole("button", { name: t("actions.refresh"), exact: true }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const chips = rows.locator(".rule-version-number");
  await expect(chips.first()).toHaveText(locale === "ar" ? "إ١" : "v1");
  await expect(chips.last()).toHaveText(locale === "ar" ? "إ١٬٠٠٠" : "v1,000");
  await expectSingleLine(chips, "Rule version");
  const revision = locale === "ar" ? "تحديث ٢" : "update 2";
  await expect(rows.locator("small")).toHaveText(
    examples.map((example) => `${example[locale]} · ${revision}`),
  );
  const overflowing = await history
    .locator("button, .rule-version-number")
    .evaluateAll((elements) =>
      elements
        .filter((element) => element.scrollWidth > element.clientWidth)
        .map((element) => element.textContent),
    );
  expect(overflowing, "Rule history labels must fit").toEqual([]);
}
