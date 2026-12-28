const themes = ["light", "dark"];
const locales = ["en", "ar"];
const viewports = { desktop: "desktop", "mobile-390": "mobile-390" };

export const identityCaptureTitle = (locale) =>
  `native ${locale} sign-in supports themes, autofill, recovery and MFA`;

// The first locator is the frame subject. Remaining locators are visible details.
export const identityCaptureSubjects = {
  signin: [
    "#kc-form-login",
    "#kc-page-title",
    "#username",
    "#password",
    "#kc-login",
  ],
  recovery: [
    "#kc-reset-password-form",
    "#kc-page-title",
    "#username",
    "#kc-reset-password-form [type=submit]",
  ],
  error: [
    '[role="alert"]',
    "#kc-page-title",
    "#username",
    "#password",
    "#kc-login",
  ],
  otp: [
    "#otp",
    "#kc-page-title",
    "#kc-attempted-username[readonly]",
    "#kc-login",
  ],
};

const identityCapture = {
  themes,
  viewports,
  file: "keycloak-signin.spec.ts",
  project: "",
  title: (_theme, locale) => identityCaptureTitle(locale),
};
export const identityCaptures = Object.fromEntries(
  Object.keys(identityCaptureSubjects).map((state) => [
    `identity-${state}`,
    identityCapture,
  ]),
);

export function identityCapturePath(state, viewport, theme, locale) {
  if (
    !Object.hasOwn(identityCaptureSubjects, state) ||
    !Object.values(viewports).includes(viewport) ||
    !themes.includes(theme) ||
    !locales.includes(locale)
  ) {
    throw new Error(
      `Unknown identity capture: ${state} / ${viewport} / ${theme} / ${locale}`,
    );
  }
  return `output/playwright/journey-captures/identity-${state}-${viewport}-${theme}-${locale}.png`;
}

export function identityCaptureProducers(locale) {
  return Object.entries(identityCaptures).flatMap(([capture, entry]) =>
    Object.entries(entry.viewports).flatMap(([project, viewport]) =>
      entry.themes.map((theme) => ({
        path: identityCapturePath(
          capture.slice("identity-".length),
          viewport,
          theme,
          locale,
        ),
        file: entry.file,
        project: entry.project ?? project,
        title: entry.title(theme, locale),
      })),
    ),
  );
}

export function identityCapturePaths(locale) {
  return identityCaptureProducers(locale).map(({ path }) => path);
}
