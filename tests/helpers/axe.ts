import { axeOnReady } from "./browser-readiness.mjs";
import { expect, type Page } from "@playwright/test";

// WCAG 2.5.3 Label in Name (#1486) is experimental in axe-core 4.12, so these
// product journeys enable it; options() comes first because it replaces runOnly.
export async function expectAxeClean(page: Page) {
  const result = await (
    await axeOnReady(page)
  )
    .options({ rules: { "label-content-name-mismatch": { enabled: true } } })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  // axe lists every rule it ran under one of these four results, so the audit
  // must show Label in Name (enabled above) and a rule from each WCAG tag; a
  // builder that loses the option, a tag or a rule fails here, by whatever route.
  const ran = new Set(
    [
      ...result.passes,
      ...result.violations,
      ...result.incomplete,
      ...result.inapplicable,
    ].map(({ id }) => id),
  );
  expect(
    [
      "label-content-name-mismatch",
      "button-name",
      "color-contrast",
      "autocomplete-valid",
      "target-size",
    ].filter((id) => !ran.has(id)),
    "axe must run Label in Name and every WCAG A/AA tag",
  ).toEqual([]);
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
