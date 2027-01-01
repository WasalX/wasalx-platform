import type { AuditFilter, AuditPerson } from "./audit-filter.ts";
import { WORKSPACE_INLINE_MEDIA_TYPES } from "../packages/core/src/media";
import type { GroupInviteCapability, GroupInviteLink, GroupInviteReset } from "../packages/core/src/group-invite";
import { LISTED_PROBLEMS, dashboardCovers, scopeDashboard, type DashboardScope } from "./dashboard-scope.ts";
import { LIST_CURSOR_HEADER, type ListPage } from "../packages/core/src/list-page.ts";
import type { AlertPreference, StoredAlertPage } from "./notifications.ts";
import type { ProductRelease } from "../packages/core/src/product-release.ts";
import type { MessagingStageInput } from "../packages/core/src/messaging-providers.ts";
import { listPagePath, type ListQuery } from "./list-page.ts";
import type { DeveloperMethod } from "./developer-contract.ts";
import {metaTariffQueryString,type MetaTariffQuery,type MetaTariffPage,type MetaPolicySelection} from '../packages/core/src/meta-billing-policy-contract';
import { cookies } from "next/headers";
import type { NativeRoutingSyncCommand, NativeRoutingSyncStatus } from "../packages/core/src/native-routing-contract";
export async function getNativeRoutingSync(){return call<NativeRoutingSyncStatus>(await currentPortalSession(),"/v1/zammad/routing-sync");}
export async function requestNativeRoutingSync(command:NativeRoutingSyncCommand,key:string){return call<NativeRoutingSyncStatus>(await currentPortalSession(),"/v1/zammad/routing-sync",{method:"POST",headers:{"idempotency-key":key},body:JSON.stringify(command)});}
import { ownAccountRequest, type OwnAccount, type OwnAccountChange } from "./own-account.ts";
import { companySignInRequest, type CompanySignInChange, type CompanySignInSettings } from "./company-sign-in.ts";
import { traceCarrierHeaders, withSpan } from "@wasalx/observability";
import { readBoundedBody, readBoundedJson } from "./bounded-json.ts";
import type { BillingAccount, BillingInvoice, BillingInvoicePage, BillingOverview } from "../packages/core/src/billing.ts";
import { decodeCsv } from "./csv.ts";
import {
  BOT_CONVERSATION_PAGE_SIZE,
  type BotConversationEventPage,
  type BotConversationPage,
  type BotConversationPageQuery,
} from "./bot-conversations";
import type { TriggerRule } from "./domain";
import { can } from "./tenant-permissions.ts";
import type { RuleTestRequest, RuleTestResult } from "./rule-test-contract";
import {
  PortalSessionError,
  sessionCookieName,
  type PortalSession,
} from "./portal-session";

export type {MetaAddAccessActivationView} from "../packages/core/src/meta-add-access-activation-contract";
export async function getMetaSavedAccessActivation(id:string){return call<import("../packages/core/src/meta-add-access-activation-contract").MetaAddAccessActivationView>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/activation`);}
export async function requestMetaSavedAccessActivation(id:string,key:string,body:import("../packages/core/src/meta-add-access-activation-contract").MetaAddAccessActivationRequest,origin:string){
  return call<ConnectionOperationAccepted>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/activation`,{method:'POST',headers:{'idempotency-key':key,origin},body:JSON.stringify(body)});
}
export async function getMetaNumberRelease(id:string){
  return call<Record<string,unknown>>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/number-release`);
}
export async function requestMetaNumberRelease(id:string,key:string,body:unknown,origin:string){
  return call<Record<string,unknown>>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/number-release`,
    {method:"POST",headers:{"idempotency-key":key,origin},body:JSON.stringify(body)});
}
type Row = Record<string, unknown>;
export type ConnectionLifecycleAction =
  | "start"
  | "restart"
  | "pause"
  | "disconnect"
  | "groups/sync";

export type ConnectionOperation = {
  id: string;
  type: string;
  state: string;
  attempts: number;
  created_at: string;
};

export type ConnectionOperationAccepted = {
  id: string;
  state: string;
  operation: ConnectionOperation;
  duplicate: boolean;
};

export type MetaBillingDiagnosticView = {
  operationId: string | null;
  state: string | null;
  current: boolean;
  diagnostic: Omit<import("../packages/core/src/meta-billing-diagnostic").MetaBillingDiagnostic, "responseSha256"> | null;
};
export type MetaCustomerPolicyView={tariffOffers?:MetaTariffPage|null;enrolled:boolean;mode:'CUSTOMER'|'MANAGED'|null;revision:number;sendReady:boolean;
  paymentMethod:'PRESENT'|'NONE'|'UNAVAILABLE';checkedAt:string|null;actualPayer:'UNVERIFIED'|'APPROVED_SOLUTION_PARTNER';customerOwnership:'UNVERIFIED';managedAvailable:boolean;managedChoices?:Array<{choiceId:string;kind:'OWN_SOLUTION_PARTNER_LINE'|'MULTI_PARTNER_SOLUTION';evidenceMode:'LIVE'|'SIMULATED';expiresAt:string;documentSha256:string;documentText:string}>;state?:string|null};
export type {MetaTransitionPreviewView,MetaTransitionPreviewPage} from '../packages/core/src/meta-account-transition-contract';
export async function getMetaTransitionPage(id:string){return call<import('../packages/core/src/meta-account-transition-contract').MetaTransitionPreviewPage>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/account-transitions`);}
export async function getMetaTransitionPreview(id:string,planId:string){return call<import('../packages/core/src/meta-account-transition-contract').MetaTransitionPreviewView>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/account-transitions/${encodeURIComponent(planId)}`);}
export async function requestMetaTransitionPreview(id:string,path:string[],body:unknown,key:string|null){
  return call<{id:string;duplicate:boolean}>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/account-transitions${path.length?'/'+path.map(encodeURIComponent).join('/'):''}`,
    {method:'POST',headers:key?{'idempotency-key':key}:{},body:JSON.stringify(body)});
}

export async function getMetaCustomerPolicy(id:string,query:MetaTariffQuery|null=null){return call<MetaCustomerPolicyView>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/billing-policy${metaTariffQueryString(query)}`);}
export async function requestMetaCustomerPolicy(id:string,key:string,body:MetaPolicySelection){
  return call<ConnectionOperationAccepted>(await currentPortalSession(),`/v1/connections/${encodeURIComponent(id)}/meta/billing-policy`,{method:'POST',headers:{'idempotency-key':key},body:JSON.stringify(body)});
}

export async function getMetaBillingDiagnostic(id: string) {
  return call<MetaBillingDiagnosticView>(await currentPortalSession(), `/v1/connections/${encodeURIComponent(id)}/meta/billing-diagnostic`);
}

type SessionIdentity = Pick<PortalSession, "userId" | "tenantId">;

async function matchingPortalSession(expected: SessionIdentity) {
  const session = await currentPortalSession();
  if (session.userId !== expected.userId || session.tenantId !== expected.tenantId)
    throw new ControlPlaneError("Session context changed", 403);
  return session;
}

export async function requestMessagingStage(
  expected: SessionIdentity,
  input: MessagingStageInput,
) {
  const session = await matchingPortalSession(expected);
  return call<unknown>(
    session,
    "/v1/messaging/connections/stage",
    { method: "POST", body: JSON.stringify(input) },
    (_headers, status) => {
      if (status !== 201)
        throw new ControlPlaneError("Unexpected messaging stage status", 502);
    },
  );
}

export async function requestProviderLifecycle(
  expected: SessionIdentity,
  operation: import("./provider-lifecycle").ProviderOperation,
) {
  const session = await matchingPortalSession(expected);
  const path = `/v1/custom-providers/${encodeURIComponent(operation.connectionId)}/${operation.action}`;
  return operation.action === "revisions"
    ? fetchControlPlane(session, operation.query ? `${path}?${operation.query}` : path, { method: "GET" })
    : fetchControlPlane(session, path, { method: "POST", body: operation.body });
}

export async function requestProviderPing(expected: SessionIdentity, url: string) {
  const session = await matchingPortalSession(expected);
  return call<unknown>(session, "/v1/custom-providers/test-ping", {
    method: "POST",
    body: JSON.stringify({ url }),
  });
}

export async function requestMetaBillingDiagnostic(id: string, idempotencyKey: string) {
  return call<ConnectionOperationAccepted>(await currentPortalSession(), `/v1/connections/${encodeURIComponent(id)}/meta/billing-diagnostic`,
    {method:"POST",headers:{"idempotency-key":idempotencyKey},body:"{}"});
}

export type WahaQrAuthorization = {
  imageDataUrl: string | null;
  providerState: string;
  issuedAt: string | null;
  expiresAt: string | null;
  sequence: number;
  expired: boolean;
};

export type WahaPasskeyChallenge = {
  challenge: string;
  timeout?: number;
  rpId: "web.whatsapp.com";
  allowCredentials?: Array<{
    id: string;
    type: "public-key";
    transports?: Array<"ble" | "hybrid" | "internal" | "nfc" | "smart-card" | "usb">;
  }>;
  userVerification?: "discouraged" | "preferred" | "required";
};

export type WahaPasskeyAssertion = {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
};

export type MetaGroupsCapability = {
  eligible: false;
  state: "CONSENT_REQUIRED";
  checkedAt: string;
  evidence: "local_policy";
} | {
  eligible: boolean;
  state:
    | "AVAILABLE"
    | "CREDENTIAL_INVALID"
    | "PERMISSION_REQUIRED"
    | "NOT_ELIGIBLE"
    | "TEMPORARILY_UNAVAILABLE";
  reasonCode?: string;
  checkedAt: string;
  evidence: "provider_probe";
  constraints: {
    officialBusinessAccountRequired: true;
    inviteOnly: true;
    maxParticipants: 8;
    maxGroupsPerNumber: 10_000;
    unavailableForBusinessAppNumbers: true;
    unavailableForMultiSolutionConversations: true;
  };
  documentationUrl: string;
};

export type ConnectionDetail = Row & {
  id: string;
  name: string;
  provider: string;
  state: string;
  phone: string;
  group_count: number;
  last_event_at: unknown;
};
export type WorkspaceSettings = Row & {
  id: string;
  name: string;
  slug: string;
  accent_color: string;
  default_theme: "LIGHT" | "DARK" | "SYSTEM";
  version: number;
};
type WorkspacePresentation = Row & {
  name: string;
  accent_color: string;
  default_theme: "LIGHT" | "DARK" | "SYSTEM";
  default_locale: string | null;
  time_zone: string | null;
  contact_email: string | null;
  logo_sha256: string | null;
};
export type NativeAccountObservation = {
  state: "VERIFIED" | "DRIFT" | "UNAVAILABLE" | "UNVERIFIED";
  checkedAt: string | null;
  revision: number;
  nativeUserId: string | null;
};
export type TeamAccessData = {
  members: Array<Row & { nativeObservation?: NativeAccountObservation }>;
  invitations: Row[];
  capabilities: {
    can_invite: boolean;
    can_invite_to_teams?: boolean;
    can_manage_members: boolean;
    can_manage_owners: boolean;
  };
};
export type CaseCorrelation = Row & {
  id: string;
  normalized_reference: string;
  zammad_ticket_id: string;
  zammad_ticket_number: string;
  state: "OPEN" | "RESOLVED" | "DETACHED";
  generation: number;
  version: number;
  group_name: string;
  zammad_agent_available: boolean;
};
export class ControlPlaneError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly workspaceProof?: { group_id?: string; effect?: "NONE"; terminal?: true },
  ) {
    super(message);
    this.name = "ControlPlaneError";
  }
}

export async function currentPortalSession() {
  const value = (await cookies()).get(sessionCookieName())?.value;
  if (!value) throw new PortalSessionError("Sign in is required");
  const { loadStoredPortalSession } = await import("./portal-session-store.ts");
  return loadStoredPortalSession(value);
}

export function getWorkspacePresentation(session: PortalSession, timeoutMs?: number) {
  return call<WorkspacePresentation>(session, "/v1/workspace/presentation", {}, undefined, timeoutMs);
}

export async function getTenantHealth() {
  const session = await currentPortalSession();
  return call<Row>(session, "/v1/health");
}

export async function getDashboardData(scope: DashboardScope = "full") {
  const session = await currentPortalSession();
  const auditAllowed =
    session.role === "tenant_owner" ||
    session.role === "tenant_admin" ||
    session.role === "supervisor" ||
    session.role === "auditor";
  const listsNeeded = dashboardCovers(scope, "lists");
  // Home shows recent activity only to people who cannot read conversations.
  const auditNeeded = listsNeeded || (scope === "home" && !can(session.role, "ticket:read"));
  const [connectionPage, groups, ruleSets, deliveries, audit, health, workspace] = await Promise.all([
    callListPage<Row>(session, "/v1/connections", {}),
    scope === "shell"
      ? Promise.resolve([])
      : call<Row[]>(session, scope === "home" ? "/v1/groups?limit=200&projection=summary" : "/v1/groups?limit=200"),
    listsNeeded
      ? callList<Row>(session, "/v1/rule-sets?state=ACTIVE")
      : Promise.resolve([]),
    // Health counts the problems; only those listed one by one are read.
    call<Row[]>(session, scope === "full" ? "/v1/deliveries" : `/v1/deliveries?attention=true&limit=${LISTED_PROBLEMS}`),
    auditAllowed && auditNeeded
      ? call<Row[]>(
          session,
          scope === "home"
            ? "/v1/audit-events?routine=exclude&limit=4"
            : "/v1/audit-events?routine=exclude",
        )
      : Promise.resolve([]),
    call<Row>(session, "/v1/health"),
    getWorkspacePresentation(session),
  ]);
  const rules: TriggerRule[] = ruleSets.filter((set) => set.state === "ACTIVE").flatMap((set) =>
    ((set.rules as Row[] | null) ?? []).map((rule) => ({
      id: String(rule.id),
      name: String(rule.name),
      matcherType: (rule.matcherType ?? rule.matcher_type) as TriggerRule["matcherType"],
      pattern: String(rule.pattern),
      prefix:
        typeof ((rule.matcherOptions ?? rule.matcher_options) as Row | undefined)?.prefix === "string"
          ? String(((rule.matcherOptions ?? rule.matcher_options) as Row).prefix)
          : null,
      digitLength:
        Number(((rule.matcherOptions ?? rule.matcher_options) as Row | undefined)?.digitLength ?? 0) ||
        null,
      groupCommand: ((rule.matcherOptions ?? rule.matcher_options) as Row | undefined)?.groupCommand as TriggerRule["groupCommand"] | undefined,
      teamSenderPolicy: ((rule.matcherOptions ?? rule.matcher_options) as Row | undefined)?.teamSenderPolicy as TriggerRule["teamSenderPolicy"],
      priority: Number(rule.priority),
      enabled: Boolean(rule.enabled),
      matchCount: Number(rule.match_count ?? set.matched_reference_count ?? 0),
      version: Number(set.version),
      ruleSetId: String(set.id),
      ruleSetName: String(set.name),
    })),
  );
  return scopeDashboard({
    tenant: {
      id: session.tenantId,
      name: workspace.name,
      slug: session.tenantSlug,
      plan: "Managed",
      accent: workspace.accent_color,
      role: session.role,
      runtime: "CONTROL_PLANE",
      default_theme: workspace.default_theme,
      time_zone: workspace.time_zone,
      contact_email: workspace.contact_email,
      logo: workspace.logo_sha256,
    },
    connections: connectionPage.items.map(normalizeConnection),
    connectionsNextCursor: connectionPage.next_cursor,
    groups: groups.map((row) =>
      scope === "home" && typeof row.enabled === "boolean" && row.binding_state === undefined
        ? row
        : normalizeGroup(row),
    ),
    rules,
    deliveries: deliveries.map(normalizeDelivery),
    audit: normalizeAuditRows(audit),
    health,
  }, scope);
}

/** Reads one connection page for the portal BFF and the incremental list view. */
export async function getConnectionsPage(query: ListQuery = {}) {
  const page = await callListPage<Row>(await currentPortalSession(), "/v1/connections", query);
  return { ...page, items: page.items.map(normalizeConnection) };
}

function normalizeDelivery(row: Row) {
  const publicRow = { ...row };
  delete publicRow.zammad_ticket_id;
  return {
    ...publicRow,
    ticket_number: friendlyTicketNumber(row.ticket_number),
    excerpt: "Message content redacted",
    body_available: row.body_available === true,
    error_message: row.safe_error,
  };
}

export async function getDeliveries(input:{before?:string;limit?:number}={}){
  const query=new URLSearchParams();if(input.before)query.set("before",input.before);if(input.limit!==undefined)query.set("limit",String(input.limit));
  return(await call<Row[]>(await currentPortalSession(),`/v1/deliveries${query.size?`?${query}`:""}`)).map(normalizeDelivery);
}

function normalizeGroup(row:Row){return{
  ...row,name:row.display_name,zammad_group:row.zammad_group_id??"Not configured",
  rule_name:row.rule_set_name??"Not configured",enabled:row.binding_state==="ACTIVE",
  members:row.participant_count===null?null:Number(row.participant_count??0),last_message_at:row.last_synced_at,
}}

export async function getGroups(input:{after?:string;limit?:number;query?:string;connectionId?:string}={}){
  const query=new URLSearchParams();if(input.after)query.set("after",input.after);if(input.limit!==undefined)query.set("limit",String(input.limit));if(input.query)query.set("q",input.query);if(input.connectionId)query.set("connection",input.connectionId);
  return(await call<Row[]>(await currentPortalSession(),`/v1/groups${query.size?`?${query}`:""}`)).map(normalizeGroup);
}

function friendlyTicketNumber(value: unknown) {
  if (typeof value !== "string") return null;
  const number = value.trim().replace(/^#+/u, "");
  if (!number || [...number].length > 64 || /[\p{Cc}\p{Cf}\s]/u.test(number)) return null;
  return `#${number}`;
}

export async function getAuditEvents(cursor?: { createdAt: string; id: string }, routine: "include" | "exclude" = "exclude", targetId?: string, filter: AuditFilter = {}) {
  const query = new URLSearchParams({ routine, ...filter });
  if(cursor){query.set("cursor",cursor.createdAt);query.set("cursorId",cursor.id)}
  if (targetId !== undefined) query.set("targetId", targetId);
  return normalizeAuditRows(
    await call<Row[]>(await currentPortalSession(), `/v1/audit-events?${query}`),
  );
}

export async function getAuditPeople() {
  return call<AuditPerson[]>(await currentPortalSession(), "/v1/audit-events/people");
}

function normalizeAuditRows(rows: Row[]) {
  return rows.map((row) => ({
    ...row,
    actor: row.actor_display_name ?? row.actor_id,
    detail: row.action,
    target: row.target_id,
  }));
}

export async function getConnectionDetail(id: string) {
  const row = await call<Row>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}`,
  );
  return normalizeConnection(row) as ConnectionDetail;
}

export async function connectionLifecycle(
  id: string,
  action: ConnectionLifecycleAction,
  idempotencyKey?: string,
  body?: Record<string, unknown>,
) {
  return call<ConnectionOperationAccepted>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/${action}`,
    {
      method: "POST",
      headers: idempotencyKey
        ? { "idempotency-key": idempotencyKey }
        : undefined,
      body: body ? JSON.stringify(body) : undefined,
    },
  );
}

export async function getWahaAuthorizationQr(id: string) {
  return call<WahaQrAuthorization>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/auth/qr`,
  );
}

export async function recordWahaScanCompleted(id: string) {
  return call<{ recordedAt: string }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/auth/scan-complete`,
    { method: "POST", body: "{}" },
  );
}

export async function requestWahaPairingCode(
  id: string,
  phoneNumber: string,
  idempotencyKey: string,
) {
  return call<{ code: string; expiresAt?: string }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/auth/pairing-code`,
    {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify({ phoneNumber }),
    },
  );
}

export async function getWahaPasskeyChallenge(id: string) {
  return call<WahaPasskeyChallenge>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/auth/passkey/challenge`,
  );
}

export async function submitWahaPasskey(
  id: string,
  assertion: WahaPasskeyAssertion,
  idempotencyKey: string,
) {
  return call<{ accepted: true; duplicate?: true }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/auth/passkey`,
    {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify({ assertion }),
    },
  );
}

export async function getWahaPasskeyConfirmation(id: string) {
  return call<{ code: string }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/auth/passkey/confirmation`,
  );
}

export async function confirmWahaPasskey(id: string, idempotencyKey: string) {
  return call<{ confirmed: true; duplicate?: true }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/auth/passkey/confirm`,
    {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body: "{}",
    },
  );
}
export async function toggleGroup(id: string, enabled: boolean, actor: string, expectedRevision:number, idempotencyKey:string) {
  void actor;
  return call(
    await currentPortalSession(),
    `/v1/groups/${encodeURIComponent(id)}/toggle`,
    { method: "POST", headers:{"idempotency-key":idempotencyKey},body: JSON.stringify({ enabled,expectedRevision }) },
  );
}
export async function getGroupDetail(id: string) {
  const session = await currentPortalSession();
  const [group, ruleSets] = await Promise.all([
    call<Row>(session, `/v1/groups/${encodeURIComponent(id)}`),
    call<Row[]>(session, "/v1/rule-sets"),
  ]);
  return {
    ...group,
    available_rule_sets: ruleSets.map((ruleSet) => ({
      id: ruleSet.id,
      name: ruleSet.name,
      version: ruleSet.version,
      state: ruleSet.state,
      enabled_rule_count: ((ruleSet.rules as Row[] | null) ?? []).filter(
        (rule) => Boolean(rule.enabled),
      ).length,
    })),
  };
}
export async function saveGroupBinding(id: string, input: Record<string, unknown>,idempotencyKey:string) {
  return call<{ id: string; state: string }>(
    await currentPortalSession(),
    `/v1/groups/${encodeURIComponent(id)}/binding`,
    { method: "PUT",headers:{"idempotency-key":idempotencyKey}, body: JSON.stringify(input) },
  );
}
export async function getGroupWorkspaceSettings() {
  return call<Row>(await currentPortalSession(), "/v1/group-workspace/settings");
}
export async function updateGroupWorkspaceSettings(input: Record<string, unknown>,idempotencyKey:string) {
  return call<Row>(await currentPortalSession(), "/v1/group-workspace/settings", { method: "PUT", headers:{"idempotency-key":idempotencyKey},body: JSON.stringify(input) });
}
export async function getWahaOutboundSafety() {
  return call<Row>(await currentPortalSession(), "/v1/settings/waha-outbound-safety");
}
export async function updateWahaOutboundConnectionSafety(connectionId:string,input:Record<string,unknown>,idempotencyKey:string) {
  return call<Row>(await currentPortalSession(), `/v1/settings/waha-outbound-safety/connections/${encodeURIComponent(connectionId)}`, { method:"PATCH",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input) });
}
export async function getGroupWorkspaceGroup(id: string) {
  return call<Row>(await currentPortalSession(), `/v1/group-workspace/groups/${encodeURIComponent(id)}`);
}
export async function updateGroupWorkspaceGroup(id: string, input: Record<string, unknown>,idempotencyKey:string) {
  return call<Row>(await currentPortalSession(), `/v1/group-workspace/groups/${encodeURIComponent(id)}`, { method: "PUT",headers:{"idempotency-key":idempotencyKey}, body: JSON.stringify(input) });
}
export async function updateGroupDetails(id: string, input: Record<string, unknown>) {
  return call<Row>(await currentPortalSession(), `/v1/group-workspace/groups/${encodeURIComponent(id)}/details`, { method: "PUT", body: JSON.stringify(input) });
}
export async function grantGroupWorkspaceAccess(id: string, input: Record<string, unknown>,idempotencyKey:string) {
  return call<Row>(await currentPortalSession(), `/v1/group-workspace/groups/${encodeURIComponent(id)}/grants`, { method: "POST",headers:{"idempotency-key":idempotencyKey}, body: JSON.stringify(input) });
}
export async function revokeGroupWorkspaceAccess(id: string, grantId: string,idempotencyKey:string) {
  return call<Row>(await currentPortalSession(), `/v1/group-workspace/groups/${encodeURIComponent(id)}/grants/${encodeURIComponent(grantId)}`, { method: "DELETE",headers:{"idempotency-key":idempotencyKey} });
}
export async function getZammadRoutingCatalog() {
  return call<Row>(await currentPortalSession(), "/v1/zammad/routing-catalogs");
}
export async function stopRetryingDelivery(id:string,body:unknown,idempotencyKey:string) {
  return call(await currentPortalSession(),`/v1/deliveries/${encodeURIComponent(id)}/stop-retrying`,
    {method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(body)});
}

export async function retryDelivery(id: string, actor: string, confirmOutcomeUnknown = false,idempotencyKey:string) {
  void actor;
  return call(
    await currentPortalSession(),
    `/v1/deliveries/${encodeURIComponent(id)}/retry`,
    { method: "POST",headers:{"idempotency-key":idempotencyKey}, body: JSON.stringify({ confirmOutcomeUnknown }) },
  );
}
export async function getDeliveryDetail(id:string){return call<Row>(await currentPortalSession(),`/v1/deliveries/${encodeURIComponent(id)}`)}
export async function getDeliveryAgentDestination(id:string){return call<{ticket_number:string}>(await currentPortalSession(),`/v1/deliveries/${encodeURIComponent(id)}/workspace-ticket`)}
export async function revealDeliveryContent(id:string){return call<{body:string;revealed_at:string;expires_in_seconds:number}>(await currentPortalSession(),`/v1/deliveries/${encodeURIComponent(id)}/content`,{method:"POST",body:JSON.stringify({purpose:"OPERATIONAL_REVIEW",confirmation:"REVEAL"})})}
export async function getCases(input:{before?:string;limit?:number;ticket?:string}={}){const query=new URLSearchParams();if(input.before)query.set("before",input.before);if(input.limit!==undefined)query.set("limit",String(input.limit));if(input.ticket)query.set("ticket",input.ticket);return call<CaseCorrelation[]>(await currentPortalSession(),`/v1/cases${query.size?`?${query}`:""}`)}
export async function getCaseAgentDestination(id:string){return call<{ticket_number:string}>(await currentPortalSession(),`/v1/cases/${encodeURIComponent(id)}/workspace-ticket`)}
export async function detachCase(id:string,expectedVersion:number,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/cases/${encodeURIComponent(id)}/detach`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify({expectedVersion,confirmation:"START_NEW_CASE"})})}
export type ReviewSummary = { open: number; attention: number };
export async function getReviewItems(query: ListQuery, state?: string) {
  const path = state ? `/v1/reviews?state=${encodeURIComponent(state)}` : "/v1/reviews";
  return callListPage<Row>(await currentPortalSession(), path, query);
}
export async function getReviewSummary() {
  return call<ReviewSummary>(await currentPortalSession(), "/v1/reviews/summary");
}
export async function getReviewItem(id:string){return call<Row>(await currentPortalSession(),`/v1/reviews/${encodeURIComponent(id)}`)}
export async function reviewAction(id:string,action:"resolve"|"discard"|"reprocess",input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/reviews/${encodeURIComponent(id)}/${action}`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function createRule(
  input: Omit<TriggerRule, "id" | "matchCount" | "version"> & {
    savedExamples?: Array<{ name: string; message: string; expectedMatches: string[]; sender?: "team" | "customer" | "unknown" }>;
  },
  actor: string,
  idempotencyKey: string,
) {
  void actor;
  const session = await currentPortalSession();
  const result = await call<{ id: string }>(session, "/v1/rule-sets", {
    method: "POST",
    headers: { "idempotency-key": idempotencyKey },
    body: JSON.stringify({
      name: input.name,
      rules: [
        {
          name: input.name,
          matcherType: input.matcherType,
          pattern: input.pattern,
          priority: input.priority,
          enabled: input.enabled,
          matcherOptions:{...(
            input.matcherType === "prefix_length"
              ? { prefix: input.prefix, digitLength: input.digitLength }
              : input.matcherType === "exact_length"
                ? { digitLength: input.digitLength }
                : {}),...(input.groupCommand?{groupCommand:input.groupCommand}:{}),...(input.teamSenderPolicy?{teamSenderPolicy:input.teamSenderPolicy}:{})},
          savedExamples: input.savedExamples ?? [],
        },
      ],
    }),
  });
  return result.id;
}

export async function testRulesAtControlPlane(input: RuleTestRequest) {
  return call<RuleTestResult>(await currentPortalSession(), "/v1/rules/test", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getRuleSetVersions(input:{before?:string;limit?:number;state?:string}={}) {
  const query=new URLSearchParams();if(input.before)query.set("before",input.before);if(input.limit!==undefined)query.set("limit",String(input.limit));if(input.state)query.set("state",input.state);
  return call<Row[]>(await currentPortalSession(), `/v1/rule-sets${query.size?`?${query}`:""}`);
}

export async function getTicketEventConfiguration(){return call<{bindings:Row[];groups:Row[];members:Row[]}>(await currentPortalSession(),"/v1/bot-flows/ticket-events")}
export async function bindTicketEvent(input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),"/v1/bot-flows/ticket-events",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function getBotFlows(){return callList<Row>(await currentPortalSession(),"/v1/bot-flows")}
export async function getBotFlowCatalog(query=""){return call<{items:Row[];next_cursor:string|null}>(await currentPortalSession(),`/v1/bot-flows/catalog${query}`)}
export async function getBotFlow(id:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/${encodeURIComponent(id)}`)}
export async function getBotMediaAssets(ids:string[]=[]){const query=new URLSearchParams();for(const id of ids)query.append("id",id);return callList<Row>(await currentPortalSession(),`/v1/bot-flows/media-assets${query.size?`?${query}`:""}`)}
export async function createBotMediaAsset(input:{filename:string;mimeType:string;byteSize:number;contentSha256:string},idempotencyKey:string){return call<{id:string;state:string;tenantId:string;uploadToken?:string}>(await currentPortalSession(),"/v1/bot-flows/media-assets",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function getBotActions(){return callList<Row>(await currentPortalSession(),"/v1/bot-flows/actions")}
export async function getBotActionCatalog(query=""){return call<{items:Row[];next_cursor:string|null}>(await currentPortalSession(),`/v1/bot-flows/actions/catalog${query}`)}
export async function getBotAction(actionKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/actions/${encodeURIComponent(actionKey)}`)}
export async function getBotAssignments(){return callList<Row>(await currentPortalSession(),"/v1/bot-flows/assignments")}
export async function getBotConversations(input:BotConversationPageQuery={}){
  const query=new URLSearchParams();
  if(input.cursor!==undefined)query.set("cursor",input.cursor);
  query.set("limit",String(input.limit??BOT_CONVERSATION_PAGE_SIZE));
  return call<BotConversationPage>(await currentPortalSession(),`/v1/bot-flows/conversations?${query}`);
}
export async function getBotConversationEvents(conversationId:string,input:BotConversationPageQuery={}){
  const query=new URLSearchParams();
  if(input.cursor!==undefined)query.set("cursor",input.cursor);
  query.set("limit",String(input.limit??BOT_CONVERSATION_PAGE_SIZE));
  return call<BotConversationEventPage>(await currentPortalSession(),`/v1/bot-flows/conversations/${encodeURIComponent(conversationId)}/events?${query}`);
}
export async function saveBotAction(input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),"/v1/bot-flows/actions",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function getBotActionRevisions(actionKey:string){return callList<Row>(await currentPortalSession(),`/v1/bot-flows/actions/${encodeURIComponent(actionKey)}/revisions`)}
export async function restoreBotActionRevision(actionKey:string,revision:number,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/actions/${encodeURIComponent(actionKey)}/revisions/${revision}/restore`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function storeBotActionCredential(input:Record<string,unknown>,idempotencyKey:string){return call<{secretReference:string}>(await currentPortalSession(),"/v1/bot-flows/actions/credential",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function qualifyBotAction(actionKey:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/actions/${encodeURIComponent(actionKey)}/qualifications`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function getBotActionQualification(actionKey:string,id:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/actions/${encodeURIComponent(actionKey)}/qualifications/${encodeURIComponent(id)}`)}
export async function createBotFlow(input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),"/v1/bot-flows",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function cloneBotFlow(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/${encodeURIComponent(id)}/clone`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function activateBotFlow(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/${encodeURIComponent(id)}/activate`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function assignBotFlow(input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),"/v1/bot-flows/assignments",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function setBotAssignmentState(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/assignments/${encodeURIComponent(id)}/state`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function setBotAssignmentAttribution(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/assignments/${encodeURIComponent(id)}/attribution`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function commandBotConversation(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/conversations/${encodeURIComponent(id)}/command`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function getClientRouting(){return callList<Row>(await currentPortalSession(),"/v1/bot-flows/routing")}
export async function getClientRoutingCatalog(query=""){return call<{items:Row[];next_cursor:string|null}>(await currentPortalSession(),`/v1/bot-flows/routing/catalog${query}`)}
export async function getClientRoutingVersion(id:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/routing/${encodeURIComponent(id)}`)}
export async function getWorkspaceFeatures() {
  return call<{ features: Record<string, boolean> }>(await currentPortalSession(), "/v1/features");
}
export async function getClientRoutingCapabilities(){return call<{externalConnectorsEnabled:boolean;notionOAuthEnabled:boolean}>(await currentPortalSession(),"/v1/bot-flows/routing/capabilities")}
export async function getClientRoutingSources(){return call<Row[]>(await currentPortalSession(),"/v1/bot-flows/routing/sources")}
export async function getClientRoutingIntegrations(){return callList<Row>(await currentPortalSession(),"/v1/bot-flows/routing/integrations")}
export async function storeClientRoutingCredential(input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),"/v1/bot-flows/routing/integrations/credential",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function testClientRoutingCredential(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/routing/integrations/${encodeURIComponent(id)}/test`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function getClientRoutingQualifications(versionId:string){return callList<Row>(await currentPortalSession(),`/v1/bot-flows/routing/${encodeURIComponent(versionId)}/qualifications`)}
export async function qualifyClientRoutingSource(versionId:string,sourceId:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/routing/${encodeURIComponent(versionId)}/sources/${encodeURIComponent(sourceId)}/qualify`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function startNotionRoutingOAuth(integrationId?:string){return call<{authorizationUrl:string;integrationId:string}>(await currentPortalSession(),"/v1/bot-flows/routing/integrations/notion/start",{method:"POST",body:JSON.stringify({integrationId})})}
export async function completeNotionRoutingOAuth(input:Record<string,unknown>){return call<Row>(await currentPortalSession(),"/v1/bot-flows/routing/integrations/notion/callback",{method:"POST",body:JSON.stringify(input)})}
export async function abortNotionRoutingOAuth(input:Record<string,unknown>){return call<Row>(await currentPortalSession(),"/v1/bot-flows/routing/integrations/notion/abort",{method:"POST",body:JSON.stringify(input)})}
export async function syncClientRoutingSource(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/routing/sources/${encodeURIComponent(id)}/sync`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function createClientRouting(input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),"/v1/bot-flows/routing",{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function activateClientRouting(id:string,input:Record<string,unknown>,idempotencyKey:string){return call<Row>(await currentPortalSession(),`/v1/bot-flows/routing/${encodeURIComponent(id)}/activate`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input)})}
export async function simulateClientRouting(input:Record<string,unknown>){return call<Row>(await currentPortalSession(),"/v1/bot-flows/routing/simulate",{method:"POST",body:JSON.stringify(input)})}

export async function getRuleSetReadiness(id: string) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/rule-sets/${encodeURIComponent(id)}/readiness`,
  );
}

export async function compareRuleSetVersions(leftId: string, rightId: string) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/rule-sets/${encodeURIComponent(leftId)}/compare/${encodeURIComponent(rightId)}`,
  );
}

export async function activateRuleSetVersion(
  id: string,
  input: Record<string, unknown>,
  idempotencyKey: string,
) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/rule-sets/${encodeURIComponent(id)}/activate`,
    { method: "POST", headers: { "idempotency-key": idempotencyKey }, body: JSON.stringify(input) },
  );
}

export async function cloneRuleSetVersion(id:string,idempotencyKey:string,input:Record<string,unknown>={}){
  return call<Row>(await currentPortalSession(),`/v1/rule-sets/${encodeURIComponent(id)}/clone`,{
    method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify(input),
  });
}

export async function rollbackRuleSetVersion(
  id: string,
  input: Record<string, unknown>,
  idempotencyKey: string,
) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/rule-sets/${encodeURIComponent(id)}/rollback`,
    { method: "POST", headers: { "idempotency-key": idempotencyKey }, body: JSON.stringify(input) },
  );
}
export async function createConnection(
  input: {
    provider: "WAHA" | "META";
    name: string;
    engine?: "GOWS" | "NOWEB";
    disclosureAccepted?: boolean;
    disclosureVersion?: string;
    accessToken?: string;
    phoneNumberId?: string;
    wabaId?: string;
    eligibilityAccepted?: boolean;
    eligibilityVersion?: string;
  },
  actor: string,
  idempotencyKey?:string,
) {
  void actor;
  return call<ConnectionOperationAccepted>(await currentPortalSession(), "/v1/connections", {
    method: "POST",
    headers:idempotencyKey?{"idempotency-key":idempotencyKey}:undefined,
    body: JSON.stringify(input),
  });
}

export async function getMetaGroupsCapability(id: string) {
  return call<MetaGroupsCapability>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/meta/capabilities`,
  );
}

export async function groupInviteRequest(
  id: string,
  action: "capability" | "read" | "reset",
  key?: string,
) {
  const suffix = action === "read" ? "" : `/${action}`;
  return call<GroupInviteCapability | GroupInviteLink | GroupInviteReset>(
    await currentPortalSession(),
    `/v1/groups/${encodeURIComponent(id)}/invite-link${suffix}`,
    action === "reset" ? { method: "POST", headers: { "idempotency-key": key ?? "" }, body: "{}" } : {},
  );
}

export async function metaRoutingPortalRequest(id: string, method: "GET" | "POST", body?: unknown, origin?: string, key?: string) {
  return call<unknown>(await currentPortalSession(), `/v1/connections/${encodeURIComponent(id)}/meta/routing`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...(origin ? { origin } : {}), ...(key ? { "idempotency-key": key } : {}) },
  });
}

export async function metaThreadControlPortalRequest(id: string, method: "GET" | "POST", body?: unknown, origin?: string, key?: string) {
  return call<unknown>(await currentPortalSession(), `/v1/bot-flows/conversations/${encodeURIComponent(id)}/meta-thread-control`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...(origin ? { origin } : {}), ...(key ? { "idempotency-key": key } : {}) },
  });
}

export async function metaCoexistencePortalRequest(id: string, suffix: string, method: "GET" | "POST", body?: unknown, origin?: string) {
  return call<unknown>(await currentPortalSession(), `/v1/connections/${encodeURIComponent(id)}/meta/coexistence${suffix}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(origin ? { headers: { origin } } : {}),
  });
}

export async function metaSignupPortalRequest(path: string, method: "GET" | "POST", body?: unknown, origin?: string) {
  return call<unknown>(await currentPortalSession(), `/v1/connections/meta/signup/${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(origin ? { headers: { origin } } : {}),
  });
}

export async function rotateMetaCredential(id: string, accessToken: string, idempotencyKey: string) {
  return call<{ rotated: true; duplicate?: boolean }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/meta/credentials`,
    { method: "POST", headers: { "idempotency-key": idempotencyKey }, body: JSON.stringify({ accessToken }) },
  );
}

export async function createMetaOfficialGroup(
  id: string,
  input: {
    subject: string;
    description?: string;
    joinApprovalMode?: "approval_required" | "auto_approve";
  },
  idempotencyKey: string,
) {
  return call<{ requestId: string; actionId: string; duplicate: boolean }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(id)}/meta/groups`,
    {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify(input),
    },
  );
}

export async function getMetaGroupInviteLink(connectionId: string, groupId: string) {
  return call<{ inviteLink: string }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(connectionId)}/meta/groups/${encodeURIComponent(groupId)}/invite-link`,
  );
}

export async function resetMetaGroupInviteLink(
  connectionId: string,
  groupId: string,
  idempotencyKey: string,
) {
  return call<{ inviteLink: string; actionId: string; duplicate: boolean }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(connectionId)}/meta/groups/${encodeURIComponent(groupId)}/invite-link/reset`,
    { method: "POST", headers: { "idempotency-key": idempotencyKey }, body: "{}" },
  );
}

export async function updateMetaOfficialGroup(
  connectionId: string,
  groupId: string,
  input: { subject?: string; description?: string },
  idempotencyKey: string,
) {
  return call<{ updated: true; actionId: string; duplicate: boolean }>(
    await currentPortalSession(),
    `/v1/connections/${encodeURIComponent(connectionId)}/meta/groups/${encodeURIComponent(groupId)}`,
    {
      method: "PUT",
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify(input),
    },
  );
}

export async function getPrivacyRetentionPolicy() {
  return call<Row>(await currentPortalSession(), "/v1/privacy/retention-policy");
}

export async function updatePrivacyRetentionPolicy(input: {
  state: "ACTIVE" | "PAUSED";
  resolvedCaseDays: number;
  includeOpenCases: boolean;
  mediaDays: number;
  unmatchedDiagnosticHours: number;
  exportTtlHours: number;
  expectedVersion: number;
}) {
  return call<Row>(await currentPortalSession(), "/v1/privacy/retention-policy", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function getWorkspaceSettings() {
  return call<WorkspaceSettings>(await currentPortalSession(), "/v1/settings/workspace");
}

export async function updateWorkspaceSettings(input: Record<string, unknown>) {
  return call<WorkspaceSettings>(await currentPortalSession(), "/v1/settings/workspace", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function getWorkspaceLogo() {
  return call<{ image: string; sha256: string }>(await currentPortalSession(), "/v1/workspace/logo");
}

export async function saveWorkspaceLogo(image: unknown) {
  return call<{ logo_sha256: string | null }>(await currentPortalSession(), "/v1/settings/workspace/logo", {
    method: "PUT",
    body: JSON.stringify({ image }),
  });
}

export async function removeWorkspaceLogo() {
  return call<{ logo_sha256: string | null }>(await currentPortalSession(), "/v1/settings/workspace/logo", { method: "DELETE" });
}

export async function companySignIn(change: CompanySignInChange) {
  const { path, method, body } = companySignInRequest(change);
  return call<CompanySignInSettings>(await currentPortalSession(), path, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

export async function getNotifications(cursor: string | null) {
  return storedAlerts<StoredAlertPage>(`/v1/notifications${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
}

export async function markNotificationsRead(input: Record<string, unknown>) {
  return call<{ updated: number }>(await currentPortalSession(), "/v1/notifications/read", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getNotificationPreferences() {
  return storedAlerts<AlertPreference[]>("/v1/notifications/preferences");
}

export async function updateNotificationPreference(input: Record<string, unknown>) {
  return call<Pick<AlertPreference, "kind" | "inApp" | "email">>(await currentPortalSession(), "/v1/notifications/preferences", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** During an upgrade the portal can run beside an API that does not store alerts yet. */
async function storedAlerts<T>(path: string): Promise<T | null> {
  try {
    return await call<T>(await currentPortalSession(), path);
  } catch (error) {
    if (error instanceof ControlPlaneError && error.status === 404) return null;
    throw error;
  }
}

export async function ownAccount(change: OwnAccountChange) {
  const { path, ...request } = ownAccountRequest(change);
  if (change.action === "history") return call<{ events: Array<{ id: string; action: string; created_at: string }>; next_cursor: string | null }>(await currentPortalSession(), path, request);
  const result = await call<OwnAccount>(await currentPortalSession(), path, request);
  if (change.action === "rename") await renameCurrentSession(result.name);
  return result;
}

/** The session carries the name, so the next page load shows the new one. */
async function renameCurrentSession(name: string) {
  const { cookies } = await import("next/headers");
  const { renameStoredPortalSession } = await import("./portal-session-store.ts");
  await renameStoredPortalSession((await cookies()).get(sessionCookieName())?.value, name);
}

export async function getTeamAccess(): Promise<TeamAccessData> {
  type TeamPage = TeamAccessData & { members_next_cursor?: string | null; invitations_next_cursor?: string | null };
  const session = await currentPortalSession();
  const first = await call<TeamPage>(session, "/v1/team");
  let page = first;
  const seen = new Set<string>();
  while (page.members_next_cursor || page.invitations_next_cursor) {
    const query = new URLSearchParams();
    if (page.members_next_cursor) query.set("member_cursor", page.members_next_cursor);
    if (page.invitations_next_cursor) query.set("invitation_cursor", page.invitations_next_cursor);
    const continuation = query.toString();
    if (seen.has(continuation)) throw new ControlPlaneError("The service repeated a team page cursor", 502);
    seen.add(continuation);
    page = await call<TeamPage>(session, "/v1/team?" + continuation);
    first.members.push(...page.members);
    first.invitations.push(...page.invitations);
  }
  return { members: first.members, invitations: first.invitations, capabilities: first.capabilities };
}

export async function workspaceAccess(input: Record<string, unknown>) {
  const session = await currentPortalSession();
  const query: ListQuery = {
    cursor: typeof input.cursor === "string" ? input.cursor : undefined,
    limit: typeof input.limit === "string" ? input.limit : undefined,
  };
  if (input.action === "status") return call<Row>(session, listPagePath("/v1/team/workspace-access", query));
  if (input.action === "enable") return call<Row>(session, "/v1/team/workspace-access/enable", { method: "POST", body: "{}" });
  if (typeof input.userId !== "string" || !/^[0-9a-f-]{36}$/iu.test(input.userId)) throw Object.assign(new Error("Select a team member"), { status: 400 });
  const target = `/v1/team/workspace-access/${encodeURIComponent(input.userId)}`;
  if (input.action === "candidates") return call<Row>(session, listPagePath(`${target}/candidates`, query));
  if (input.action === "reconcile") return call<Row>(session, `${target}/reconcile`, { method: "POST", body: JSON.stringify({ expectedRevision: input.expectedRevision, adoptUserId: input.adoptUserId, prerequisiteChange: input.prerequisiteChange }) });
  throw Object.assign(new Error("Workspace access action is invalid"), { status: 400 });
}

export async function getSupportAccessRequests(query: ListQuery) {
  return callListPage<Row>(await currentPortalSession(), "/v1/support-access", query);
}

export async function getReleases(query: ListQuery) {
  return callListPage<ProductRelease>(await currentPortalSession(), "/v1/releases", query);
}

export async function decideSupportAccess(
  id: string,
  action: "approve" | "deny" | "revoke",
  input: Record<string, unknown>,
) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/support-access/${encodeURIComponent(id)}/${action}`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function exportAuditCsv(input: {
  from: string;
  to: string;
  limit: number;
  targetId?: string;
  filter?: AuditFilter;
  format?: "csv" | "json";
}) {
  const session = await currentPortalSession();
  const base = process.env.CONTROL_API_URL?.replace(/\/$/u, "");
  if (!base) throw new Error("CONTROL_API_URL is required");
  const query = new URLSearchParams({
    from: input.from,
    to: input.to,
    limit: String(input.limit),
    ...input.filter,
    ...(input.format ? { format: input.format } : {}),
  });
  if (input.targetId !== undefined) query.set("targetId", input.targetId);
  const response = await fetch(`${base}/v1/audit-events/export?${query}`, {
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      "x-wasalx-tenant-id": session.tenantId,
      accept: input.format === "json" ? "application/json" : "text/csv",
      ...traceCarrierHeaders(),
    },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new ControlPlaneError("Audit export failed", response.status);
  }
  const contentType = response.headers.get("content-type") ?? "";
  const expectedContentType = input.format === "json" ? "application/json" : "text/csv";
  if (!contentType.startsWith(expectedContentType)) throw new Error("The audit export is unavailable");
  const body = decodeCsv(await response.arrayBuffer(), input.format === "json");
  return {
    body,
    filename: auditFilename(response.headers.get("content-disposition"), input, input.format),
    contentType: response.headers.get("content-type") ?? `${expectedContentType}; charset=utf-8`,
  };
}

export async function getMetaCostStatements(query:string){
  return call<Array<import("../packages/core/src/meta-cost").MetaCostStatementSummary>>(await currentPortalSession(),`/v1/meta/costs/statements?${query}`);
}
export async function getMetaCostStatement(id:string){
  return call<Record<string,unknown>>(await currentPortalSession(),`/v1/meta/costs/statements/${id}`);
}
export async function getMetaCostAccounts() {
  return call<Array<{id:string;names:string[]}>>(await currentPortalSession(), "/v1/meta/costs/accounts");
}

export async function getMetaCostUsage(query: string) {
  return call<import("../packages/core/src/meta-cost").MetaCostUsageSnapshot>(await currentPortalSession(), `/v1/meta/costs/usage?${query}`);
}

async function exportCsv(path: string, failure: string) {
  const session=await currentPortalSession(),base=process.env.CONTROL_API_URL?.replace(/\/$/u, "");
  if(!base)throw new Error("CONTROL_API_URL is required");
  const response=await fetch(`${base}${path}`,{
    headers:{authorization:`Bearer ${session.accessToken}`,"x-wasalx-tenant-id":session.tenantId,accept:"text/csv",...traceCarrierHeaders()},
    cache:"no-store",redirect:"error",signal:AbortSignal.timeout(15_000),
  });
  if(!response.ok)throw new ControlPlaneError(failure,response.status);
  if(!(response.headers.get("content-type")??"").startsWith("text/csv"))throw new Error("The export is unavailable");
  // The API rejects incomplete or over-10 MiB exports before returning bytes.
  return decodeCsv(await readBoundedBody(response,10*1024*1024,15_000), true);
}
export function exportMetaCostCsv(query: string, statements=false) {
  return exportCsv(`/v1/meta/costs/${statements?"statements/":""}export?${query}`, "Cost export could not be completed; try a shorter period");
}

export async function getBillingOverview() {
  return call<BillingOverview>(await currentPortalSession(), "/v1/billing");
}
export async function getBillingInvoices(query: ListQuery): Promise<ListPage<BillingInvoice>> {
  const page = await call<BillingInvoicePage>(await currentPortalSession(), listPagePath("/v1/billing/invoices", query));
  return { items: page.invoices, next_cursor: page.nextCursor };
}
export function exportBillingInvoices() {
  return exportCsv("/v1/billing/invoices/export", "The invoices could not be exported");
}
export async function getBillingInvoicePdf(id: string, document: string) {
  const session=await currentPortalSession(),base=process.env.CONTROL_API_URL?.replace(/\/$/u, "");
  if(!base)throw new Error("CONTROL_API_URL is required");
  const response=await fetch(`${base}/v1/billing/invoices/${encodeURIComponent(id)}/pdf?${new URLSearchParams({document})}`,{
    headers:{authorization:`Bearer ${session.accessToken}`,"x-wasalx-tenant-id":session.tenantId,accept:"application/pdf",...traceCarrierHeaders()},
    cache:"no-store",redirect:"error",signal:AbortSignal.timeout(15_000),
  });
  if(!response.ok)throw new ControlPlaneError("The invoice could not be downloaded",response.status);
  return Uint8Array.from(await readBoundedBody(response,5*1024*1024,15_000));
}
export async function changeBilling(action: "plan" | "cancellation" | "profile", input: unknown) {
  return call<BillingAccount>(await currentPortalSession(), `/v1/billing/${action}`, {
    method: action === "profile" ? "PUT" : "POST",
    body: JSON.stringify(input),
  });
}

export async function inviteTeamMember(input: Record<string, unknown>, idempotencyKey: string) {
  return call<Row>(await currentPortalSession(), "/v1/team/invitations", {
    method: "POST",
    headers: { "idempotency-key": idempotencyKey },
    body: JSON.stringify(input),
  });
}

export async function resendTeamInvitation(id: string, input: Record<string, unknown>, idempotencyKey: string) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/team/invitations/${encodeURIComponent(id)}/resend`,
    { method: "POST", headers: { "idempotency-key": idempotencyKey }, body: JSON.stringify(input) },
  );
}

export async function revokeTeamInvitation(id: string, expectedVersion: number) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/team/invitations/${encodeURIComponent(id)}/revoke`,
    { method: "POST", body: JSON.stringify({ expectedVersion }) },
  );
}

export async function updateTeamMember(id: string, input: Record<string, unknown>) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/team/members/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(input) },
  );
}

export async function removeTeamMember(id: string, expectedVersion: number) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/team/members/${encodeURIComponent(id)}`,
    { method: "DELETE", body: JSON.stringify({ expectedVersion }) },
  );
}

export async function getPrivacyLegalHolds(query: ListQuery) {
  return callListPage<Row>(await currentPortalSession(), "/v1/privacy/legal-holds", query);
}

export async function createPrivacyLegalHold(input: {
  scopeType: string;
  scopeValue?: string;
  reason: string;
  expiresAt?: string;
}, operationId: string) {
  return call<Row>(await currentPortalSession(), "/v1/privacy/legal-holds", {
    method: "POST", headers: {"idempotency-key":operationId},
    body: JSON.stringify(input),
  });
}

export async function releasePrivacyLegalHold(id: string) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/privacy/legal-holds/${encodeURIComponent(id)}/release`,
    { method: "POST", body: "{}" },
  );
}

export async function privacyOperationReceipt(input: {operationId:string;kind:string;action:string}) {
  return call<Record<string,unknown>>(await currentPortalSession(),"/v1/privacy/receipt",{method:"POST",body:JSON.stringify(input)});
}

export async function resolvePrivacyTarget(input: { scopeType: string; scopeValue: string }) {
  return call<{ scope_type: string; display: string; selection_sha256: string }>(await currentPortalSession(), "/v1/privacy/target", {
    method: "POST", body: JSON.stringify(input),
  });
}

export async function getPrivacyRequests(query: ListQuery) {
  return callListPage<Row>(await currentPortalSession(), "/v1/privacy/requests", query);
}

export async function getPrivacyRequest(id: string) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/privacy/requests/${encodeURIComponent(id)}`,
  );
}

export async function createPrivacyRequest(
  input: { requestType: "EXPORT" | "DELETE" | "CORRECTION"; scopeType: string; scopeValue?: string; confirmation?: string },
  idempotencyKey: string,
) {
  return call<Row>(await currentPortalSession(), "/v1/privacy/requests", {
    method: "POST",
    headers: { "idempotency-key": idempotencyKey },
    body: JSON.stringify(input),
  });
}

export async function extendPrivacyRequest(id: string, input: { extensionDays: number; reason: string }, idempotencyKey: string) {
  return call<Row>(await currentPortalSession(), `/v1/privacy/requests/${encodeURIComponent(id)}/extend`, {
    method: "POST", headers: { "idempotency-key": idempotencyKey }, body: JSON.stringify(input),
  });
}

export async function retryPrivacyRequest(id: string, confirmation: string | undefined, idempotencyKey: string) {
  return call<Row>(
    await currentPortalSession(),
    `/v1/privacy/requests/${encodeURIComponent(id)}/retry`,
    { method: "POST", headers:{"idempotency-key":idempotencyKey}, body: JSON.stringify({confirmation}) },
  );
}

export async function downloadPrivacyExport(id: string) {
  return call<{ url: string; expiresIn: number }>(
    await currentPortalSession(),
    `/v1/privacy/requests/${encodeURIComponent(id)}/download`,
    { method: "POST", body: "{}" },
  );
}

function normalizeConnection(row: Row) {
  return {
    ...row,
    phone: row.phone_e164 ?? null,
    group_count: Number(row.group_count ?? 0),
    last_event_at: row.last_provider_event_at ?? row.last_heartbeat_at,
  };
}

async function callListPage<T>(session: PortalSession, path: string, query: ListQuery): Promise<ListPage<T>> {
  let nextCursor: string | null = null;
  const items = await call<T[]>(session, listPagePath(path, query), {}, headers => {
    nextCursor = headers.get(LIST_CURSOR_HEADER);
  });
  return { items, next_cursor: nextCursor };
}

async function callList<T>(session: PortalSession, path: string) {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: ListPage<T> = await callListPage<T>(session, path, { cursor: cursor ?? undefined });
    cursor = page.next_cursor;
    for (const item of page.items) items.push(item);
    if (cursor) {
      if (seen.has(cursor)) throw new ControlPlaneError("The service repeated a page cursor", 502);
      seen.add(cursor);
    }
  } while (cursor);
  return items;
}

function fetchControlPlane(session: PortalSession, path: string, init: RequestInit, timeoutMs = 15_000) {
  const base = process.env.CONTROL_API_URL?.replace(/\/$/, "");
  if (!base) throw new Error("CONTROL_API_URL is required");
  const propagated = traceCarrierHeaders();
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${session.accessToken}`);
  headers.set("x-wasalx-tenant-id", session.tenantId);
  // Fastify rejects an empty request that advertises JSON. Lifecycle commands
  // such as start/restart/pause intentionally have no payload, so only declare
  // a representation when the bridge is actually forwarding a body.
  if (init.body !== undefined) headers.set("content-type", "application/json");
  else headers.delete("content-type");
  headers.set("accept", "application/json");
  for (const [name, value] of Object.entries(propagated)) if (!headers.has(name)) headers.set(name, value);
  const method = init.method?.toUpperCase() ?? "GET";
  return withSpan("portal.control_plane.request", {
    attributes: {
      "wasalx.component": "portal_bff",
      "wasalx.operation": method,
      "wasalx.request_id": propagated["x-request-id"],
      "http.request.method": method,
    },
  }, (span) => fetch(`${base}${path}`, {
    ...init,
    headers,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  }).then((result) => {
    span.setAttribute("http.response.status_code", result.status);
    return result;
  }));
}

async function call<T>(
  session: PortalSession,
  path: string,
  init: RequestInit = {},
  onSuccess?: (headers: Headers, status: number) => void,
  timeoutMs?: number,
) {
  const response = await fetchControlPlane(session, path, init, timeoutMs);
  let body: unknown;
  try {
    body = await readBoundedJson(response, 10 * 1024 * 1024);
  } catch {
    // Keep confirmed access denials even when their body cannot supply trusted detail.
    throw new ControlPlaneError("The service returned an invalid response",
      response.status === 401 || response.status === 403 ? response.status : 502);
  }
  if (!response.ok) {
    const detail = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const workspaceProof = path === "/v1/inbox" && detail.code === "GROUP_ACCESS_DENIED" &&
      typeof detail.group_id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(detail.group_id)
      ? { group_id: detail.group_id } : path === "/v1/inbox" && detail.code === "GROUP_OPERATION_REJECTED" &&
        detail.effect === "NONE" && detail.terminal === true ? { effect: "NONE" as const, terminal: true as const } : undefined;

    throw new ControlPlaneError(
      typeof detail.message === "string" ? detail.message : typeof detail.error === "string" ? detail.error : "The service request failed",
      response.status,
      typeof detail.code === "string" ? detail.code : undefined,
      workspaceProof,
    );
  }
  onSuccess?.(response.headers, response.status);
  return body as T;
}

function auditFilename(
  disposition: string | null,
  input: { from: string; to: string },
  format: "csv" | "json" = "csv",
) {
  const match = disposition?.match(/filename="([A-Za-z0-9._-]+)"/u);
  return match?.[1] ?? `wasalx-audit-${input.from.slice(0, 10)}-${input.to.slice(0, 10)}.${format}`;
}

export async function metaTemplatePreparationPortalRequest(
  expected: { userId: string; tenantId: string }, id: string, suffix: string, method: "GET" | "POST", body?: unknown, key?: string, cursor?: string,
) {
  const session = await currentPortalSession();
  if (session.userId !== expected.userId || session.tenantId !== expected.tenantId)
    throw new ControlPlaneError("Session context changed", 403);
  const path = `/v1/connections/${encodeURIComponent(id)}/meta/template-preparations${suffix ? `/${suffix}` : ""}`;
  return call<unknown>(session, listPagePath(path, { cursor }), {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(key ? { headers: { "idempotency-key": key } } : {}),
  });
}

export async function messageTemplatesPortalRequest(
  expected: { userId: string; tenantId: string }, suffix: string, method: string, body?: unknown, cursor?: string,
) {
  const session = await currentPortalSession();
  if (session.userId !== expected.userId || session.tenantId !== expected.tenantId)
    throw new ControlPlaneError("Session context changed", 403);
  return call<unknown>(session, listPagePath(`/v1/message-templates${suffix ? `/${suffix}` : ""}`, { cursor }), {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

export async function metaLegacyMigrationPortalRequest(
  expected: { userId: string; tenantId: string }, id: string, suffix: string, method: "GET" | "POST", body?: unknown, key?: string,
) {
  const session = await currentPortalSession();
  if (session.userId !== expected.userId || session.tenantId !== expected.tenantId)
    throw new ControlPlaneError("Session context changed", 403);
  return call<unknown>(session, `/v1/connections/${encodeURIComponent(id)}/meta/legacy-migrations${suffix ? `/${suffix}` : ""}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(key ? { headers: { "idempotency-key": key } } : {}),
  });
}


export async function portalInboxRequest(expected: { userId: string; tenantId: string }, body: unknown) {
  const session = await currentPortalSession();
  if (session.userId !== expected.userId || session.tenantId !== expected.tenantId)
    throw new ControlPlaneError("Session context changed", 403);
  return call<unknown>(session, "/v1/inbox", { method: "POST", body: JSON.stringify(body) });
}


export async function portalInboxAttachmentRequest(expected: { userId: string; tenantId: string }, input: unknown, operation: "ATTACHMENT" | "GROUP_MEDIA" = "ATTACHMENT") {
  const session = await currentPortalSession();
  if (session.userId !== expected.userId || session.tenantId !== expected.tenantId)
    throw new ControlPlaneError("Session context changed", 403);
  const base = process.env.CONTROL_API_URL?.replace(/\/$/, "");
  if (!base) throw new Error("CONTROL_API_URL is required");
  const response = await fetch(`${base}/v1/inbox`, {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${session.accessToken}`, "x-wasalx-tenant-id": session.tenantId,
      "content-type": "application/json", accept: "application/octet-stream" },
    body: JSON.stringify({ operation, input }),
  });
  if (!response.ok) {
    if (response.status === 403 && operation === "GROUP_MEDIA") {
      const detail = await readBoundedJson<{code?: string; group_id?: string}>(response, 4_096).catch(() => null);
      const group = input && typeof input === "object" && !Array.isArray(input) ? (input as {group_id?: unknown}).group_id : undefined;
      if (detail?.code === "GROUP_ACCESS_DENIED" && typeof group === "string" && detail.group_id === group)
        throw new ControlPlaneError("Group access is unavailable", 403, "GROUP_ACCESS_DENIED", {group_id: group});
    }
    throw new ControlPlaneError("Attachment is unavailable", response.status);
  }
  const declared = response.headers.get("content-length");
  const length = Number(declared);
  if (!response.body || declared === null || !Number.isSafeInteger(length) || length < 0 || length > 50_000_000)
    throw new ControlPlaneError("Attachment is unavailable", 503);
  const nativeType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  const inline = operation === "GROUP_MEDIA" && WORKSPACE_INLINE_MEDIA_TYPES.has(nativeType);
  let total = 0;
  const reader = response.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (total !== length) throw new Error("Attachment is incomplete");
          reader.releaseLock(); controller.close(); return;
        }
        total += value.byteLength;
        if (total > length) throw new Error("Attachment size changed");
        controller.enqueue(value);
      } catch (error) { await reader.cancel().catch(() => undefined); reader.releaseLock(); controller.error(error); }
    },
    async cancel() { await reader.cancel().catch(() => undefined); reader.releaseLock(); },
  });
  return new Response(stream, { headers: { "content-type": inline ? nativeType : "application/octet-stream",
    "content-length": String(length), "content-disposition": inline ? "inline" : "attachment",
    "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
}

export async function portalInboxUploadRequest(expected: { userId: string; tenantId: string }, body: { operation: string; input: unknown },
  file: File, metadata: { filename: string; mime_type: string }) {
  const session = await currentPortalSession();
  if (session.userId !== expected.userId || session.tenantId !== expected.tenantId)
    throw new ControlPlaneError("Session context changed", 403);
  const base = process.env.CONTROL_API_URL?.replace(/\/$/, "");
  if (!base) throw new Error("CONTROL_API_URL is required");
  const bytes = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
  const upload = { ...body, file: { ...metadata, byte_size: bytes.byteLength, sha256 } };
  const response = await fetch(`${base}/v1/inbox/upload`, { method: "POST", redirect: "error", cache: "no-store",
    signal: AbortSignal.timeout(90_000), body: bytes,
    headers: { authorization: `Bearer ${session.accessToken}`, "x-wasalx-tenant-id": session.tenantId,
      "content-type": "application/vnd.wasalx.workspace-upload", "content-length": String(bytes.byteLength),
      "x-wasalx-upload-metadata": Buffer.from(JSON.stringify(upload)).toString("base64url") } });
  if (!response.ok) {
    if (response.status === 403 && body.operation === "GROUP_UPLOAD") {
      const detail = await readBoundedJson<{code?: string; group_id?: string}>(response, 4_096).catch(() => null);
      const group = body.input && typeof body.input === "object" && !Array.isArray(body.input) ? (body.input as {group_id?: unknown}).group_id : undefined;
      if (detail?.code === "GROUP_ACCESS_DENIED" && typeof group === "string" && detail.group_id === group)
        throw new ControlPlaneError("Group access is unavailable", 403, "GROUP_ACCESS_DENIED", {group_id: group});
    }
    throw new ControlPlaneError("File staging is unavailable", response.status);
  }
  return readBoundedJson<unknown>(response, 16_384);
}

export async function developerRequest(
  method: DeveloperMethod, path: string, query: ListQuery, body?: Record<string, unknown>,
): Promise<ListPage<unknown> | Record<string, unknown>> {
  const session = await currentPortalSession();
  const target = `/v1/developer/${path}`;
  if (method === "GET") return callListPage<unknown>(session, target, query);
  return call<Record<string, unknown>>(session, target, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
}
