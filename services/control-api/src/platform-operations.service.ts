import { uuidReplayDigests } from "./uuid-replay-digests.js";
import type { PublicSiteKind } from "@wasalx/core/public-site";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { recordMetric, type MetricName } from "@wasalx/observability";
import {
  PlatformOperationsRepository,
  type PlatformAuditFilter,
  type PlatformTenantFilter,
  type PlatformUsageWindow,
  type PublicSiteSave,
} from "./platform-operations.repository.js";
import type { ProductReleaseInput } from "@wasalx/core/product-release";
import type { PlatformOperatorPrincipal } from "./tenant-provisioning.types.js";

@Injectable()
export class PlatformOperationsService {
  constructor(private readonly repository: PlatformOperationsRepository) {}

  metaTransitionReviewList(tenantId:string,cursor:string|null,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.metaTransitionReviewList(tenantId,cursor,operator,requestId));
  }
  metaTransitionReview(tenantId:string,id:string,key:string|null,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.metaTransitionReview(tenantId,id,key,operator,requestId));
  }
  metaTransitionReviewCommand(tenantId:string,id:string,action:string,key:string,body:unknown,resolve:boolean,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.metaTransitionReviewCommand(tenantId,id,action,key,body,resolve,operator,requestId));
  }

  authorizeMetaTransition(id:string,revision:number,proof:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.authorizeMetaTransition(id,revision,proof,operator,requestId));
  }
  reviewMetaTransitionTarget(id:string,observation:string,proof:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.reviewMetaTransitionTarget(id,observation,proof,operator,requestId));
  }
  authorizeMetaTransitionCompletion(id:string,revision:number,observer:string,proof:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.authorizeMetaTransitionCompletion(id,revision,observer,proof,operator,requestId));
  }

  revokeMetaArrangement(id:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.revokeMetaArrangement(id,operator,requestId));
  }
  queueMetaFundingReadback(id:string,revision:number,key:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.queueMetaFundingReadback(id,revision,key,operator,requestId));
  }

  queueMetaFundingAttachment(id:string,revision:number,key:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.queueMetaFundingAttachment(id,revision,key,operator,requestId));
  }
  registerMetaSimulatedTerms(input:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.registerMetaSimulatedTerms(input,operator,requestId));
  }

  registerMetaSimulatedRuntime(input:unknown,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.registerMetaSimulatedRuntime(input,operator,requestId));
  }
  withdrawMetaRuntime(receiptId:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.withdrawMetaRuntime(receiptId,operator,requestId));
  }

  releases(cursor: string | null, limit: number) {
    return this.execute(() => this.repository.releases(cursor, limit));
  }
  saveStatusRecord(kind: string, id: string, expectedVersion: number | null, payload: unknown, operator: PlatformOperatorPrincipal, requestId: string) { return this.execute(() => this.repository.saveStatusRecord(kind, id, expectedVersion, payload, operator, requestId)); }
  statusSnapshot() { return this.execute(() => this.repository.statusSnapshot()); }
  workspaceVersions(cursor: string | null, limit: number) {
    return this.execute(() => this.repository.workspaceVersions(cursor, limit));
  }
  saveRelease(id: string, expectedVersion: number | null, release: ProductReleaseInput, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.execute(() => this.repository.saveRelease(id, expectedVersion, release, operator, requestId));
  }
  setReleaseState(id: string, expectedVersion: number, state: "DRAFT" | "PUBLISHED", operator: PlatformOperatorPrincipal, requestId: string) {
    return this.execute(() => this.repository.setReleaseState(id, expectedVersion, state, operator, requestId));
  }
  deleteRelease(id: string, expectedVersion: number, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.execute(() => this.repository.deleteRelease(id, expectedVersion, operator, requestId));
  }
  accessRequest(id:string,operator:PlatformOperatorPrincipal,requestId:string){ return this.execute(()=>this.repository.accessRequest(id,operator,requestId)); }
  beginAccessRequestApproval(id:string,expectedVersion:number,key:string,hash:string,operator:PlatformOperatorPrincipal,requestId:string,choices:object){ return this.execute(()=>this.repository.beginAccessRequestApproval(id,expectedVersion,key,hash,operator,requestId,choices)); }
  resumeAccessRequestApproval(id:string,version:number,operator:PlatformOperatorPrincipal,requestId:string) {
    return this.execute(()=>this.repository.resumeAccessRequestApproval(id,version,operator,requestId));
  }
  completeAccessRequestApproval(id:string,key:string,tenantId:string,operator:PlatformOperatorPrincipal,requestId:string){ return this.execute(()=>this.repository.completeAccessRequestApproval(id,key,tenantId,operator,requestId)); }
  resetAccessRequestApproval(id:string,expectedVersion:number,key:string,operator:PlatformOperatorPrincipal,requestId:string){ return this.execute(()=>this.repository.resetAccessRequestApproval(id,expectedVersion,key,operator,requestId)); }
  declineAccessRequest(id:string,expectedVersion:number,key:string,operator:PlatformOperatorPrincipal,requestId:string){ return this.execute(()=>this.repository.declineAccessRequest(id,expectedVersion,key,operator,requestId)); }

  accessRequests(filter:{open:boolean;cursorTime:string|null;cursorId:string|null},operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.accessRequests(filter,operator,requestId));
  }
  setAccessRequestState(id:string,expectedVersion:number,state:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.setAccessRequestState(id,expectedVersion,state,operator,requestId));
  }
  deleteAccessRequest(id:string,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.deleteAccessRequest(id,operator,requestId));
  }

  publicSite(){return this.execute(()=>this.repository.publicSite());}
  publicSiteHistory(kind:PublicSiteKind,before:number|null){return this.execute(()=>this.repository.publicSiteHistory(kind,before));}
  publicSiteVersion(kind:PublicSiteKind,version:number){return this.execute(()=>this.repository.publicSiteVersion(kind,version));}
  savePublicSite(input:PublicSiteSave,operator:PlatformOperatorPrincipal,requestId:string){
    return this.execute(()=>this.repository.savePublicSite(input,operator,requestId));
  }

  health(operator: PlatformOperatorPrincipal, requestId: string) {
    return this.execute(() => this.repository.health(operator, requestId));
  }

  overview(operator: PlatformOperatorPrincipal, requestId: string) {
    return this.execute(() => this.repository.overview(operator, requestId));
  }

  audit(filter: PlatformAuditFilter, operator: PlatformOperatorPrincipal, requestId: string) {
    return this.execute(() => this.repository.audit(filter, operator, requestId));
  }
  verifyPlatformAuditChain() { return this.execute(() => this.repository.verifyPlatformAuditChain()); }

  tenants(
    filter: PlatformTenantFilter,
    operator: PlatformOperatorPrincipal,
    requestId: string,
  ) {
    return this.execute(() =>
      this.repository.tenants(filter, operator, requestId),
    );
  }

  usage(
    window: PlatformUsageWindow,
    operator: PlatformOperatorPrincipal,
    requestId: string,
  ) {
    return this.execute(() => this.repository.usage(window, operator, requestId));
  }

  rates(operator: PlatformOperatorPrincipal, requestId: string) {
    return this.execute(() => this.repository.rates(operator, requestId));
  }

  async setQuota(input: {
    tenantId: string;
    meter: string;
    period: string;
    softLimit: string;
    hardLimit?: string;
    expectedVersion?: number;
    idempotencyKey: string;
    operator: PlatformOperatorPrincipal;
    requestId: string;
  }) {
    const [requestSha256, legacyRequestSha256] = uuidReplayDigests(
      (tenantId) => operationHash({
        action: "SET_QUOTA", tenantId, meter: input.meter, period: input.period,
        softLimit: input.softLimit, hardLimit: input.hardLimit ?? null,
        expectedVersion: input.expectedVersion ?? null,
      }), input.tenantId,
    );
    const result = await this.execute(() =>
      this.repository.setQuota({ ...input, requestSha256, legacyRequestSha256 }),
    );
    safeMetric("wasalx_platform_quota_changes_total", 1, {
      meter: input.meter.toLowerCase(),
      period: input.period.toLowerCase(),
    });
    return result;
  }

  async setRate(input: {
    meter: string;
    unitPriceMicros: number;
    currency: string;
    effectiveFrom: string;
    idempotencyKey: string;
    operator: PlatformOperatorPrincipal;
    requestId: string;
  }) {
    const result = await this.execute(() =>
      this.repository.setRate({
        ...input,
        requestSha256: operationHash({
          action: "CREATE_RATE",
          meter: input.meter,
          unitPriceMicros: input.unitPriceMicros,
          currency: input.currency,
          effectiveFrom: input.effectiveFrom,
        }),
      }),
    );
    safeMetric("wasalx_platform_meter_rate_changes_total", 1, {
      meter: input.meter.toLowerCase(),
      currency: input.currency.toLowerCase(),
    });
    return result;
  }

  private async execute<T>(operation: () => Promise<T>) {
    if (!this.repository.isConfigured()) {
      throw new ServiceUnavailableException(
        "The least-privilege platform operations database role is not configured",
      );
    }
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      const code = errorCode(error);
      if (code === "WX403") throw new ForbiddenException("Platform operation is not permitted");
      if (["23505", "40001", "55000"].includes(code)) {
        throw new ConflictException(
          "The platform configuration changed or the idempotency key was reused",
        );
      }
      if (code === "22008") {
        throw new BadRequestException("The effective date has passed");
      }
      if (code === "P0002") {
        throw new NotFoundException("The requested record was not found");
      }
      throw new ServiceUnavailableException(
        "The platform operations service is temporarily unavailable",
      );
    }
  }
}

export function operationHash(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  throw new Error("Unsupported platform operation input");
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : "";
}

function safeMetric(
  name: MetricName,
  value: number,
  attributes: Record<string, string>,
) {
  try {
    recordMetric(name, value, attributes);
  } catch {
    // The platform mutation is already durable. Telemetry cannot make it retry.
  }
}
