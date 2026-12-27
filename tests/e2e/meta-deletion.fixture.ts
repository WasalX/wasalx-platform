import { axeOnReady } from "../helpers/browser-readiness.mjs";
import {
  expect,
  test,
  type Page,
  type Response,
  type Route,
  type TestInfo,
} from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import type { Locale } from "../../lib/i18n/locales.ts";
import { requireFixtureInput } from "./fixture-prerequisites.mjs";
import {
  journeyCapturePath,
  publicReceiptCaptureTitle,
} from "./journey-captures.mjs";
import { captureViewport } from "./viewport-capture";

const publicPath = "/privacy/meta-deletion";
const statusPath = "/api/meta-deletion/status";

async function assertPublicStatus(
  response: Response,
  code: string,
  state: "HELD" | "UNAVAILABLE",
) {
  const request = response.request();
  expect(request.method()).toBe("POST");
  expect(new URL(request.url()).search).toBe("");
  expect(request.postDataJSON()).toEqual({ code });
  expect(await request.headerValue("cookie")).toBeNull();
  expect(response.status()).toBe(200);
  expect(await response.headerValue("cache-control")).toContain("no-store");
  expect(await response.headerValue("referrer-policy")).toBe("no-referrer");
  expect(await response.json()).toEqual({ state });
}

export function registerPublicDeletionReceiptCaptures(locale: Locale) {
  const copy = getMessages(locale);
  test.describe("Public deletion receipt", () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test(publicReceiptCaptureTitle, async ({ context, page }, info) => {
      const valid = requireFixtureInput("WASALX_E2E_DELETION_RECEIPT");
      const expired = requireFixtureInput(
        "WASALX_E2E_EXPIRED_DELETION_RECEIPT",
      );
      const origin = new URL(requireFixtureInput("WASALX_E2E_PLATFORM_URL"))
        .origin;
      await context.addCookies([
        { name: "wasalx_locale", value: locale, url: origin },
      ]);
      const peer = await context.newPage();
      for (const tab of [page, peer])
        await tab.clock.setFixedTime(new Date("2026-11-26T12:00:00.000Z"));
      const isStatus = (response: Response) =>
        new URL(response.url()).pathname === statusPath;
      const endpoint = `**${statusPath}`;
      const arriving: Route[] = [];
      // Forward both real requests together after both tabs have reached the network boundary.
      const releasePair = async (route: Route) => {
        arriving.push(route);
        if (arriving.length === 2) {
          await Promise.all(arriving.map((request) => request.continue()));
        }
      };
      await context.route(endpoint, releasePair);
      const responses = await Promise.all(
        [page, peer].map(async (tab) => {
          const [response] = await Promise.all([
            tab.waitForResponse(isStatus),
            tab.goto(`${publicPath}#${valid}`),
          ]);
          return response;
        }),
      );
      await context.unroute(endpoint, releasePair);
      for (const response of responses)
        await assertPublicStatus(response, valid, "HELD");

      const status = (tab: Page) =>
        tab.getByRole("main").locator('section[aria-live="polite"]');
      const heading = (tab: Page, state: "HELD" | "UNAVAILABLE") =>
        status(tab).getByRole("heading", {
          name: copy[`platform.deletion.state.${state}`],
          exact: true,
        });
      for (const tab of [page, peer]) {
        await expect(tab).toHaveURL(new URL(publicPath, origin).href);
        await expect(tab.getByRole("main")).toHaveAttribute(
          "dir",
          locale === "ar" ? "rtl" : "ltr",
        );
        await expect(heading(tab, "HELD")).toBeVisible();
        await expect(tab.getByRole("alert")).toHaveCount(0);
      }

      const main = page.getByRole("main");
      const capture = async (name: string, state: "HELD" | "UNAVAILABLE") => {
        for (const theme of ["light", "dark-preview"] as const) {
          if (theme === "dark-preview") {
            // Preview the existing dark tokens on this normally light-only public route.
            await main.evaluate((element) =>
              element.classList.replace("theme-light", "theme-dark"),
            );
          }
          await expect(main).toHaveCSS(
            "color-scheme",
            theme === "light" ? "light" : "dark",
          );
          await captureViewport(
            page,
            status(page),
            [
              heading(page, state),
              status(page).getByText(
                copy[`platform.deletion.detail.${state}`],
                { exact: true },
              ),
            ],
            {
              path: journeyCapturePath(name, info.project.name, theme, locale),
              animations: "disabled",
              caret: "hide",
              scale: "css",
            },
          );
        }
        await main.evaluate((element) =>
          element.classList.replace("theme-dark", "theme-light"),
        );
      };
      await capture("public-deletion-receipt-valid", "HELD");

      await peer.goto("about:blank");
      await peer.goto(`${publicPath}#invalid-code`);
      await expect(heading(peer, "UNAVAILABLE")).toBeVisible();
      await expect(peer).toHaveURL(new URL(publicPath, origin).href);
      await expect(peer.getByRole("alert")).toHaveCount(0);
      const invalidText = await status(peer).innerText();

      for (const [code, name] of [
        ["b".repeat(64), "public-deletion-receipt-unavailable"],
        [expired, "public-deletion-receipt-expired"],
      ]) {
        await main
          .getByRole("textbox", {
            name: copy["platform.deletion.code"],
            exact: true,
          })
          .fill(code);
        const [response] = await Promise.all([
          page.waitForResponse(isStatus),
          main
            .getByRole("button", {
              name: copy["platform.deletion.check"],
              exact: true,
            })
            .click(),
        ]);
        await assertPublicStatus(response, code, "UNAVAILABLE");
        await expect(heading(page, "UNAVAILABLE")).toBeVisible();
        await expect(status(page)).toHaveText(invalidText, {
          useInnerText: true,
        });
        await expect(main.getByRole("alert")).toHaveCount(0);
        await capture(name, "UNAVAILABLE");
      }
    });
  });
}

export function registerUnavailableDeletionReceipt(locale: Locale, role: string) {
  if (role !== "agent") return;
  const copy = getMessages(locale);
  test("invalid and unknown deletion receipt codes show the same safe status", { tag: "@desktop-only" }, async ({ page }) => {
    const code = "b".repeat(64);
    const lookups: unknown[] = [];
    await page.route("**/api/meta-deletion/status", route => {
      lookups.push(route.request().postDataJSON());
      return route.fulfill({ json: { state: "UNAVAILABLE" } });
    });

    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      lookups.length = 0;
      const visibleStates: string[] = [];
      for (const [fragment, expectedLookups] of [["invalid-code", []], [code, [{ code }]]] as const) {
        await page.goto("about:blank");
        await page.goto("/privacy/meta-deletion#" + fragment);
        const main = page.getByRole("main");
        await expect(main.getByRole("heading", { name: copy["platform.deletion.state.UNAVAILABLE"], exact: true })).toBeVisible();
        await expect(main.getByRole("alert")).toHaveCount(0);
        await expect(page).toHaveURL(/\/privacy\/meta-deletion$/u);
        expect(lookups).toEqual(expectedLookups);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => window.innerWidth)).toBe(width);
        visibleStates.push(await main.innerText());
      }
      expect(visibleStates[1]).toBe(visibleStates[0]);
    }
  });

  test("a public deletion receipt becomes unavailable at expiry", { tag: "@desktop-only" }, async ({ page }) => {
    const width = 390;
    const code = "c".repeat(64);
    const expiresAt = Date.parse("2026-12-03T18:00:00.000Z");
    let now = expiresAt - 1;
    const lookups: unknown[] = [];
    await page.setViewportSize({ width, height: 844 });
    await page.clock.setFixedTime(now);
    await page.route("**/api/meta-deletion/status", async route => {
      const request = route.request();
      expect(request.method()).toBe("POST");
      expect(new URL(request.url()).search).toBe("");
      lookups.push(request.postDataJSON());
      const instant = await page.evaluate(() => Date.now());
      expect(instant).toBe(now);
      await route.fulfill({ json: { state: instant < expiresAt ? "HELD" : "UNAVAILABLE" } });
    });

    await page.goto("/privacy/meta-deletion#" + code);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: copy["platform.deletion.state.HELD"], exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/privacy\/meta-deletion$/u);
    now = expiresAt;
    await page.clock.setFixedTime(now);
    await main.getByRole("button", { name: copy["platform.deletion.check"], exact: true }).click();
    await expect(main.getByRole("heading", { name: copy["platform.deletion.state.UNAVAILABLE"], exact: true })).toBeVisible();
    await expect(main.getByRole("alert")).toHaveCount(0);
    expect(lookups).toEqual([{ code }, { code }]);
  });

}

// UI fixture only. It does not prove an actual Meta callback or delete outcome.
export async function metaDeletionStatusJourney(page:Page,locale:Locale,testInfo:TestInfo) {
  const messages=getMessages(locale),code="a".repeat(64);let calls=0;
  const states=["SCOPE_REVIEW_REQUIRED","NEEDS_INFORMATION","HELD","REFUSED","UNAVAILABLE"] as const;
  await page.route("**/api/meta-deletion/status",async route=>{
    calls++;expect(route.request().method()).toBe("POST");expect(new URL(route.request().url()).search).toBe("");
    expect(route.request().postDataJSON()).toEqual({code});expect(route.request().headers().cookie).toBeUndefined();
    expect(route.request().url()).not.toContain(code);
    await route.fulfill({json:{state:states[Math.min(calls-1,states.length-1)],...(states[Math.min(calls-1,states.length-1)]==="REFUSED"?{refusalPolicyUrl:"https://policy.example.invalid/retention"}:{})},headers:{"cache-control":"no-store","referrer-policy":"no-referrer"}});
  });
  await page.goto(`/privacy/meta-deletion#${code}`);
  const root=page.getByRole("main");
  await expect(root.getByRole("heading",{name:messages["platform.deletion.state.SCOPE_REVIEW_REQUIRED"],exact:true})).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");expect(new URL(page.url()).search).toBe("");
  expect(calls).toBe(1); // Exactly one initial lookup after fragment removal.
  // The steps report receipt and an open review only, never a deletion.
  const steps=root.getByRole("list",{name:messages["entry.deletion.steps"],exact:true}).getByRole("listitem");
  await expect(steps).toHaveText([messages["entry.deletion.received"],messages["entry.deletion.checking"]]);
  await expect(root.getByRole("group",{name:messages["common.locale.label"],exact:true})).toBeVisible();
  await expect(root.locator('fieldset button[aria-pressed="true"]')).toHaveCount(1);
  await expect(root).toHaveAttribute("dir",locale==="ar"?"rtl":"ltr");
  for(const state of states.slice(1)){
    await root.getByRole("button",{name:messages["platform.deletion.check"],exact:true}).click();
    await expect(root.getByRole("heading",{name:messages[`platform.deletion.state.${state}`],exact:true})).toBeVisible();
    await expect(steps).toHaveText(state==="UNAVAILABLE"?[]:[messages["entry.deletion.received"],messages[state==="REFUSED"?"entry.deletion.checked":"entry.deletion.checking"]]);
    if(state==="REFUSED")await expect(root.getByRole("link",{name:messages["platform.deletion.policy"],exact:true})).toHaveAttribute("href","https://policy.example.invalid/retention");
  }
  expect(await root.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
  const result=await (await axeOnReady(page, "main")).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze();expect(result.violations).toEqual([]);
  await testInfo.attach(`meta-deletion-status-${locale}`,{body:await root.screenshot(),contentType:"image/png"});
  expect(calls).toBe(5);
}
