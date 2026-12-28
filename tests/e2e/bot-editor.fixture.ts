import { expect, type Page } from "@playwright/test";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";

/**
 * Drives the bot editor on every screen size: the steps are a canvas on wide screens and a list on
 * phones, and the panel of a step is beside the canvas or a sheet over it.
 */
export function botEditor(page: Page) {
  const form = page.locator("form.bot-flow-editor");
  const sheet = page.getByRole("dialog").filter({
    has: page.locator("#bot-editor-panel-title"),
  });
  const card = (id: string) =>
    form.locator(
      `.react-flow__node[data-id="${id}"], button[data-step="${id}"]`,
    );
  const steps = form.locator(".react-flow__node-workflow, button[data-step]");
  const settingsButton = form.locator("header button[aria-pressed]");

  const closePanel = async () => {
    // A sheet covers the page, so it goes before anything behind it is used.
    if (await sheet.count()) {
      await sheet.getByRole("button").nth(1).click();
      await expect(sheet).toHaveCount(0);
    }
  };
  const openStep = async (id: string) => {
    const fields = form.locator(`#bot-node-${id}`);
    if (await fields.count()) return fields;
    await closePanel();
    await pressWhenReady(card(id), "Enter");
    await expect(fields).toBeVisible();
    // The phone outline opens a sheet and moves focus on the next animation
    // frame. Wait for that hand-off before callers type into the step.
    if (await form.locator(`button[data-step="${id}"]`).count()) {
      await expect(
        fields.locator("select, input, textarea, button").first(),
      ).toBeFocused();
    }
    return fields;
  };
  const openSettings = async () => {
    if ((await settingsButton.getAttribute("aria-pressed")) === "true") return;
    await closePanel();
    await settingsButton.click();
    await expect(form.locator("#bot-flow-start")).toBeVisible();
  };
  /** Adds a step that no path leads to yet, and returns its id with its panel open. */
  const addStep = async (type: string) => {
    await closePanel();
    const before = await steps.count();
    await form.locator(".workflow-canvas .icon-action").first().click();
    await page.locator(`[data-step-type="${type}"]`).click();
    await expect(steps).toHaveCount(before + 1);
    const fields = form.locator("fieldset.bot-node-card");
    await expect(fields).toHaveCount(1);
    await expect(fields.locator("select[id$='-type']")).toHaveValue(type);
    return (await fields.getAttribute("id"))!.replace(/^bot-node-/u, "");
  };
  const save = async () => {
    await closePanel();
    await form.locator("header button:not([type='button'])").click();
  };
  return {
    form,
    sheet,
    card,
    steps,
    closePanel,
    openStep,
    openSettings,
    addStep,
    save,
  };
}
