import { openAccountPage } from "../helpers/account-page.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";

// Only the picker responses and the switch destination are intercepted. The shell
// uses a copy of the disposable harness session in a separate browser context.
export async function assertWorkspacePicker(
  t,
  browser,
  signedIn,
  origin,
  currentId,
  otherId,
) {
  const current = {
    id: currentId,
    name: "Tenant Alpha",
    slug: "alpha",
    current: true,
    role: "tenant_owner",
  };
  const other = {
    ...current,
    id: otherId,
    name: "Tenant Beta",
    slug: "beta",
    current: false,
  };
  const options = Array.from({ length: 99 }, (_, i) => ({
    ...other,
    id: `40000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `Workspace ${i + 1}`,
    slug: `workspace-${i + 1}`,
  }));
  const first = [...options, current];
  const cursor = "fixture+/=cursor";
  for (const locale of ["en", "ar"]) {
    for (const outcome of ["authorized", "revoked"]) {
      await t.test(
        `workspace picker restarts after a stale cursor: ${locale}, ${outcome}`,
        async () => {
          const context = await browser.newContext({
            storageState: await signedIn.storageState(),
          });
          const releaseRestart = Promise.withResolvers();
          try {
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const page = await context.newPage();
            const shell = page
              .locator("[data-shell-validation]")
              .filter({ visible: true });
            const ready = page.locator('[data-application-ready="true"]');
            const picker = shell.locator(".workspace-select");
            const more = picker.getByRole("button", {
              name:
                locale === "en"
                  ? "Load more workspaces"
                  : "تحميل المزيد من مساحات العمل",
              exact: true,
            });
            const stale = picker.getByRole("button", {
              name: other.name,
              exact: true,
              includeHidden: true,
            });
            let conflict = false;
            let restarts = 0;
            let continuations = 0;
            await page.route(
              (url) =>
                url.origin === origin && url.pathname === "/api/workspaces",
              async (route) => {
                assert.equal(route.request().method(), "GET");
                const params = new URL(route.request().url()).searchParams;
                if (params.size) {
                  continuations++;
                  if (params.get("cursor") === cursor)
                    return route.fulfill({
                      json: { data: [other] },
                      headers: { "X-Next-Cursor": "fixture-stale" },
                    });
                  assert.ok(params.get("cursor") === "fixture-stale");
                  conflict = true;
                  return route.fulfill({ status: 409, json: {} });
                }
                if (!conflict)
                  return route.fulfill({
                    json: { data: [current] },
                    headers: { "X-Next-Cursor": cursor },
                  });
                restarts++;
                await releaseRestart.promise;
                if (outcome === "revoked")
                  return route.fulfill({ status: 403, json: {} });
                return route.fulfill({
                  json: { data: [current, options[0]] },
                });
              },
            );
            await page.goto(`${origin}/app`);
            await expect(ready).toBeVisible();
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              locale === "en" ? "ltr" : "rtl",
            );
            await openAccountPage(page);
            await picker.locator("summary").click();
            await more.click();
            await expect(stale).toBeVisible();
            await more.focus();
            await expect(more).toBeFocused();
            await pressWhenReady(more, "Enter", { alreadyFocused: true });
            // Hold the fresh response so the discarded choices and closed access gate can be observed.
            await expect(
              shell.and(page.locator('[data-shell-validation="checking"]')),
            ).toBeVisible();
            await expect(stale).toHaveCount(0);
            releaseRestart.resolve();
            if (outcome === "revoked") {
              await expect(
                page
                  .locator("#session-expired-title")
                  .filter({ visible: true }),
              ).toBeVisible();
              await expect(ready).toHaveCount(0);
            } else {
              await expect(ready).toBeVisible();
              await expect(picker.locator("summary")).toBeFocused();
              await expect(
                picker.locator('[aria-current="true"]'),
              ).toHaveAttribute("aria-label", current.name);
              await expect(
                picker.locator("button", { hasText: options[0].name }),
              ).toHaveCount(1);
              await expect(picker.locator("button[aria-label]")).toHaveCount(2);
              await expect(stale).toHaveCount(0);
              await expect(more).toHaveCount(0);
            }
            assert.equal(restarts, 1);
            assert.equal(continuations, 2);
          } finally {
            releaseRestart.resolve();
            await context.close();
          }
        },
      );
    }
  }
  for (const [locale, width, height] of [
    ["en", 1440, 844],
    ["en", 820, 1180],
    ["ar", 820, 1180],
    ["ar", 390, 844],
    ["en", 390, 844],
    ["ar", 1440, 844],
  ]) {
    await t.test(
      `workspace picker beyond the first page, ${locale} at ${width}px`,
      async () => {
        const context = await browser.newContext({
          storageState: await signedIn.storageState(),
          viewport: { width, height },
        });
        try {
          await context.addCookies([
            { name: "wasalx_locale", value: locale, url: origin },
          ]);
          const page = await context.newPage();
          const ready = page.locator('[data-application-ready="true"]');
          const details = ready.locator(".workspace-select");
          const choices = details.locator("button[aria-label]");
          const more = details.getByRole("button", {
            name:
              locale === "en"
                ? "Load more workspaces"
                : "تحميل المزيد من مساحات العمل",
            exact: true,
          });
          const nextOption = details.getByRole("button", {
            name: other.name,
            exact: true,
          });
          const status = details.getByRole("status");
          let pageCount = 0;
          let continuation = "error";
          let switches = 0;
          const held = Promise.withResolvers();
          const released = Promise.withResolvers();
          await page.route(
            (url) =>
              url.origin === origin && url.pathname === "/api/workspaces",
            async (route) => {
              assert.equal(route.request().method(), "GET");
              const params = new URL(route.request().url()).searchParams;
              if (!params.size) {
                return route.fulfill({
                  json: { data: first },
                  headers: { "X-Next-Cursor": cursor },
                });
              }
              assert.deepEqual([...params.keys()], ["cursor"]);
              assert.ok(
                params.get("cursor") === cursor,
                "the opaque cursor must round-trip unchanged",
              );
              pageCount++;
              if (continuation === "error")
                return route.fulfill({ status: 503, json: {} });
              if (continuation === "oversized")
                return route.fulfill({
                  json: { data: [{ ...other, name: "x".repeat(262144) }] },
                });
              await held.promise;
              try {
                await route.fulfill({
                  json: { data: [options[0], other, other] },
                });
              } finally {
                released.resolve();
              }
            },
          );
          await page.route(
            (url) => url.origin === origin && url.pathname === "/auth/login",
            async (route) => {
              const url = new URL(route.request().url());
              assert.equal(url.searchParams.get("tenant_id"), otherId);
              assert.equal(url.searchParams.get("return_to"), "/app");
              switches++;
              await route.fulfill({
                contentType: "text/html",
                body: "<title>Switched</title>",
              });
            },
          );
          await page.goto(`${origin}/app`);
          await expect(ready).toBeVisible();
          await openAccountPage(page);
          await details.locator("summary").click();
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            locale === "en" ? "ltr" : "rtl",
          );
          await expect(
            details.locator('[aria-current="true"]'),
          ).toHaveAccessibleName(current.name);
          await expect(choices).toHaveCount(first.length);
          await expect(nextOption).toHaveCount(0);
          assert.equal(pageCount, 0);
          await expect(more).toBeVisible();
          await more.focus();
          await pressWhenReady(more, "Enter", { alreadyFocused: true });
          await expect(status).toHaveText(
            locale === "en"
              ? "Couldn’t load more workspaces. Try again."
              : "تعذّر تحميل المزيد من مساحات العمل. حاول مجددًا.",
          );
          await expect(choices).toHaveCount(first.length);
          await expect(more).toBeVisible();
          await expect(more).toBeFocused();
          await expect(ready).toBeVisible();
          assert.equal(pageCount, 1);
          continuation = "oversized";
          const oversized = page.waitForResponse((response) =>
            new URL(response.url()).searchParams.has("cursor"),
          );
          await more.click();
          await oversized;
          await expect(status).toHaveText(
            locale === "en"
              ? "Couldn’t load more workspaces. Try again."
              : "تعذّر تحميل المزيد من مساحات العمل. حاول مجددًا.",
          );
          await expect(choices).toHaveCount(first.length);
          continuation = "held";
          const pending = page.waitForRequest((request) =>
            new URL(request.url()).searchParams.has("cursor"),
          );
          await more.click();
          await pending;
          try {
            await expect(more).toHaveAttribute("aria-disabled", "true");
            await more.dispatchEvent("click");
          } finally {
            held.resolve();
          }
          await released.promise;
          await expect(nextOption).toBeFocused();
          await expect(status).toHaveText(
            locale === "en"
              ? "More workspaces loaded."
              : "تم تحميل المزيد من مساحات العمل.",
          );
          await expect(details.getByRole("button")).toHaveCount(101);
          await expect(
            details.locator('[aria-current="true"]'),
          ).toHaveAccessibleName(current.name);
          await expect(more).toHaveCount(0);
          assert.equal(pageCount, 3);
          await nextOption.press("Escape");
          await expect(details.locator("summary")).toBeFocused();
          await pressWhenReady(details.locator("summary"), "Enter", { alreadyFocused: true });
          await nextOption.click();
          await expect(page).toHaveTitle("Switched");
          assert.equal(switches, 1);
        } finally {
          await context.close();
        }
      },
    );
  }
  await t.test(
    "workspace picker cancels held continuation on focus refresh and rejects invalid pages",
    async () => {
      const context = await browser.newContext({
        storageState: await signedIn.storageState(),
        viewport: { width: 1440, height: 844 },
      });
      const held = Promise.withResolvers();
      const released = Promise.withResolvers();
      try {
        await context.addCookies([
          { name: "wasalx_locale", value: "en", url: origin },
        ]);
        const page = await context.newPage();
        const ready = page.locator('[data-application-ready="true"]');
        const details = ready.locator(".workspace-select");
        const more = details.getByRole("button", {
          name: "Load more workspaces",
          exact: true,
        });
        const nextOption = details.getByRole("button", {
          name: other.name,
          exact: true,
        });
        let responseMode = "paged";
        let continuation = "held";
        page.on("request", (request) => {
          if (
            request.isNavigationRequest() &&
            new URL(request.url()).pathname === "/app" &&
            responseMode.startsWith("mismatch")
          )
            responseMode = "legacy";
        });
        await page.route(
          (url) => url.origin === origin && url.pathname === "/api/workspaces",
          async (route) => {
            assert.equal(route.request().method(), "GET");
            const params = new URL(route.request().url()).searchParams;
            if (!params.size) {
              if (responseMode === "revoked")
                return route.fulfill({ status: 403, json: {} });
              const cases = {
                missing: [other],
                duplicate: [current, current],
                legacy: [current, other],
                single: [current],
                mismatchRole: [{ ...current, role: "auditor" }],
                mismatchTenant: [{ ...other, current: true }],
              };
              const rows = cases[responseMode] ?? first;
              return route.fulfill({
                json: { data: rows },
                headers: ["paged", "single"].includes(responseMode)
                  ? { "X-Next-Cursor": cursor }
                  : {},
              });
            }
            if (continuation === "denied")
              return route.fulfill({ status: 403, json: {} });
            if (continuation === "wrong-current")
              return route.fulfill({
                json: { data: [{ ...other, current: true }] },
              });
            await held.promise;
            try {
              await route.fulfill({
                json: { data: [options[0], other, other] },
              });
            } finally {
              released.resolve();
            }
          },
        );
        const open = async () => {
          await expect(ready).toBeVisible();
          await openAccountPage(page);
          await details.locator("summary").click();
        };
        await page.goto(`${origin}/app`);
        await open();
        const pending = page.waitForRequest((request) =>
          new URL(request.url()).searchParams.has("cursor"),
        );
        await more.click();
        await pending;
        try {
          await expect(more).toHaveAttribute("aria-disabled", "true");
          responseMode = "legacy";
          const fresh = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/api/workspaces" &&
              !new URL(response.url()).search,
          );
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await fresh;
          await expect(more).toHaveCount(0);
        } finally {
          held.resolve();
        }
        await released.promise;
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        await expect(details.getByRole("button")).toHaveCount(2);
        await expect(ready).toBeVisible();
        for (const invalid of [
          "mismatchRole",
          "mismatchTenant",
          "duplicate",
          "missing",
          "revoked",
        ]) {
          responseMode = invalid;
          if (invalid.startsWith("mismatch")) {
            const reload = page.waitForEvent("domcontentloaded");
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            await reload;
            await expect(ready).toBeVisible();
          } else {
            await page.reload();
            await expect(
              page.locator("#session-expired-title").filter({ visible: true }),
            ).toBeVisible();
            await expect(ready).toHaveCount(0);
          }
        }
        for (const rejected of ["wrong-current", "denied"]) {
          responseMode = "single";
          continuation = rejected;
          await page.reload();
          await open();
          await expect(
            details.locator('[aria-current="true"]'),
          ).toHaveAccessibleName(current.name);
          await expect(nextOption).toHaveCount(0);
          responseMode = "revoked";
          await more.click();
          await expect(
            page.locator("#session-expired-title").filter({ visible: true }),
          ).toBeVisible();
          await expect(ready).toHaveCount(0);
        }
      } finally {
        held.resolve();
        await context.close();
      }
    },
  );
}
