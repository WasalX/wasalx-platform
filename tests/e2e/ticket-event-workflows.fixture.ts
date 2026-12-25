import { expect, type Page, type TestInfo } from "@playwright/test";
import { captureViewport } from "./viewport-capture";
import { pressWhenReady } from "../helpers/browser-readiness.mjs";
import { englishAutomationMessages } from "../../lib/i18n/messages/en/automation.ts";
import { arabicAutomationMessages } from "../../lib/i18n/messages/ar/automation.ts";
import { englishEventRulesMessages } from "../../lib/i18n/messages/en/event-rules.ts";
import { arabicEventRulesMessages } from "../../lib/i18n/messages/ar/event-rules.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { parseTicketEventFlow } from "../../packages/core/src/ticket-event-flow.ts";

/** Local portal fixture only; every workflow/configuration mutation is intercepted. */
async function installTicketEventWorkflows(page: Page) {
  const versions: Record<string, unknown>[] = [];
  const bindings: Record<string, unknown>[] = [];
  const writes: { path: string; body: Record<string, unknown>; key: string | undefined }[] = [];
  const groupId = "f0000000-0000-4000-8000-000000000001";
  const memberId = "f0000000-0000-4000-8000-000000000003";
  await page.route("**/api/bot-flows**", async route => {
    const request = route.request(), pathname = new URL(request.url()).pathname;
    if (request.method() === "GET" && pathname === "/api/bot-flows/catalog") {
      const response = await route.fetch();
      const data = await response.json() as { items: Record<string, unknown>[]; next_cursor: string | null };
      await route.fulfill({ response, json: { ...data, items: [...versions, ...data.items] } }); return;
    }
    if (request.method() === "GET" && pathname === "/api/bot-flows/ticket-events") {
      await route.fulfill({ json: { bindings, groups: [{ id: groupId, display_name: "Customer group", provider: "WAHA" }], members: [{ id: memberId, display_name: "Maya", role: "tenant_owner" }] } }); return;
    }
    const version = versions.find(row => pathname === `/api/bot-flows/${String(row.flow_version_id)}`);
    if (request.method() === "GET" && version) {
      await route.fulfill({ json: { ...version, active_flow_version_id: versions.find(row => row.state === "ACTIVE" && row.family_id === version.family_id)?.flow_version_id ?? null } }); return;
    }
    if (request.method() !== "POST") { await route.continue(); return; }
    const body = request.postDataJSON() as Record<string, unknown>;
    writes.push({ path: pathname, body, key: request.headers()["idempotency-key"] });
    expect(request.headers()["idempotency-key"]).toBeTruthy();
    if (pathname === "/api/bot-flows" || pathname.endsWith("/clone")) {
      const definition = parseTicketEventFlow(body);
      const id = `f0000000-0000-4000-8000-${String(versions.length + 10).padStart(12, "0")}`;
      // A clone stays in its rule; a new rule starts its own family at version 1.
      const source = versions.find(row => pathname === `/api/bot-flows/${String(row.flow_version_id)}/clone`);
      const familyId = source?.family_id ?? `f0000000-0000-4000-9000-${String(versions.length + 10).padStart(12, "0")}`;
      const version = versions.filter(row => row.family_id === familyId).length + 1;
      versions.unshift({ flow_version_id: id, family_id: familyId, name: definition.name, version, state: "DRAFT", revision: 1, definition, kind: "TICKET_EVENT", event: definition.event, assignment_count: 0 });
      await route.fulfill({ status: 201, json: { id, familyId, version, revision: 1 } }); return;
    }
    if (pathname.endsWith("/activate")) {
      const target = versions.find(row => pathname === `/api/bot-flows/${String(row.flow_version_id)}/activate`)!;
      const previous = versions.find(row => row.state === "ACTIVE" && row.family_id === target.family_id);
      expect(body.expectedRevision).toBe(target.revision);
      expect(body.expectedActiveFlowVersionId).toBe(previous?.flow_version_id ?? null);
      if (previous) previous.state = "RETIRED";
      target.state = "ACTIVE"; target.revision = Number(target.revision) + 1;
      await route.fulfill({ json: { flowVersionId: target.flow_version_id, retiredFlowVersionId: previous?.flow_version_id ?? null, revision: target.revision } }); return;
    }
    if (pathname === "/api/bot-flows/ticket-events") {
      const index = bindings.findIndex(row => row.event === body.event && row.whatsapp_group_id === body.groupId);
      const previous = bindings[index];
      expect(body.expectedRevision).toBe(previous?.revision ?? 0);
      if (body.mode === "CUSTOM") expect(versions.some(row => row.flow_version_id === body.flowVersionId && row.state !== "DRAFT")).toBe(true);
      else expect(body.flowVersionId).toBeNull();
      const row = { id: previous?.id ?? `binding-${bindings.length}`, event: body.event, whatsapp_group_id: body.groupId, mode: body.mode, flow_version_id: body.flowVersionId, revision: Number(previous?.revision ?? 0) + 1 };
      if (index < 0) bindings.push(row); else bindings[index] = row;
      await route.fulfill({ json: row }); return;
    }
    throw new Error(`Unexpected mutation in ticket workflow journey: ${pathname}`);
  });
  return { versions, bindings, writes, groupId };
}

export async function ticketEventWorkflowJourney(page: Page, testInfo: TestInfo, locale: "en" | "ar") {
  const messages: Readonly<Record<string, string>> = locale === "ar" ? { ...arabicAutomationMessages, ...arabicEventRulesMessages } : { ...englishAutomationMessages, ...englishEventRulesMessages };
  const t = (key: string) => messages[`eventRules.${key}`]!;
  const { versions, bindings, writes, groupId } = await installTicketEventWorkflows(page);
  await page.goto("/app?view=automation");
  await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
  const flowsTab = page.getByRole("tab", { name: messages["bot.tabs.flows"], exact: true });
  const assignmentsTab = page.getByRole("tab", { name: messages["bot.tabs.assignments"], exact: true });
  const ticketWorkflowsTab = page.getByRole("tab", { name: messages["ticketEvent.workspace.tab"], exact: true });
  await flowsTab.focus();
  await flowsTab.press("End");
  await expect(assignmentsTab).toBeFocused();
  await expect(assignmentsTab).toHaveAttribute("aria-selected", "true");
  await assignmentsTab.press("Home");
  await expect(flowsTab).toBeFocused();
  await expect(flowsTab).toHaveAttribute("aria-selected", "true");
  await flowsTab.press("ArrowRight");
  await expect(ticketWorkflowsTab).toBeFocused();
  await expect(ticketWorkflowsTab).toHaveAttribute("aria-selected", "true");
  const panel = page.locator("#bot-panel-ticket-events");
  const draft = panel.locator("[data-event-rule-draft]");
  const detail = panel.locator("[data-event-rule]");
  const list = panel.locator("[data-event-rules]");
  const button = (scope: typeof panel, key: string) => scope.getByRole("button", { name: t(key), exact: true });
  const combobox = (scope: typeof panel, key: string) => scope.getByRole("combobox", { name: t(key), exact: true });
  const textbox = (scope: typeof panel, key: string) => scope.getByRole("textbox", { name: t(key), exact: true });
  const chooseStarter = async (event: string) => {
    await button(list, "new").click();
    await list.getByRole("group", { name: t("new"), exact: true }).getByRole("button", { name: t(`event.${event}`), exact: true }).click();
  };
  const summary = (count: number, steps: number, skipped: number) => t("test.summary")
    .replace("{count}", formatNumber(count, locale)).replace("{steps}", formatNumber(steps, locale)).replace("{skipped}", formatNumber(skipped, locale));

  // Without a choice every group keeps its own settings; that is not the same as "nothing".
  const defaults = list.getByRole("region", { name: t("groups.defaults"), exact: true });
  await expect(defaults.getByText(t("groups.legacy"), { exact: true })).toHaveCount(4);
  await button(defaults, "groups.change").click();
  await expect(combobox(defaults, "groups.mode")).toHaveValue("LEGACY");
  await defaults.getByRole("button", { name: messages["automation.common.cancel"], exact: true }).click();

  await chooseStarter("reference_received");
  await expect(draft.locator('option[value="REFERENCE_MESSAGES"]')).toHaveCount(0);
  await textbox(draft, "name").fill("Ticket reference workflow");
  await textbox(draft, "text").fill("Reference: ");
  await textbox(draft, "text").press("End");
  await button(draft, "addDetail").click();
  await draft.getByRole("group", { name: t("addDetail"), exact: true }).getByRole("button", { name: t("variable.case.reference"), exact: true }).click();
  // The stored detail is a solid tag with a plain name, never code.
  await expect(textbox(draft, "text").locator('[data-detail="case.reference"]')).toHaveText(t("variable.case.reference"));
  await expect(draft.locator("figure")).toContainText("REF-50001");
  await combobox(draft, "quote").selectOption("CURRENT");
  await button(draft, "test.run").click();
  await expect(draft.getByRole("status").getByText(/Reference: ?REF-50001/u)).toBeVisible();
  await draft.getByText(t("test.change"), { exact: true }).click();
  await draft.getByRole("checkbox", { name: t("test.current"), exact: true }).uncheck();
  await expect(draft.getByText(t("test.blocked"), { exact: true })).toBeVisible();
  await draft.getByRole("checkbox", { name: t("test.current"), exact: true }).check();
  await button(draft, "check.add").click();
  const checks = draft.getByRole("region", { name: t("onlyIf"), exact: true });
  await combobox(checks, "check.variable").selectOption("message.matches_reference");
  await expect(combobox(checks, "check.value")).toHaveValue("false");
  await combobox(checks, "check.variable").selectOption("case.state");
  await expect(draft.getByRole("status").getByText(/Reference: ?REF-50001/u)).toBeVisible();
  const sampleState = draft.getByRole("group", { name: t("variable.case.state"), exact: true }).getByRole("combobox", { name: t("test.value"), exact: true });
  await sampleState.selectOption("RESOLVED");
  await expect(draft.getByText(t("test.nothing"), { exact: true })).toBeVisible();
  await sampleState.selectOption("OPEN");
  // The preview lives outside the draft form, so Enter in a preview value cannot save a version.
  const writesBeforeEnter = writes.length;
  const sampleReference = draft.getByRole("group", { name: t("variable.case.reference"), exact: true }).getByRole("textbox", { name: t("test.value"), exact: true });
  await expect(sampleReference).toHaveJSProperty("form", null);
  await pressWhenReady(sampleReference, "Enter");
  expect(writes).toHaveLength(writesBeforeEnter);
  // An unfinished rule names what to fix and is not sent.
  await textbox(draft, "name").fill("");
  await button(draft, "save").click();
  await expect(draft.getByRole("alert")).toHaveText(t("problem.name"));
  expect(writes).toHaveLength(writesBeforeEnter);
  await textbox(draft, "name").fill("Ticket reference workflow");
  await button(draft, "save").click();
  await expect(draft).toHaveCount(0);
  expect(parseTicketEventFlow(versions[0]!.definition).nodes).toContainEqual(expect.objectContaining({ type: "send_text", quote: "CURRENT", text: expect.stringMatching(/^Reference: ?\{\{case\.reference\}\}$/u) }));
  const publish = async () => {
    await button(detail, "publish").click();
    await expect(detail.getByRole("heading", { name: t("publish.title"), exact: true })).toBeVisible();
    await button(detail, "publish").last().click();
    await expect(detail.getByText(t("published"), { exact: true })).toBeVisible();
  };
  await publish();
  const binding = detail.getByRole("region", { name: t("groups"), exact: true });
  await combobox(binding, "groups.mode").selectOption("CUSTOM");
  await combobox(binding, "groups.publishedVersion").selectOption(String(versions[0]!.flow_version_id));
  await button(binding, "groups.save").click();
  await expect(detail.getByText(t("groups.saved"), { exact: true })).toBeVisible();
  await expect(binding.getByText(t("groups.all"), { exact: true })).toBeVisible();
  await button(binding, "groups.change").click();
  await combobox(binding, "groups.scope").selectOption(groupId);
  await expect(combobox(binding, "groups.mode")).toHaveValue("INHERIT");
  await combobox(binding, "groups.mode").selectOption("OFF");
  await button(binding, "groups.save").click();
  await expect(binding.getByText("Customer group", { exact: true })).toBeVisible();
  await button(binding, "groups.change").click();
  await combobox(binding, "groups.mode").selectOption("INHERIT");
  await button(binding, "groups.save").click();
  await expect(button(binding, "groups.change")).toBeVisible();
  await expect(binding.getByText(t("groups.except"), { exact: true })).toHaveCount(0);
  // Saving a clone preserves the family; publishing does not rebind the existing default.
  await button(detail, "edit").click();
  await textbox(draft, "name").fill("Ticket reference workflow updated");
  await button(draft, "save").click();
  await expect(draft).toHaveCount(0);
  await publish();
  expect(bindings.find(row => row.whatsapp_group_id === null)?.flow_version_id).toBe(versions[1]!.flow_version_id);
  expect(writes.map(write => write.path.endsWith("/activate") ? "publish" : write.path.endsWith("/clone") ? "clone" : write.path.endsWith("/ticket-events") ? "bind" : "create")).toEqual(["create", "publish", "bind", "bind", "bind", "clone", "publish"]);
  await page.locator("#bot-tab-flows").click();
  await expect(page.locator("#bot-panel-flows .bot-version-list")).not.toContainText("Ticket reference workflow");
  await ticketWorkflowsTab.click();
  // This remains a local UI fixture: one configured reaction expands only against real case history at runtime.
  await button(detail, "title").click();
  await expect(list).toBeVisible();
  const beforeClosureWrites = writes.length;
  await chooseStarter("ticket_closed");
  const closureName = locale === "ar" ? "تفاعلات إغلاق كل رسائل المرجع" : "Close all reference messages";
  await textbox(draft, "name").fill(closureName);
  // All-reference targeting belongs to closure reactions, never the accompanying text message.
  await expect(draft.locator('option[value="REFERENCE_MESSAGES"]')).toHaveCount(0);
  await combobox(draft, "quote").selectOption("NONE");
  await button(draft, "action.add").click();
  await draft.getByRole("group", { name: t("action.add"), exact: true }).getByRole("button", { name: t("action.reaction"), exact: true }).click();
  await textbox(draft, "emoji").fill("✅");
  const referenceTarget = combobox(draft, "reactTo");
  await referenceTarget.selectOption("REFERENCE_MESSAGES");
  await expect(referenceTarget.locator("option:checked")).toHaveText(t("quote.REFERENCE_MESSAGES"));
  await expect(draft.getByText(t("referenceMessagesHelp"), { exact: true })).toBeVisible();
  const previewSummary = summary(2, 3, 0);
  await draft.getByText(t("test.change"), { exact: true }).click();
  await draft.getByRole("checkbox", { name: t("test.original"), exact: true }).uncheck();
  await draft.getByRole("checkbox", { name: t("test.latest"), exact: true }).uncheck();
  await button(draft, "test.run").click();
  await expect(draft.getByRole("status")).toContainText(previewSummary);
  await expect(draft.getByRole("status").getByRole("listitem")).toHaveCount(2);
  await expect(draft.getByText(t("test.target.references"), { exact: true })).toBeVisible();
  await combobox(draft, "test.provider").selectOption("META");
  await expect(draft.getByText(t("test.blocked"), { exact: true })).toBeVisible();
  await combobox(draft, "test.provider").selectOption("WAHA");
  await expect(draft.getByRole("status")).toContainText(previewSummary);
  await button(draft, "save").click();
  await expect(draft).toHaveCount(0);
  const savedClosure = parseTicketEventFlow(versions[0]!.definition);
  expect(savedClosure.event).toBe("ticket_closed");
  expect(savedClosure.nodes.filter(node => node.type === "reaction")).toEqual([
    expect.objectContaining({ emoji: "✅", quote: "REFERENCE_MESSAGES" }),
  ]);
  // The route fixture preserves saved server data across a complete browser reload.
  await page.reload();
  await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
  await ticketWorkflowsTab.click();
  // The list says what a rule does in one sentence, with its state.
  const closureRow = list.getByRole("listitem").filter({ hasText: closureName });
  await expect(closureRow).toContainText(t("clause.ticket_closed"));
  await expect(closureRow).toContainText(t("clause.send_text"));
  await expect(closureRow.getByText(t("state.DRAFT"), { exact: true })).toBeVisible();
  await expect(closureRow.getByText(t("off"), { exact: true })).toBeVisible();
  await closureRow.getByRole("button", { name: closureName, exact: true }).click();
  await expect(detail.getByRole("heading", { name: closureName, exact: true })).toBeVisible();
  const reactionTarget = (editor: typeof detail) => combobox(editor, "reactTo");
  await expect(reactionTarget(detail)).toHaveCount(1);
  await expect(reactionTarget(detail)).toBeDisabled();
  await expect(reactionTarget(detail)).toHaveValue("REFERENCE_MESSAGES");
  await expect(textbox(detail, "text")).toHaveAttribute("contenteditable", "false");
  await button(detail, "test.run").click();
  await expect(detail.getByRole("status")).toContainText(previewSummary);
  await expect(detail.getByText(t("test.target.references"), { exact: true })).toBeVisible();
  await button(detail, "edit").click();
  await expect(reactionTarget(draft)).toBeEnabled();
  await expect(reactionTarget(draft)).toHaveValue("REFERENCE_MESSAGES");
  await draft.getByRole("button", { name: messages["automation.common.cancel"], exact: true }).click();
  await expect(draft).toHaveCount(0);

  await button(detail, "title").click();
  await list.getByRole("button", { name: "Ticket reference workflow updated", exact: true }).click();
  const savedVersions = detail.getByRole("region", { name: t("versions"), exact: true });
  const preview = detail.getByRole("region", { name: t("test"), exact: true });
  const provider = preview.getByRole("combobox", { name: t("test.provider"), exact: true });
  const openVersion = (name: string) => savedVersions.getByRole("button").filter({ has: page.getByText(name, { exact: true }) }).click();
  await openVersion("Ticket reference workflow");
  await expect(detail.getByRole("heading", { name: "Ticket reference workflow", exact: true })).toBeVisible();
  await preview.getByText(t("test.change"), { exact: true }).click();
  await provider.selectOption("META");
  await button(preview, "test.run").click();
  await expect(preview.getByRole("status")).toBeVisible();
  await openVersion("Ticket reference workflow updated");
  await expect(detail.getByRole("heading", { name: "Ticket reference workflow updated", exact: true })).toBeVisible();
  await preview.getByText(t("test.change"), { exact: true }).click();
  await expect(provider).toHaveValue("WAHA");
  await expect(preview.getByRole("status")).toHaveCount(0);

  expect(writes.slice(beforeClosureWrites).map(write => write.path)).toEqual(["/api/bot-flows"]);
  const geometry = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, dir: document.documentElement.dir }));
  expect(geometry.scroll).toBeLessThanOrEqual(geometry.width + 1);
  expect(geometry.dir).toBe(locale === "ar" ? "rtl" : "ltr");
  await testInfo.attach(`ticket-events-${locale}`, { body: await captureViewport(page, detail.getByRole("heading", { name: "Ticket reference workflow updated", exact: true }), [], { path: testInfo.outputPath("ticket-event-workflows.png") }), contentType: "image/png" });
}

export async function arabicTicketEventStepJourney(page: Page) {
  const { versions, writes } = await installTicketEventWorkflows(page);
  const messages: Readonly<Record<string, string>> = { ...arabicAutomationMessages, ...arabicEventRulesMessages };
  const t = (key: string) => messages[`eventRules.${key}`]!;
  const name = "مسار تجريبي بعشر خطوات";
  const panel = page.getByRole("tabpanel", { name: messages["ticketEvent.workspace.tab"], exact: true });
  const openWorkflows = async () => {
    await expect(page.locator('[data-application-ready="true"]')).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await page.getByRole("tab", { name: messages["ticketEvent.workspace.tab"], exact: true }).click();
  };

  await page.goto("/app?view=automation");
  await openWorkflows();
  await panel.getByRole("button", { name: t("new"), exact: true }).click();
  await panel.getByRole("button", { name: t("event.reference_received"), exact: true }).click();
  const draft = panel.locator("[data-event-rule-draft]");
  await draft.getByRole("textbox", { name: t("name"), exact: true }).fill(name);
  await draft.getByRole("button", { name: t("steps.show"), exact: true }).click();
  await draft.getByRole("combobox", { name: t("step.type"), exact: true }).selectOption("condition");
  await draft.getByRole("combobox", { name: t("step.before"), exact: true }).selectOption("finish");
  const addStep = draft.getByRole("button", { name: t("step.add"), exact: true });
  for (let index = 0; index < 8; index += 1) await addStep.click();

  const destination = draft.getByRole("combobox", { name: t("step.onFalse"), exact: true }).first();
  const label = t("step").replace("{number}", "١٠").replace("{type}", t("node.end"));
  await expect(destination).not.toHaveValue("finish");
  const option = destination.locator('option[value="finish"]');
  await expect(option).toHaveText(label);
  await destination.selectOption({ label });
  await expect(destination).toHaveValue("finish");

  await draft.getByRole("button", { name: t("save"), exact: true }).click();
  await expect(draft).toHaveCount(0);
  expect(writes.map(({ path }) => path)).toEqual(["/api/bot-flows"]);
  const payload = parseTicketEventFlow(writes[0]?.body);
  expect(payload.nodes).toHaveLength(10);
  expect(payload.nodes[1]).toMatchObject({ type: "condition", onFalse: "finish" });
  expect(payload.nodes[9]).toEqual({ id: "finish", type: "end" });
  expect(versions[0]?.definition).toEqual(payload);

  await page.reload();
  await openWorkflows();
  await panel.getByRole("button", { name, exact: true }).click();
  const detail = panel.locator("[data-event-rule]");
  await expect(detail.getByRole("heading", { name, exact: true })).toBeVisible();
  // Checks after an action cannot be shown as one simple rule, so the saved version opens as steps.
  const savedDestination = detail.getByRole("combobox", { name: t("step.onFalse"), exact: true }).first();
  await expect(savedDestination).toHaveValue("finish");
  await expect(savedDestination.locator('option[value="finish"]:checked')).toHaveText(label);
}
