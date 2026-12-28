import {
  axeOnReady,
  pressWhenReady,
  readyBoundingBox,
} from "../helpers/browser-readiness.mjs";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { parsePrivateMail } from "../../scripts/release/simulation-private-mail.mjs";
import {
  requireFixtureFile,
  requireFixtureInput,
} from "./fixture-prerequisites.mjs";
import {
  identityCapturePath,
  identityCaptureSubjects,
  identityCaptureTitle,
} from "./identity-captures.mjs";
import { captureViewport } from "./viewport-capture";

// Run against an isolated Keycloak realm, using synthetic credentials supplied privately.
const base = process.env.WASALX_AUTH_TEST_ORIGIN;
const callbackUrl = new URL("http://127.0.0.1:4173/");
test.use({ trace: "off", video: "off", screenshot: "off" });
// WCAG 2.5.3 Label in Name (#1507) is experimental in axe-core 4.12, so these audits enable it;
// options() comes first because it replaces runOnly.
const labelInName = {
  rules: { "label-content-name-mismatch": { enabled: true } },
};
const identityCaptureViewports = new Map([
  [390, "mobile-390"],
  [1440, "desktop"],
]);

test.beforeAll(async () => {
  const input = requireFixtureInput("WASALX_AUTH_TEST_ORIGIN");
  const origin = URL.canParse(input) ? new URL(input) : null;
  if (
    !origin ||
    origin.origin !== input ||
    !["http:", "https:"].includes(origin.protocol) ||
    !["127.0.0.1", "localhost"].includes(origin.hostname)
  ) {
    throw new Error(
      "Invalid E2E prerequisite: WASALX_AUTH_TEST_ORIGIN must be a loopback HTTP(S) origin.",
    );
  }
  await requireFixtureFile("WASALX_AUTH_TEST_FIXTURES");
});

let recoveryJournal: string;
async function requireRecoveryJournal() {
  recoveryJournal = await requireFixtureFile("WASALX_AUTH_TEST_RECOVERY_MAIL");
}

async function expectPaintedMask(
  button: Locator,
  mask: "password" | "preference",
) {
  const properties = await button.evaluate((element, kind) => {
    const style =
      kind === "password"
        ? getComputedStyle(element.querySelector("i")!)
        : getComputedStyle(element, "::after");
    return { adjust: style.forcedColorAdjust, image: style.maskImage };
  }, mask);
  expect(properties.adjust).toBe("none");
  expect(properties.image).toContain("data:image/svg+xml");
  const options = { animations: "disabled", caret: "hide" } as const;
  const painted = await button.screenshot(options);
  const selector =
    mask === "password"
      ? "[data-password-toggle] i"
      : '.wasalx-preference-panel button[aria-pressed="true"]::after';
  const hidden = await button.screenshot({
    ...options,
    style: `${selector} { visibility: hidden !important; }`,
  });
  expect(
    painted.equals(hidden),
    `The ${mask} mask must change the painted pixels`,
  ).toBe(false);
}

async function verifyForcedColorIcons(
  page: Page,
  menus: Locator[],
  state: string,
) {
  await page.emulateMedia({ forcedColors: "active" });
  try {
    expect(
      await page.evaluate(() => matchMedia("(forced-colors: active)").matches),
    ).toBe(true);
    const href = await page.evaluate(() =>
      Array.from(document.styleSheets, (sheet) => sheet.href).find(
        (url) => url && /\/css\/wasalx\.[0-9a-f]{8}\.css$/u.test(url),
      ),
    );
    expect(
      href,
      "the hashed WasalX theme is an active stylesheet",
    ).toBeTruthy();
    const response = await page.request.get(href!);
    expect(response.ok()).toBe(true);
    const hash = createHash("sha256")
      .update(await response.body())
      .digest("hex")
      .slice(0, 8);
    expect(new URL(href!).pathname).toMatch(
      new RegExp(`/wasalx\\.${hash}\\.css$`, "u"),
    );

    if (state === "signin" || state === "error") {
      await expectPaintedMask(
        page.locator("#password-show-password"),
        "password",
      );
    }
    for (const menu of menus) {
      const toggle = menu.locator("summary");
      await toggle.click();
      const selected = menu.getByRole("button", { pressed: true });
      await expect(selected).toBeVisible();
      await expectPaintedMask(selected, "preference");
      await toggle.press("Escape");
      await expect(menu).not.toHaveAttribute("open");
    }
  } finally {
    await page.emulateMedia({ forcedColors: "none" });
  }
}

for (const locale of ["en", "ar"]) {
  test(identityCaptureTitle(locale), async ({ page }, info) => {
    const fixtures = JSON.parse(
      await readFile(process.env.WASALX_AUTH_TEST_FIXTURES!, "utf8"),
    );
    const actor = fixtures[locale];
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (/Content Security Policy|Refused to/.test(message.text()))
        problems.push(message.text());
    });
    const challenge = createHash("sha256")
      .update(randomBytes(32))
      .digest("base64url");
    const query = new URLSearchParams({
      client_id: "wasalx-portal",
      redirect_uri: callbackUrl.href,
      response_type: "code",
      scope: "openid",
      ui_locales: locale,
      code_challenge: challenge,
      code_challenge_method: "S256",
      acr_values: "urn:wasalx:loa:2",
      prompt: "login",
    });
    const url = `${base}/realms/signin-review/protocol/openid-connect/auth?${query}`;
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(url);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    const iconUrl = await page.locator('link[rel="icon"]').getAttribute("href");
    expect(iconUrl).toContain("/shared/favicon.svg");
    const icon = await page.request.get(new URL(iconUrl!, page.url()).href);
    expect(icon.status()).toBe(200);
    expect(await icon.text()).toContain('aria-label="X"');
    await expect(page.locator("html")).toHaveClass(/pf-v5-theme-dark/);
    const appearance = page.locator("#wasalx-auth-theme");
    const appearanceMenu = page.locator("#wasalx-auth-theme-menu");
    const languageSwitch = page.locator(".wasalx-auth-links .wasalx-language");
    const appearanceToggle = appearanceMenu.locator("summary");
    const setTheme = async (theme: string) => {
      const label = await appearance
        .locator(`option[value="${theme}"]`)
        .textContent();
      await appearanceToggle.click();
      await appearanceMenu
        .getByRole("button", { name: label!, exact: true })
        .click();
      await expect(appearanceMenu).not.toHaveAttribute("open");
      await expect(appearanceToggle).toBeFocused();
      await expect(appearance).toHaveValue(theme);
    };
    await expect(appearance).toHaveValue("system");
    await expect(
      appearanceToggle.locator('[data-theme-icon="appearance"]'),
    ).toBeVisible();
    // The card offers the other language by its own name; the native list stays the value source.
    await expect(languageSwitch).toHaveCount(1);
    await expect(languageSwitch).toHaveAccessibleName(
      locale === "ar" ? "English" : "العربية",
    );
    await expect(languageSwitch).toHaveAttribute(
      "lang",
      locale === "ar" ? "en" : "ar",
    );
    await expect(page.locator("#login-select-toggle")).toBeHidden();
    await expect(page.locator("#kc-page-title")).toHaveText(
      locale === "ar" ? "تسجيل الدخول" : "Sign in",
    );
    await expect(
      page.getByRole("link", {
        name: locale === "ar" ? "الرجوع إلى WasalX" : "Back to WasalX",
        exact: true,
      }),
    ).toHaveCount(1);
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("html")).not.toHaveClass(/pf-v5-theme-dark/);
    // Keyboard order follows the card: fields, the one action, then the last row.
    await page.locator("#username").focus();
    const order: string[] = [];
    for (let step = 0; step < 5; step += 1) {
      await page.keyboard.press("Tab");
      order.push(
        await page.evaluate(
          () =>
            document.activeElement!.id ||
            document.activeElement!.className ||
            document.activeElement!.textContent!.trim(),
        ),
      );
    }
    expect(order).toEqual([
      "password",
      "password-show-password",
      "kc-login",
      "wasalx-mark",
      locale === "en" ? "Forgot password?" : "نسيت كلمة المرور؟",
    ]);
    await page.keyboard.press("Tab");
    await expect(languageSwitch).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(appearanceToggle).toBeFocused();
    await setTheme("dark");
    await page.reload();
    await expect(appearance).toHaveValue("dark");
    await expect(page.locator("html")).toHaveClass(/pf-v5-theme-dark/);
    const switchLocale = async (target: string) => {
      await page
        .getByRole("button", {
          name: target === "ar" ? "العربية" : "English",
          exact: true,
        })
        .click();
    };
    await switchLocale(locale === "en" ? "ar" : "en");
    await expect(page.locator("html")).toHaveAttribute(
      "lang",
      locale === "en" ? "ar" : "en",
    );
    await expect(appearance).toHaveValue("dark");
    await switchLocale(locale);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(appearanceToggle).toBeVisible();
    await expect(appearance).toHaveValue("dark");
    // Native disclosure keyboard navigation, dismissal and exclusive opening.
    await pressWhenReady(appearanceToggle, "Enter");
    await expect(appearanceMenu).toHaveAttribute("open");
    await page.keyboard.press("Tab");
    await expect(appearanceMenu.getByRole("button").nth(0)).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(appearance).toHaveValue("light");
    await expect(appearanceToggle).toBeFocused();
    await expect(page.locator("html")).not.toHaveClass(/pf-v5-theme-dark/);
    await pressWhenReady(appearanceToggle, "Space", { alreadyFocused: true });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await expect(appearanceMenu).not.toHaveAttribute("open");
    await expect(appearanceToggle).toBeFocused();
    await appearanceToggle.click();
    await page.locator("#kc-page-title").click();
    await expect(appearanceMenu).not.toHaveAttribute("open");
    await appearanceToggle.click();
    await appearanceMenu.getByRole("button").last().focus();
    await languageSwitch.focus();
    await expect(appearanceMenu).not.toHaveAttribute("open");

    await expect(page.locator("#username")).toHaveAttribute(
      "autocomplete",
      /\busername\b/,
    );
    await expect(page.locator("#username")).toHaveAttribute(
      "autocapitalize",
      "none",
    );
    await expect(page.locator("#password")).toHaveAttribute(
      "autocomplete",
      "current-password",
    );
    await expect(page.locator("#kc-form-login")).toHaveAttribute(
      "method",
      "post",
    );
    await page.locator("#password").fill("Synthetic visibility check");
    await page.locator("#password-show-password").click();
    await expect(page.locator("#password")).toHaveAttribute("type", "text");
    await page.locator("#password-show-password").click();
    await expect(page.locator("#password")).toHaveAttribute("type", "password");
    await page.locator("#password").fill("");

    const username = page.locator("#username");
    const password = page.locator("#password");
    const otp = page.locator("#otp");
    for (const state of ["signin", "error", "recovery", "otp"] as const) {
      if (state === "error") {
        await page.locator("#kc-login").click();
        await expect(page.locator('[role="alert"]')).toBeVisible();
      }
      if (state === "recovery")
        await page
          .getByRole("link", {
            name: locale === "en" ? "Forgot password?" : "نسيت كلمة المرور؟",
            exact: true,
          })
          .click();
      if (state === "otp") {
        await page.goto(url);
        await page.locator("#username").fill(actor.username);
        await page.locator("#password").fill(actor.password);
        await page.locator("#kc-login").click();
        await expect(page.locator("#otp")).toBeVisible();
        await expect(page.locator("#kc-attempted-username")).toHaveAttribute(
          "readonly",
          "",
        );
      }
      for (const theme of ["light", "dark"]) {
        await setTheme(theme);
        await page.evaluate(() => document.fonts.ready);
        for (const width of [320, 390, 820, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          await expect(page.locator("html")).toHaveCSS(
            "direction",
            locale === "ar" ? "rtl" : "ltr",
          );
          await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
          await expect(
            appearanceToggle.locator('[data-theme-icon="appearance"]'),
          ).toBeVisible();
          expect(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
            ),
          ).toBe(0);
          const expectedFont =
            locale === "ar" ? "Noto Sans Arabic" : "Geist Sans";
          expect(
            await page
              .locator("#kc-page-title")
              .evaluate((el) => getComputedStyle(el).fontFamily),
          ).toContain(expectedFont);
          expect(
            await page.evaluate(
              (font) => document.fonts.check(`16px "${font}"`),
              expectedFont,
            ),
          ).toBe(true);
          for (const control of [appearanceToggle, languageSwitch]) {
            const size = await readyBoundingBox(control);
            expect(size!.width).toBeGreaterThanOrEqual(44);
            expect(size!.height).toBeGreaterThanOrEqual(44);
          }
          const centered = await appearanceToggle.evaluate((label) => {
            const outer = label.getBoundingClientRect(),
              icon = label.querySelector("svg")!.getBoundingClientRect();
            return Math.max(
              Math.abs(outer.x + outer.width / 2 - icon.x - icon.width / 2),
              Math.abs(outer.y + outer.height / 2 - icon.y - icon.height / 2),
            );
          });
          expect(centered).toBeLessThanOrEqual(1);
          if (state === "signin" || state === "error") {
            const layout = await page
              .locator("#kc-form-login")
              .evaluate((form) => {
                const field = form
                  .querySelector("#password")!
                  .closest(".pf-v5-c-input-group")!
                  .getBoundingClientRect();
                const action = form
                  .querySelector("#kc-login")!
                  .getBoundingClientRect();
                const recovery = document
                  .querySelector(".wasalx-auth-links a")!
                  .getBoundingClientRect();
                const language = document
                  .querySelector(".wasalx-language")!
                  .getBoundingClientRect();
                const mark = document
                  .querySelector(".wasalx-mark")!
                  .getBoundingClientRect();
                const card = document
                  .querySelector("main")!
                  .getBoundingClientRect();
                const middle = (box: DOMRect) => box.y + box.height / 2;
                const rtl = document.documentElement.dir === "rtl";
                return {
                  actionGap: action.top - field.bottom,
                  actionWidth: Math.abs(action.width - field.width),
                  recoveryBelow: recovery.top - action.bottom,
                  sameRow: Math.abs(middle(recovery) - middle(language)),
                  recoveryEdge: rtl
                    ? Math.abs(recovery.right - field.right)
                    : Math.abs(recovery.left - field.left),
                  recoveryHeight: recovery.height,
                  markCentre: Math.abs(
                    mark.x + mark.width / 2 - card.x - card.width / 2,
                  ),
                  markAbove: card.top - mark.bottom,
                  fieldWidth: field.width,
                };
              });
            // One action directly under the fields, recovery and language on one row below it, the logo centred above.
            expect(layout.actionGap).toBeGreaterThan(0);
            expect(layout.actionWidth).toBeLessThanOrEqual(1);
            expect(layout.recoveryBelow).toBeGreaterThanOrEqual(0);
            expect(layout.sameRow).toBeLessThanOrEqual(1);
            expect(layout.recoveryEdge).toBeLessThanOrEqual(1);
            expect(layout.recoveryHeight).toBeGreaterThanOrEqual(44);
            expect(layout.markCentre).toBeLessThanOrEqual(1);
            expect(layout.markAbove).toBeGreaterThanOrEqual(16);
            if (width < 576)
              expect(layout.fieldWidth).toBeGreaterThanOrEqual(width - 50);
          }
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("DOM.enable");
          await cdp.send("CSS.enable");
          const dom = await cdp.send("DOM.getDocument");
          const { nodeId } = await cdp.send("DOM.querySelector", {
            nodeId: dom.root.nodeId,
            selector: "#kc-page-title",
          });
          const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", {
            nodeId,
          });
          expect(
            fonts.some(
              (font) =>
                font.isCustomFont &&
                font.familyName.includes(
                  locale === "ar" ? "Noto Sans Arabic" : "Geist",
                ) &&
                font.glyphCount > 0,
            ),
          ).toBe(true);
          await cdp.detach();
          for (const control of await page
            .locator("[data-password-toggle]")
            .all()) {
            const offset = await control.evaluate((button) => {
              const b = button.getBoundingClientRect(),
                icon = button.querySelector("i")!.getBoundingClientRect();
              return {
                x: Math.abs(b.x + b.width / 2 - icon.x - icon.width / 2),
                y: Math.abs(b.y + b.height / 2 - icon.y - icon.height / 2),
              };
            });
            expect(offset.x).toBeLessThanOrEqual(1);
            expect(offset.y).toBeLessThanOrEqual(1);
          }
          const violations = (
            await (
              await axeOnReady(page)
            )
              .options(labelInName)
              .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
              .analyze()
          ).violations;
          expect(
            violations.map((v) => ({
              id: v.id,
              nodes: v.nodes.map((n) => n.target),
            })),
          ).toEqual([]);
          const path = info.outputPath(`${state}-${theme}-${width}.png`);
          const viewport = identityCaptureViewports.get(width);
          if (viewport) {
            if (state === "otp") {
              await expect(otp).toHaveValue("");
              await expect(page.locator("#kc-attempted-username")).toHaveValue(
                `signin-${locale}`,
              );
            } else {
              await expect(username).toHaveValue("");
              if (state !== "recovery") await expect(password).toHaveValue("");
            }
            const [subject, ...details] = identityCaptureSubjects[state].map(
              (selector) => page.locator(selector),
            );
            const target = identityCapturePath(state, viewport, theme, locale);
            await mkdir(dirname(target), { recursive: true });
            await captureViewport(page, subject, [], {
              fullyVisible: details,
              path: target,
            });
          } else {
            await page.screenshot({ path, fullPage: true });
          }
          if (state === "signin") {
            {
              const menu = appearanceMenu;
              await menu.locator("summary").click();
              const panel = menu.locator(".wasalx-preference-panel");
              await expect(panel).toBeVisible();
              const box = await readyBoundingBox(panel);
              expect(box!.x).toBeGreaterThanOrEqual(0);
              expect(box!.x + box!.width).toBeLessThanOrEqual(width);
              expect(box!.y + box!.height).toBeLessThanOrEqual(900);
              await expect(
                menu.locator('button[aria-pressed="true"]'),
              ).toHaveCount(1);
              await expect(
                menu.locator('button[aria-pressed="true"]'),
              ).toContainText(
                (await appearance
                  .locator(`option[value="${theme}"]`)
                  .textContent()) || "",
              );
              for (const button of await menu.getByRole("button").all()) {
                expect(
                  (await readyBoundingBox(button))!.height,
                ).toBeGreaterThanOrEqual(44);
                expect(
                  await button.evaluate(
                    (el) => getComputedStyle(el).fontFamily,
                  ),
                ).toContain(expectedFont);
              }
              expect(
                (
                  await (
                    await axeOnReady(page)
                  )
                    .options(labelInName)
                    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
                    .analyze()
                ).violations.map((v) => v.id),
              ).toEqual([]);
              await page.screenshot({
                path: info.outputPath(`appearance-${theme}-${width}.png`),
                fullPage: true,
              });
              await menu.locator("summary").press("Escape");
            }
          }
        }
      }
      await verifyForcedColorIcons(page, [appearanceMenu], state);
    }
    // Use each fixture identity once for a rejection so rate limiting does not mask the MFA check.
    const otpAt = (step: number) => {
      const counter = Buffer.alloc(8);
      counter.writeBigUInt64BE(BigInt(step));
      const mac = createHmac("sha256", actor.secret).update(counter).digest();
      const offset = mac.at(-1)! & 15;
      const binary = new DataView(
        mac.buffer,
        mac.byteOffset,
        mac.byteLength,
      ).getUint32(offset);
      return String((binary & 0x7fffffff) % 1_000_000).padStart(6, "0");
    };
    const step = Math.floor(Date.now() / 30_000);
    const nearby = new Set(
      [-2, -1, 0, 1, 2].map((offset) => otpAt(step + offset)),
    );
    const rejectedCode =
      locale === "en"
        ? ["000000", "111111", "222222", "333333", "444444", "555555"].find(
            (code) => !nearby.has(code),
          )
        : [-4, -5, -6, -7, -8, -9]
            .map((offset) => otpAt(step + offset))
            .find((code) => !nearby.has(code));
    expect(rejectedCode).toBeDefined();
    await page.locator("#otp").fill(rejectedCode!);
    await page.locator("#kc-login").click();
    await expect(
      page.locator('[role="alert"]').filter({ visible: true }),
    ).toBeVisible();
    await expect(page.locator("#otp")).toBeVisible();
    expect(new URL(page.url()).origin).toBe(base);

    // Never retain the synthetic factor or an authorization code in a report.
    await page.locator("#otp").fill(otpAt(Math.floor(Date.now() / 30_000)));
    await page.locator("#kc-login").click();
    await page.waitForURL((u) => isCallback(u) && u.searchParams.has("code"));
    expect(problems).toEqual([]);
  });
}

test("native sign-in remains usable without appearance JavaScript", async ({
  browser,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    const challenge = createHash("sha256")
      .update(randomBytes(32))
      .digest("base64url");
    const query = new URLSearchParams({
      client_id: "wasalx-portal",
      redirect_uri: callbackUrl.href,
      response_type: "code",
      scope: "openid",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    await page.goto(
      `${base}/realms/signin-review/protocol/openid-connect/auth?${query}`,
    );
    await expect(page.locator("#username")).toBeVisible();
    await expect(page.locator("#password")).toBeVisible();
    await expect(page.locator("#wasalx-auth-theme")).toBeHidden();
    await page.locator("#kc-login").click();
    await expect(page.locator('[role="alert"]')).toBeVisible();
  } finally {
    await context.close();
  }
});

for (const locale of ["en", "ar"]) {
  for (const width of [1440, 390]) {
    test(`${locale} ${width}px: the native OTP form creates an identity session`, async ({
      page,
    }) => {
      const fixtures = JSON.parse(
        await readFile(process.env.WASALX_AUTH_TEST_FIXTURES!, "utf8"),
      );
      const state = `otp-${locale}-${width}`;
      const actor = fixtures[state];
      if (locale === "en" && width === 1440) {
        await test.step("Reject an authorization response on an unregistered path", async () => {
          const offPath = new URL(
            "/unregistered-callback?code=synthetic",
            callbackUrl,
          );
          offPath.searchParams.set("state", state);
          expect(isCallback(offPath)).toBe(false);
          const rejected = await page.request.get(offPath.href, {
            maxRedirects: 0,
            timeout: 10_000,
          });
          expect(rejected.status()).toBe(404);
        });
      }
      await page.setViewportSize({ width, height: 900 });
      const verifier = randomBytes(32).toString("base64url");
      const query = new URLSearchParams({
        client_id: "wasalx-portal",
        redirect_uri: callbackUrl.href,
        response_type: "code",
        scope: "openid",
        ui_locales: locale,
        prompt: "login",
        acr_values: "urn:wasalx:loa:2",
        state,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
      });
      await page.goto(
        base + "/realms/signin-review/protocol/openid-connect/auth?" + query,
      );
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await page.locator("#username").fill(actor.username);
      await page.locator("#password").fill(actor.password);
      await page.locator("#kc-login").click();
      await expect(page.locator("#otp")).toBeVisible();
      // An isolated counter credential makes the same native form deterministic at both widths.
      const counter = Buffer.alloc(8);
      counter.writeBigUInt64BE(BigInt(actor.counter));
      const mac = createHmac("sha256", actor.secret).update(counter).digest();
      const offset = mac.at(-1)! & 15;
      const value = new DataView(
        mac.buffer,
        mac.byteOffset,
        mac.byteLength,
      ).getUint32(offset);
      const otp = String((value & 0x7fffffff) % 1_000_000).padStart(6, "0");
      await page.locator("#otp").fill(otp);
      await page.locator("#kc-login").click();
      await page.waitForURL(
        (url) =>
          isCallback(url) &&
          url.searchParams.get("state") === state &&
          url.searchParams.has("code"),
      );
      const callback = new URL(page.url());
      expect(callback.searchParams.has("session_state")).toBe(true);
      await assertUsableSession(callback, verifier, actor.id, fixtures.en.id);
    });
  }
}

test.describe(() => {
  test.beforeAll(requireRecoveryJournal);

  test("native password recovery delivers one reset link and signs in with the new password", async ({
    page,
  }) => {
    await assertRecovery(page, "en", 1440, "recovery");
  });

  for (const [locale, width] of [
    ["en", 390],
    ["ar", 1440],
    ["ar", 390],
  ] as const) {
    test(
      "native password recovery delivers one reset link in " +
        locale +
        " at " +
        width +
        "px",
      async ({ page }) => {
        await assertRecovery(
          page,
          locale,
          width,
          "recovery-" + locale + "-" + width,
        );
      },
    );
  }
});

async function assertRecovery(
  page: Page,
  locale: "en" | "ar",
  width: number,
  fixture: string,
) {
  await page.setViewportSize({ width, height: 900 });
  const fixtures = JSON.parse(
    await readFile(process.env.WASALX_AUTH_TEST_FIXTURES!, "utf8"),
  );
  const actor = fixtures[fixture];
  const completed = fixture + "-completed-signin";
  const recipient = actor.username + "@example.test";
  const authorize = (state: string, verifier: string) => {
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({
      client_id: "wasalx-portal",
      redirect_uri: callbackUrl.href,
      response_type: "code",
      scope: "openid",
      ui_locales: locale,
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: "login",
      state,
    });
    return base + "/realms/signin-review/protocol/openid-connect/auth?" + query;
  };

  await page.goto(
    authorize(fixture + "-request", randomBytes(32).toString("base64url")),
  );
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  if (locale === "en")
    await page
      .getByRole("link", { name: "Forgot password?", exact: true })
      .click();
  else
    await page
      .getByRole("link", { name: "نسيت كلمة المرور؟", exact: true })
      .click();
  await page.locator("#username").fill(actor.username);
  await page.locator("#kc-reset-password-form #kc-form-buttons").click();
  if (locale === "en")
    await expect(
      page.getByText(
        "If this account is eligible for recovery and delivery succeeds, reset instructions will arrive shortly.",
        { exact: true },
      ),
    ).toBeVisible();
  else
    await expect(
      page.getByText(
        "إذا كان الحساب مؤهلاً للاستعادة ونجح الإرسال، فستصل تعليمات إعادة التعيين قريباً.",
        { exact: true },
      ),
    ).toBeVisible();

  const mail = await readFile(recoveryJournal, "utf8");
  const accepted = mail
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(
      (row) => row.type === "accepted" && row.recipients.includes(recipient),
    );
  expect(accepted.map((row) => row.recipients)).toEqual([[recipient]]);
  const raw: string = Buffer.from(accepted[0].bytesBase64, "base64").toString(
    "utf8",
  );
  const plain = raw
    .split(/\r?\n--/u)
    .find((part) => /^Content-Type: text\/plain\b/imu.test(part));
  expect(Boolean(plain), "reset email contains a plain-text part").toBe(true);
  const [headers, ...parts] = plain!.split(/\r?\n\r?\n/u);
  const payload = parts.join("\n\n");
  const message = /^Content-Transfer-Encoding: base64\b/imu.test(headers!)
    ? Buffer.from(payload, "base64").toString("utf8")
    : payload
        .replace(/=\r?\n/gu, "")
        .replace(/=([0-9a-f]{2})/giu, (_, hex: string) =>
          String.fromCharCode(parseInt(hex, 16)),
        );
  const link = message.match(
    /https?:\/\/[^\s<>"]+\/realms\/signin-review\/login-actions\/action-token\?[^\s<>"]+/u,
  )?.[0];
  expect(Boolean(link), "reset email contains the action link").toBe(true);
  const action = new URL(link!);
  expect(action.origin).toBe(base);
  expect(action.searchParams.has("key")).toBe(true);

  await page.goto(action.href);
  const password = "Qa9!" + randomBytes(24).toString("hex");
  await page.locator("#password-new").fill(password);
  await page.locator("#password-confirm").fill(password);
  await page.locator("#kc-passwd-update-form #kc-submit").click();
  await expect(page.locator("#password-new")).toHaveCount(0);

  await page.context().clearCookies();
  const verifier = randomBytes(32).toString("base64url");
  await page.goto(authorize(completed, verifier));
  await page.locator("#username").fill(actor.username);
  await page.locator("#password").fill(password);
  const authorization = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      isCallback(url) &&
      url.searchParams.has("code") &&
      url.searchParams.get("state") === completed
    );
  });
  await page.locator("#kc-login").click();
  const response = await authorization;
  expect(response.status()).toBe(200);
  const callback = new URL(response.url());
  expect(callback.searchParams.has("session_state")).toBe(true);
  await assertUsableSession(callback, verifier, actor.id, fixtures.en.id);
}

function isCallback(url: URL) {
  return (
    url.origin === callbackUrl.origin && url.pathname === callbackUrl.pathname
  );
}

async function assertUsableSession(
  callback: URL,
  verifier: string,
  actorId: unknown,
  otherActorId: unknown,
) {
  const protocol = base + "/realms/signin-review/protocol/openid-connect/";
  const code = callback.searchParams.get("code");
  if (!code)
    throw new Error("No authorization code in the registered callback");
  const response = await fetch(protocol + "token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: "wasalx-portal",
      redirect_uri: callbackUrl.href,
      code,
      code_verifier: verifier,
    }),
  });
  expect(response.status, "the signed-in client can exchange its code").toBe(
    200,
  );
  const { access_token } = (await response.json()) as {
    access_token?: unknown;
  };
  const accessToken = typeof access_token === "string" ? access_token : "";
  expect(accessToken.length > 0, "token exchange issued an access token").toBe(
    true,
  );
  const profile = await fetch(protocol + "userinfo", {
    headers: { authorization: "Bearer " + accessToken },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  expect(profile.status, "the identity session can read its profile").toBe(200);
  const { sub } = (await profile.json()) as { sub?: unknown };
  const matchesActor = (id: unknown) => typeof id === "string" && id === sub;
  expect(
    matchesActor(actorId),
    "the active session belongs to the fixture actor",
  ).toBe(true);
  expect(
    typeof otherActorId === "string" && !matchesActor(otherActorId),
    "the active session does not belong to the other fixture actor",
  ).toBe(true);
}

test.describe("native recovery and MFA locale parity", () => {
  const authorize = (locale: string, state: string, mfa = false) => {
    const query = new URLSearchParams({
      client_id: "wasalx-portal",
      redirect_uri: callbackUrl.href,
      response_type: "code",
      scope: "openid",
      ui_locales: locale,
      code_challenge: createHash("sha256")
        .update(randomBytes(32))
        .digest("base64url"),
      code_challenge_method: "S256",
      prompt: "login",
      state,
    });
    if (mfa) query.set("acr_values", "urn:wasalx:loa:2");
    return `${base}/realms/signin-review/protocol/openid-connect/auth?${query}`;
  };

  test.describe(() => {
    test.beforeAll(requireRecoveryJournal);

    test("Arabic password reset delivers one link and accepts the new password", async ({
      page,
    }) => {
      const fixtures = JSON.parse(
        await readFile(process.env.WASALX_AUTH_TEST_FIXTURES!, "utf8"),
      );
      const actor = fixtures["recovery-ar"];
      const recipient = actor.username + "@example.test";
      await page.goto(authorize("ar", "recovery-ar-request"));
      await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
      await page
        .getByRole("link", { name: "نسيت كلمة المرور؟", exact: true })
        .click();
      await page.locator("#username").fill(actor.username);
      await page.locator("#kc-reset-password-form #kc-form-buttons").click();
      await expect(
        page.getByText(
          "إذا كان الحساب مؤهلاً للاستعادة ونجح الإرسال، فستصل تعليمات إعادة التعيين قريباً.",
          { exact: true },
        ),
      ).toBeVisible();

      const mail = await readFile(recoveryJournal, "utf8");
      const accepted = mail
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter(
          (row) =>
            row.type === "accepted" && row.recipients.includes(recipient),
        );
      expect(accepted.map((row) => row.recipients)).toEqual([[recipient]]);
      const { text } = await parsePrivateMail(
        Buffer.from(accepted[0].bytesBase64, "base64"),
      );
      const link = text.match(
        /https?:\/\/[^\s<>"]+\/realms\/signin-review\/login-actions\/action-token\?[^\s<>"]+/u,
      )?.[0];
      expect(Boolean(link), "reset email contains the action link").toBe(true);
      const action = new URL(link!);
      expect(action.origin).toBe(base);
      expect(action.searchParams.has("key")).toBe(true);
      await page.goto(action.href);
      await expect(page.locator("html")).toHaveAttribute("lang", "ar");
      const password = "Qa9!" + randomBytes(24).toString("hex");
      await page.locator("#password-new").fill(password);
      await page.locator("#password-confirm").fill(password);
      await page.locator("#kc-passwd-update-form #kc-submit").click();
      await expect(page.locator("#password-new")).toHaveCount(0);

      await page.context().clearCookies();
      const state = "recovery-ar-completed-signin";
      await page.goto(authorize("ar", state));
      await page.locator("#username").fill(actor.username);
      await page.locator("#password").fill(password);
      const authorization = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          isCallback(url) &&
          url.searchParams.has("code") &&
          url.searchParams.get("state") === state
        );
      });
      await page.locator("#kc-login").click();
      expect((await authorization).status()).toBe(200);
    });
  });

  for (const [locale, rejection] of [
    ["en", "expired"],
    ["ar", "wrong"],
  ] as const) {
    test(`native ${locale} MFA rejects a ${rejection} code without authorizing`, async ({
      page,
    }) => {
      const fixtures = JSON.parse(
        await readFile(process.env.WASALX_AUTH_TEST_FIXTURES!, "utf8"),
      );
      const state = `mfa-${rejection}-${locale}`;
      const actor = fixtures[state];
      await page.goto(authorize(locale, state, true));
      await page.locator("#username").fill(actor.username);
      await page.locator("#password").fill(actor.password);
      await page.locator("#kc-login").click();
      const field = page.locator("#otp");
      await expect(field).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", locale);

      const otpAt = (step: number) => {
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(step));
        const mac = createHmac("sha256", actor.secret).update(counter).digest();
        const offset = mac.at(-1)! & 15;
        return String(
          (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000,
        ).padStart(6, "0");
      };
      // Sample the native runtime's shared host clock once. No wait for a code to expire.
      const step = Math.floor(Date.now() / 30_000);
      const nearby = new Set(
        [-2, -1, 0, 1, 2].map((offset) => otpAt(step + offset)),
      );
      const candidates =
        rejection === "expired"
          ? [-10, -11, -12, -13].map((offset) => otpAt(step + offset))
          : ["000000", "111111", "222222", "333333"];
      const rejected = candidates.find((value) => !nearby.has(value));
      expect(
        Boolean(rejected),
        "code is outside the accepted time window",
      ).toBe(true);
      await field.fill(rejected!);
      await page.locator("#kc-login").click();
      await expect(
        page.locator('[role="alert"]').filter({ visible: true }),
      ).toBeVisible();
      await expect(field).toBeVisible();
      expect(new URL(page.url()).origin).toBe(base);
    });
  }
});
