export const locales = ["en", "ar"];
export const themes = ["light", "dark"];
export const standardViewports = {
  desktop: "desktop",
  "mobile-390": "mobile-390",
};

export function capturePath(captures, capture, viewport, theme, locale) {
  const entry = Object.hasOwn(captures, capture)
    ? captures[capture]
    : undefined;
  if (
    !entry?.themes.includes(theme) ||
    !Object.values(entry.viewports).includes(viewport) ||
    !locales.includes(locale)
  ) {
    throw new Error(
      `Unknown journey capture: ${capture} / ${viewport} / ${theme} / ${locale}`,
    );
  }
  return `output/playwright/journey-captures/${capture}-${viewport}-${theme}-${locale}.png`;
}
