import { axeOnReady } from "./browser-readiness.mjs";
import { expect, type Page } from "@playwright/test";

// WCAG 2.5.3 Label in Name (#1486) is experimental in axe-core 4.12, so these
// product journeys enable it; options() comes first because it replaces runOnly.
// Selectors scope the audit to part of the page (#1508).
export async function expectAxeClean(page: Page, ...selectors: string[]) {
  const result = await (
    await axeOnReady(page, ...selectors)
  )
    .options({ rules: { "label-content-name-mismatch": { enabled: true } } })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    result.violations.map(({ id, impact, help, nodes }) => ({
      id,
      impact,
      help,
      nodes: nodes.map(({ target, html, any }) => ({
        target,
        html,
        any: any.map(({ id, data }) => ({ id, data })),
      })),
    })),
    "axe must find no WCAG A/AA violations",
  ).toEqual([]);
}
