import { closeAccount, navigateToView, openAccount } from "./shell";
import {
  botRow,
  chooseBotVersion,
  closeBot,
  openBot,
} from "./bot-navigation.fixture";
import {
  pressWhenReady,
  readyBoundingBox,
} from "../helpers/browser-readiness.mjs";
import { waitForTenantView } from "./tenant-view-ready";
import { botEditor } from "./bot-editor.fixture";
import { keepOpenPolicyJourney } from "./keep-open-policy.fixture";
import { ticketEventWorkflowJourney } from "./ticket-event-workflows.fixture";
import { verifyDeliveryTimelineKeyboardScroll } from "./delivery-timeline.fixture";
import { expectAxeClean } from "../helpers/axe";
import { registerWorkflowOutputJourneys } from "./workflow-output.fixture";
import { registerSliceFourJourneys } from "./slice-four.fixture";
import { registerSliceFourRegressionJourneys } from "./slice-four-regressions.fixture";
import { registerSliceFourTabletJourneys } from "./slice-four-tablet.fixture";
import {
  expectNetworkFailure,
  expectPathFailure,
  installApplicationHooks,
  open,
  role,
} from "./application-spec.fixture";
import { expect, test } from "@playwright/test";

installApplicationHooks();

(role === "tenant_owner" ? test : test.skip)(
  "alpha repair union loads pinned execution detail and fences stale same-target requests",
  async ({ page }, testInfo) => {
    test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
    await open(page, "automation");
    await page.getByRole("tab", { name: "Conversations", exact: true }).click();
    const opener = page
      .getByRole("article")
      .filter({ hasText: /Case.*#10421/u })
      .getByRole("button", { name: "Open conversation" });
    // Existing fixture: conversation850...001 is pinned to flow820...001;
    // definition nodes welcome/location/handoff are real fixture schema nodes.
    const endpoint = "**/api/bot-flows/82000000-0000-4000-8000-000000000001";
    let mode: "fail" | "hold" | "pass" = "fail";
    const releases: Array<() => void> = [];
    let requests = 0;
    expectNetworkFailure(
      page,
      /\/api\/bot-flows\/82000000-0000-4000-8000-000000000001$/u,
    );
    await page.route(endpoint, async (route) => {
      requests += 1;
      const currentMode = mode;
      if (currentMode === "fail") {
        await route.fulfill({
          status: 503,
          json: { error: "Temporarily unavailable" },
        });
        return;
      }
      const response = await route.fetch();
      if (currentMode === "hold")
        await new Promise<void>((resolve) => releases.push(resolve));
      // Closing the viewer intentionally cancels its fetch; fulfilling that
      // cancelled request can fail in Playwright and must not mask other errors.
      try {
        await route.fulfill({ response });
      } catch (error) {
        if (
          !/cancel|closed|disposed|invalid interception/iu.test(String(error))
        )
          throw error;
      }
    });
    const dialog = page.getByRole("dialog", {
      name: /Case.*#10421/u,
    });
    await opener.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Execution history could not be loaded",
    );
    mode = "pass";
    await dialog.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(dialog).toContainText("Ask for a location");
    await expect(dialog).not.toContainText("Unavailable workflow step");
    await page.keyboard.press("Escape");
    mode = "hold";
    const before = requests;
    await opener.click();
    await expect.poll(() => releases.length).toBe(1);
    await expect(dialog.locator('[aria-busy="true"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await opener.click();
    await expect.poll(() => releases.length).toBe(2);
    releases[0]();
    await expect(dialog.locator('[aria-busy="true"]')).toBeVisible();
    releases[1]();
    await expect(dialog).toContainText("Ask for a location");
    await expect(dialog.locator('[aria-busy="true"]')).toHaveCount(0);
    expect(requests - before).toBe(2);
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "mobile workflow controls keep usable touch targets",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-390");
    await open(page, "automation");
    expect(
      await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches),
    ).toBe(true);
    await page.getByRole("tab", { name: "Bots", exact: true }).click();
    const assertTargets = async (
      selector: string,
      minimumHeight: number,
      minimumWidth = 0,
    ) => {
      const controls = page.locator(selector).filter({ visible: true });
      await expect(controls.first()).toBeVisible();
      expect(await controls.count()).toBeGreaterThan(0);
      for (const control of await controls.all()) {
        const bounds = await readyBoundingBox(control);
        expect(
          bounds?.height,
          (await control.textContent()) ?? undefined,
        ).toBeGreaterThanOrEqual(minimumHeight);
        expect(bounds?.width).toBeGreaterThanOrEqual(minimumWidth);
      }
    };
    await openAccount(page);
    await assertTargets(".top-locale-switcher .wx-button", 44);
    await closeAccount(page);
    await assertTargets(".bot-starter-select", 48);
    await assertTargets(".bot-automation .button.small", 48);
    await page.getByRole("button", { name: "New bot", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Bot draft" }),
    ).toBeVisible();
    await assertTargets(".bot-automation .button.small", 48);
    await expect(page.locator(".workflow-graph")).toHaveCount(0);
    await assertTargets(".bot-flow-editor button[data-step]", 48, 44);
    await assertTargets(".bot-flow-editor ol button[aria-label]", 44, 44);
    await page
      .getByRole("button", { name: "Close editor", exact: true })
      .click();
    await page.getByRole("tab", { name: "Numbers", exact: true }).click();
    await assertTargets(".bot-number-list .button.small", 48);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "mobile loading and delivery drawers expose state without clipping at large text",
  async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-390");
    let releaseCatalog = () => {};
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    await page.route("**/api/bot-flows/catalog?limit=25", async (route) => {
      await catalogGate;
      await route.continue();
    });
    await page.goto("/app?view=automation");
    const loading = page.locator('.bot-loading[aria-busy="true"]');
    await expect(
      loading.getByRole("status", { name: "Loading workflows" }),
    ).toHaveText("Loading workflows");
    await expect(loading.getByRole("status")).not.toHaveAttribute("aria-busy");
    await expect(loading.locator('[aria-hidden="true"]')).toHaveCount(3);
    releaseCatalog();
    await expect(
      page.getByRole("heading", { level: 1, name: "Automation" }),
    ).toBeVisible();

    await open(page, "deliveries");
    await verifyDeliveryTimelineKeyboardScroll(page, testInfo, "en");
    await expectAxeClean(page);
  },
);

test("one-to-one bot configuration, simulation, handoff, and role boundaries stay usable", async ({
  page,
}, testInfo) => {
  const bot = botEditor(page);
  const phone = testInfo.project.name === "mobile-390";
  const clonedFlowVersions = new Map<number, string>();
  const saveClonedVersion = async (expectedVersion: number) => {
    const pending = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        /^\/api\/bot-flows\/[^/]+\/clone$/u.test(
          new URL(response.url()).pathname,
        ),
    );
    await bot.save();
    const response = await pending;
    expect(response.ok()).toBe(true);
    const created = (await response.json()) as { id: string; version: number };
    expect(created.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
    );
    expect(created.version).toBe(expectedVersion);
    clonedFlowVersions.set(expectedVersion, created.id);
  };
  await page.route("**/api/bot-flows/ticket-events", async (route) => {
    expect(route.request().method()).toBe("GET");
    await route.fulfill({ json: { bindings: [], groups: [], members: [] } });
  });
  // The conversation of case #10422 runs a bot version outside the catalog.
  await page.route(
    "**/api/bot-flows/82000000-0000-4000-8000-000000000099",
    async (route) => {
      expect(route.request().method()).toBe("GET");
      await route.fulfill({
        json: {
          flow_version_id: "82000000-0000-4000-8000-000000000099",
          name: "Order lookup",
          state: "RETIRED",
          version: 1,
          definition: {
            schemaVersion: 1,
            startNodeId: "lookup",
            nodes: [
              {
                id: "lookup",
                type: "action",
                actionId: "order_lookup",
                input: {},
                onSuccess: "handoff",
                onFailure: "handoff",
              },
              { id: "handoff", type: "handoff", priority: "2 normal" },
            ],
          },
        },
      });
    },
  );
  await open(page, "automation");
  const canWrite = ["tenant_owner", "tenant_admin"].includes(role);

  await expect(botRow(page, "Customer care")).toContainText("1 number");
  await expect(botRow(page, "Customer care")).toContainText("On");
  const flowsTab = page.getByRole("tab", { name: "Bots", exact: true });
  const ticketWorkflowsTab = page.getByRole("tab", {
    name: "Ticket workflows",
    exact: true,
  });
  const conversationsTab = page.getByRole("tab", {
    name: "Conversations",
    exact: true,
  });
  const directEditor = page.locator(
    "form.panel.bot-flow-editor:has(#bot-flow-editor-title)",
  );
  await flowsTab.focus();
  await flowsTab.press("ArrowRight");
  await expect(ticketWorkflowsTab).toBeFocused();
  await expect(ticketWorkflowsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#bot-panel-ticket-events")).toBeVisible();
  await ticketWorkflowsTab.press("ArrowRight");
  await expect(conversationsTab).toBeFocused();
  await expect(conversationsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".bot-conversation-list")).toBeVisible();
  const humanConversation = page
    .getByRole("article")
    .filter({ hasText: /Case.*#10421/u });
  const unknownConversation = page
    .getByRole("article")
    .filter({ hasText: /Case.*#10422/u });
  await expect(humanConversation).toBeVisible();
  await expect(unknownConversation).toContainText("Action result unknown");
  await expect(unknownConversation).not.toContainText(
    "The order system may have accepted the request, but its response was not received.",
  );
  const executionHistory = humanConversation.getByRole("button", {
    name: "Open conversation",
  });
  await executionHistory.click();
  const executionDialog = page.getByRole("dialog", {
    name: /Case.*#10421/u,
  });
  await expect(executionDialog).toContainText("What happened");
  await expect(executionDialog).toContainText("Handoff requested");
  await expect(executionDialog).toContainText("External action succeeded");
  await expect(executionDialog).toContainText("External action failed");
  await expect(executionDialog).toContainText(
    "External action retry requested",
  );
  await expect(executionDialog).toContainText("Ask for a location");
  await expect(executionDialog).not.toContainText("zammad_ticket");
  await page.keyboard.press("Escape");
  await expect(executionDialog).toBeHidden();
  await expect(executionHistory).toBeFocused();
  if (role === "auditor") {
    for (const conversation of [humanConversation, unknownConversation]) {
      await conversation
        .getByRole("button", { name: "Open conversation" })
        .click();
      const chat = page.getByRole("dialog", { name: /Case.*#1042[12]/u });
      await expect(chat).toBeVisible();
      for (const action of [
        "Give back to bot",
        "Close conversation",
        "Try again",
        "Hand to a person",
      ])
        await expect(
          chat.getByRole("button", { name: action, exact: true }),
        ).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(chat).toBeHidden();
    }
  } else {
    await executionHistory.click();
    await executionDialog
      .getByRole("button", { name: "Give back to bot" })
      .click();
    const resumeBotDialog = page.getByRole("dialog", {
      name: "Give this conversation back to the bot?",
    });
    await expect(
      resumeBotDialog.getByRole("heading", {
        name: "Give this conversation back to the bot?",
      }),
    ).toBeVisible();
    await expect(
      resumeBotDialog.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();
    await resumeBotDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(
      executionDialog.getByRole("button", { name: "Give back to bot" }),
    ).toBeFocused();
    await executionDialog
      .getByRole("button", { name: "Close conversation" })
      .click();
    const closeConversationDialog = page.getByRole("dialog", {
      name: "Close this conversation?",
    });
    await expect(
      closeConversationDialog.getByRole("heading", {
        name: "Close this conversation?",
      }),
    ).toBeVisible();
    await closeConversationDialog
      .getByRole("button", { name: "Cancel" })
      .click();
    await expect(
      executionDialog.getByRole("button", { name: "Close conversation" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(executionDialog).toBeHidden();
    await unknownConversation
      .getByRole("button", { name: "Open conversation" })
      .click();
    const unknownDialog = page.getByRole("dialog", { name: /Case.*#10422/u });
    await expect(unknownDialog).toContainText(
      "The external action outcome is unknown",
    );
    await expect(unknownDialog).not.toContainText(
      "The order system may have accepted the request, but its response was not received.",
    );
    await unknownDialog
      .getByRole("button", { name: "Try again", exact: true })
      .click();
    const retryActionDialog = page.getByRole("dialog", {
      name: "Try this action again?",
    });
    await expect(
      retryActionDialog.getByRole("heading", {
        name: "Try this action again?",
      }),
    ).toBeVisible();
    await expect(
      retryActionDialog.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();
    await retryActionDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(
      unknownDialog.getByRole("button", { name: "Try again", exact: true }),
    ).toBeFocused();
    await unknownDialog
      .getByRole("button", { name: "Hand to a person" })
      .click();
    const handoffDialog = page.getByRole("dialog", {
      name: "Hand this conversation to a person?",
    });
    await expect(
      handoffDialog.getByRole("heading", {
        name: "Hand this conversation to a person?",
      }),
    ).toBeVisible();
    await expect(
      handoffDialog.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();
    await handoffDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(
      unknownDialog.getByRole("button", { name: "Hand to a person" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(unknownDialog).toBeHidden();
  }
  await conversationsTab.press("ArrowLeft");
  await expect(ticketWorkflowsTab).toBeFocused();
  await expect(ticketWorkflowsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#bot-panel-ticket-events")).toBeVisible();
  await ticketWorkflowsTab.press("ArrowLeft");
  await expect(flowsTab).toBeFocused();
  await expect(flowsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#bot-panel-ticket-events")).toBeHidden();
  await openBot(page, "en", "Customer care");
  await expect(
    page
      .locator(".bot-flow-detail")
      .getByRole("heading", { name: "Version 1" }),
  ).toBeVisible();
  if (canWrite) {
    if (testInfo.project.name === "desktop") {
      const mediaAssetId = "64700000-0000-4000-8000-000000000099";
      let mediaReady = false;
      expectNetworkFailure(page, /\/api\/bot-flows\/media-assets/u);
      await page.route("**/api/bot-flows/media-assets*", async (route) => {
        if (route.request().method() === "GET") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(
              mediaReady
                ? [
                    {
                      id: mediaAssetId,
                      filename: "operator-proof.png",
                      mime_type: "image/png",
                      byte_size: 8,
                      state: "READY",
                    },
                  ]
                : [],
            ),
          });
          return;
        }
        if (route.request().headers()["content-type"] !== "image/png") {
          await route.fulfill({
            status: 422,
            contentType: "application/json",
            body: JSON.stringify({
              error:
                "Choose a supported image, document, audio file, or MP4 video.",
            }),
          });
          return;
        }
        expect(route.request().headers()["x-content-sha256"]).toMatch(
          /^[0-9a-f]{64}$/u,
        );
        mediaReady = true;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ id: mediaAssetId, state: "READY" }),
        });
      });
      await page.getByRole("button", { name: "Edit steps" }).click();
      await expect(page.getByLabel("Show one chat")).toHaveValue(
        "85000000-0000-4000-8000-000000000001",
      );
      await expect(
        page
          .locator(".workflow-node-overlay")
          .filter({ hasText: "Hand over to a person" }),
      ).toHaveText("Hand over to a person");
      const mediaNodeId = await bot.addStep("send_media");
      const mediaNode = directEditor.locator(`#bot-node-${mediaNodeId}`);
      // A step nothing leads to is named as a problem that opens it.
      await expect(directEditor.getByRole("alert").first()).toContainText(
        "No step leads here.",
      );
      const locationNode = await bot.openStep("location");
      await locationNode.getByLabel("Then").selectOption(mediaNodeId);
      await directEditor
        .getByRole("button", { name: /^Fix .*Choose a file/u })
        .click();
      await expect(mediaNode.getByLabel("Saved file")).toHaveValue("");
      await mediaNode.getByLabel("Add a file").setInputFiles({
        name: "blocked.exe",
        mimeType: "application/x-msdownload",
        buffer: Buffer.from("blocked"),
      });
      await expect(mediaNode.getByRole("alert")).toHaveText(
        "Check the information and try again.",
      );
      await mediaNode.getByLabel("Add a file").setInputFiles({
        name: "operator-proof.png",
        mimeType: "image/png",
        buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      });
      await expect(mediaNode.getByLabel("Saved file")).toHaveValue(
        mediaAssetId,
      );
      await mediaNode
        .getByLabel("Caption (optional)")
        .fill("Shipment {{message.text}}");
      await saveClonedVersion(2);
      await chooseBotVersion(page, "en", 2);
      await expect(
        page.getByRole("heading", { name: "Changed since version 1" }),
      ).toBeVisible();
      await expect(page.getByLabel("Compare with")).toHaveValue(
        "82000000-0000-4000-8000-000000000001",
      );
      for (const [kind, count] of [
        ["added", 1],
        ["removed", 0],
        ["changed", 1],
      ] as const)
        await expect(
          page.locator(`.bot-changes li[data-change="${kind}"]`),
        ).toHaveCount(count);
      await page.getByRole("button", { name: "Publish", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Publish version 2?" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Publish version" }).click();
      await expect(page.locator('.bot-feedback[role="status"]')).toContainText(
        "The version is published.",
      );
      await page
        .getByRole("button", { name: "Restore version 1", exact: true })
        .click();
      await saveClonedVersion(3);
      await chooseBotVersion(page, "en", 3);
      const editSteps = page.getByRole("button", {
        name: "Edit steps",
        exact: true,
      });
      await editSteps.click();
      await expect(page.locator(".bot-tabs")).toBeHidden();
      await bot.form
        .getByRole("button", { name: "Publish", exact: true })
        .click();
      await page.getByRole("button", { name: "Publish version" }).click();
      await expect(page.locator('.bot-feedback[role="status"]')).toContainText(
        "The version is published.",
      );
      await expect(bot.form).toHaveCount(0);
      await expect(editSteps).toBeVisible();
      await editSteps.click();
      await expect(
        bot.form.getByRole("button", { name: "Publish", exact: true }),
      ).toHaveCount(0);
      await page.goBack();
      await expect(bot.form).toHaveCount(0);
      await expect(page.locator(".bot-list")).toBeVisible();
      await page.goForward();
      await expect(editSteps).toBeVisible();
    }
    await closeBot(page, "en");
    const newFlowButton = page.getByRole("button", { name: "New bot" });
    await newFlowButton.click();
    await expect(
      page.getByRole("heading", { name: "Bot draft" }),
    ).toBeFocused();
    await expect(page.getByLabel("Flow definition")).toHaveCount(0);
    let movedTransforms: string[] = [];
    if (phone) {
      await expect(page.locator(".workflow-graph")).toHaveCount(0);
      await expect(bot.steps).toHaveCount(3);
    } else {
      const workflowCanvas = page.getByRole("region", {
        name: "Bot steps",
      });
      await expect(workflowCanvas).toBeVisible();
      const firstCanvasNode = workflowCanvas
        .getByRole("button", { name: /^Edit .+ step/u })
        .first();
      const secondCanvasNode = workflowCanvas
        .getByRole("button", { name: /^Edit .+ step/u })
        .nth(1);
      await pressWhenReady(firstCanvasNode, "Enter");
      await expect(firstCanvasNode).toHaveClass(/selected/u);
      await page.keyboard.down("ControlOrMeta");
      await pressWhenReady(secondCanvasNode, "Enter");
      await page.keyboard.up("ControlOrMeta");
      await expect(firstCanvasNode).toHaveClass(/selected/u);
      await expect(secondCanvasNode).toHaveClass(/selected/u);
      // Focusing a step outside the phone viewport pans it into view, so measure after focus.
      const firstPosition = await readyBoundingBox(firstCanvasNode);
      const secondPosition = await readyBoundingBox(secondCanvasNode);
      await secondCanvasNode.press("ArrowRight");
      const movedPosition = await readyBoundingBox(firstCanvasNode);
      const secondMovedPosition = await readyBoundingBox(secondCanvasNode);
      expect(movedPosition?.x).toBeGreaterThan(firstPosition?.x ?? 0);
      expect(secondMovedPosition?.x).toBeGreaterThan(secondPosition?.x ?? 0);
      movedTransforms = await Promise.all(
        [firstCanvasNode, secondCanvasNode].map((node) =>
          node.evaluate((element) => (element as HTMLElement).style.transform),
        ),
      );
    }
    await page.getByLabel("Bot name").fill("Recovered operator draft");
    await expect(
      page.getByText("Copy kept on this device", { exact: true }),
    ).toBeVisible();
    await page.reload();
    await waitForTenantView(page, "automation");
    await page.getByRole("button", { name: "New bot" }).click();
    await expect(
      page.getByText(
        "Unsaved workflow changes were recovered on this device.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page.getByLabel("Bot name")).toHaveValue(
      "Recovered operator draft",
    );
    await bot.openStep("handoff");
    await expect(
      page.getByRole("combobox", { name: /^Hand over to(?: |$)/u }),
    ).toHaveValue("CLIENT_PRIMARY");
    await expect(bot.steps).toHaveCount(3);
    if (!phone) {
      const recoveredCanvasNodes = page
        .getByRole("region", { name: "Bot steps" })
        .getByRole("button", { name: /^Edit .+ step/u });
      await expect(recoveredCanvasNodes).toHaveCount(3);
      expect(
        await Promise.all(
          [recoveredCanvasNodes.nth(0), recoveredCanvasNodes.nth(1)].map(
            (node) =>
              node.evaluate(
                (element) => (element as HTMLElement).style.transform,
              ),
          ),
        ),
      ).toEqual(movedTransforms);
    }
    await bot.closePanel();
    const addStepButton = directEditor.getByRole("button", {
      name: "Add step",
      exact: true,
    });
    await addStepButton.click();
    const picker = page.getByRole("dialog", { name: "Add a step" });
    const nodeTypes = await picker
      .locator("button[data-step-type]")
      .evaluateAll((options) =>
        options.map((option) => option.getAttribute("data-step-type")),
      );
    expect(nodeTypes).toEqual([
      "send_text",
      "send_media",
      "choice",
      "request_location",
      "send_location",
      "send_template",
      "action",
      "handoff",
      "end",
    ]);
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(addStepButton).toBeFocused();
    await bot.openStep("handoff");
    await page
      .getByRole("combobox", { name: /^Hand over to(?: |$)/u })
      .selectOption("FIXED");
    const fixedSupportTeam = page.locator('select[id$="-group"]');
    await expect(fixedSupportTeam).toHaveValue("2");
    await expect(fixedSupportTeam.locator("option:checked")).toHaveText(
      "Riyadh Operations",
    );
    await page
      .getByRole("combobox", { name: /^Hand over to(?: |$)/u })
      .selectOption("CLIENT_ESCALATION");
    await expect(fixedSupportTeam).toHaveCount(0);
    await page
      .getByRole("combobox", { name: /^Hand over to(?: |$)/u })
      .selectOption("CLIENT_PRIMARY");
    await bot.openSettings();
    await directEditor.locator("details > summary").last().click();
    await page
      .getByRole("combobox", { name: /^Editing direction(?: |$)/u })
      .selectOption("rtl");
    await bot.closePanel();
    await page.getByLabel("Bot name").fill("دعم العملاء");
    await bot.openStep("welcome");
    await page.getByLabel("Question").fill("كيف يمكننا مساعدتك؟");
    await expect(directEditor.locator(".bot-editor-layout")).toHaveAttribute(
      "dir",
      "rtl",
    );
    await bot.addStep("send_text");
    await expect(bot.steps).toHaveCount(4);
    await bot.closePanel();
    await expect(page.getByText("Draft needs attention.")).toBeVisible();
    await page.getByRole("button", { name: "Close editor" }).click();
    await expect(
      page.getByRole("heading", { name: "Discard draft changes?" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Keep editing" }),
    ).toBeFocused();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(newFlowButton).toBeFocused();
  }
  if (canWrite) await openBot(page, "en", "Customer care");
  await page.locator(".bot-simulator details > summary").click();
  await page.getByLabel("Example values").fill("{");
  await page.getByRole("button", { name: "Start over" }).click();
  await expect(page.getByLabel("Example values")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(
    page.getByText(
      "Check the example values. Keep the format of the starting example: each name and value in quotes, separated by commas.",
      { exact: true },
    ),
  ).toBeVisible();
  await page.getByLabel("Example values").fill("{}");
  await page.getByRole("button", { name: "Start over" }).click();
  await page.getByRole("button", { name: "Share my location" }).click();
  await page.getByRole("button", { name: "Share an example location" }).click();
  await expect(page.locator(".bot-transcript")).toContainText(
    "A person will join shortly.",
  );

  await closeBot(page, "en");
  if (canWrite) {
    await page
      .getByRole("combobox", { name: "Starter", exact: true })
      .selectOption("lookup");
    await page.getByRole("button", { name: "New bot" }).click();
    await bot.openStep("handoff");
    await expect(
      page.getByRole("combobox", { name: /^Hand over to(?: |$)/u }),
    ).toHaveValue("CLIENT_ESCALATION");
    await bot.save();
    await expect(
      page.getByRole("heading", { level: 2, name: "Order lookup" }),
    ).toBeVisible();
    await expect(page.getByLabel("Example values")).toHaveValue(
      '{"message.text":"Hello","action.status":"done"}',
    );
    await page.getByRole("button", { name: "Start over" }).click();
    await page.getByRole("button", { name: "It fails" }).click();
    await expect(page.locator(".bot-transcript")).toContainText(
      "We could not retrieve the order. A person will help.",
    );
    await closeBot(page, "en");
  }

  await page.getByRole("tab", { name: "Numbers", exact: true }).click();
  await expect(page.locator(".bot-number-list li").first()).toContainText(
    "Cases go to Riyadh Operations",
  );

  // Agents have no Automation place; a linked screen carries its own name.
  await navigateToView(page, "plugins");
  await expect(
    page.getByRole("heading", { level: 1, name: role === "agent" ? "Actions" : "Automation" }),
  ).toBeVisible();
  await expect(page.locator(".plugin-list")).toBeVisible();
  await expect(page.getByText("Create Notion case")).toBeVisible();

  await navigateToView(page, "routing");
  await expect(
    page.getByRole("heading", { level: 1, name: role === "agent" ? "Clients" : "Automation" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Where the list comes from" }),
  ).toBeVisible();
  await expect(
    page.getByText("Notion customer list", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Last updated", { exact: true })).toBeVisible();
  await page
    .locator(".routing-source-list")
    .getByText("Details", { exact: true })
    .click();
  await expect(page.getByText("Version 8", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Copy update address" }),
  ).toHaveCount(canWrite ? 1 : 0);
  await expect(page.getByText("Acme Logistics", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Customers and their teams" }),
  ).toBeVisible();
  await page.getByLabel("Search customers").fill("missing-client");
  await expect(page.getByText("No customers match your search")).toBeVisible();
  await page.getByLabel("Search customers").fill("");
  await page
    .locator("form.routing-simulator")
    .getByLabel("Email")
    .fill("operator@acme.example");
  await page
    .getByRole("combobox", { name: "Team it starts in", exact: true })
    .selectOption("2");
  await page.getByRole("button", { name: "Try", exact: true }).click();
  await expect(page.locator(".routing-result")).toContainText(
    "Matched Acme Logistics",
  );
  if (canWrite && testInfo.project.name === "desktop") {
    await page.getByRole("button", { name: "Edit list" }).click();
    await expect(
      page.getByRole("heading", { name: "Edit customers" }),
    ).toBeFocused();
    await expect(
      page.getByRole("group", { name: "Customers", exact: true }),
    ).toBeVisible();
    const steps = page.getByRole("group", { name: "Steps", exact: true });
    await steps.getByRole("button", { name: "Sources" }).click();
    await expect(
      page.getByRole("group", { name: "Where the list comes from" }),
    ).toBeVisible();
    await expect(
      page.getByRole("combobox", { name: "Comes from", exact: true }).first(),
    ).toHaveValue("MANUAL");
    await page.getByRole("button", { name: "Add source" }).click();
    const connector = page
      .getByRole("combobox", { name: "Comes from", exact: true })
      .last();
    const sourceCard = connector.locator("xpath=ancestor::article");
    expect(
      await connector
        .locator("option")
        .evaluateAll((options) =>
          options.map((option) => (option as HTMLOptionElement).value),
        ),
    ).toEqual(["MANUAL", "NOTION", "ZOHO", "HTTP_JSON"]);
    await connector.selectOption("NOTION");
    await expect(
      sourceCard.getByLabel("Notion data source query URL"),
    ).toBeVisible();
    await expect(sourceCard.getByLabel("Notion workspace")).not.toHaveValue("");
    await sourceCard.getByLabel("Updates").selectOption("HYBRID");
    await expect(sourceCard.getByLabel("Every (minutes)")).toHaveValue("60");
    await connector.selectOption("ZOHO");
    await expect(sourceCard.getByLabel("Zoho CRM v8 module URL")).toBeVisible();
    await expect(sourceCard.getByLabel("Connection")).toHaveValue("");
    await connector.selectOption("HTTP_JSON");
    await expect(sourceCard.getByLabel("HTTPS endpoint")).toBeVisible();
    await connector.selectOption("MANUAL");
    await page.getByRole("button", { name: "Remove source" }).last().click();
    await steps.getByRole("button", { name: "Customers" }).click();
    const clientCard = page
      .getByRole("group", { name: "Customers", exact: true })
      .getByLabel("Customer ID")
      .first()
      .locator("xpath=ancestor::li[@data-customer]");
    await expect(clientCard.getByLabel("Name", { exact: true })).toHaveValue(
      "Acme Logistics",
    );
    await expect(clientCard.getByLabel("Goes to")).not.toHaveValue("");
    await expect(clientCard.getByLabel("If escalated")).not.toHaveValue("");
    expect(
      await clientCard
        .getByLabel("Kind")
        .first()
        .locator("option")
        .evaluateAll((options) =>
          options.map((option) => (option as HTMLOptionElement).value),
        ),
    ).toEqual(["DOMAIN", "EMAIL", "CLIENT_IDENTIFIER", "WHATSAPP_GROUP"]);
    await clientCard
      .getByRole("button", { name: "Add another way to recognize them" })
      .click();
    const matcher = clientCard.locator(".routing-matcher-row").last();
    await matcher.getByLabel("Kind").selectOption("WHATSAPP_GROUP");
    await expect(matcher.getByLabel("WhatsApp number")).toBeVisible();
    expect(
      await matcher.getByLabel("WhatsApp number").locator("option").count(),
    ).toBeGreaterThan(1);
    await matcher.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("Edit as text")).toBeVisible();
    await page.getByText("Edit as text").click();
    await expect(page.getByLabel("The list as text")).toBeVisible();
    // Use the existing request interceptor to read the actual server body;
    // the browser Response.body reader can remain pending after a successful save.
    let createdRouting: { id: string; version: number } | undefined;
    await page.route("**/api/client-routing", async (route) => {
      const response = await route.fetch();
      if (route.request().method() === "POST" && response.status() === 201)
        createdRouting = await response.json();
      await route.fulfill({ response });
    });
    const createdRoutingResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/client-routing" &&
        response.request().method() === "POST" &&
        response.status() === 201,
    );
    await page.getByRole("button", { name: "Save changes" }).click();
    await createdRoutingResponse;
    expect(createdRouting).toBeDefined();
    if (!createdRouting)
      throw new Error("The created routing draft identity is missing");
    await expect(
      page.getByText("Saved. Publish when you are ready."),
    ).toBeVisible();
    await page
      .getByRole("button", {
        name: new RegExp(`^Version ${createdRouting.version} Created `, "u"),
      })
      .click();
    await page.getByRole("button", { name: "Review and publish" }).click();
    const activateRoutingDialog = page.getByRole("dialog", {
      name: `Publish version ${createdRouting.version}?`,
    });
    await expect(
      activateRoutingDialog.getByRole("heading", {
        name: `Publish version ${createdRouting.version}?`,
      }),
    ).toBeVisible();
    await expect(
      activateRoutingDialog.getByRole("button", { name: "Cancel" }),
    ).toBeFocused();
    await activateRoutingDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(
      page.getByRole("button", { name: "Review and publish" }),
    ).toBeFocused();
    await page.getByRole("button", { name: "Review and publish" }).click();
    const activatedRoutingResponse = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
          `/api/client-routing/${createdRouting!.id}/activate` &&
        response.request().method() === "POST" &&
        response.ok(),
    );
    await activateRoutingDialog
      .getByRole("button", { name: "Publish", exact: true })
      .click();
    await activatedRoutingResponse;
    await expect(
      page.getByText(
        "Published in WasalX. Check that ticket routing is in sync below.",
      ),
    ).toBeVisible();
  }
  await navigateToView(page, "plugins");

  if (canWrite) {
    await expect(
      page.getByRole("button", { name: "New action" }),
    ).toBeVisible();
    if (testInfo.project.name === "desktop") {
      await page.getByRole("button", { name: "Configure action" }).click();
      const actionDialog = page.getByRole("dialog", {
        name: "Configure action",
      });
      await expect(
        actionDialog.getByRole("heading", { name: "Configure action" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("heading", { name: "Configure action" }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "Configure action" }).click();
      await expect(actionDialog.getByLabel("Address")).toHaveValue(
        "https://api.notion.com/v1/pages",
      );
      await expect(
        actionDialog.getByLabel("Request timeout (milliseconds)"),
      ).toHaveValue("5000");
      await expect(
        actionDialog.getByLabel("Maximum response size (bytes)"),
      ).toHaveValue("262144");
      const actionForm = actionDialog.locator(".bot-action-form");
      await actionForm
        .getByLabel("Connected account")
        .selectOption({ label: "Northstar workspace" });
      await expect(
        actionForm.getByLabel("Credential", { exact: true }),
      ).toHaveCount(0);
      await expect(
        actionForm.getByText(
          "Uses the same secure connection for routing and workflow actions. No credential is copied.",
          { exact: true },
        ),
      ).toBeVisible();
      await actionDialog.getByRole("button", { name: "Cancel" }).click();
      const discardActionChanges = actionDialog.getByRole("alertdialog", {
        name: "Discard unsaved changes?",
      });
      await expect(discardActionChanges).toBeVisible();
      await expect(
        discardActionChanges.getByRole("button", { name: "Keep editing" }),
      ).toBeFocused();
      await discardActionChanges
        .getByRole("button", { name: "Discard changes" })
        .click();
      await expect(
        page.getByRole("heading", { name: "Configure action" }),
      ).toHaveCount(0);
      await navigateToView(page, "automation");
      await page.getByRole("tab", { name: "Numbers", exact: true }).click();
      await expect(page.locator("#bot-assignment-zammad")).toHaveValue("2");
      await expect(
        page.locator("#bot-assignment-zammad option:checked"),
      ).toHaveText("Riyadh Operations");
      const answers = page
        .locator(".bot-number-list")
        .getByRole("switch", { name: /^Bot answers /u });
      await expect(answers).toHaveAttribute("aria-checked", "true");
      await answers.click();
      const pauseDialog = page.getByRole("dialog", { name: /^Turn off ·/u });
      await expect(
        pauseDialog.getByRole("heading", { name: /^Turn off ·/u }),
      ).toBeVisible();
      await expect(
        pauseDialog.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await pauseDialog.getByRole("button", { name: "Turn off" }).click();
      await expect(
        page
          .getByRole("status")
          .filter({
            hasText:
              "The bot no longer answers new conversations on this number.",
          }),
      ).toBeVisible();
      await expect(answers).toHaveAttribute("aria-checked", "false");
      await answers.click();
      const resumeDialog = page.getByRole("dialog", { name: /^Turn on ·/u });
      await expect(
        resumeDialog.getByRole("heading", { name: /^Turn on ·/u }),
      ).toBeVisible();
      await expect(
        resumeDialog.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await resumeDialog.getByRole("button", { name: "Turn on" }).click();
      await expect(
        page
          .getByRole("status")
          .filter({
            hasText: "The bot answers new conversations on this number.",
          }),
      ).toBeVisible();
      await page.reload();
      await open(page, "audit");
      const auditResponse = await page.request.get("/api/audit");
      expect(auditResponse.ok()).toBe(true);
      const auditRows = (await auditResponse.json()) as Array<{
        id: string;
        action: string;
        target: string;
        detail: string;
      }>;
      // Other flow families can legitimately share these summaries. Keep exact
      // event identity/uniqueness checks and verify every matching rendered row.
      for (const expected of [
        {
          action: "bot_flow.cloned",
          target: clonedFlowVersions.get(2),
          detail: "Cloned bot flow version 1 into immutable version 2",
        },
        {
          action: "bot_flow.cloned",
          target: clonedFlowVersions.get(3),
          detail: "Cloned bot flow version 1 into immutable version 3",
        },
        {
          action: "bot_flow.activated",
          target: clonedFlowVersions.get(3),
          detail: "Activated bot flow version 3; retired version 2",
        },
      ]) {
        expect(expected.target).toBeDefined();
        const ownEvents = auditRows.filter(
          (row) =>
            row.action === expected.action && row.target === expected.target,
        );
        expect(ownEvents).toHaveLength(1);
        expect(ownEvents[0].detail).toBe(expected.detail);
        const matchingRows = auditRows.filter(
          (row) => row.detail === expected.detail,
        );
        expect(new Set(matchingRows.map((row) => row.id)).size).toBe(
          matchingRows.length,
        );
        const rendered = page.getByText(expected.detail, { exact: true });
        await expect(rendered).toHaveCount(matchingRows.length);
        for (const row of await rendered.all()) await expect(row).toBeVisible();
      }
    }
  } else {
    await expect(page.getByText("Read only", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New action" })).toHaveCount(
      0,
    );
  }

  const geometry = await page.evaluate(() => ({
    viewport: window.innerWidth,
    root: document.documentElement.scrollWidth,
  }));
  expect(geometry.root).toBeLessThanOrEqual(geometry.viewport);
  await expectAxeClean(page);
});

(role === "tenant_owner" ? test : test.skip)(
  "ticket event workflows edit publish and bind with pinned versions",
  async ({ page }, testInfo) => {
    test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
    await ticketEventWorkflowJourney(page, testInfo, "en");
  },
);

(role === "tenant_owner" ? test : test.skip)(
  "keep-open bot policy preserves legacy and immutable draft settings",
  async ({ page }, testInfo) => {
    test.skip(!["desktop", "mobile-390"].includes(testInfo.project.name));
    await keepOpenPolicyJourney(page, testInfo, "en");
  },
);

registerWorkflowOutputJourneys("en", role, open, expectPathFailure);
registerSliceFourJourneys("en", role, open, expectPathFailure);
registerSliceFourRegressionJourneys("en", role, open);
registerSliceFourTabletJourneys("en", role, open, expectPathFailure);
