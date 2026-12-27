import {
  axeOnReady,
  pressWhenReady,
  readyBoundingBox,
} from "../helpers/browser-readiness.mjs";
import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { captureViewport } from "./viewport-capture";
import {
  button,
  connection,
  copy,
  fixture,
  intentKey,
  operationId,
  planId,
  role,
  section,
} from "./meta-account-transition-execution.fixture";

test("Account change uses four deliberate actions and recovers the exact saved operation without replay", async ({
  page,
}, testInfo) => {
  const f = await fixture(page);
  await page.goto(`/app?view=connections&connection=${connection}`);
  await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
  await expect(
    section(page).getByRole("heading", {
      name: copy("execution.title"),
      exact: true,
    }),
  ).toBeVisible();
  if (!["tenant_owner", "tenant_admin"].includes(role())) {
    for (const action of ["initiate", "complete", "observe", "reconcile"])
      await expect(button(page, action)).toHaveCount(0);
    expect(f.writes).toHaveLength(0);
    return;
  }
  page.once("dialog", async (dialog) => {
    expect(dialog.type()).toBe("confirm");
    expect(dialog.message()).toContain("\u2068USD\u2069");
    expect(dialog.message()).toContain("\u2068SAR\u2069");
    await dialog.dismiss();
  });
  await button(page, "initiate").click();
  expect(f.writes).toHaveLength(0);
  f.setHandler(async (route, action, requestRevision) => {
    f.set({
      ...f.get(),
      canCancel: false,
      canRefresh: false,
      execution: {
        ...f.get().execution!,
        revision: 2,
        state: "RESERVED",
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
    });
    await f.lost(route);
  });
  page.once("dialog", (dialog) => dialog.accept());
  await pressWhenReady(button(page, "initiate"), "Enter");
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  await expect.poll(() => f.writes).toHaveLength(1);
  await page.reload();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  expect(f.writes).toHaveLength(1);
  await section(page)
    .getByRole("button", { name: copy("execution.resolve"), exact: true })
    .click();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  await expect.poll(() => f.resolutions).toHaveLength(1);
  expect(f.writes).toHaveLength(1);
  const pending = f.get().execution!.pendingAction!;
  f.set({
    ...f.get(),
    execution: {
      ...f.get().execution!,
      revision: 3,
      pendingAction: {
        ...pending,
        state: "SUCCEEDED",
        requestKey: "44000000-0000-4000-8000-000000000099",
      },
    },
  });
  await f.refresh();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  expect(f.writes).toHaveLength(1); // Another tab's same-revision result is not this request.
  f.set({
    ...f.get(),
    execution: {
      ...f.get().execution!,
      revision: 3,
      actions: { ...f.get().execution!.actions, complete: true },
      pendingAction: { ...pending, state: "SUCCEEDED", requestRevision: 99 },
    },
  });
  await f.refresh();
  await expect(button(page, "complete")).toBeDisabled();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  f.set({
    ...f.get(),
    execution: {
      ...f.get().execution!,
      state: "INITIATED",
      providerStatus: "INITIATED",
      actions: {
        initiate: false,
        complete: false,
        observe: true,
        reconcile: false,
        cancel: false,
      },
      history: [
        {
          stage: "INITIATE",
          outcome: "SUCCEEDED",
          attemptedAt: new Date().toISOString(),
        },
      ],
      pendingAction: { ...pending, state: "SUCCEEDED" },
    },
  });
  await f.refresh();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toHaveCount(0);
  await expect(button(page, "observe")).toBeEnabled();
  expect(f.writes).toHaveLength(1);
  f.setHandler(async (route, action, requestRevision) => {
    const current = f.get().execution!;
    const state =
      action === "OBSERVE"
        ? "READY_TO_COMPLETE"
        : action === "COMPLETE"
          ? "PROVIDER_COMPLETED"
          : "RECONCILED_PAUSED";
    const nextOperation = `44000000-0000-4000-8000-${String(requestRevision).padStart(12, "0")}`;
    if (action === "RECONCILE") f.setPrepare(null); // Reconciliation leaves the target held until separately activated.
    f.set({
      ...f.get(),
      expiresAt:
        action === "OBSERVE"
          ? new Date(Date.now() - 60_000).toISOString()
          : f.get().expiresAt,
      execution: {
        ...current,
        revision: requestRevision + 1,
        state,
        providerStatus:
          action === "OBSERVE" ? "READY_TO_COMPLETE" : "COMPLETED",
        observedAt: new Date().toISOString(),
        actions: {
          initiate: false,
          complete: action === "OBSERVE",
          observe: false,
          reconcile: action === "COMPLETE",
          cancel: false,
        },
        history:
          action === "COMPLETE"
            ? [
                ...current.history,
                {
                  stage: "COMPLETE",
                  outcome: "SUCCEEDED",
                  attemptedAt: new Date().toISOString(),
                },
              ]
            : current.history,
        pendingAction: {
          operationId: nextOperation,
          action,
          state: "SUCCEEDED",
          requestRevision,
          requestKey: route.request().headers()["idempotency-key"]!,
        },
      },
    });
    await route.fulfill({
      status: 202,
      json: { id: planId, operationId: nextOperation, duplicate: false },
    });
  });
  await button(page, "observe").click();
  await expect(button(page, "complete")).toBeEnabled();
  expect(f.writes.map((w) => w.action)).toEqual(["initiate", "observe"]);
  await testInfo.attach("execution-ready", {
    body: await captureViewport(page, button(page, "complete")),
    contentType: "image/png",
  });
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "complete").click();
  await expect(button(page, "reconcile")).toBeEnabled();
  await button(page, "reconcile").click();
  await expect(
    section(page).getByText(copy("execution.state.RECONCILED_PAUSED"), {
      exact: true,
    }),
  ).toBeVisible();
  await page.reload();
  await expect(
    section(page).getByText(copy("execution.state.RECONCILED_PAUSED"), {
      exact: true,
    }),
  ).toBeVisible();
  expect(f.writes.map((w) => w.action)).toEqual([
    "initiate",
    "observe",
    "complete",
    "reconcile",
  ]);
  expect(new Set(f.writes.map((w) => w.key)).size).toBe(4);
  expect(
    await page.evaluate((key) => sessionStorage.getItem(key), intentKey),
  ).toBeNull();
  for (const action of ["initiate", "complete", "observe", "reconcile"])
    await expect(button(page, action)).toBeDisabled();
  await expect(
    section(page).getByRole("button", { name: copy("cancel"), exact: true }),
  ).toBeDisabled();
  expect(
    (
      await (
        await axeOnReady(page, 'section[aria-labelledby^="account-preview-"]')
      ).analyze()
    ).violations,
  ).toEqual([]);
  await testInfo.attach("execution-paused", {
    body: await captureViewport(
      page,
      section(page).getByText(copy("execution.state.RECONCILED_PAUSED"), {
        exact: true,
      }),
    ),
    contentType: "image/png",
  });
  expect((await readyBoundingBox(section(page)))!.width).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  expect(f.pageErrors).toEqual([]);
  expect(f.consoleErrors).toEqual([]);
  expect(f.expectedErrors).toEqual([]);
});

test("Account change holds malformed or uncorrelated results and clears inaccessible data without repeating effects", async ({
  page,
}) => {
  test.skip(!["tenant_owner", "tenant_admin"].includes(role()));
  const f = await fixture(page);
  await page.goto(`/app?view=connections&connection=${connection}`);
  await expect(button(page, "initiate")).toBeEnabled();
  // Storage denial must stop dispatch before a provider action is reserved.
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Object.defineProperty(window, "__restoreTransitionStorage", {
      value: () => {
        Storage.prototype.setItem = original;
      },
      configurable: true,
    });
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("wasalx:meta-transition:"))
        throw new DOMException("Blocked", "SecurityError");
      return original.call(this, key, value);
    };
  });
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "initiate").click();
  await expect(
    section(page).getByText(copy("execution.storageUnavailable"), {
      exact: true,
    }),
  ).toBeVisible();
  expect(f.writes).toHaveLength(0);
  await page.evaluate(() => {
    (
      window as unknown as { __restoreTransitionStorage: () => void }
    ).__restoreTransitionStorage();
  });
  await f.refresh();
  await expect(button(page, "initiate")).toBeEnabled();
  f.setHandler(async (route) => {
    await route.fulfill({ status: 202, json: { id: planId, duplicate: false } });
  }); // Missing durable operation ID is not acceptance proof.
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "initiate").click();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  await expect.poll(() => f.writes).toHaveLength(1);
  await f.refresh();
  await expect(button(page, "initiate")).toBeDisabled();
  expect(f.writes).toHaveLength(1);
  await page.reload();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  expect(f.writes).toHaveLength(1);
  f.set({
    ...f.get(),
    execution: {
      ...f.get().execution!,
      revision: 4,
      state: "HELD",
      reasons: ["PROVIDER_OUTCOME_UNRESOLVED"],
      actions: {
        initiate: false,
        complete: false,
        observe: true,
        reconcile: false,
        cancel: false,
      },
      history: [
        {
          stage: "INITIATE",
          outcome: "UNKNOWN",
          attemptedAt: new Date().toISOString(),
        },
      ],
      pendingAction: {
        operationId,
        action: "INITIATE",
        state: "FAILED_TERMINAL",
        requestRevision: 1,
        requestKey: f.writes[0]!.key!,
      },
    },
  });
  await f.refresh();
  await expect(
    section(page).getByText(
      copy("execution.reason.PROVIDER_OUTCOME_UNRESOLVED"),
      { exact: true },
    ),
  ).toBeVisible();
  await expect(button(page, "initiate")).toBeDisabled();
  await expect(button(page, "observe")).toBeEnabled();
  expect(f.writes).toHaveLength(1);
  // A later GET denied by current authority clears the old account/history/action data.
  f.deny();
  await f.refresh();
  await expect(section(page).getByRole("alert")).toBeVisible();
  await expect(
    section(page).getByText("Reviewed <account>", { exact: true }),
  ).toHaveCount(0);
  for (const action of ["initiate", "complete", "observe", "reconcile"])
    await expect(button(page, action)).toHaveCount(0);
  expect(f.writes).toHaveLength(1);
  expect(f.pageErrors).toEqual([]);
  expect(f.consoleErrors).toEqual([]);
  expect(f.expectedErrors).toEqual([]);
});

test("Managed account change requires acceptance of the exact target terms before confirmation", async ({
  page,
}, testInfo) => {
  test.skip(!["tenant_owner", "tenant_admin"].includes(role()));
  const f = await fixture(page);
  const documentText =
    "Terms for the reviewed target account.\nشروط الحساب المستهدف. <approval is text>";
  f.set({
    ...f.get(),
    requestedMode: "WASALX_MANAGED",
    execution: {
      ...f.get().execution!,
      requestedMode: "WASALX_MANAGED",
      terms: null,
    },
  });
  await page.goto(`/app?view=connections&connection=${connection}`);
  await expect(
    section(page).getByText(copy("execution.terms.unavailable"), {
      exact: true,
    }),
  ).toBeVisible();
  await expect(button(page, "initiate")).toBeDisabled();
  expect(f.writes).toHaveLength(0);
  const terms = {
    documentText,
    documentSha256: createHash("sha256").update(documentText).digest("hex"),
    version: "2026-10.1",
  };
  f.set({
    ...f.get(),
    execution: { ...f.get().execution!, revision: 2, terms },
  });
  await f.refresh();
  await expect(
    section(page).getByText(documentText, { exact: true }),
  ).toBeVisible();
  await expect(section(page).locator("approval")).toHaveCount(0);
  await expect(
    section(page).getByText(terms.documentSha256, { exact: true }),
  ).toHaveCount(0);
  await expect(button(page, "initiate")).toBeDisabled();
  const acceptance = section(page).getByRole("checkbox", {
    name: copy("execution.terms.accept"),
    exact: true,
  });
  await pressWhenReady(acceptance, "Space");
  await expect(acceptance).toBeChecked();
  await expect(button(page, "initiate")).toBeEnabled();
  const geometry = await readyBoundingBox(acceptance);
  expect(geometry!.width).toBeLessThanOrEqual(24);
  expect(geometry!.height).toBeLessThanOrEqual(24);
  page.once("dialog", (dialog) => dialog.dismiss());
  await button(page, "initiate").click();
  expect(f.writes).toHaveLength(0);
  // A refreshed revision or changed document invalidates only the local acceptance, not the readable record.
  f.set({ ...f.get(), execution: { ...f.get().execution!, revision: 3 } });
  await f.refresh();
  await expect(acceptance).not.toBeChecked();
  await expect(button(page, "initiate")).toBeDisabled();
  const revisedText = `${documentText}\nRevised target terms.`;
  await acceptance.check();
  f.set({
    ...f.get(),
    execution: {
      ...f.get().execution!,
      previewSha256: "c".repeat(64),
      terms: {
        ...terms,
        documentText: revisedText,
        documentSha256: createHash("sha256").update(revisedText).digest("hex"),
        version: "2026-10.2",
      },
    },
  });
  await f.refresh();
  await expect(acceptance).not.toBeChecked();
  await expect(button(page, "initiate")).toBeDisabled();
  await acceptance.check();
  await page.reload();
  await expect(acceptance).not.toBeChecked();
  await expect(button(page, "initiate")).toBeDisabled();
  expect(f.writes).toHaveLength(0);
  await acceptance.check();
  await testInfo.attach("execution-target-terms", {
    body: await captureViewport(
      page,
      section(page).getByText(copy("execution.terms.title"), { exact: true }),
      [acceptance],
    ),
    contentType: "image/png",
  });
  expect(
    (
      await (
        await axeOnReady(page, 'section[aria-labelledby^="account-preview-"]')
      ).analyze()
    ).violations,
  ).toEqual([]);
  expect((await readyBoundingBox(section(page)))!.width).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "initiate").click();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  await expect.poll(() => f.writes).toHaveLength(1);
  expect(f.writes[0]!.body).toEqual({
    expectedRevision: 3,
    expectedPreviewSha256: "c".repeat(64),
  });
  expect(f.pageErrors).toEqual([]);
  expect(f.consoleErrors).toEqual([]);
  expect(f.expectedErrors).toEqual([]);
});

test("An unadmitted request is resolved with its original key without repeating a provider action", async ({
  page,
}) => {
  test.skip(!["tenant_owner", "tenant_admin"].includes(role()));
  const f = await fixture(page);
  f.setHandler(async (route) => {
    await f.lost(route);
  });
  await page.goto(`/app?view=connections&connection=${connection}`);
  await expect(button(page, "initiate")).toBeEnabled();
  page.once("dialog", (dialog) => dialog.accept());
  await button(page, "initiate").click();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  await expect.poll(() => f.writes).toHaveLength(1);
  await page.reload();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  expect(f.resolutions).toHaveLength(0);
  // Missing persisted request identity cannot release the held original request.
  f.setResolveHandler(async (route) => {
    await route.fulfill({
      json: {
        id: planId,
        operationId,
        duplicate: true,
        pendingAction: { operationId, action: "INITIATE", state: "CANCELLED" },
      },
    });
  });
  await section(page)
    .getByRole("button", { name: copy("execution.resolve"), exact: true })
    .click();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toBeVisible();
  await expect(button(page, "initiate")).toBeDisabled();
  await expect.poll(() => f.resolutions).toHaveLength(1);
  expect(f.writes).toHaveLength(1);
  // The resolution response can itself be lost; an exact terminal GET is sufficient, never a resend.
  f.setResolveHandler(async (route, action, requestRevision) => {
    f.set({
      ...f.get(),
      execution: {
        ...f.get().execution!,
        revision: 2,
        pendingAction: {
          operationId,
          action,
          state: "CANCELLED",
          requestRevision,
          requestKey: route.request().headers()["idempotency-key"]!,
        },
      },
    });
    await f.lost(route);
  });
  await section(page)
    .getByRole("button", { name: copy("execution.resolve"), exact: true })
    .click();
  await expect(
    section(page).getByText(copy("execution.heldRequest"), { exact: true }),
  ).toHaveCount(0);
  await expect(button(page, "initiate")).toBeEnabled();
  expect(f.resolutions).toHaveLength(2);
  expect(f.writes).toHaveLength(1);
  expect(
    f.resolutions.every(
      (value) =>
        value.key === f.writes[0]!.key &&
        JSON.stringify(value.body) === JSON.stringify(f.writes[0]!.body),
    ),
  ).toBe(true);
  expect(
    await page.evaluate((key) => sessionStorage.getItem(key), intentKey),
  ).toBeNull();
  await page.reload();
  await expect(button(page, "initiate")).toBeEnabled();
  expect(f.resolutions).toHaveLength(2);
  expect(f.writes).toHaveLength(1);
  expect(
    f.abortedRequests.map((url) => new URL(url).pathname.split("/").at(-1)),
  ).toEqual(["initiate", "resolve"]);
  expect(f.pageErrors).toEqual([]);
  expect(f.consoleErrors).toEqual([]);
  expect(f.expectedErrors).toEqual([]);
});
