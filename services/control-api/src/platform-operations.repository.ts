import { Injectable, OnModuleDestroy } from "@nestjs/common";
import type { CompanyDetails, LegalText, PublicSiteKind } from "@wasalx/core/public-site";
import { Pool } from "pg";
import { storageRemovalReady } from "./workspace-storage-removal.js";
import type { PlatformRole } from "@wasalx/core/platform-permissions";
import type { PlatformOperatorIdentity, PlatformOperatorPrincipal } from "./tenant-provisioning.types.js";
import type { ProductReleaseInput } from "@wasalx/core/product-release";
import type {MetaRoutingOperatorDto,MetaRoutingReviewResult} from '@wasalx/core/meta-routing-contract';
import { platformDenialParameters, type PlatformSecurityAuditInput } from "./audit.js";

export type PublicSiteSave = {
  kind: PublicSiteKind;
  expectedVersion: number;
  content: CompanyDetails | LegalText;
  effectiveFrom: string | null;
};

export type PlatformTenantFilter = {
  state?: string;
  query?: string;
  limit: number;
  cursor?: string;
};

export type PlatformAuditFilter = {
  tenantId?: string;
  operator?: string;
  action?: string;
  outcome?: "SUCCESS" | "DENIED" | "FAILED";
  targetType?: string;
  targetId?: string;
  includeReads: boolean;
  from?: string;
  to?: string;
  /** The database's own timestamp text, so its microseconds survive the round trip. */
  cursor?: { time: string; id: string };
  limit: number;
  exporting: boolean;
};

export type PlatformAuditPage = {
  items: Array<{
    id: string; created_at: string; operator_subject: string; operator_name: string | null; is_self: boolean;
    action: string; target_type: string; target_id: string; tenant_id: string | null; tenant_name: string | null;
    details: unknown; request_id: string; outcome: "SUCCESS" | "DENIED" | "FAILED";
  }>;
  next_cursor: { time: string; id: string } | null;
  truncated?: boolean;
};

export type PlatformUsageWindow = {
  tenantId: string;
  from: string;
  to: string;
};

@Injectable()
export class PlatformOperationsRepository implements OnModuleDestroy {
  private readonly pool?: Pool;
  // The guard keeps this exact array on the request. A WeakMap keeps receipts
  // out of API responses and separates concurrent requests with the same ID.
  private readonly resolutionReceipts = new WeakMap<string[], Buffer>();

  constructor() {
    const connectionString = process.env.PLATFORM_OPERATIONS_DATABASE_URL;
    if (!connectionString) return;
    this.pool = new Pool({
      connectionString,
      options: "-c role=wasalx_platform_operations_client",
      max: boundedInteger(
        process.env.PLATFORM_OPERATIONS_DATABASE_POOL_SIZE,
        4,
        1,
        10,
      ),
      statement_timeout: 15_000,
      application_name: "wasalx-platform-operations-api",
    });
  }

  isConfigured() {
    return Boolean(this.pool);
  }

  async recordPlatformSecurityAudit(input: PlatformSecurityAuditInput, roles?: string[]) {
    const parameters = platformDenialParameters(input);
    const subject = input.action === "operator.permission_denied" && input.actorId !== "anonymous"
      ? input.actorId : null;
    const receipt = subject !== null && roles ? this.resolutionReceipts.get(roles) : null;
    await this.requiredPool().query(
      "SELECT app.record_operator_denial($1,$2,$3,$4,$5,$6,$7)",
      [...parameters, subject, receipt],
    );
  }

  async metaManagedApprovalContext(tenantId:string,accountId:string,operator:PlatformOperatorPrincipal,requestId:string):Promise<{appId:string;phoneNumberId:string;bindingId:string;bindingRevision:number;authorityRevision:number;proofSha256:string}>{
    void operator;void requestId;
    const value=await this.jsonFunction("SELECT app.operator_meta_managed_approval_context($1,$2) result",[tenantId,accountId]);
    if(typeof value.appId!=="string"||typeof value.phoneNumberId!=="string"||typeof value.bindingId!=="string"||typeof value.proofSha256!=="string"
      ||typeof value.bindingRevision!=="number"||!Number.isSafeInteger(value.bindingRevision)
      ||typeof value.authorityRevision!=="number"||!Number.isSafeInteger(value.authorityRevision))throw new Error("Account approval context is unavailable");
    return{appId:value.appId,phoneNumberId:value.phoneNumberId,bindingId:value.bindingId,bindingRevision:value.bindingRevision,authorityRevision:value.authorityRevision,proofSha256:value.proofSha256};
  }
  async approveMetaSimulatedArrangement(input:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_approve_meta_simulated_arrangement($1,$2,$3) result",[input,operator.subject,requestId]);
  }
  async metaTransitionReviewList(tenantId:string,cursor:string|null,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_meta_transition_list($1,$2,$3,$4) AS result",[tenantId,cursor,operator.subject,requestId]);
  }
  async metaTransitionReview(tenantId:string,id:string,key:string|null,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_meta_transition_review($1,$2,$3,$4,$5) AS result",[tenantId,id,operator.subject,key,requestId]);
  }
  async metaTransitionReviewCommand(tenantId:string,id:string,action:string,key:string,body:unknown,resolve:boolean,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_meta_transition_command($1,$2,$3,$4,$5::jsonb,$6,$7,$8) AS result",
      [tenantId,id,action,key,JSON.stringify(body),operator.subject,requestId,resolve]);
  }

  async authorizeMetaTransition(id:string,revision:number,proof:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_authorize_meta_transition($1,$2,$3::jsonb,$4,$5) AS result",[id,revision,JSON.stringify(proof),operator.subject,requestId]);
  }
  async reviewMetaTransitionTarget(id:string,observation:string,proof:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_review_meta_transition_target($1,$2,$3::jsonb,$4,$5) AS result",[id,observation,JSON.stringify(proof),operator.subject,requestId]);
  }
  async authorizeMetaTransitionCompletion(id:string,revision:number,observer:string,proof:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_authorize_meta_transition_completion($1,$2,$3,$4::jsonb,$5,$6) AS result",[id,revision,observer,JSON.stringify(proof),operator.subject,requestId]);
  }

  async revokeMetaArrangement(id:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_revoke_meta_arrangement($1,$2,$3) result",[id,operator.subject,requestId]);
  }
  async queueMetaFundingReadback(id:string,revision:number,key:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_queue_meta_funding_readback($1,$2,$3,$4,$5) result",[id,revision,key,operator.subject,requestId]);
  }

  async queueMetaFundingAttachment(id:string,revision:number,key:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_queue_meta_funding_attachment($1,$2,$3,$4,$5) result",[id,revision,key,operator.subject,requestId]);
  }
  async registerMetaSimulatedTerms(input:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_register_meta_simulated_terms($1,$2,$3) AS result",[input,operator.subject,requestId]);
  }

  async registerMetaSimulatedRuntime(input:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_register_meta_simulated_runtime($1,$2,$3) AS result",[input,operator.subject,requestId]);
  }
  async withdrawMetaRuntime(receiptId:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.jsonFunction("SELECT app.operator_withdraw_meta_runtime($1,$2,$3) AS result",[receiptId,operator.subject,requestId]);
  }

  async metaDeletionReceipts(operator:PlatformOperatorPrincipal,requestId:string,cursor?:string,locator?:string) {
    return this.jsonFunction("SELECT app.operator_meta_deletion_receipts($1,$2,$3,$4) AS result",[operator.subject,requestId,cursor??null,locator??null]);
  }
  async reviewMetaDeletionReceipt(input:{id:string;key:string;expectedVersion:number;state:string;reason:string;evidenceSha256:string;refusalPolicyUrl?:string;operator:PlatformOperatorPrincipal;requestId:string}) {
    return this.jsonFunction("SELECT app.operator_review_meta_deletion_receipt($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",[input.id,input.expectedVersion,input.state,input.reason,input.evidenceSha256,input.key,input.operator.subject,input.requestId,input.refusalPolicyUrl??null]);
  }

  async resolveOperatorRoles(operator: PlatformOperatorIdentity, namedOwner: boolean, requestId: string) {
    const result = await this.requiredPool().query<{ roles: string[]; receipt: Buffer }>(
      "SELECT roles,receipt FROM app.resolve_operator_for_request($1,$2,$3,$4,$5)",
      [operator.subject, operator.email, operator.displayName, namedOwner, requestId],
    );
    const resolution = result.rows[0];
    if (!resolution) throw new Error("Missing operator role resolution");
    this.resolutionReceipts.set(resolution.roles, resolution.receipt);
    return resolution.roles;
  }

  async operators(cursor: string | undefined, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_list_platform_operators($1,$2,$3) AS result", [
      operator.subject, requestId, cursor ?? null,
    ]);
  }

  async setOperatorRoles(
    input: { subject: string; expectedVersion: number; roles: PlatformRole[] },
    operator: PlatformOperatorPrincipal,
    requestId: string,
  ) {
    return this.jsonFunction("SELECT app.operator_set_platform_operator_roles($1,$2,$3,$4,$5) AS result", [
      input.subject, input.expectedVersion, input.roles, operator.subject, requestId,
    ]);
  }

  async workspaceClosure(tenantId: string, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_workspace_closure($1,$2,$3,$4) AS result", [
      tenantId, operator.subject, requestId, storageRemovalReady(),
    ]);
  }

  async closeWorkspace(
    input: { tenantId: string; confirmation: string; graceDays: number; reason: string; idempotencyKey: string },
    operator: PlatformOperatorPrincipal,
    requestId: string,
  ) {
    return this.jsonFunction("SELECT app.operator_close_workspace($1,$2,$3,$4,$5,$6,$7) AS result", [
      input.tenantId, input.confirmation, input.graceDays, input.reason, input.idempotencyKey,
      operator.subject, requestId,
    ]);
  }

  async changeWorkspaceClosure(
    input: { tenantId: string; action: "CANCEL" | "RETRY"; expectedVersion: number },
    operator: PlatformOperatorPrincipal,
    requestId: string,
  ) {
    return this.jsonFunction("SELECT app.operator_change_workspace_closure($1,$2,$3,$4,$5,$6) AS result", [
      input.tenantId, input.action, input.expectedVersion, operator.subject, requestId, storageRemovalReady(),
    ]);
  }

  async advanceWorkspaceClosures(removeStorage: boolean) {
    return this.jsonFunction("SELECT app.advance_workspace_closures(20,$1) AS result", [removeStorage]);
  }

  async releases(cursor: string | null, limit: number) {
    return this.jsonFunction("SELECT app.operator_list_releases($1,$2) AS result", [cursor, limit]);
  }
  saveStatusRecord(kind: string, id: string, expectedVersion: number | null, payload: unknown, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_save_status_record($1,$2,$3,$4::jsonb,$5,$6) AS result", [kind, id, expectedVersion, JSON.stringify(payload), operator.subject, requestId]);
  }
  statusSnapshot() { return this.jsonFunction("SELECT app.operator_status_snapshot() AS result", []); }

  async workspaceVersions(cursor: string | null, limit: number) {
    return this.jsonFunction("SELECT app.operator_list_workspace_versions($1,$2) AS result", [cursor, limit]);
  }
  async saveRelease(id: string, expectedVersion: number | null, release: ProductReleaseInput, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction(
      "SELECT app.operator_save_release($1,$2,$3,$4,$5,$6::date,$7,$8,$9::jsonb,$10,$11) AS result",
      [id, expectedVersion, ...release.number.split(".").map(Number), release.releasedOn,
        release.title.en, release.title.ar, JSON.stringify(release.notes), operator.subject, requestId],
    );
  }
  async setReleaseState(id: string, expectedVersion: number, state: "DRAFT" | "PUBLISHED", operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_set_release_state($1,$2,$3,$4,$5) AS result",
      [id, expectedVersion, state, operator.subject, requestId]);
  }
  async deleteRelease(id: string, expectedVersion: number, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_delete_release($1,$2,$3,$4) AS result",
      [id, expectedVersion, operator.subject, requestId]);
  }
  async accessRequest(id:string,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_get_access_request($1,$2,$3) AS result",[id,operator.subject,requestId]);
  }
  async beginAccessRequestApproval(id:string,expectedVersion:number,key:string,hash:string,operator:PlatformOperatorPrincipal,requestId:string,choices:object) {
    return this.jsonFunction("SELECT app.operator_begin_access_request_approval($1,$2,$3,$4,$5,$6,$7::jsonb) AS result",[id,expectedVersion,key,hash,operator.subject,requestId,choices]);
  }
  async resumeAccessRequestApproval(id:string,version:number,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_resume_access_request_approval($1,$2,$3,$4) AS result",[id,version,operator.subject,requestId]);
  }
  async completeAccessRequestApproval(id:string,key:string,tenantId:string,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_complete_access_request_approval($1,$2,$3,$4,$5) AS result",[id,key,tenantId,operator.subject,requestId]);
  }
  async resetAccessRequestApproval(id:string,expectedVersion:number,key:string,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_reset_access_request_approval($1,$2,$3,$4,$5) AS result",[id,expectedVersion,key,operator.subject,requestId]);
  }
  async declineAccessRequest(id:string,expectedVersion:number,key:string,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_decline_access_request($1,$2,$3,$4,$5) AS result",[id,expectedVersion,key,operator.subject,requestId]);
  }

  async accessRequests(filter:{open:boolean;cursorTime:string|null;cursorId:string|null},operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_list_access_requests($1,$2,$3,$4,$5) AS result",[operator.subject,requestId,filter.open,filter.cursorTime,filter.cursorId]);
  }
  async setAccessRequestState(id:string,expectedVersion:number,state:string,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_set_access_request_state($1,$2,$3,$4,$5) AS result",[id,expectedVersion,state,operator.subject,requestId]);
  }
  async deleteAccessRequest(id:string,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_delete_access_request($1,$2,$3) AS result",[id,operator.subject,requestId]);
  }

  async publicSite() {
    return this.jsonFunction("SELECT app.operator_public_site() AS result",[]);
  }
  async publicSiteHistory(kind:PublicSiteKind,before:number|null) {
    return this.jsonFunction("SELECT app.operator_public_site_history($1,$2) AS result",[kind,before]);
  }
  async publicSiteVersion(kind:PublicSiteKind,version:number) {
    return this.jsonFunction("SELECT app.operator_public_site_version($1,$2) AS result",[kind,version]);
  }
  async savePublicSite(input:PublicSiteSave,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.jsonFunction("SELECT app.operator_save_public_site($1,$2,$3::jsonb,$4::date,$5,$6) AS result",[input.kind,input.expectedVersion,JSON.stringify(input.content),input.effectiveFrom,operator.subject,requestId]);
  }

  async health(operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_platform_health($1,$2) AS result", [operator.subject, requestId]);
  }

  async overview(operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction(
      "SELECT app.operator_platform_operations_overview($1,$2) AS result",
      [operator.subject, requestId],
    );
  }

  async audit(filter: PlatformAuditFilter, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction(
      "SELECT app.operator_platform_audit_v2($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS result",
      [operator.subject, requestId, filter.tenantId ?? null, filter.operator ?? null,
        filter.action ?? null, filter.outcome ?? null, filter.targetType ?? null, filter.targetId ?? null,
        filter.includeReads, filter.from ?? null, filter.to ?? null, filter.cursor?.time ?? null,
        filter.cursor?.id ?? null, filter.limit, filter.exporting],
    ) as Promise<PlatformAuditPage>;
  }
  async verifyPlatformAuditChain() {
    return (await this.requiredPool().query<{ result: Record<string, unknown> }>("SELECT app.verify_platform_audit_chain() AS result")).rows[0]?.result ?? { valid: false, reason: "AUDIT_CHAIN_UNAVAILABLE" };
  }

  async tenants(
    filter: PlatformTenantFilter,
    operator: PlatformOperatorPrincipal,
    requestId: string,
  ) {
    return this.jsonFunction(
      "SELECT app.operator_list_tenant_operations($1,$2,$3,$4,$5,$6) AS result",
      [
        operator.subject,
        requestId,
        filter.state ?? null,
        filter.query ?? null,
        filter.limit,
        filter.cursor ?? null,
      ],
    );
  }

  async usage(
    window: PlatformUsageWindow,
    operator: PlatformOperatorPrincipal,
    requestId: string,
  ) {
    return this.jsonFunction(
      "SELECT app.operator_tenant_metering_summary($1,$2,$3,$4,$5) AS result",
      [window.tenantId, window.from, window.to, operator.subject, requestId],
    );
  }

  async rates(operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction(
      "SELECT app.operator_list_meter_rates($1,$2) AS result",
      [operator.subject, requestId],
    );
  }

  async setQuota(input: {
    tenantId: string;
    meter: string;
    period: string;
    softLimit: string;
    hardLimit?: string;
    expectedVersion?: number;
    idempotencyKey: string;
    requestSha256: string;
    legacyRequestSha256?: string;
    operator: PlatformOperatorPrincipal;
    requestId: string;
  }) {
    return this.jsonFunction(
      "SELECT app.operator_set_tenant_meter_quota($1,$2,$3,$4,$5,$6,$7,app.platform_request_digest($1,NULL,$7,$8,$11,$9),$9,$10) AS result",
      [
        input.tenantId,
        input.meter,
        input.period,
        input.softLimit,
        input.hardLimit ?? null,
        input.expectedVersion ?? null,
        input.idempotencyKey,
        input.requestSha256,
        input.operator.subject,
        input.requestId,
        input.legacyRequestSha256 ?? null,
      ],
    );
  }

  async setRate(input: {
    meter: string;
    unitPriceMicros: number;
    currency: string;
    effectiveFrom: string;
    idempotencyKey: string;
    requestSha256: string;
    operator: PlatformOperatorPrincipal;
    requestId: string;
  }) {
    return this.jsonFunction(
      "SELECT app.operator_create_meter_rate($1,$2,$3,$4,$5,$6,$7,$8) AS result",
      [
        input.meter,
        input.unitPriceMicros,
        input.currency,
        input.effectiveFrom,
        input.idempotencyKey,
        input.requestSha256,
        input.operator.subject,
        input.requestId,
      ],
    );
  }

  async onModuleDestroy() {
    await this.pool?.end();
  }

  featureRollouts() {
    return this.jsonFunction("SELECT app.operator_list_feature_rollouts() AS result", []);
  }
  featureWorkspaces(key: string, page: { query: string | null; cursor: string | null; limit: number }, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_list_feature_workspaces($1,$2,$3,$4,$5,$6) AS result",
      [key, page.query, page.cursor, page.limit, operator.subject, requestId]);
  }
  featureHistory(key: string, page: { cursor: string | null; limit: number }) {
    return this.jsonFunction("SELECT app.operator_list_feature_history($1,$2,$3) AS result", [key, page.cursor, page.limit]);
  }
  setFeatureMode(key: string, mode: string, expectedVersion: number, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_set_feature_mode($1,$2,$3,$4,$5) AS result", [key, mode, expectedVersion, operator.subject, requestId]);
  }
  setTenantFeature(key: string, tenantId: string, enabled: boolean | null, expectedVersion: number, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_set_tenant_feature($1,$2,$3,$4,$5,$6) AS result", [key, tenantId, enabled, expectedVersion, operator.subject, requestId]);
  }
  platformSettings() {
    return this.jsonFunction("SELECT app.operator_list_platform_settings() AS result", []);
  }
  setPlatformSetting(key: string, value: unknown, expectedVersion: number, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_set_platform_setting($1,$2::jsonb,$3,$4,$5) AS result", [key, JSON.stringify(value), expectedVersion, operator.subject, requestId]);
  }
  metaWebhookApps() {
    return this.jsonFunction("SELECT app.operator_list_meta_webhook_apps() AS result", []);
  }
  saveMetaWebhookApp(input: { appId: string; secretReference: string; verifyTokenReference: string; enabled: boolean; expectedVersion: number },
    operator: PlatformOperatorPrincipal, requestId: string) {
    return this.jsonFunction("SELECT app.operator_save_meta_webhook_app($1,$2,$3,$4,$5,$6,$7) AS result",
      [input.appId, input.secretReference, input.verifyTokenReference, input.enabled, input.expectedVersion, operator.subject, requestId]);
  }

  async metaRoutingReview(input:{tenantId:string;connectionId:string;operator:PlatformOperatorPrincipal;requestId:string}){
    return await this.jsonFunction("SELECT app.operator_meta_routing_review($1,$2,$3,$4) AS result",[input.tenantId,input.connectionId,input.operator.subject,input.requestId]) as MetaRoutingOperatorDto;
  }
  async recordMetaRoutingReview(input:{tenantId:string;connectionId:string;body:unknown;appId:string;runtime:unknown;key:string;hash:string;legacyHash?:string;operator:PlatformOperatorPrincipal;requestId:string}){
    return await this.jsonFunction("SELECT app.operator_record_meta_routing_review($1,$2,$3::jsonb,$4,$5::jsonb,$6,app.platform_request_digest($1,$2,$6,$7,$10,$8),$8,$9) AS result",
      [input.tenantId,input.connectionId,JSON.stringify(input.body),input.appId,JSON.stringify(input.runtime),input.key,input.hash,input.operator.subject,input.requestId,input.legacyHash??null]) as MetaRoutingReviewResult;
  }

  metaCostAction(input: { action: string; tenantId: string; objectId: string | null; body: unknown; idempotencyKey: string; operator: PlatformOperatorPrincipal; requestId: string }) {
    return this.jsonFunction("SELECT app.operator_meta_cost($1,$2,$3,$4::jsonb,$5,$6,$7) AS result", [
      input.action, input.tenantId, input.objectId, JSON.stringify(input.body), input.idempotencyKey, input.operator.subject, input.requestId,
    ]);
  }

  metaCostRead(input: { tenantId: string; accountId: string | null; from: string; to: string; operator: PlatformOperatorPrincipal; requestId: string }) {
    return this.jsonFunction("SELECT app.operator_meta_cost_read($1,$2,$3,$4,$5,$6) AS result", [
      input.tenantId, input.accountId, input.from, input.to, input.operator.subject, input.requestId,
    ]);
  }

  metaStatementAction(input: { action:string;tenantId:string;objectId:string|null;body:unknown;idempotencyKey:string;operator:PlatformOperatorPrincipal;requestId:string }) {
    return this.jsonFunction("SELECT app.operator_meta_statement($1,$2,$3,$4::jsonb,$5,$6,$7) AS result",[
      input.action,input.tenantId,input.objectId,JSON.stringify(input.body),input.idempotencyKey,input.operator.subject,input.requestId,
    ]);
  }

  metaStatementRead(input: { tenantId:string;accountId:string|null;id:string|null;from:string|null;to:string|null;operator:PlatformOperatorPrincipal;requestId:string }) {
    return this.jsonFunction("SELECT app.operator_meta_statement_read($1,$2,$3,$4,$5,$6,$7) AS result",[
      input.tenantId,input.accountId,input.id,input.from,input.to,input.operator.subject,input.requestId,
    ]);
  }

  async jsonFunction(sql: string, values: unknown[]) {
    const result = await this.requiredPool().query<{ result: unknown }>(
      sql,
      values,
    );
    const value = result.rows[0]?.result;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Platform operation returned no result");
    }
    return value as Record<string, unknown>;
  }

  private requiredPool() {
    if (!this.pool) {
      throw new Error(
        "PLATFORM_OPERATIONS_DATABASE_URL for the execution-only platform role is required",
      );
    }
    return this.pool;
  }
}

function boundedInteger(
  raw: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `Platform operations database pool size must be between ${minimum} and ${maximum}`,
    );
  }
  return value;
}
