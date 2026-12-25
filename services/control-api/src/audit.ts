import type { PoolClient } from "pg";
import type { Principal } from "./types.js";

export async function appendAudit(client:PoolClient,principal:Principal,input:{action:string;targetType:string;targetId:string;requestId:string;previousValue?:unknown;newValue?:unknown}){
  await client.query("INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,previous_value,new_value,request_id) VALUES ($1,'USER',$2,$3,$4,$5,$6,$7,$8)",[principal.tenantId,principal.userId,input.action,input.targetType,input.targetId,input.previousValue??null,input.newValue??null,input.requestId]);
}

/** Records a receipted operation once, so checking its receipt again adds no second entry. */
export async function appendOperationAudit(client:PoolClient,principal:Principal,input:{action:string;targetType:string;targetId:string;requestId:string;newValue:{operation_id:string}&Record<string,unknown>}){
  await client.query(`INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    SELECT $1::uuid,'USER',$2::text,$3::text,$4::text,$5::text,$6::jsonb,$7::text
     WHERE NOT EXISTS (SELECT 1 FROM audit_events WHERE tenant_id=$1::uuid AND target_type=$4::text AND target_id=$5::text
       AND actor_id=$2::text AND action=$3::text AND new_value->>'operation_id'=$8::text)`,
    [principal.tenantId,principal.userId,input.action,input.targetType,input.targetId,input.newValue,input.requestId,input.newValue.operation_id]);
}
