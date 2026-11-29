import { expect, type Locator } from "@playwright/test";
import { flattenedContrast } from "../../scripts/release/simulation-portal-visual-mechanisms.mjs";

type ColorProperty = "color" | "background-color" | "border-top-color";

/**
 * Contrast of one computed colour of a control against the flattened backgrounds behind it.
 * `behind: "self"` includes the control's own fill (text on a button); "parent" starts at its parent (a track or border on a surface).
 */
export async function computedContrast(
  control: Locator,
  property: ColorProperty,
  behind: "self" | "parent" = "parent",
) {
  const sample = await control.evaluate(
    (node, { property, behind }) => {
      const parse = (value: string) => {
        const channels = value.match(/[\d.]+/gu)?.map(Number);
        if (!/^rgba?\(/u.test(value) || !channels || channels.length < 3)
          throw new Error(`Unsupported computed color ${value}`);
        return channels.length === 3 ? [...channels, 1] : channels;
      };
      const layers: number[][] = [];
      for (
        let layer = behind === "self" ? node : node.parentElement;
        layer;
        layer = layer.parentElement
      ) {
        const style = getComputedStyle(layer);
        if (style.backgroundImage !== "none" || Number(style.opacity) !== 1)
          throw new Error("Non-flat background needs rendered-pixel review");
        layers.push(parse(style.backgroundColor));
      }
      const style = getComputedStyle(node);
      return {
        foreground: parse(style.getPropertyValue(property)),
        layers,
        borderWidth: Number.parseFloat(style.borderTopWidth),
        borderStyle: style.borderTopStyle,
      };
    },
    { property, behind },
  );
  return { ...sample, ...flattenedContrast(sample) };
}

/** Resolves a design token to the computed rgb() string the browser uses for it at the control. */
export function tokenColor(control: Locator, token: string) {
  return control.evaluate((node, token) => {
    const probe = document.createElement("i");
    probe.style.color = `var(${token})`;
    node.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, token);
}

/** WCAG 2.2 SC 1.4.11: an enabled control's visible boundary reaches 3:1 against its surface. */
export async function expectBorderBoundary(control: Locator, label: string) {
  const border = await computedContrast(control, "border-top-color");
  expect(border.borderStyle, `${label} draws a border`).not.toBe("none");
  expect(
    border.borderWidth,
    `${label} border is at least 1px`,
  ).toBeGreaterThanOrEqual(1);
  expect(
    border.ratio,
    `${label} border contrast against its surface`,
  ).toBeGreaterThanOrEqual(3);
  return border;
}
