import assert from "node:assert/strict";
import test from "node:test";
import { canonicalCss } from "./helpers/css-source.mjs";
import { readTenantPortalSource } from "./helpers/tenant-portal-source.mjs";
import { readFile } from "node:fs/promises";
import { englishTenantMessages } from "../lib/i18n/messages/en/tenant.ts";
import ts from "typescript";

const app = await readTenantPortalSource();
const styles = canonicalCss(await readFile(new URL("../app/globals.css", import.meta.url), "utf8"));
const route = await readFile(new URL("../app/api/groups/[id]/binding/route.ts", import.meta.url), "utf8");
const controller = await readFile(new URL("../services/control-api/src/groups.controller.ts", import.meta.url), "utf8");
const migration = await readFile(new URL("../services/control-api/migrations/0018_group_wasalx_name.sql", import.meta.url), "utf8");
const catalogRoute = await readFile(new URL("../app/api/zammad/routing-catalogs/route.ts", import.meta.url), "utf8");
const historySettingsRoute = await readFile(new URL("../app/api/group-workspace/settings/route.ts", import.meta.url), "utf8");
const historyGroupRoute = await readFile(new URL("../app/api/group-workspace/groups/[id]/route.ts", import.meta.url), "utf8");
const historyGrantRoute = await readFile(new URL("../app/api/group-workspace/groups/[id]/grants/route.ts", import.meta.url), "utf8");
const historyRevokeRoute = await readFile(new URL("../app/api/group-workspace/groups/[id]/grants/[grantId]/route.ts", import.meta.url), "utf8");
const workspaceAttributionMigration = await readFile(new URL("../services/control-api/migrations/0114_group_workspace_agent_attribution.sql", import.meta.url), "utf8");
const groupWorkspaceController = await readFile(new URL("../services/control-api/src/group-workspace.controller.ts", import.meta.url), "utf8");

test("group read model preserves unknown, empty, and populated member counts", async () => {
  const source=await readFile(new URL("../lib/control-plane-data.ts",import.meta.url),"utf8");
  const parsed=ts.createSourceFile("control-plane-data.ts",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
  const declaration=parsed.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==="normalizeGroup");
  assert.ok(declaration);
  const compiled=ts.transpileModule(declaration.getText(parsed),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const normalize=new Function(`${compiled};return normalizeGroup;`)();
  for(const [input,expected] of [[null,null],[0,0],[7,7],["7",7],[undefined,0]]){
    assert.equal(normalize({display_name:"Scoped group",participant_count:input}).members,expected);
  }
});

test("group configuration drawer exposes the complete v1 binding surface and recovery states", () => {
  for (const field of [
    "group-wasalx-name",
    "group-state",
    "group-zammad",
    "group-rule-set",
    "group-priority",
    "group-assignment",
    "group-fixed-owner",
    "group-sla",
    "group-after-hours-zammad",
    "group-after-hours-acknowledgement",
    "group-acknowledgement",
    "group-agent-identity-placement",
    "group-agent-prefix",
    "group-max-identifiers",
    "group-retention",
    "group-media",
  ]) assert.match(app, new RegExp(field));
  for (const key of [
    "tenant.group.configureNamed",
    "tenant.group.viewNamed",
    "tenant.group.configuration.readiness.blockedTitle",
    "tenant.group.configuration.readiness.blockedBody",
    "tenant.group.configuration.readiness.readyBody",
    "tenant.group.configuration.discard.title",
    "tenant.group.configuration.unavailable",
    "tenant.group.configuration.footer.saved",
    "tenant.group.configuration.messages.acknowledgementHelp",
    "tenant.group.configuration.messages.agentIdentityPlacement",
    "tenant.group.configuration.messages.preview",
  ]) assert.match(app, new RegExp(key.replaceAll(".", "\\.")));
  assert.match(englishTenantMessages["tenant.group.configuration.discard.title"], /Discard unsaved changes/u);
  assert.match(englishTenantMessages["tenant.group.configuration.readiness.readyBody"], /Turning the group on sends nothing/u);
  assert.match(englishTenantMessages["tenant.settings.general.disclosureHelp"], /with its next case confirmation/u);
  assert.doesNotMatch(englishTenantMessages["tenant.group.routing.unavailableSelection"], /\{value\}/u);
  assert.doesNotMatch(app, /unavailableSelection", \{ value \}/u);
  assert.match(app, /role="combobox"/);
  assert.match(app, /aria-autocomplete="list"/);
  for (const key of [
    "tenant.group.configuration.routing.unavailable",
    "tenant.group.configuration.routing.searchTeams",
    "tenant.group.configuration.routing.cannotCreateCases",
  ]) assert.match(app, new RegExp(key.replaceAll(".", "\\.")));
  assert.match(app, /aria-labelledby="group-config-title"/);
  assert.match(app, /window\.addEventListener\("beforeunload"/);
  assert.match(styles, /\.group-readiness\.has-blockers/);
  assert.match(styles, /\.group-agent-preview/);
  assert.match(styles, /\.routing-combobox-options/);
  assert.match(styles, /@media\(max-width:760px\).*\.group-drawer-footer/s);
});

test("Zammad routing catalog BFF is tenant-authorized and never browser-cached", () => {
  assert.equal((catalogRoute.match(/authenticatePortalRequest\(request, "group:read"\)/g) ?? []).length, 1);
  assert.equal((catalogRoute.match(/authenticatePortalRequest\(request, "group:write"\)/g) ?? []).length, 0);
  assert.match(catalogRoute, /getZammadRoutingCatalog\(\)/);
  assert.match(catalogRoute, /private, no-store/);
});

test("group binding BFF remains tenant-authorized, no-store, and supports explicit fixture preview", () => {
  assert.match(route, /authenticatePortalRequest\(request, "group:read"\)/);
  assert.match(route, /authenticatePortalRequest\(request, "group:write"\)/);
  assert.match(route, /cache-control": "private, no-store"/);
  assert.match(route, /getGroupConfiguration/);
  assert.match(route, /saveGroupConfiguration/);
  assert.doesNotMatch(route, /requires the control-plane backend/i);
});

test("tenant alias cannot be overwritten by provider group synchronization", () => {
  assert.match(migration, /ADD COLUMN wasalx_name/);
  assert.match(controller, /COALESCE\(g\.wasalx_name, g\.display_name\) AS display_name/);
  assert.match(controller, /g\.display_name AS provider_display_name/);
  assert.match(controller, /SET wasalx_name = \$1/);
});

test("group history is fully configurable through tenant-authorized UI routes", () => {
  for(const field of ["group-history-capture","group-history-retention","group-history-visibility","group-history-agent-identity-placement","group-history-agent-prefix","group-history-subject-type","group-history-subject"])assert.match(app,new RegExp(field));
  assert.match(app,/const captureOnly\s*=\s*!detail\?\.binding_state/);
  assert.match(workspaceAttributionMigration,/group_workspace_settings[\s\S]*agent_prefix[\s\S]*agent_identity_placement/);
  assert.match(groupWorkspaceController,/workspace\.agent_prefix\) AS agent_prefix/);
  assert.match(groupWorkspaceController,/workspace\.agent_identity_placement\) AS agent_identity_placement/);
  assert.match(groupWorkspaceController,/\$9=0 OR EXISTS \([\s\S]*current\.tenant_id=g\.tenant_id[\s\S]*current\.whatsapp_group_id=g\.id[\s\S]*current\.version=\$9/);
  assert.match(app,/HistoryForm/);
  assert.match(app,/submit\(\s*history\.version/);
  assert.match(app,/!historyDirty\s*&&\s*!historySaving/);
  assert.match(app,/loadHistory\(true\)/);
  // The browser journeys check that this help describes its field.
  for(const key of ["tenant.group.history.retentionHelp","tenant.settings.groupHistory.retentionHelp"])assert.match(app,new RegExp(key.replaceAll(".","\\.")));
  assert.match(app,/tenant\.group\.history\.captureBody/);
  assert.match(app,/tenant\.settings\.sections\.groupHistory/);
  assert.match(styles,/\.group-history-grants/);
  assert.match(englishTenantMessages["tenant.group.history.captureBody"],/Earlier messages are never imported/u);
  assert.match(englishTenantMessages["tenant.group.history.access.help"],/do not see its history unless you add them/u);
  for(const routeSource of [historySettingsRoute,historyGroupRoute,historyGrantRoute,historyRevokeRoute])assert.match(routeSource,/private, no-store/);
  assert.match(historySettingsRoute,/settings:read/);assert.match(historySettingsRoute,/settings:write/);
  assert.match(historyGroupRoute,/group:read/);assert.match(historyGroupRoute,/group:write/);
  assert.match(historyGrantRoute,/group:write/);assert.match(historyRevokeRoute,/group:write/);
});

test("group history API preserves its numeric version contract for PostgreSQL bigint values",async()=>{
  const{GroupWorkspaceController}=await import("../services/control-api/dist/group-workspace.controller.js");
  const tenantId="10000000-0000-4000-8000-000000000001";
  const groupId="20000000-0000-4000-8000-000000000001";
  const request={principal:{tenantId,role:"tenant_owner"}};
  const base={id:groupId,capture_enabled:false,enabled_at:null,retention_days:90,visibility:"RESTRICTED",
    agent_prefix:"Agent:",agent_identity_placement:"HEADER",group_workspace_enabled:false,grants:[]};
  const read=async version=>new GroupWorkspaceController({rows:async()=>[{...base,version}]}).group(request,groupId);
  const settings=async version=>new GroupWorkspaceController({rows:async()=>[{group_workspace_enabled:false,group_history_default_retention_days:90,group_history_default_visibility:"RESTRICTED",version}]}).settings(request);

  assert.equal((await read("0")).version,0);
  assert.equal((await settings("1")).version,1);
  assert.equal((await read(String(Number.MAX_SAFE_INTEGER))).version,Number.MAX_SAFE_INTEGER);
  for(const version of ["-1","1.5",String(Number.MAX_SAFE_INTEGER+1),null,undefined]){
    await assert.rejects(()=>read(version),error=>error?.getStatus?.()===500);
  }
  const controllerSource=await readFile(new URL("../services/control-api/src/group-workspace.controller.ts",import.meta.url),"utf8");
  assert.equal((controllerSource.match(/return\{\.\.\.updated,version:apiVersion\(updated\.version\)\}/gu)??[]).length,2);
});

test("group history mutations use one durable tenant-scoped idempotency contract",async()=>{
  const controllerSource=await readFile(new URL("../services/control-api/src/group-workspace.controller.ts",import.meta.url),"utf8");
  const migrationSource=await readFile(new URL("../services/control-api/migrations/0110_group_workspace_operation_receipts.sql",import.meta.url),"utf8");
  for(const action of ["GROUP_WORKSPACE_DEFAULTS","GROUP_WORKSPACE_CAPTURE","GROUP_WORKSPACE_GRANT","GROUP_WORKSPACE_REVOKE"]){
    assert.match(controllerSource,new RegExp(`withOperationReceipt\\(client,request\\.principal,"${action}"`));
    assert.match(migrationSource,new RegExp(`'${action}'`));
  }
  assert.equal((controllerSource.match(/@Headers\("idempotency-key"\)/gu)??[]).length>=6,true);
  for(const routeSource of [historySettingsRoute,historyGroupRoute,historyGrantRoute,historyRevokeRoute]){
    assert.match(routeSource,/request\.headers\.get\("idempotency-key"\)/u);
    assert.match(routeSource,/status:400/u);
    assert.doesNotMatch(routeSource,/randomUUID/u);
  }
  assert.match(app,/"idempotency-key":\s*idempotencyKey[\s\S]*historySaveKey\.current\s*\?\?\s*crypto\.randomUUID\(\)/u);
  assert.match(app,/response\.status\s*===\s*409[\s\S]*JSON\.stringify\(currentForm\)\s*===\s*JSON\.stringify\(savedHistoryForm\)[\s\S]*submit\(Number\(current\.version\),\s*retryKey\)/u);
  assert.match(app,/grantOperationKeys\.current\.get\(operation\)\s*\?\?\s*crypto\.randomUUID\(\)/u);
  assert.match(app,/const saveKey\s*=\s*useRef<string\s*\|\s*null>\(null\)[\s\S]*saveKey\.current\s*\?\?\s*crypto\.randomUUID\(\)/u);

  const{withOperationReceipt}=await import("../services/control-api/dist/idempotent-operation.js");
  const receipts=new Map();let executions=0;
  const client={query:async(sql,values=[])=>{
    if(sql.includes("pg_advisory_xact_lock"))return{rows:[],rowCount:1};
    if(sql.startsWith("SELECT action,request_sha256,result")){
      const row=receipts.get(`${values[0]}:${values[1]}`);return{rows:row?[row]:[],rowCount:row?1:0};
    }
    if(sql.startsWith("INSERT INTO bot_flow_operations")){
      receipts.set(`${values[0]}:${values[2]}`,{action:values[1],request_sha256:values[3],result:values[4]});return{rows:[],rowCount:1};
    }
    throw new Error(`Unexpected query: ${sql}`);
  }};
  const principal=tenantId=>({subject:`subject:${tenantId}`,userId:"10100000-0000-4000-8000-000000000001",tenantId,email:"owner@example.invalid",displayName:"Owner",role:"tenant_owner"});
  const operation=async()=>{executions+=1;return{version:2}};
  assert.deepEqual(await withOperationReceipt(client,principal("tenant-a"),"GROUP_WORKSPACE_DEFAULTS","defaults-1","a".repeat(64),"request-1",operation),{version:2,duplicate:false});
  assert.deepEqual(await withOperationReceipt(client,principal("tenant-a"),"GROUP_WORKSPACE_DEFAULTS","defaults-1","a".repeat(64),"request-2",operation),{version:2,duplicate:true});
  await assert.rejects(()=>withOperationReceipt(client,principal("tenant-a"),"GROUP_WORKSPACE_DEFAULTS","defaults-1","b".repeat(64),"request-3",operation),error=>error?.status===409);
  assert.deepEqual(await withOperationReceipt(client,principal("tenant-b"),"GROUP_WORKSPACE_DEFAULTS","defaults-1","a".repeat(64),"request-4",operation),{version:2,duplicate:false});
  assert.equal(executions,2);
});

test("group invite controls get the existing link and reveal its value only on request", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { arabicTenantMessages } = await import("../lib/i18n/messages/ar/tenant.ts");
  const source = await readFile(new URL("../app/GroupInvite.tsx", import.meta.url), "utf8");
  const parsed = ts.createSourceFile("GroupInvite.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const actions = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "InviteLinkActions");
  assert.ok(actions);
  const js = ts.transpileModule(actions.getText(parsed), { compilerOptions: { jsx: ts.JsxEmit.React } }).outputText;
  const Actions = new Function("React", `${js}; return InviteLinkActions;`)(React);
  // Not URL-shaped: the masking checks below must be substring checks, which CodeQL reads as URL sanitization.
  const value = "fixture-invite-link-value";
  for (const [messages, get, copy] of [
    [englishTenantMessages, "Get invite link", "Copy invite link"],
    [arabicTenantMessages, "الحصول على رابط الدعوة", "نسخ رابط الدعوة"],
  ]) {
    const render = (link, revealed) => renderToStaticMarkup(React.createElement(Actions, {
      link, revealed, t: key => messages[key],
    }));
    const initial = render(null, false);
    assert.ok(initial.includes(get) && !initial.includes(copy));
    const masked = render(value, false);
    assert.ok(masked.includes(copy) && !masked.includes(value));
    assert.ok(!/<a\b|<input\b/u.test(masked));
    const visible = render(value, true);
    assert.ok(/<input\b[^>]*dir="ltr"/u.test(visible));
    assert.ok(/\breadonly\b/iu.test(visible));
    assert.ok(visible.includes(`value="${value}"`));
    assert.ok(!/href=|type="submit"/u.test(visible));
  }
  const events = [];
  const props = { t: key => englishTenantMessages[key], get: () => events.push("get"), copy: () => events.push("copy"),
    toggle: () => events.push("toggle"), confirm: () => events.push("confirm") };
  function buttons(element) {
    if (!React.isValidElement(element)) return [];
    if (element.type === "button") return [element];
    return React.Children.toArray(element.props.children).flatMap(buttons);
  }
  const [get] = buttons(Actions({ ...props, link: null }));
  const [copy, show, reset] = buttons(Actions({ ...props, link: value }));
  assert.deepEqual(events, []);
  get.props.onClick();
  copy.props.onClick();
  show.props.onClick();
  reset.props.onClick({ currentTarget: { focus() { events.push("focus"); } } });
  assert.deepEqual(events, ["get", "copy", "toggle", "focus", "confirm"]);
});

test("the signed-in group drawer gates invite controls separately from configuration writes", () => {
  const groups = app.match(/<Groups\s[\s\S]*?\/>/u)?.[0] ?? "";
  assert.match(groups, /key=\{inboxScope\}/u);
  assert.match(groups, /canManageInvites=\{!isPrivateDemo && can\(role, "group:write"\) && shellValidationState === "ready" && !signingOut\}/u);
  assert.match(app, /<GroupConfigurationDrawer\s+key=\{setup\.groupId\}/u);
  assert.match(app, /<\/form>[\s\S]*?\{canManageInvites \? \(\s*<div [^>]*hidden=\{tab !== "access"\}>\s*<GroupInvite\s+groupId=\{groupId\}[^>]*\/>\s*<\/div>\s*\) : null\}/u);
  assert.equal((app.match(/<GroupInvite\s/gu) ?? []).length, 1);
});

test("trying a message builds its example from the rule and never invents a case number", async () => {
  const { exampleReference, markReferences, previewReply, tryOutcome } = await import("../app/groups/try-message.ts");
  assert.deepEqual(exampleReference({ matcherType: "exact_length", digitLength: 4 }), { reference: "9876", atStart: false });
  assert.deepEqual(exampleReference({ matcherType: "prefix_length", prefix: "AB", digitLength: "3" }), { reference: "AB987", atStart: false });
  assert.deepEqual(exampleReference({ matcherType: "starts_with", pattern: "REF" }), { reference: "REF", atStart: true });
  assert.equal(exampleReference({ matcherType: "regex", pattern: "[0-9]+" }), null);
  assert.equal(exampleReference(undefined), null);
  assert.deepEqual(markReferences("a 12 b 34", [{ start: 7, end: 9 }, { start: 2, end: 4 }, { start: 3, end: 4 }, { start: 8, end: 99 }]), [
    { text: "a ", found: false }, { text: "12", found: true }, { text: " b ", found: false }, { text: "34", found: true },
  ]);
  assert.deepEqual([tryOutcome(0, 2), tryOutcome(2, 2), tryOutcome(3, 2)], ["none", "opens", "review"]);
  assert.equal(previewReply("{{count}}: {{tickets}} / {{reference}}", 2, "(case number)"), "2: (case number) / (case number)");
  assert.match(app, /fetch\("\/api\/rules\/test"/u);
});

test("group invite capability, retrieval and confirmed reset use the scoped no-store contract", async context => {
  const { groupInviteCapability, requestGroupInvite } = await import("../lib/group-invite.ts");
  const signal = new AbortController().signal;
  const id = "group/one";
  const path = "/api/groups/group%2Fone/invite-link";
  const link = "https://example.invalid/group";
  let result;
  let rawBody;
  let status = 200;
  const calls = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return rawBody !== undefined
      ? new Response(rawBody, { status })
      : Response.json(result, { status });
  });
  for (const [supported, eligible, allowed] of [[true, true, true], [true, false, false], [false, true, false], [true, "true", false]]) {
    result = { supported, eligible };
    assert.equal(await groupInviteCapability(id, signal), allowed);
  }
  for (status of [202, 403, 404, 503]) {
    result = { supported: true, eligible: true };
    assert.equal(await groupInviteCapability(id, signal), false);
  }
  status = 200;
  rawBody = "not-json";
  assert.equal(await groupInviteCapability(id, signal), false);
  rawBody = undefined;
  assert.ok(calls.every(call => call.url === path + "/capability" && (call.options.method ?? "GET") === "GET"));
  result = { inviteLink: link };
  assert.ok(await requestGroupInvite(id, signal) === link);
  assert.equal(calls.at(-1).url, path);
  assert.equal(calls.at(-1).options.method ?? "GET", "GET");
  const reset = { key: "original-intent", headers: { "x-wasalx-csrf": "fixture" } };
  await assert.rejects(() => requestGroupInvite(id, signal, reset));
  for (const duplicate of [false, true]) {
    result = { inviteLink: link, actionId: "action-one", duplicate };
    assert.ok(await requestGroupInvite(id, signal, reset) === link);
    const { url, options } = calls.at(-1);
    assert.equal(url, path + "/reset");
    assert.equal(options.method, "POST");
    assert.equal(options.body, "{}");
    assert.ok(new Headers(options.headers).get("idempotency-key") === reset.key);
    assert.ok(new Headers(options.headers).get("x-wasalx-csrf") === "fixture");
  }
  for (status of [202, 401, 403, 404, 409, 503]) {
    await assert.rejects(() => requestGroupInvite(id, signal, reset));
  }
  status = 200;
  for (const receipt of [{ actionId: "", duplicate: true }, { actionId: "action-one", duplicate: "false" }]) {
    result = { inviteLink: link, ...receipt };
    await assert.rejects(() => requestGroupInvite(id, signal, reset));
  }
  for (const invalid of [null, "", "javascript:void(0)", "https://user:pw@example.invalid/group", "https://example.invalid/a\nb"]) {
    result = { inviteLink: invalid };
    await assert.rejects(() => requestGroupInvite(id, signal));
  }
  assert.ok(calls.every(call => call.options.cache === "no-store" && call.options.signal === signal));
});
