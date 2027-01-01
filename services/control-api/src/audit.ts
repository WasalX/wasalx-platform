import type { PoolClient } from "pg";
import type { Principal } from "./types.js";
import { recordStructuredLog } from "@wasalx/observability";

export type AuditOutcome = "SUCCESS" | "DENIED" | "FAILED";
export type AuditRequest = {
  id?: string | number;
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
};
export type AuditMetadata = {
  traceId: string;
  clientIp: string | null;
  userAgent: string | null;
  outcome: AuditOutcome;
  failureCode: string | null;
  eventSource: string;
  impersonatorSubject: string | null;
};

type AuditInput = {
  actorType?: string;
  actorId?: string;
  action: string;
  targetType: string;
  targetId: string;
  requestId: string;
  previousValue?: unknown;
  newValue?: unknown;
  metadata?: Partial<AuditMetadata>;
};

const CONTROL = /[\p{Cc}\p{Cf}]/u;
const IPV4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/u;

/** Extracts only bounded, redacted request metadata suitable for durable audit storage. */
export function auditRequestMetadata(request: AuditRequest | undefined, eventSource = "control_api"): AuditMetadata {
  const headers = request?.headers ?? {};
  const rawUserAgent = headerValue(headers, "user-agent");
  return {
    traceId: boundedText(request?.id === undefined ? "unknown" : String(request.id), 255),
    clientIp: redactClientIp(request?.ip),
    userAgent: rawUserAgent ? boundedText(rawUserAgent, 512) : null,
    outcome: "SUCCESS",
    failureCode: null,
    eventSource: boundedText(eventSource, 100),
    impersonatorSubject: null,
  };
}

export function redactClientIp(value: string | undefined): string | null {
  if (!value || CONTROL.test(value)) return null;
  const ipv4 = IPV4.exec(value);
  if (ipv4 && ipv4.slice(1).every((part) => Number(part) <= 255)) return `${ipv4[1]}.${ipv4[2]}.${ipv4[3]}.0/24`;
  if (value.includes(":")) {
    const address = value.split("%", 1)[0]!.toLowerCase();
    const groups = address.split("::");
    const left = groups[0] ? groups[0]!.split(":") : [];
    const right = groups[1] ? groups[1]!.split(":") : [];
    const expanded = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
    if (expanded.length === 8 && expanded.every((part) => /^[0-9a-f]{1,4}$/u.test(part))) return `${expanded.slice(0, 4).join(":")}::/64`;
  }
  return null;
}

export async function appendAudit(client:PoolClient,principal:Principal,input:AuditInput){
  const actorType=input.actorType??"USER";
  const actorId=input.actorId??principal.userId;
  // Keep the established USER statement shape for existing callers and query-bound tests.
  if(actorType==="USER"&&actorId===principal.userId){
    if(!input.metadata){
      await client.query("INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id) VALUES ($1,'USER',$2,$3,$4,$5,$6,$7,$8)",[principal.tenantId,principal.userId,input.action,input.targetType,input.targetId,input.previousValue??null,input.newValue??null,input.requestId]);
      return;
    }
    const metadata={...auditRequestMetadata(undefined),...input.metadata};
    await client.query(`INSERT INTO audit_events
      (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id,
       trace_id,client_ip,user_agent,outcome,failure_code,event_source,impersonator_subject)
      VALUES ($1,'USER',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,[
      principal.tenantId,principal.userId,input.action,input.targetType,input.targetId,input.previousValue??null,input.newValue??null,input.requestId,
      metadata.traceId,metadata.clientIp,metadata.userAgent,metadata.outcome,metadata.failureCode,metadata.eventSource,metadata.impersonatorSubject,
    ]);
    return;
  }
  await appendAuditEvent(client,{...input,tenantId:principal.tenantId,actorType,actorId});
}

export async function appendAuditEvent(client: PoolClient, input: AuditInput & {
  tenantId: string;
  actorType: string;
  actorId: string;
}) {
  const metadata = { ...auditRequestMetadata(undefined), ...input.metadata };
  await client.query(`INSERT INTO audit_events
    (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id,
     trace_id,client_ip,user_agent,outcome,failure_code,event_source,impersonator_subject)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,[
    input.tenantId,input.actorType,input.actorId,input.action,input.targetType,input.targetId,input.previousValue??null,input.newValue??null,input.requestId,
    metadata.traceId,metadata.clientIp,metadata.userAgent,metadata.outcome,metadata.failureCode,metadata.eventSource,metadata.impersonatorSubject,
  ]);
}

export async function appendSecurityAudit(client:PoolClient,input:{tenantId:string;actorType:string;actorId:string;action:string;targetType?:string;targetId?:string;requestId:string;metadata:AuditMetadata;newValue?:unknown}) {
  const metadata = input.metadata;
  await client.query(`INSERT INTO audit_events
    (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id,
     trace_id,client_ip,user_agent,outcome,failure_code,event_source,impersonator_subject)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,[
    input.tenantId,input.actorType,input.actorId,input.action,input.targetType??"security",input.targetId??input.tenantId,input.newValue??null,input.requestId,
    metadata.traceId,metadata.clientIp,metadata.userAgent,metadata.outcome,metadata.failureCode,metadata.eventSource,metadata.impersonatorSubject,
  ]);
}

/** Pass the resolved roles by reference, outside the serializable audit event. */
export async function recordPlatformSecurityEventBestEffort(
  sink: { recordPlatformSecurityAudit(input: PlatformSecurityAuditInput, roles?: string[]): Promise<void> },
  request: (AuditRequest & { platformOperator?: { roles: string[] } }) | undefined,
  input: Omit<PlatformSecurityAuditInput, "metadata" | "requestId"> & { requestId?: string; metadata?: Partial<AuditMetadata> },
) {
  try {
    const metadata = { ...auditRequestMetadata(request), ...input.metadata } as AuditMetadata;
    await sink.recordPlatformSecurityAudit(
      { ...input, requestId: input.requestId ?? metadata.traceId, metadata },
      request?.platformOperator?.roles,
    );
  } catch (error) {
    recordStructuredLog("error", "audit.security_write_failed", {
      action: input.action,
      failure_code: error instanceof Error ? error.name : "unknown",
    });
  }
}

export async function recordSecurityEventBestEffort(
  database: { withTenant<T>(tenantId: string, operation: (client: PoolClient) => Promise<T>): Promise<T>; recordPlatformSecurityAudit(input: PlatformSecurityAuditInput): Promise<void> },
  request: AuditRequest | undefined,
  input: Omit<PlatformSecurityAuditInput, "metadata" | "requestId"> & { tenantId?: string; requestId?: string; metadata?: Partial<AuditMetadata> },
) {
  try {
    await recordSecurityEvent(database, request, input);
  } catch (error) {
    recordStructuredLog("error", "audit.security_write_failed", {
      action: input.action,
      failure_code: error instanceof Error ? error.name : "unknown",
    });
  }
}

export async function recordSecurityEvent(
  database: { withTenant<T>(tenantId: string, operation: (client: PoolClient) => Promise<T>): Promise<T>; recordPlatformSecurityAudit(input: PlatformSecurityAuditInput): Promise<void> },
  request: AuditRequest | undefined,
  input: Omit<PlatformSecurityAuditInput, "metadata" | "requestId"> & { tenantId?: string; requestId?: string; metadata?: Partial<AuditMetadata> },
) {
  const metadata = { ...auditRequestMetadata(request), ...input.metadata };
  const requestId = input.requestId ?? metadata.traceId;
  if (input.tenantId && isUuid(input.tenantId)) {
    await database.withTenant(input.tenantId, (client) => appendSecurityAudit(client, {
      tenantId: input.tenantId!, actorType: input.actorType, actorId: input.actorId, action: input.action,
      targetType: input.targetType, targetId: input.targetId, requestId, metadata, newValue: input.newValue,
    }));
    return;
  }
  await database.recordPlatformSecurityAudit({ ...input, requestId, metadata });
}

export type PlatformSecurityAuditInput = {
  actorType: string;
  actorId: string;
  action: string;
  targetType?: string;
  targetId?: string;
  requestId: string;
  metadata: AuditMetadata;
  newValue?: unknown;
};

/** The database derives attribution and the failure code from the permitted denial. */
export function platformDenialParameters({ action, requestId, metadata }: PlatformSecurityAuditInput) {
  if (metadata.outcome !== "DENIED") throw new Error("Expected a security denial");
  return [action, requestId, metadata.traceId, metadata.clientIp, metadata.userAgent];
}

/** Records a receipted operation once, so checking its receipt again adds no second entry. */
export async function appendOperationAudit(client:PoolClient,principal:Principal,input:{action:string;targetType:string;targetId:string;requestId:string;newValue:{operation_id:string}&Record<string,unknown>}){
  await client.query(`INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    SELECT $1::uuid,'USER',$2::text,$3::text,$4::text,$5::text,$6::jsonb,$7::text
     WHERE NOT EXISTS (SELECT 1 FROM audit_events WHERE tenant_id=$1::uuid AND target_type=$4::text AND target_id=$5::text
       AND actor_id=$2::text AND action=$3::text AND new_value->>'operation_id'=$8::text)`,
    [principal.tenantId,principal.userId,input.action,input.targetType,input.targetId,input.newValue,input.requestId,input.newValue.operation_id]);
}

function headerValue(headers: AuditRequest["headers"], name: string) {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}
function boundedText(value: string, max: number) { return value.replace(CONTROL, "").slice(0, max) || "unknown"; }
function isUuid(value: string) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value); }
