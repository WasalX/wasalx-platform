import { capturePath, standardViewports, themes } from "./capture-path.mjs";

export const identityCaptureTitle = (locale) =>
  `native ${locale} sign-in supports themes, autofill, recovery and MFA`;

// One unprojected case per locale sets both viewport sizes itself.
const identity = {
  themes,
  viewports: standardViewports,
  file: "keycloak-signin.spec.ts",
  project: "",
  title: (_theme, locale) => identityCaptureTitle(locale),
};

// The first locator is scrolled into view. Every remaining detail must fit too.
export const identitySubjects = {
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

export const identityCaptures = Object.fromEntries(
  Object.keys(identitySubjects).map((state) => [`identity-${state}`, identity]),
);

export function identityCapturePath(state, viewport, theme, locale) {
  return capturePath(
    identityCaptures,
    `identity-${state}`,
    viewport,
    theme,
    locale,
  );
}
