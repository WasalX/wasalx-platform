import { openNumberSections } from "../helpers/number-sections";
import { expect, type Page, type Route } from "@playwright/test";
import { installMetaRoutingReadFixture } from "./meta-routing.fixture";
import { installWorkspaceReadFixture } from "./workspace-read.fixture";
import { englishTenantMessages } from "../../lib/i18n/messages/en/tenant";
import { arabicTenantMessages } from "../../lib/i18n/messages/ar/tenant";
import type {
  MetaTransitionExecutionAction,
  MetaTransitionExecutionView,
  MetaTransitionPreviewPage,
  MetaTransitionPreviewView,
} from "../../packages/core/src/meta-account-transition-contract";

export const connection = "12000000-0000-4000-8000-000000000093";
export const otherConnection = "12000000-0000-4000-8000-000000000094";
export const planId = "33000000-0000-4000-8000-000000000093";
export const operationId = "44000000-0000-4000-8000-000000000093";
export const digest = "a".repeat(64);
export const intentKey = `wasalx:meta-transition:v1:${connection}:${planId}`;
export const locale = () => process.env.WASALX_E2E_LOCALE ?? "en";
export const role = () => process.env.WASALX_E2E_ROLE ?? "tenant_owner";
export const copy = (key: string) =>
  (
    (locale() === "ar"
      ? arabicTenantMessages
      : englishTenantMessages) as Record<string, string>
  )[`tenant.connection.accountPreview.${key}`]!;
export const section = (page: Page) =>
  page.locator('section[aria-labelledby^="account-preview-"]');
export const button = (page: Page, action: string) =>
  section(page).getByRole("button", {
    name: copy(`execution.action.${action}`),
    exact: true,
  });

export function execution(): MetaTransitionExecutionView {
  return {
    revision: 1,
    state: "UNPREPARED",
    previewSha256: digest,
    requestedMode: "CUSTOMER",
    sourceCurrency: "USD",
    targetCurrency: "SAR",
    impactConnectionCount: 1,
    terms: null,
    renewals: [],
    completionApprovalRequired: false,
    actions: {
      initiate: true,
      complete: false,
      observe: false,
      reconcile: false,
      cancel: true,
    },
    reasons: [],
    providerStatus: null,
    history: [],
    observedAt: null,
    pendingAction: null,
  };
}

export async function fixture(page: Page) {
  await openNumberSections(page);
  let value: MetaTransitionPreviewView = {
    id: planId,
    revision: 2,
    state: "PREVIEW",
    requestedMode: "CUSTOMER",
    targetCurrency: "SAR",
    current: {
      declaredMode: "CUSTOMER",
      actualPayer: "UNVERIFIED",
      currency: "USD",
    },
    impact: {
      connections: [{ id: connection, name: "Reviewed <account>" }],
      phoneInventory: "COMPLETE",
      externalPhoneCount: 0,
      sourceTemplateCount: 1,
      affectedFlowVersionCount: 2,
      templateCompatibility: "NOT_ASSESSED",
    },
    reasons: [],
    observedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    canRefresh: true,
    canCancel: true,
    canExecute: false,
    execution: execution(),
  };
  const writes: Array<{
    action: string;
    body: Record<string, unknown>;
    key: string | null;
  }> = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const resolutions: Array<{
    action: string;
    body: Record<string, unknown>;
    key: string | null;
  }> = [];
  const previewWrites: Array<{
    action: "create" | "cancel";
    body: Record<string, unknown>;
    key: string | null;
  }> = [];
  let prepare: MetaTransitionPreviewPage["prepare"] = {
    accountRevision: 1,
    bindingRevision: 2,
  };
  const expectedErrors: Array<{ url: string; text: string }> = [];
  const optionalAbortErrors: string[] = [];
  const abortedRequests: string[] = [];
  let denied = false;
  let delayRead = false;
  let readStarted = false;
  let releaseRead: (() => void) | undefined;
  let handler: (
    route: Route,
    action: MetaTransitionExecutionAction,
    expectedRevision: number,
  ) => Promise<void> = async (route, action, requestRevision) => {
    value = {
      ...value,
      canRefresh: false,
      canCancel: false,
      execution: {
        ...value.execution!,
        revision: requestRevision + 1,
        state: action === "INITIATE" ? "RESERVED" : value.execution!.state,
        actions: {
          initiate: false,
          complete: false,
          observe: false,
          reconcile: false,
          cancel: false,
        },
        pendingAction: {
          operationId,
          action,
          state: "QUEUED",
          requestRevision,
          requestKey: route.request().headers()["idempotency-key"]!,
        },
      },
    };
    await route.fulfill({
      status: 202,
      json: { id: planId, operationId, duplicate: false },
    });
  };
  let resolveHandler: typeof handler = async (
    route,
    action,
    requestRevision,
  ) => {
    const existing = value.execution!.pendingAction;
    const pending = existing ?? {
      operationId,
      action,
      state: "CANCELLED" as const,
      requestRevision,
      requestKey: route.request().headers()["idempotency-key"]!,
    };
    if (!existing) {
      value = {
        ...value,
        execution: {
          ...value.execution!,
          revision: value.execution!.revision + 1,
          pendingAction: pending,
        },
      };
    }
    await route.fulfill({
      status: 200,
      json: {
        id: planId,
        operationId: pending.operationId,
        duplicate: true,
        pendingAction: pending,
      },
    });
  };
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const index = expectedErrors.findIndex(
      (item) =>
        item.url === message.location().url && item.text === message.text(),
    );
    if (index >= 0) {
      expectedErrors.splice(index, 1);
      return;
    }
    const abortIndex =
      message.text() === "Failed to load resource: net::ERR_FAILED"
        ? optionalAbortErrors.indexOf(message.location().url)
        : -1;
    if (abortIndex >= 0) {
      optionalAbortErrors.splice(abortIndex, 1);
      return;
    }
    consoleErrors.push(message.text());
  });
  await page.route("**/api/connections/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const id = path.split("/")[3];
    if (path.includes("/meta/account-transitions")) {
      const suffix = path.split("/account-transitions")[1];
      if (request.method() === "GET") {
        if (denied) {
          expectedErrors.push({
            url: request.url(),
            text: "Failed to load resource: the server responded with a status of 403 (Forbidden)",
          });
          return route.fulfill({ status: 403, json: { code: "FORBIDDEN" } });
        }
        const saved = structuredClone(value);
        if (delayRead) {
          delayRead = false;
          readStarted = true;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return route.fulfill({
          json:
            id === otherConnection
              ? {
                  prepare: { accountRevision: 1, bindingRevision: 2 },
                  currentPlan: null,
                }
              : suffix
                ? saved
                : { prepare, currentPlan: saved },
        });
      }
      if (!suffix || suffix.endsWith("/cancel")) {
        const body = request.postDataJSON() as Record<string, unknown>;
        const key = request.headers()["idempotency-key"] ?? null;
        expect(key).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu);
        if (!suffix) {
          expect(prepare).not.toBeNull();
          expect(
            value.execution?.state === "RECONCILED_PAUSED" ||
              value.state === "CANCELLED",
          ).toBe(true);
          expect(Object.keys(body).sort()).toEqual([
            "expectedAccountRevision",
            "expectedBindingRevision",
            "requestedMode",
            "targetCurrency",
          ]);
          expect(body).toMatchObject({
            expectedAccountRevision: prepare!.accountRevision,
            expectedBindingRevision: prepare!.bindingRevision,
          });
          previewWrites.push({ action: "create", body, key });
          value = {
            ...value,
            id: "33000000-0000-4000-8000-000000000094",
            revision: 1,
            state: "PENDING",
            requestedMode:
              body.requestedMode as MetaTransitionPreviewView["requestedMode"],
            targetCurrency: String(body.targetCurrency),
            current: {
              declaredMode: "CUSTOMER",
              actualPayer: "UNVERIFIED",
              currency: "SAR",
            },
            observedAt: null,
            expiresAt: null,
            canRefresh: false,
            canCancel: true,
            execution: {
              ...execution(),
              revision: 1,
              targetCurrency: String(body.targetCurrency),
              actions: {
                initiate: false,
                complete: false,
                observe: false,
                reconcile: false,
                cancel: true,
              },
            },
          };
        } else {
          expect(suffix).toBe(`/${value.id}/cancel`);
          expect(body).toEqual({ expectedRevision: value.revision });
          expect(value.execution?.actions.cancel ?? value.canCancel).toBe(true);
          previewWrites.push({ action: "cancel", body, key });
          value = {
            ...value,
            revision: value.revision + 1,
            state: "CANCELLED",
            canRefresh: false,
            canCancel: false,
            execution: {
              ...value.execution!,
              revision: value.revision + 1,
              actions: {
                initiate: false,
                complete: false,
                observe: false,
                reconcile: false,
                cancel: false,
              },
            },
          };
        }
        return route.fulfill({
          status: 202,
          json: { id: value.id, duplicate: false },
        });
      }
      const pieces = suffix.split("/");
      const resolve = pieces.at(-1) === "resolve";
      const action = pieces.at(resolve ? -2 : -1)!;
      expect(["initiate", "complete", "observe", "reconcile"]).toContain(
        action,
      );
      const body = request.postDataJSON() as Record<string, unknown>;
      const key = request.headers()["idempotency-key"] ?? null;
      expect(Object.keys(body).sort()).toEqual([
        "expectedPreviewSha256",
        "expectedRevision",
      ]);
      if (resolve) {
        const original = writes.find((write) => write.key === key);
        expect(original).toBeDefined();
        expect(original!.action).toBe(action);
        expect(body).toEqual(original!.body);
        resolutions.push({ action, body, key });
        return resolveHandler(
          route,
          action.toUpperCase() as MetaTransitionExecutionAction,
          Number(body.expectedRevision),
        );
      }
      expect(body).toEqual({
        expectedRevision: value.execution!.revision,
        expectedPreviewSha256: value.execution!.previewSha256,
      });
      expect(key).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu);
      writes.push({ action, body, key });
      return handler(
        route,
        action.toUpperCase() as MetaTransitionExecutionAction,
        Number(body.expectedRevision),
      );
    }
    if (path.endsWith("/meta/billing-policy")) {
      return route.fulfill({
        json: {
          enrolled: true,
          mode: "CUSTOMER",
          revision: 1,
          sendReady: false,
          paymentMethod: "PRESENT",
          checkedAt: new Date().toISOString(),
          actualPayer: "UNVERIFIED",
          customerOwnership: "UNVERIFIED",
          managedAvailable: false,
          state: "SUCCEEDED",
        },
      });
    }
    if (
      path === `/api/connections/${id}` &&
      [connection, otherConnection].includes(id)
    ) {
      return route.fulfill({
        json: {
          id,
          name: "Transition account",
          provider: "META",
          state: "PAUSED",
          provider_session_state: "PAUSED",
          provider_state: "STOPPED",
          webhook_state: "PAUSED",
          latest_operation_type: "PAUSE",
          latest_operation_state: "SUCCEEDED",
          group_count: 0,
        },
      });
    }
    return route.continue();
  });
  await installMetaRoutingReadFixture(page);
  await installWorkspaceReadFixture(page, role());
  const refresh = async () => {
    await section(page)
      .getByRole("button", { name: copy("checkStatus"), exact: true })
      .first()
      .click();
    await expect(
      section(page).getByText(copy("loading"), { exact: true }),
    ).toHaveCount(0);
  };
  return {
    writes,
    resolutions,
    previewWrites,
    pageErrors,
    consoleErrors,
    expectedErrors,
    abortedRequests,
    refresh,
    get: () => value,
    set: (next: MetaTransitionPreviewView) => {
      value = next;
    },
    setPrepare: (next: MetaTransitionPreviewPage["prepare"]) => {
      prepare = next;
    },
    setResolveHandler: (next: typeof resolveHandler) => {
      resolveHandler = next;
    },
    setHandler: (next: typeof handler) => {
      handler = next;
    },
    deny: () => {
      denied = true;
    },
    delay: () => {
      delayRead = true;
      readStarted = false;
    },
    readStarted: () => readStarted,
    release: () => {
      releaseRead?.();
      releaseRead = undefined;
    },
    lost: async (route: Route) => {
      const url = route.request().url();
      optionalAbortErrors.push(url);
      await route.abort("failed");
      abortedRequests.push(url);
    },
  };
}
