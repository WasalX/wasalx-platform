import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages";
import type { MetaSignupAttemptView } from "../../lib/meta-signup-contract.ts";
import { createTranslator } from "../../lib/i18n/translate";
import { axeOnReady, readyBoundingBox } from "../helpers/browser-readiness.mjs";
import { journeyCapturePath } from "./journey-captures.mjs";
import { expectTokenColor } from "./meta-signup.fixture";
import { captureViewport } from "./viewport-capture";

// Issue 1500: when the workspace's guided setup capability is off, Connect number step 2 states that
// first, offers manual setup as its one primary action and keeps the step counter at 2 of 3.
// The capability is mocked at the portal boundary (simulated provider evidence, never live Meta).
// Runs in the tenant_admin shards, which have room under their job cap; owners and administrators share this step.

export const metaSignupUnavailableCaptureTitle = (theme: string) =>
  `Administrator sees manual setup first when guided setup is unavailable in ${theme}`;

export function registerMetaSignupUnavailableJourneys(
  locale: Locale,
  role: string,
  open: (page: Page, view: string) => Promise<void>,
  expectFailure: (page: Page, path: string, status: number) => void,
) {
  if (role !== "tenant_admin") return;
  const t = createTranslator(
    getMessages(locale) as Readonly<Record<string, string>>,
  );
  const counter = t("tenant.setup.eyebrow", {
    step: formatNumber(2, locale),
    total: formatNumber(3, locale),
  });

  async function startMetaSetup(page: Page) {
    await page
      .getByRole("button", {
        name: t("tenant.connections.connect"),
        exact: true,
      })
      .click();
    const dialog = page.getByRole("dialog", {
      name: t("tenant.setup.ariaLabel"),
    });
    await dialog
      .getByText(t("tenant.setup.providers.metaTitle"), { exact: true })
      .click();
    await dialog
      .getByLabel(t("tenant.setup.name.label"))
      .fill("Customer service");
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.continue"),
        exact: true,
      })
      .click();
    return dialog;
  }

  // An earlier guided attempt that can still move (open): it keeps step 2's normal view.
  const openAttempt: MetaSignupAttemptView = {
    purpose: "NEW_NUMBER",
    attemptId: "44000000-0000-4000-8000-000000001500",
    connectionId: "45000000-0000-4000-8000-000000001500",
    revision: 4,
    status: "SELECTION_REQUIRED",
    nextAction: "SELECT_NUMBER",
    selectionRevision: 1,
    expiresAt: "2099-01-01T00:00:00.000Z",
    canCancel: true,
    canStartAgain: false,
    choices: [
      {
        choiceId: "46000000-0000-4000-8000-000000001500",
        businessName: "Synthetic Company",
        accountName: "Customer service",
        displayPhoneNumber: "12025550143",
        mode: "STANDARD",
        numberState: "REGISTRATION_REQUIRED",
        selectable: true,
      },
    ],
    readiness: {
      authorization: "VERIFIED",
      number: "PENDING",
      subscription: "PENDING",
      messaging: "UNKNOWN",
      payment: {
        requestedPayer: "CUSTOMER",
        status: "MANAGED_IN_META",
        paymentMethodVerified: false,
      },
    },
  };

  for (const theme of ["dark", "light"] as const) {
    test(
      metaSignupUnavailableCaptureTitle(theme),
      async ({ page }, testInfo) => {
        let guidedEnabled = false;
        const reads: string[] = [];
        await page.route("**/api/connections/meta/signup/**", async (route) => {
          const path = new URL(route.request().url()).pathname.split(
            "/signup/",
          )[1]!;
          if (route.request().method() !== "GET")
            throw new Error(`Unexpected signup write: ${path}`);
          reads.push(path);
          await route.fulfill({
            json:
              path === "capabilities"
                ? guidedEnabled
                  ? { enabled: true, payerModes: ["CUSTOMER"] }
                  : {
                      enabled: false,
                      unavailableReason: "META_SIGNUP_NOT_CONFIGURED",
                      payerModes: ["CUSTOMER"],
                    }
                : { attempt: null },
          });
        });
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

        let dialog = await startMetaSetup(page);
        const title = dialog.getByRole("heading", {
          name: t("tenant.metaSignup.guidedUnavailable.title"),
          exact: true,
        });
        await expect(title).toBeVisible();
        await expect(
          dialog
            .getByRole("status")
            .filter({ hasText: t("tenant.metaSignup.guidedUnavailable.body") }),
        ).toBeVisible();
        // The step counter shows 2 of 3 here and stays the same on the manual form.
        await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
        // Neither guided purpose can proceed, so the question and the link-styled route are gone.
        await expect(
          dialog.getByRole("radio", {
            name: t("tenant.metaSignup.addAccess.purpose.NEW_NUMBER"),
          }),
        ).toHaveCount(0);
        await expect(
          dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(
          dialog.getByRole("button", {
            name: t("tenant.metaSignup.manual"),
            exact: true,
          }),
        ).toHaveCount(0);
        // Manual setup is the one primary action: a solid violet button, not a link.
        const manual = dialog.getByRole("button", {
          name: t("tenant.metaSignup.guidedUnavailable.manual"),
          exact: true,
        });
        await expect(dialog.locator(".button.primary")).toHaveCount(1);
        await expect(manual).toHaveClass(/\bprimary\b/u);
        await expectTokenColor(
          manual,
          "backgroundColor",
          "--wx-color-accent-solid",
        );
        await expect(manual).toHaveCSS("text-decoration-line", "none");
        // The limit comes first: nothing in the step body sits above its heading.
        const [head, heading, action] = await Promise.all(
          [dialog.locator(".modal-head"), title, manual].map(
            async (target) => (await readyBoundingBox(target))!,
          ),
        );
        expect(
          heading.y,
          "limit heading follows the dialog header",
        ).toBeGreaterThanOrEqual(head.y + head.height);
        expect(action.y, "primary action follows the limit").toBeGreaterThan(
          heading.y,
        );
        await expect(manual).toBeInViewport();
        expect(
          (
            await (
              await axeOnReady(page)
            )
              .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
              .analyze()
          ).violations,
        ).toEqual([]);
        await expect(application).toHaveAttribute("data-locale", locale);
        await captureViewport(page, title, [manual], {
          path: journeyCapturePath(
            "meta-signup-unavailable",
            testInfo.project.name,
            theme,
            locale,
          ),
          animations: "disabled",
          caret: "hide",
          scale: "css",
        });

        await manual.click();
        await expect(
          dialog.getByRole("textbox", {
            name: t("tenant.setup.meta.phoneId"),
            exact: true,
          }),
        ).toBeVisible();
        await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
        await expect(dialog.getByRole("heading", { level: 2 })).toBeFocused();

        // Back to step 1 and forward again: once the reads settle, the limit leads, with no purpose question shown.
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.back"),
            exact: true,
          })
          .click();
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.continue"),
            exact: true,
          })
          .click();
        await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
        await expect(
          dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
            exact: true,
          }),
        ).toHaveCount(0);
        await expect(title).toBeVisible();
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.back"),
            exact: true,
          })
          .click();
        await dialog
          .getByRole("button", {
            name: t("tenant.setup.actions.cancel"),
            exact: true,
          })
          .click();
        // The typed name is a draft, so closing asks before discarding it.
        await page
          .getByRole("button", {
            name: t("tenant.dialog.discard.confirm"),
            exact: true,
          })
          .click();
        await expect(dialog).toHaveCount(0);

        // Where guided setup is available the step is unchanged: the purpose question, no counter, manual as a link.
        guidedEnabled = true;
        dialog = await startMetaSetup(page);
        await expect(
          dialog.getByRole("heading", {
            name: t("tenant.metaSignup.title"),
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
            exact: true,
          }),
        ).toBeVisible();
        await expect(dialog.getByText(counter, { exact: true })).toHaveCount(0);
        await expect(
          dialog.getByRole("button", {
            name: t("tenant.metaSignup.manual"),
            exact: true,
          }),
        ).toHaveCSS("text-decoration-line", "underline");
        await expect(title).toHaveCount(0);
        expect(
          reads.filter((path) => path === "capabilities").length,
        ).toBeGreaterThanOrEqual(3);
      },
    );
  }

  test("Administrator keeps an open attempt's status when guided setup is unavailable", async ({
    page,
  }) => {
    // An earlier guided attempt still open keeps step 2's normal view and its status and actions,
    // even though guided setup is now off; a capability read that fails also leaves the step unchanged.
    let attempt: MetaSignupAttemptView | null = openAttempt;
    let capabilityFails = false;
    await page.route("**/api/connections/meta/signup/**", async (route) => {
      const path = new URL(route.request().url()).pathname.split(
        "/signup/",
      )[1]!;
      if (route.request().method() !== "GET")
        throw new Error(`Unexpected signup write: ${path}`);
      if (path === "capabilities" && capabilityFails)
        return route.fulfill({
          status: 503,
          json: { code: "SERVICE_UNAVAILABLE" },
        });
      await route.fulfill({
        json:
          path === "capabilities"
            ? {
                enabled: false,
                unavailableReason: "META_SIGNUP_NOT_CONFIGURED",
                payerModes: ["CUSTOMER"],
              }
            : path === "attempts"
              ? { attempt }
              : attempt,
      });
    });
    await open(page, "connections");

    const dialog = await startMetaSetup(page);
    const normalTitle = dialog.getByRole("heading", {
      name: t("tenant.metaSignup.title"),
      exact: true,
    });
    const purposeQuestion = dialog.getByText(
      t("tenant.metaSignup.addAccess.purposeLabel"),
      { exact: true },
    );
    const limitTitle = dialog.getByRole("heading", {
      name: t("tenant.metaSignup.guidedUnavailable.title"),
      exact: true,
    });
    const stepCounter = dialog.getByText(counter, { exact: true });
    const manualLink = dialog.getByRole("button", {
      name: t("tenant.metaSignup.manual"),
      exact: true,
    });
    await expect(normalTitle).toBeVisible();
    await expect(purposeQuestion).toBeVisible();
    await expect(
      dialog.getByText(t("tenant.metaSignup.status.SELECTION_REQUIRED"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("radio", { name: /12025550143/u }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.cancel"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(manualLink).toHaveCSS("text-decoration-line", "underline");
    await expect(limitTitle).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.guidedUnavailable.manual"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(stepCounter).toHaveCount(0);

    // With the attempt gone, the limit leads; then a capability read that fails puts the normal step back.
    const back = dialog.getByRole("button", {
      name: t("tenant.setup.actions.back"),
      exact: true,
    });
    const next = dialog.getByRole("button", {
      name: t("tenant.setup.actions.continue"),
      exact: true,
    });
    attempt = null;
    await back.click();
    await next.click();
    await expect(limitTitle).toBeVisible();
    await expect(stepCounter).toBeVisible();
    capabilityFails = true;
    // The Connect number dialog and the setup session each read the capability, so both reads fail.
    expectFailure(page, "/api/connections/meta/signup/capabilities", 503);
    expectFailure(page, "/api/connections/meta/signup/capabilities", 503);
    await back.click();
    await next.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(normalTitle).toBeVisible();
    await expect(purposeQuestion).toBeVisible();
    await expect(stepCounter).toHaveCount(0);
    await expect(limitTitle).toHaveCount(0);
  });

  test("Administrator sees manual setup first after a completed attempt when guided setup is unavailable", async ({
    page,
  }) => {
    // A completed earlier attempt cannot move any more, so with guided setup off step 2 leads with the limit,
    // the same as with no attempt; its finished status and "View connection" action do not come back.
    const completedAttempt: MetaSignupAttemptView = {
      ...openAttempt,
      revision: 6,
      status: "COMPLETED",
      nextAction: "DONE",
      expiresAt: "2026-01-01T00:00:00.000Z",
      canCancel: false,
      canStartAgain: true,
      choices: [],
      readiness: {
        ...openAttempt.readiness,
        number: "REGISTERED",
        subscription: "CONFIRMED",
        messaging: "AVAILABLE",
      },
    };
    await page.route("**/api/connections/meta/signup/**", async (route) => {
      const path = new URL(route.request().url()).pathname.split(
        "/signup/",
      )[1]!;
      if (route.request().method() !== "GET")
        throw new Error(`Unexpected signup write: ${path}`);
      await route.fulfill({
        json:
          path === "capabilities"
            ? {
                enabled: false,
                unavailableReason: "META_SIGNUP_NOT_CONFIGURED",
                payerModes: ["CUSTOMER"],
              }
            : path === "attempts"
              ? { attempt: completedAttempt }
              : completedAttempt,
      });
    });
    await open(page, "connections");

    const dialog = await startMetaSetup(page);
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.guidedUnavailable.title"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog
        .getByRole("status")
        .filter({ hasText: t("tenant.metaSignup.guidedUnavailable.body") }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.guidedUnavailable.manual"),
        exact: true,
      }),
    ).toHaveClass(/\bprimary\b/u);
    await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
    await expect(
      dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.manual"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByText(t("tenant.metaSignup.status.COMPLETED"), {
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.view"),
        exact: true,
      }),
    ).toHaveCount(0);
  });

  // Guided setup off, with an earlier attempt that changes while step 2 is open. Reads return the current
  // attempt; the only write allowed is cancelling it, which returns the cancelled attempt.
  async function mockSessionAttempt(
    page: Page,
    attempt: () => MetaSignupAttemptView,
    cancelled?: () => MetaSignupAttemptView,
  ) {
    const cancels: unknown[] = [];
    await page.route("**/api/connections/meta/signup/**", async (route) => {
      const path = new URL(route.request().url()).pathname.split(
        "/signup/",
      )[1]!;
      if (route.request().method() !== "GET") {
        if (!cancelled || path !== `attempts/${openAttempt.attemptId}/cancel`)
          throw new Error(`Unexpected signup write: ${path}`);
        cancels.push(route.request().postDataJSON());
        return route.fulfill({ json: cancelled() });
      }
      await route.fulfill({
        json:
          path === "capabilities"
            ? {
                enabled: false,
                unavailableReason: "META_SIGNUP_NOT_CONFIGURED",
                payerModes: ["CUSTOMER"],
              }
            : path === "attempts"
              ? { attempt: attempt() }
              : attempt(),
      });
    });
    return cancels;
  }

  test("Administrator sees manual setup first after cancelling an open attempt when guided setup is unavailable", async ({
    page,
  }) => {
    // The open attempt ends without success while step 2 is open, so the step now leads with the limit:
    // heading first, no purpose question, the 2/3 counter, and focus on the limit heading that replaced Cancel.
    let attempt = openAttempt;
    const cancels = await mockSessionAttempt(
      page,
      () => attempt,
      () =>
        (attempt = {
          ...openAttempt,
          revision: openAttempt.revision + 1,
          status: "CANCELLED",
          nextAction: "START_AGAIN",
          canCancel: false,
          canStartAgain: true,
          choices: [],
        }),
    );
    await open(page, "connections");
    const dialog = await startMetaSetup(page);
    await expect(
      dialog.getByText(t("tenant.metaSignup.status.SELECTION_REQUIRED"), {
        exact: true,
      }),
    ).toBeVisible();
    await dialog
      .getByRole("button", {
        name: t("tenant.metaSignup.cancel"),
        exact: true,
      })
      .click();
    const limitTitle = dialog.getByRole("heading", {
      name: t("tenant.metaSignup.guidedUnavailable.title"),
      exact: true,
    });
    await expect(dialog.getByText(counter, { exact: true })).toBeVisible();
    expect(cancels).toEqual([{ expectedRevision: openAttempt.revision }]);
    await expect(
      dialog.getByText(t("tenant.metaSignup.addAccess.purposeLabel"), {
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.title"),
        exact: true,
      }),
    ).toHaveCount(0);
    // Cancel is gone, so focus moves to the limit heading that replaced it.
    await expect(limitTitle).toBeFocused();
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.guidedUnavailable.manual"),
        exact: true,
      }),
    ).toHaveClass(/\bprimary\b/u);
  });

  test("Administrator keeps a guided attempt's result when it completes while guided setup is unavailable", async ({
    page,
  }) => {
    // An open attempt that completes while step 2 is open keeps its result, never the limit view.
    let attempt: MetaSignupAttemptView = {
      ...openAttempt,
      revision: openAttempt.revision + 1,
      status: "OUTCOME_UNKNOWN",
      nextAction: "REVIEW_OUTCOME",
      reasonCode: "META_SIGNUP_EXCHANGE_UNKNOWN",
      canCancel: false,
      canStartAgain: true,
      choices: [],
    };
    await mockSessionAttempt(page, () => attempt);
    await open(page, "connections");
    const dialog = await startMetaSetup(page);
    await expect(
      dialog.getByText(t("tenant.metaSignup.status.OUTCOME_UNKNOWN"), {
        exact: true,
      }),
    ).toBeVisible();
    attempt = {
      ...attempt,
      revision: attempt.revision + 1,
      status: "COMPLETED",
      nextAction: "DONE",
      reasonCode: undefined,
      readiness: {
        ...attempt.readiness,
        number: "REGISTERED",
        subscription: "CONFIRMED",
        messaging: "AVAILABLE",
      },
    };
    await dialog
      .getByRole("button", {
        name: t("tenant.metaSignup.refresh"),
        exact: true,
      })
      .click();
    await expect(
      dialog.getByText(t("tenant.metaSignup.status.COMPLETED"), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.view"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.title"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.guidedUnavailable.title"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(dialog.getByText(counter, { exact: true })).toHaveCount(0);
  });

  // Guided setup off, with each purpose's latest attempt read by its own query. A held capability read waits for
  // `capabilityRead` to resolve; nothing here writes.
  async function mockPurposeAttempts(
    page: Page,
    attempts: {
      NEW_NUMBER: () => MetaSignupAttemptView | null;
      ADD_ACCESS: () => MetaSignupAttemptView | null;
    },
    capabilityRead?: () => Promise<void>,
  ) {
    await page.route("**/api/connections/meta/signup/**", async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname.split("/signup/")[1]!;
      if (route.request().method() !== "GET")
        throw new Error(`Unexpected signup write: ${path}`);
      if (path === "capabilities") {
        await capabilityRead?.();
        return route.fulfill({
          json: {
            enabled: false,
            unavailableReason: "META_SIGNUP_NOT_CONFIGURED",
            payerModes: ["CUSTOMER"],
          },
        });
      }
      if (path !== "attempts")
        throw new Error(`Unexpected signup read: ${path}`);
      await route.fulfill({
        json: {
          attempt:
            attempts[
              url.searchParams.get("purpose") === "ADD_ACCESS"
                ? "ADD_ACCESS"
                : "NEW_NUMBER"
            ](),
        },
      });
    });
  }
  const purposeRadio = (
    dialog: Locator,
    purpose: "NEW_NUMBER" | "ADD_ACCESS",
  ) =>
    dialog.getByRole("radio", {
      name: t(`tenant.metaSignup.addAccess.purpose.${purpose}`),
      exact: true,
    });

  test("Administrator reaches an open add-access attempt when guided setup is unavailable", async ({
    page,
  }) => {
    // The open attempt belongs to the other purpose: the step keeps its normal view and the purpose question,
    // so the operator can reach that attempt's status and actions.
    const addAccessAttempt: MetaSignupAttemptView = {
      ...openAttempt,
      purpose: "ADD_ACCESS",
      attemptId: "44000000-0000-4000-8000-000000001501",
      connectionId: undefined,
      choices: openAttempt.choices.map((choice) => ({
        ...choice,
        numberState: "REGISTERED",
      })),
    };
    await mockPurposeAttempts(page, {
      NEW_NUMBER: () => null,
      ADD_ACCESS: () => addAccessAttempt,
    });
    await open(page, "connections");
    const dialog = await startMetaSetup(page);
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.title"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(dialog.getByText(t("tenant.metaSignup.loading"))).toHaveCount(
      0,
    );
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.guidedUnavailable.title"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(dialog.getByText(counter, { exact: true })).toHaveCount(0);
    await purposeRadio(dialog, "ADD_ACCESS").check();
    await expect(
      dialog.getByText(
        t("tenant.metaSignup.addAccess.status.SELECTION_REQUIRED"),
        {
          exact: true,
        },
      ),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", {
        name: t("tenant.metaSignup.cancel"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(dialog.getByText(counter, { exact: true })).toHaveCount(0);
  });

  test("Administrator switches purpose without losing an open attempt when guided setup is unavailable", async ({
    page,
  }) => {
    // With a new-number attempt open, choosing add access (which has none) keeps the normal step: the purpose
    // question stays, focus stays on the chosen radio, and switching back shows the attempt again.
    await mockPurposeAttempts(page, {
      NEW_NUMBER: () => openAttempt,
      ADD_ACCESS: () => null,
    });
    await open(page, "connections");
    const dialog = await startMetaSetup(page);
    const status = dialog.getByText(
      t("tenant.metaSignup.status.SELECTION_REQUIRED"),
      { exact: true },
    );
    await expect(status).toBeVisible();
    const addAccess = purposeRadio(dialog, "ADD_ACCESS");
    await addAccess.check();
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.addAccess.title"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(dialog.getByText(t("tenant.metaSignup.loading"))).toHaveCount(
      0,
    );
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.guidedUnavailable.title"),
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(addAccess).toBeFocused();
    await expect(dialog.getByText(counter, { exact: true })).toHaveCount(0);
    await purposeRadio(dialog, "NEW_NUMBER").check();
    await expect(status).toBeVisible();
  });

  test("Administrator sees one step 2 state while the capability read is held on return", async ({
    page,
  }) => {
    // Coming back to step 2, the counter, the purpose question and the body show the normal step together until
    // the reads settle, then the limit leads.
    let release = () => {};
    let held: Promise<void> | null = null;
    await mockPurposeAttempts(
      page,
      { NEW_NUMBER: () => null, ADD_ACCESS: () => null },
      () => held ?? Promise.resolve(),
    );
    await open(page, "connections");
    const dialog = await startMetaSetup(page);
    const limitTitle = dialog.getByRole("heading", {
      name: t("tenant.metaSignup.guidedUnavailable.title"),
      exact: true,
    });
    const stepCounter = dialog.getByText(counter, { exact: true });
    const purposeQuestion = dialog.getByText(
      t("tenant.metaSignup.addAccess.purposeLabel"),
      { exact: true },
    );
    await expect(limitTitle).toBeVisible();
    await expect(stepCounter).toBeVisible();
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.back"),
        exact: true,
      })
      .click();
    await dialog
      .getByRole("button", {
        name: t("tenant.setup.actions.continue"),
        exact: true,
      })
      .click();
    await expect(
      dialog.getByText(t("tenant.metaSignup.loading"), { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("heading", {
        name: t("tenant.metaSignup.title"),
        exact: true,
      }),
    ).toBeVisible();
    await expect(purposeQuestion).toBeVisible();
    await expect(stepCounter).toHaveCount(0);
    await expect(limitTitle).toHaveCount(0);
    release();
    await expect(limitTitle).toBeVisible();
    await expect(stepCounter).toBeVisible();
    await expect(purposeQuestion).toHaveCount(0);
  });
}
