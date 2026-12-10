import { expect, test, type Locator, type Page } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { readStableLayout } from "../helpers/browser-readiness.mjs";
import { journeyCapturePath } from "./journey-captures.mjs";
import { captureViewport } from "./viewport-capture";
import { expectFreeTextCells, expectTableKeyCellsOnScreen, expectTokenLineSpacing, fulfillListPage } from "./design-evidence.fixture";

// Status badges keep their dot on the label's line in every slot.
async function expectInlineBadgeDots(page: Page) {
  const dropped = await page.locator(".status").evaluateAll((badges) =>
    badges.filter((badge) => {
      const dot = badge.querySelector("i")?.getBoundingClientRect();
      const box = badge.getBoundingClientRect();
      return dot && Math.abs(dot.top + dot.height / 2 - (box.top + box.height / 2)) > 2;
    }).length,
  );
  expect(dropped).toBe(0);
}

const routingSingleLineFields =
  ".routing-editor select:visible, .routing-editor input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]):visible";

// Read the painted text of each filled single-line field from the original full-page PNG, inside the border and clear of a native arrow.
async function routingFieldInk(page: Page, png: Buffer) {
  return page.locator(routingSingleLineFields).evaluateAll(async (elements, encoded) => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const fields = elements.flatMap(element => {
      const value =
        element instanceof HTMLSelectElement ? element.selectedOptions[0]?.label
        : element instanceof HTMLInputElement ? element.value
        : undefined;
      if (!value) return [];
      const box = element.getBoundingClientRect();
      const rtl = getComputedStyle(element).direction === "rtl";
      const x = Math.ceil(box.left + scrollX) + (rtl ? 24 : 8);
      const y = Math.ceil(box.top + scrollY) + 2;
      canvas.width = Math.floor(box.right + scrollX) - (rtl ? 8 : 24) - x;
      canvas.height = Math.floor(box.bottom + scrollY) - 2 - y;
      ctx.drawImage(image, x, y, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
      const pixels = new Uint32Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
      let inkRows = 0;
      for (let offset = 0; offset < pixels.length; offset += canvas.width) {
        const row = pixels.subarray(offset, offset + canvas.width);
        if (row.some(pixel => pixel !== row[0])) inkRows++;
      }
      return [{ value, height: box.height, inkRows }];
    });
    image.close();
    return fields;
  }, png.toString("base64"));
}

export function registerOperationsScreenshots(locale: "en" | "ar") {
  const messages = getMessages(locale);
  const deliveryRow = (page: Page) =>
    page.getByRole("row", { name: /Riyadh · Last mile/u });
  const routingEditor = (page: Page) =>
    page.getByRole("heading", {
      name: messages["routing.editor.title"],
      exact: true,
    });
  const screens = [
    {
      area: "workflow-automation",
      view: "automation",
      state: "edit",
      listReady: (page: Page) =>
        page
          .locator("#bot-panel-flows .bot-version-list")
          .getByRole("button", { name: /Customer care/u, pressed: true }),
      open: (page: Page) =>
        page.getByRole("button", {
          name: messages["bot.flows.new"],
          exact: true,
        }),
      detailReady: (page: Page) =>
        page.getByRole("region", { name: messages["bot.canvas.region"], exact: true }),
      detailElements: (graph: Locator) => [graph.locator(".workflow-graph-node").first(),
        graph.getByLabel(messages["bot.canvas.minimap"], { exact: true })],
      editorHeading: (page: Page) =>
        page.getByRole("heading", {
          name: messages["bot.editor.title"],
          exact: true,
        }),
    },
    {
      area: "client-routing",
      view: "routing",
      state: "edit",
      listReady: (page: Page) =>
        page
          .getByRole("region", {
            name: messages["routing.clients.tableLabel"],
            exact: true,
          })
          .getByText("Acme Logistics", { exact: true }),
      open: (page: Page) =>
        page.getByRole("button", {
          name: messages["routing.versions.new"],
          exact: true,
        }),
      detailReady: routingEditor,
      editorHeading: routingEditor,
    },
    {
      area: "message-delivery",
      view: "deliveries",
      state: "detail",
      listReady: deliveryRow,
      open: (page: Page) =>
        deliveryRow(page).getByRole("button", {
          name: messages["tenant.deliveries.actions.inspect"],
          exact: true,
        }),
      detailReady: (page: Page) =>
        page
          .getByRole("dialog", {
            name: messages["tenant.deliveries.detail.title"],
            exact: true,
          })
          .getByRole("heading", {
            name: messages["tenant.deliveries.detail.currentState"],
            exact: true,
          }),
    },
  ];

  for (const screen of screens) {
    // Playwright gives each theme its own storage so a saved draft cannot carry over.
    for (const theme of ["dark", "light"] as const) {
      test(`Owner captures ${screen.area} in ${theme}`, async ({
        page,
      }, testInfo) => {
        const application = page.locator('[data-application-ready="true"]');
        // A tenant names its groups and connections (#1458). The review queue gets one more item, copied from the first,
        // whose context is a group name ending in a 64-character run with no break opportunity, wider than a 390 px card,
        // so only the wrap rule keeps it inside its cell.
        const longContext = "Escalations-9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08";
        if (screen.area === "message-delivery") {
          // The added item is open, so it joins the first page of the full and open lists, and the open count from the
          // summary counts it too: the Operator review count and the open items listed stay equal.
          await page.route(
            (url) =>
              url.pathname === "/api/reviews" &&
              !url.searchParams.has("cursor") &&
              [null, "OPEN"].includes(url.searchParams.get("state")),
            (route) =>
              route.request().method() !== "GET"
                ? route.fallback()
                : fulfillListPage(route, (items) => {
                    if (items.length)
                      items.unshift({ ...items[0], id: `${String(items[0].id)}-long`, state: "OPEN", group_name: longContext });
                  }),
          );
          await page.route((url) => url.pathname === "/api/reviews/summary", async (route) => {
            if (route.request().method() !== "GET") return route.fallback();
            const response = await route.fetch();
            if (!response.ok()) return route.fulfill({ response });
            const summary = (await response.json()) as { open: number };
            await route.fulfill({ response, json: { ...summary, open: summary.open + 1 } });
          });
        }
        await page.goto(`/app?view=${screen.view}`);
        await expect(application).toHaveAttribute("data-locale", locale);
        if (theme === "light") {
          await page
            .getByRole("button", {
              name: messages["tenant.theme.switchLight"],
              exact: true,
            })
            .click();
        }

        const capture = async (state: string, ready: Locator, wholeDetails: Locator[] = []) => {
          await expect(ready).toBeVisible();
          await expect(application).toHaveCSS("color-scheme", theme);
          // The root canvas follows the theme, so a full-page capture never ends in a white band.
          const background = (target: Locator) =>
            target.evaluate(
              (element) => getComputedStyle(element).backgroundColor,
            );
          expect(await background(page.locator("html"))).toBe(
            await background(application),
          );
          if (screen.area === "message-delivery" && state === "list") {
            // Every delivery's status and actions fit without sideways scrolling, on phones too.
            const table = page.locator(".table-scroll").filter({ has: ready });
            expect(
              await table.evaluate(
                (element) => element.scrollWidth - element.clientWidth,
              ),
            ).toBeLessThanOrEqual(0);
            // On phone cards each status badge ends at the inline end of its row, in both directions.
            const badgeGaps = await table
              .locator("tbody tr")
              .evaluateAll((rows) =>
                rows
                  .filter((row) => getComputedStyle(row).display === "grid")
                  .map((row) => {
                    const style = getComputedStyle(row);
                    const box = row.getBoundingClientRect();
                    const badge = row
                      .querySelector("td:nth-child(4) .status")!
                      .getBoundingClientRect();
                    return style.direction === "rtl"
                      ? badge.left - box.left - parseFloat(style.paddingLeft)
                      : box.right - parseFloat(style.paddingRight) - badge.right;
                  }),
              );
            if (testInfo.project.name === "mobile-390") {
              expect(badgeGaps.length).toBeGreaterThan(0);
            }
            for (const gap of badgeGaps) {
              expect(Math.abs(gap)).toBeLessThanOrEqual(1);
            }
            // Each delivery note shares its badge's tone (#819).
            const toneMismatches = await table
              .locator("tbody tr")
              .evaluateAll((rows) =>
                rows.filter((row) => {
                  const note = row.querySelector(".delivery-note");
                  return (
                    note &&
                    getComputedStyle(note).color !==
                      getComputedStyle(row.querySelector(".status")!).color
                  );
                }).length,
              );
            expect(toneMismatches).toBe(0);
            // The italic redacted excerpt keeps its slanted last glyph unless the text really overflows.
            const clippedExcerpts = await table
              .locator(".redacted-message .excerpt")
              .evaluateAll((excerpts) => {
                const context = document
                  .createElement("canvas")
                  .getContext("2d")!;
                return excerpts.filter((excerpt) => {
                  const style = getComputedStyle(excerpt);
                  if (
                    style.fontStyle !== "italic" ||
                    style.direction === "rtl" ||
                    excerpt.scrollWidth > excerpt.clientWidth
                  ) {
                    return false;
                  }
                  context.font = style.font;
                  const ink = context.measureText(
                    excerpt.textContent ?? "",
                  ).actualBoundingBoxRight;
                  return (
                    parseFloat(style.paddingLeft) + ink >
                    excerpt.getBoundingClientRect().width
                  );
                }).length;
              });
            expect(clippedExcerpts).toBe(0);
            // Filter tabs (label and count) and relative times stay on one line and inside their own box.
            const layout = await readStableLayout(page, () => page
              .locator(".tabs button, .delivery-table time")
              .evaluateAll((elements) => {
                const rectangle = ({ x, y, width, height }: DOMRect) => ({
                  x,
                  y,
                  width,
                  height,
                });
                return elements.map((element) => {
                  const range = document.createRange();
                  range.selectNodeContents(element);
                  const box = rectangle(element.getBoundingClientRect());
                  const isButton = element.tagName === "BUTTON";
                  const container = isButton
                    ? element
                    : element.closest("td")!;
                  const style = getComputedStyle(container);
                  return {
                    text: (element as HTMLElement).innerText,
                    box,
                    textRects: [...range.getClientRects()]
                      .filter((rect) => rect.width > 0)
                      .map(rectangle),
                    containerBox: rectangle(container.getBoundingClientRect()),
                    measuredWidth: isButton ? element.scrollWidth : box.width,
                    maxWidth: isButton
                      ? element.clientWidth
                      : container.clientWidth -
                        parseFloat(style.paddingLeft) -
                        parseFloat(style.paddingRight) +
                        1,
                  };
                });
              }));
            const wrapped = layout.flatMap((measurement) => {
              const { textRects, measuredWidth, maxWidth } = measurement;
              const tops = textRects.map((rect) => rect.y);
              const lineHeight = Math.min(...textRects.map((rect) => rect.height));
              if (Math.max(...tops) - Math.min(...tops) > lineHeight / 2) {
                return [{ reason: "text spans multiple lines", ...measurement }];
              }
              if (measuredWidth > maxWidth) {
                return [
                  { reason: "text exceeds available width", ...measurement },
                ];
              }
              return [];
            });
            expect(wrapped).toEqual([]);
          }
          const fullPage = state === "list";
          if (fullPage) {
            await page.evaluate(() =>
              window.scrollTo({ top: 0, behavior: "instant" }),
            );
            await expect
              .poll(() => page.evaluate(() => window.scrollY))
              .toBe(0);
          }
          const options = {
            path: journeyCapturePath(
              `${screen.area}-${state}`,
              testInfo.project.name,
              theme,
              locale,
            ),
            animations: "disabled",
            caret: "hide",
            scale: "css",
          } as const;
          return fullPage
            ? /* capture: operations-list */ page.screenshot({ ...options, fullPage: true })
            : captureViewport(page, ready, screen.detailElements?.(ready) ?? [], options, wholeDetails);
        };
        await capture("list", screen.listReady(page));
        if (screen.area === "message-delivery") {
          // The operator review queue keeps each item's status and Review action on screen; at 390 px each item is a card (#1458).
          const workspace = page.getByRole("group", { name: messages["tenant.deliveries.workspaceLabel"], exact: true });
          // The review button's name ends in its open-item count, so match the label as a substring.
          const modeButton = (label: string) => workspace.getByRole("button", { name: label });
          await modeButton(messages["tenant.deliveries.operatorReview"]).click();
          const reviewAction = messages["tenant.deliveries.review.review"];
          const reviewRow = page.getByRole("row").filter({ hasText: longContext });
          await expect(reviewRow).toBeVisible();
          await reviewRow.scrollIntoViewIfNeeded();
          await expectTableKeyCellsOnScreen(page, "message-delivery-review", page.locator(".table-scroll").filter({ has: reviewRow }), [
            reviewRow.locator(".status"),
            reviewRow.getByRole("button", { name: reviewAction, exact: true }),
          ]);
          // A review's context is the tenant's group or connection name: capped on desktop, uncapped on a 390 px card, and
          // the long one stays inside its cell.
          await expectFreeTextCells(page, page.locator(".review-table tbody td:nth-child(2) > b"), "message-delivery-review context");
          await expectTokenLineSpacing(reviewRow.locator("td:nth-child(2) > b"), "message-delivery-review long context");
          await capture("review", reviewRow);
          await modeButton(messages["tenant.deliveries.messageDelivery"]).click();
          await expect(deliveryRow(page)).toBeVisible();
        }
        if (screen.area === "client-routing") {
          await expectInlineBadgeDots(page);
          // A connector card's two actions share one row; on phones they stack at equal full width.
          const actionLabels = (["routing.sources.copy", "routing.sources.syncNow", "routing.sources.retry", "routing.sources.requesting"] as const).map((key) => messages[key]);
          const actionPairs = await page.locator(".routing-source-list li").evaluateAll((cards, labels) =>
            cards.map((card) => [...card.querySelectorAll("button")].filter((button) => labels.includes(button.textContent!.trim())).map((button) => {
              const box = button.getBoundingClientRect();
              return { left: box.left, top: box.top, width: box.width };
            })).filter((pair) => pair.length === 2),
          actionLabels);
          expect(actionPairs.length).toBeGreaterThan(0);
          for (const [first, second] of actionPairs) {
            if (testInfo.project.name === "mobile-390") {
              expect(second.top).toBeGreaterThan(first.top);
              expect(Math.abs(second.width - first.width)).toBeLessThanOrEqual(1);
              expect(Math.abs(second.left - first.left)).toBeLessThanOrEqual(1);
            } else {
              expect(Math.abs(second.top - first.top)).toBeLessThanOrEqual(1);
              // The first action sits at the inline start, so Arabic mirrors the row.
              if (locale === "ar") expect(second.left).toBeLessThan(first.left);
              else expect(second.left).toBeGreaterThan(first.left);
            }
          }
          const table = page.getByRole("region", { name: messages["routing.clients.tableLabel"], exact: true });
          const fit = await table.evaluate((region) => ({
            overflows: region.scrollWidth > region.clientWidth + 1,
            cue: [...region.querySelectorAll(".table-scroll-cue")].some((cue) => cue.getBoundingClientRect().height > 0),
          }));
          // Desktop fits all four columns and 390 px stacks each client into a card (#1453); a tablet table scrolls behind a visible cue.
          if (testInfo.project.name === "desktop" || testInfo.project.name === "mobile-390") expect(fit.overflows).toBe(false);
          if (fit.overflows) expect(fit.cue).toBe(true);
          // Identifiers break only between their <wbr>-separated pieces, never inside one.
          const splitPieces = await table.locator("code").evaluateAll((codes) =>
            codes.flatMap((code) => [...code.childNodes]).filter((node) => {
              if (node.nodeType !== Node.TEXT_NODE) return false;
              const range = document.createRange();
              range.selectNodeContents(node);
              return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1;
            }).length,
          );
          expect(splitPieces).toBe(0);
          const newDraft = page.getByRole("button", { name: messages["routing.versions.new"], exact: true });
          const newDraftLines = await newDraft.evaluate((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
          });
          expect(newDraftLines).toBe(1);
          const versionLines = await page.locator(".bot-version-list button[aria-pressed]").evaluateAll((buttons) => buttons.flatMap((button) => (button as HTMLElement).innerText.split("\n").map((line) => line.trim())));
          expect(versionLines).not.toContain("·");
          await expect(page.locator(".routing-detail h2").first()).toContainText(messages["routing.starter.name"]);
          await expect(page.getByText(messages["routing.starter.source"], { exact: true }).first()).toBeVisible();
          await expect(page.getByText(messages["routing.sample.notionSource"], { exact: true }).first()).toBeVisible();
        }
        await screen.open(page).click();
        // Wait for the editor's autofocus and scroll before resetting the page position.
        if (screen.editorHeading)
          await expect(screen.editorHeading(page)).toBeFocused();
        if (screen.area === "workflow-automation") {
          await expect(
            page.getByText(messages["bot.notice.recovered"], { exact: true }),
          ).toHaveCount(0);
        }
        await capture(screen.state, screen.detailReady(page));
        if (screen.area === "client-routing") {
          const clients = page.getByRole("group", { name: messages["routing.editor.clients"], exact: true });
          // A label wrapping a select also holds the option text, so name the select by its role.
          const editorSelect = (key: "routing.editor.ownershipSource" | "routing.editor.supportOwner" | "routing.editor.type") =>
            clients.getByRole("combobox", { name: messages[key], exact: true }).first();
          const source = editorSelect("routing.editor.ownershipSource");
          const owner = editorSelect("routing.editor.supportOwner");
          const type = editorSelect("routing.editor.type");
          await expect(source).toBeVisible();
          await expect(owner).toBeVisible();
          await expect(type).toBeVisible();
          const controls = [source, owner, type];
          const labels = controls.map(select => select.locator(".."));
          await capture("client-controls", owner.locator(".."), [...labels, ...controls]);
          const actual = await routingFieldInk(page, await /* capture: routing-editor-pixels */ page.screenshot({ fullPage: true, scale: "css", animations: "disabled", caret: "hide" }));
          expect(actual.length).toBeGreaterThan(0);
          // DESIGN.md: 34 to 38 px fields on a fine pointer; a 44 px touch minimum on a coarse pointer.
          const coarse = await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches);
          // Give the same fields ample room, keeping the font, value, width and theme.
          const roomy = await page.addStyleTag({ content: `${routingSingleLineFields.replaceAll(":visible", "")} { block-size: 5em; }` });
          try {
            const reference = await routingFieldInk(page, await /* capture: routing-pixel-reference */ page.screenshot({ fullPage: true, scale: "css" }));
            expect(actual.map(field => field.value)).toEqual(reference.map(field => field.value));
            for (const [index, field] of actual.entries()) {
              if (coarse) expect(field.height, field.value).toBeGreaterThanOrEqual(44);
              else {
                expect(field.height, field.value).toBeGreaterThanOrEqual(34);
                expect(field.height, field.value).toBeLessThanOrEqual(38);
              }
              expect(reference[index].height, field.value).toBeGreaterThan(field.height);
              const fullInk = reference[index].inkRows;
              expect(fullInk, field.value).toBeGreaterThan(0);
              // Fractional positioning can move an antialiased edge by one pixel.
              expect(field.inkRows, field.value).toBeGreaterThanOrEqual(fullInk - 1);
            }
          } finally {
            await roomy.evaluate(style => { style.parentNode?.removeChild(style); });
          }
          const options = await source.locator("option").evaluateAll(items => items.map(option => (option as HTMLOptionElement).value));
          expect(options.length).toBeGreaterThan(1);
          await source.press("Home");
          await expect(source).toHaveValue(options[0]);
          await source.press("End");
          await expect(source).toHaveValue(options[options.length - 1]);
        }
        if (screen.area === "message-delivery") {
          await expectInlineBadgeDots(page);
          // Count and scope chips share the status badge's text size and shape.
          const chips = await page.getByRole("dialog", { name: messages["tenant.deliveries.detail.title"], exact: true }).evaluate((dialog) => {
            const look = (selector: string) => {
              const style = getComputedStyle(dialog.querySelector(selector)!);
              return [style.fontSize, style.fontWeight, style.borderStartStartRadius, style.paddingInlineStart].join(" ");
            };
            return { status: look(".receipt-event .status"), scope: look(".receipt-event .tag"), count: look(".connection-detail-section-head > .tag") };
          });
          expect(chips.scope).toBe(chips.status);
          expect(chips.count).toBe(chips.status);
          // The description wraps instead of ending in an ellipsis, and the count chip stays on one line (#819).
          const drawer = page.getByRole("dialog", { name: messages["tenant.deliveries.detail.title"], exact: true });
          expect(await drawer.locator(".group-drawer-head p").evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
          expect(await drawer.locator(".connection-detail-section-head > .tag").evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top))).size;
          })).toBe(1);
        }
      });
    }
  }
}
