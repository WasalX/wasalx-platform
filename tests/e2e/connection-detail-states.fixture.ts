import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import { createTranslator } from "../../lib/i18n/translate";
import { axeOnReady } from "../helpers/browser-readiness.mjs";
import { journeyCapturePath } from "./journey-captures.mjs";
import { expectTokenColor } from "./meta-signup.fixture";
import { captureViewport } from "./viewport-capture";

// Issue 1499: connection detail leads with its state, a one-line meaning and one primary next action,
// on the first screen at desktop and 390 px. The detail read is mocked at the portal boundary
// (simulated provider evidence). Runs in the tenant_admin shards, which have room under their job cap;
// owners and administrators share connection control.

export const connectionDetailStatesCaptureTitle = (theme: string) =>
  `Administrator sees each connection state lead with its next step in ${theme}`;

const connectionId = "12000000-0000-4000-8000-000000000002";
const operation = (type: string, state: string) => ({
  latest_operation_id: "operation-state-header",
  latest_operation_type: type,
  latest_operation_state: state,
  latest_operation_attempts: 1,
  latest_operation_created_at: "2026-01-01T00:00:00.000Z",
});
// Each state shows its guidance title and offers exactly one next action.
const scenarios = [
  {
    capture: "connection-state-revoked",
    title: "tenant.connection.guidance.revoked.title",
    action: "tenant.connection.next.connect",
    detail: {
      state: "REVOKED",
      provider_session_state: "STOPPED",
      provider_state: "STOPPED",
      ...operation("DISCONNECT", "SUCCEEDED"),
    },
  },
  {
    capture: "connection-state-paused",
    title: "tenant.connection.guidance.paused.title",
    action: "tenant.connection.next.start",
    detail: {
      state: "PAUSED",
      provider_session_state: "STOPPED",
      provider_state: "STOPPED",
      ...operation("PAUSE", "SUCCEEDED"),
    },
  },
  {
    capture: "connection-state-connecting",
    title: "tenant.connection.guidance.connecting.title",
    action: "tenant.connection.next.check",
    detail: {
      state: "CONNECTING",
      provider_session_state: "STARTING",
      provider_state: "STARTING",
      ...operation("START", "RUNNING"),
    },
  },
  {
    capture: "connection-state-awaiting-auth",
    title: "tenant.connection.guidance.awaitingAuthorization.title",
    action: "tenant.connection.next.authorize",
    detail: {
      state: "AWAITING_AUTH",
      provider_session_state: "SCAN_QR_CODE",
      provider_state: "SCAN_QR_CODE",
      ...operation("RESTART", "SUCCEEDED"),
    },
  },
  {
    capture: "connection-state-failed",
    title: "tenant.connection.guidance.failed.title",
    action: "tenant.connection.next.restart",
    detail: {
      state: "FAILED",
      provider_session_state: "FAILED",
      provider_state: "FAILED",
      ...operation("RESTART", "FAILED_TERMINAL"),
    },
  },
] as const;

export function registerConnectionDetailStateJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );

  for (const theme of ["dark", "light"] as const) {
    test(
      connectionDetailStatesCaptureTitle(theme),
      async ({ page }, testInfo) => {
        let current: (typeof scenarios)[number] = scenarios[0];
        // A later read can answer with another state, as a check that finds the connection connected.
        let nextRead: Record<string, unknown> | null = null;
        let detailReads = 0;
        const starts: (string | undefined)[] = [];
        await page.route(
          `**/api/connections/${connectionId}`,
          async (route) => {
            detailReads += 1;
            const response = await route.fetch();
            await route.fulfill({
              response,
              json: {
                ...(await response.json()),
                engine: "GOWS",
                action_reason: null,
                ...(nextRead ?? current.detail),
              },
            });
          },
        );
        await page.route(
          `**/api/connections/${connectionId}/start`,
          async (route) => {
            starts.push(route.request().headers()["idempotency-key"]);
            await route.fulfill({
              status: 202,
              json: { operation: { type: "START", state: "QUEUED" } },
            });
          },
        );
        await open(page, "connections");
        if (theme === "light") {
          await page
            .getByRole("button", {
              name: t("tenant.theme.switchLight"),
              exact: true,
            })
            .click();
        }
        const application = page.locator('[data-application-ready="true"]');
        await expect(application).toHaveCSS("color-scheme", theme);
        await expect(application).toHaveAttribute("data-locale", locale);
        const row = page
          .getByRole("region", {
            name: t("tenant.connections.messagingTitle"),
            exact: true,
          })
          .getByRole("row")
          .filter({ has: page.getByText("Returns desk", { exact: true }) });
        const dialog = page.getByRole("dialog", {
          name: t("tenant.connection.detailsLabel"),
        });

        for (const scenario of scenarios) {
          current = scenario;
          await row.getByRole("button").click();
          const header = dialog.locator(".connection-detail-state");
          await expect(header.locator("#connection-state-title")).toHaveText(
            t(scenario.title),
          );
          const action = header.getByRole("button", {
            name: t(scenario.action),
            exact: true,
          });
          // The next step is on the first screen: no scrolling inside the dialog or the page.
          await expect(action).toBeInViewport({ ratio: 1 });
          await expect(header.getByRole("button")).toHaveCount(1);
          await expectTokenColor(
            action,
            "backgroundColor",
            "--wx-color-accent-solid",
          );
          // Lifecycle controls that cannot apply name their reason.
          const start = dialog.getByRole("button", {
            name: t("tenant.connection.lifecycle.action.start"),
            exact: true,
          });
          if (await start.isDisabled()) {
            await expect(start).toHaveAttribute(
              "aria-describedby",
              /^connection-lifecycle-(?:reason|pending)$/u,
            );
            await expect(start).toHaveAccessibleDescription(/\S/u);
          }
          await captureViewport(page, header, [action], {
            path: journeyCapturePath(
              scenario.capture,
              testInfo.project.name,
              theme,
              locale,
            ),
            animations: "disabled",
            caret: "hide",
            scale: "css",
          });

          if (scenario.capture === "connection-state-revoked") {
            // A revoked connection keeps no live controls: the group-messaging switch is gone and lifecycle actions explain why.
            await expect(
              dialog.getByRole("button", {
                name: t("tenant.connection.sendPolicy.initiationToggle"),
                exact: true,
              }),
            ).toHaveCount(0);
            for (const key of ["start", "restart", "pause"] as const) {
              const control = dialog.getByRole("button", {
                name: t(`tenant.connection.lifecycle.action.${key}`),
                exact: true,
              });
              await expect(control).toBeDisabled();
              await expect(control).toHaveAccessibleDescription(
                t("tenant.connection.lifecycle.unavailableReason", {
                  state: t("tenant.connection.lifecycle.state.revoked"),
                }),
              );
            }
            expect(
              (
                await (
                  await axeOnReady(page, "dialog")
                )
                  .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
                  .analyze()
              ).violations,
            ).toEqual([]);
            // "Connect again" opens Connect number in place of the detail.
            await action.click();
            await expect(dialog).toHaveCount(0);
            const setup = page.getByRole("dialog", {
              name: t("tenant.setup.ariaLabel"),
            });
            await expect(
              setup.getByRole("heading", {
                name: t("tenant.setup.steps.chooseTitle"),
                exact: true,
              }),
            ).toBeVisible();
            await setup
              .getByRole("button", {
                name: t("tenant.setup.actions.cancel"),
                exact: true,
              })
              .click();
            await expect(setup).toHaveCount(0);
            // Focus comes back to the connection's row action, never the page body.
            await expect(row.getByRole("button")).toBeFocused();
            continue;
          }
          if (scenario.capture === "connection-state-paused") {
            // The group-messaging switch is live where it applies, so its absence on a revoked connection is the state rule.
            await expect(
              dialog.getByRole("button", {
                name: t("tenant.connection.sendPolicy.initiationToggle"),
                exact: true,
              }),
            ).toHaveCount(1);
            await action.click();
            await expect(
              dialog.getByRole("status").filter({
                hasText: t("tenant.connection.lifecycle.accepted", {
                  action: t("tenant.connection.lifecycle.action.start"),
                }),
              }),
            ).toBeVisible();
            expect(starts).toHaveLength(1);
          } else if (scenario.capture === "connection-state-connecting") {
            const before = detailReads;
            nextRead = {
              state: "WORKING",
              provider_session_state: "WORKING",
              provider_state: "WORKING",
              ...operation("START", "SUCCEEDED"),
            };
            await action.click();
            await expect.poll(() => detailReads).toBeGreaterThan(before);
            // A connected connection has no next action, so the focused button goes and focus moves to the state title.
            await expect(header.getByRole("button")).toHaveCount(0);
            await expect(
              header.locator("#connection-state-title"),
            ).toBeFocused();
            nextRead = null;
          } else if (scenario.capture === "connection-state-awaiting-auth") {
            await action.click();
            await expect(
              dialog.getByRole("heading", {
                name: t("tenant.connection.authorization.title"),
                exact: true,
              }),
            ).toBeFocused();
          }
          await dialog
            .getByRole("button", {
              name: t("tenant.connection.closeDetails"),
              exact: true,
            })
            .click();
          await expect(dialog).toHaveCount(0);
        }
        expect(starts).toHaveLength(1);
      },
    );
  }
}
