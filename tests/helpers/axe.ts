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
  // axe reports the options it ran with as toolOptions; this compares them with the
  // expected tags and rules, so withRules, disableRules or a dropped options() fail.
  // A rule changed inside axe itself, such as through axe.configure, does not show
  // here. The tags are written out again so editing the array above cannot change
  // this expectation too. Label in Name must also appear in the results, as proof
  // that it ran.
  expect(
    result.toolOptions,
    "axe must run with the product audit options",
  ).toEqual({
    runOnly: {
      type: "tag",
      values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
    },
    rules: { "label-content-name-mismatch": { enabled: true } },
    reporter: "v1",
  });
  expect(
    [
      ...result.passes,
      ...result.violations,
      ...result.incomplete,
      ...result.inapplicable,
    ].some(({ id }) => id === "label-content-name-mismatch"),
    "axe must run Label in Name",
  ).toBe(true);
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
