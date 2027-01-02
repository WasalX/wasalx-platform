import type { AccessRequestInput } from "@wasalx/core/access-request";
import { ConflictException, Injectable, NotFoundException, OnModuleDestroy } from "@nestjs/common";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { metaDirectIdentityChangeEvidence,metaDirectTransitionEvidence } from "@wasalx/core/meta-direct-identity";
import type { SignInChange } from "./identity-accounts.service.js";
import { acceptCoexistence, type CoexistenceIngressInput } from "./meta-coexistence-ingress.js";
import type { MetaRoutingEvidence } from "@wasalx/core/meta-routing";
import { resolveMetaTestStatusRecipientLink, type MetaTestRecipientLink } from "@wasalx/core/meta-test-recipient-link";
import { parseWahaTestRecipientAllowlist } from "@wasalx/core/waha-test-recipient-scope";
import type { TenantRole } from "@wasalx/core/tenant-permissions";
import { setMetaTestPhoneTransaction } from "@wasalx/core/meta-test-phone-policy";
import type { parseMetaMarketingPreferences } from "@wasalx/core/meta-marketing-preferences";
import { platformDenialParameters, type PlatformSecurityAuditInput } from "./audit.js";

/** A plan's blocking limit, raised by app.enforce_billing_limit wherever one more item is added. */
function planLimitError(error:unknown){
  if(!error||typeof error!=="object"||!("code" in error)||error.code!=="WX402")return undefined;
  return new ConflictException({statusCode:409,error:"Conflict",code:"PLAN_LIMIT_REACHED",message:"The plan limit is reached. Change the plan or remove something first.",limit:"detail" in error?error.detail:undefined});
}

/** Same limit as one statement, so a waiting request and a running one fail alike. */
const POOL_WAIT_MS=15_000;

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly pool:Pool;
  constructor(){const connectionString=process.env.DATABASE_URL;if(!connectionString)throw new Error("DATABASE_URL is required");this.pool=new Pool({connectionString,/* Compiling plans costs more than these short reads take. */options:"-c jit=off",max:Number(process.env.DATABASE_POOL_SIZE??20),/* Fail a request the busy pool cannot serve, instead of queueing it forever. */connectionTimeoutMillis:POOL_WAIT_MS,statement_timeout:15_000,application_name:"wasalx-control-api"})}
  async withTenant<T>(tenantId:string,operation:(client:PoolClient)=>Promise<T>){
    const client=await this.pool.connect();
    let broken:Error|undefined;
    try{
      await client.query("BEGIN");
      await setMetaTestPhoneTransaction(client,tenantId);
      const result=await operation(client);
      await client.query("COMMIT");
      return result;
    }catch(error){
      // A connection that cannot roll back may still hold this tenant's transaction: never reuse it, and report the first error.
      await client.query("ROLLBACK").catch((failure:Error)=>{broken=failure});
      throw planLimitError(error)??error;
    }finally{client.release(broken)}
  }
  async ready(){const result=await this.pool.query<{ok:number}>("SELECT 1 AS ok");return result.rows[0]?.ok===1}
  async verifyAuditChain(tenantId: string) { return (await this.withTenant(tenantId, client => client.query<{ result: Record<string, unknown> }>("SELECT app.verify_audit_chain($1) AS result", [tenantId]))).rows[0]?.result ?? { valid: false, reason: "AUDIT_CHAIN_UNAVAILABLE" }; }
  async recordPlatformSecurityAudit(input: PlatformSecurityAuditInput) {
    await this.pool.query(
      "SELECT app.record_api_denial($1,$2,$3,$4,$5)",
      platformDenialParameters(input),
    );
  }
  async pendingNativeMembershipTenants(){return(await this.pool.query<{tenant_id:string}>("SELECT app.pending_native_membership_tenants() AS tenant_id")).rows.map(row=>row.tenant_id)}
  async pendingInvitationTeamTenants() {
    const result = await this.pool.query<{ tenant_id: string }>("SELECT app.pending_invitation_team_tenants() AS tenant_id");
    return result.rows.map((row) => row.tenant_id);
  }
  async pendingNotificationTenants() {
    const result = await this.pool.query<{ tenant_id: string }>("SELECT app.pending_notification_tenants() AS tenant_id");
    return result.rows.map((row) => row.tenant_id);
  }
  /** How far the identity provider's history has been copied into the audit log. */
  async signInHistoryRecordedThrough() {
    const { rows } = await this.pool.query<{ recorded_through: Date }>("SELECT recorded_through FROM sign_in_history_cursor");
    return rows[0]?.recorded_through;
  }
  async closedCompanySignIns() {
    const { rows } = await this.pool.query<{ tenant_id: string }>("SELECT app.closed_company_sign_ins() AS tenant_id");
    return rows.map((row) => row.tenant_id);
  }
  async forgetClosedCompanySignIn(tenantId: string) {
    await this.pool.query("SELECT app.forget_closed_company_sign_in($1)", [tenantId]);
  }
  async recordSignInChanges(changes: SignInChange[]) {
    await this.pool.query("SELECT app.record_sign_in_changes($1::jsonb)", [JSON.stringify(changes)]);
  }
  async pendingNativeRoutingTenants(){return(await this.pool.query<{tenant_id:string}>("SELECT app.pending_native_routing_tenants() AS tenant_id")).rows.map(row=>row.tenant_id)}
  async pendingHelpDeskTimeZoneTenants(){return(await this.pool.query<{tenant_id:string}>("SELECT app.pending_help_desk_time_zone_tenants() AS tenant_id")).rows.map(row=>row.tenant_id)}
  async dueZammadHealthChecks(seen: string[], intervalSeconds: number, pageSize: number) {
    return (await this.pool.query<{ tenant_id: string; instance_id: string }>(
      "SELECT * FROM app.next_zammad_health_checks($1,$2,$3)",
      [seen, intervalSeconds, pageSize],
    )).rows;
  }
  async receiveMetaDeletionReceipt(input:{appId:string;subjectDigest:string;payloadSha256:string;verificationKeyFingerprint:string;locator:string;issuedAt:number;expires?:number;maxAgeSeconds:number;retentionDays:number}) {
    const result=await this.pool.query<{result:{locator:string}}>("SELECT app.accept_meta_deletion_receipt($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",[input.appId,input.subjectDigest,input.payloadSha256,input.verificationKeyFingerprint,input.locator,input.issuedAt,input.expires??null,input.maxAgeSeconds,input.retentionDays]);
    if(!result.rows[0]?.result?.locator)throw new Error("Deletion receipt is unavailable");return result.rows[0].result;
  }
  async metaDeletionReceiptStatus(locator:string) {
    const result=await this.pool.query<{result:{state:string;reason?:string;receivedAt?:string;refusalPolicyUrl?:string|null}}>("SELECT app.meta_deletion_receipt_status($1) AS result",[locator]);
    return result.rows[0]?.result??{state:"UNAVAILABLE"};
  }
  async submitAccessRequest(input:AccessRequestInput, audit:{ requestId: string; traceId: string }){await this.pool.query("SELECT app.submit_access_request($1,$2,$3,$4,$5,$6,$7,$8,$9)",[input.fullName,input.email,input.organization,input.teamSize,input.message,input.locale,audit.requestId,audit.traceId,"SUCCESS"])}
  async purgeAccessRequests(){await this.pool.query("SELECT app.purge_access_requests()")}
  async publicSite(){return(await this.pool.query<{site:Record<string,unknown>}>("SELECT app.public_site() AS site")).rows[0]!.site}
  async publicMessagingState(){return(await this.pool.query<{state:string}>("SELECT app.public_messaging_state() AS state")).rows[0]?.state??"unknown"}
  async publicStatusOverview(){return(await this.pool.query<{result:Record<string,unknown>}>("SELECT app.public_status_overview() AS result")).rows[0]?.result}
  async tenantStatusNotices(tenantId:string,userId:string,cursor:string|null,limit:number){return this.withTenant(tenantId,async client=>(await client.query<{result:Record<string,unknown>}>("SELECT app.tenant_status_notices($1,$2,$3) AS result",[userId,cursor,limit])).rows[0]?.result??{items:[],nextCursor:null})}
  async acknowledgeStatusNotice(tenantId:string,userId:string,noticeId:string){return this.withTenant(tenantId,async client=>(await client.query<{result:Record<string,unknown>}>("SELECT app.acknowledge_status_notice($1,$2) AS result",[noticeId,userId])).rows[0]!.result)}
  async rows<T extends QueryResultRow>(tenantId:string,sql:string,values:unknown[]=[]){return this.withTenant(tenantId,async(client)=>(await client.query<T>(sql,values)).rows)}
  async resolveApiKey(digest:string){const result=await this.pool.query<{tenant_id:string;api_key_id:string;scopes:string[];touch_due:boolean;rate_limit_per_minute:number|null}>("SELECT * FROM app.resolve_api_key($1)",[digest]);return result.rows[0]??null}
  async recordApiKeyUsage(tenantId:string,keyId:string,kind:"request"|"error"|"quota"){
    const column={request:"request_count",error:"error_count",quota:"quota_exceeded_count"}[kind];
    await this.rows(tenantId,`UPDATE api_keys SET ${column}=${column}+1 WHERE tenant_id=$1 AND id=$2`,[tenantId,keyId]);
  }
  async acceptTenantInvitation(input:{tokenHash:string;oidcSubject:string;email:string;displayName:string}){
    const result=await this.pool.query<{
      tenant_id:string;tenant_name:string;tenant_slug:string;user_id:string;membership_role:string;
    }>("SELECT * FROM app.accept_tenant_invitation($1,$2,$3,$4)",[
      input.tokenHash,input.oidcSubject,input.email,input.displayName,
    ]);
    return result.rows[0]??null;
  }
  async previewTenantInvitation(tokenHash:string){
    const result=await this.pool.query<{invited_email:string;invited_name:string|null;tenant_name:string}>(
      "SELECT * FROM app.preview_tenant_invitation($1)",[tokenHash],
    );
    return result.rows[0]??null;
  }
  /** Audits and locks the invitation while `create` runs; a failure leaves neither. */
  async withInvitationAccount<T>(tokenHash:string,create:(email:string)=>Promise<T>){
    const client=await this.pool.connect();
    let broken:Error|undefined;
    try{
      await client.query("BEGIN");
      const {rows}=await client.query<{invited_email:string}>("SELECT * FROM app.begin_invitation_account($1)",[tokenHash]);
      const result=await create(rows[0]!.invited_email);
      await client.query("COMMIT");
      return result;
    }catch(error){
      await client.query("ROLLBACK").catch((failure:Error)=>{broken=failure});
      throw error;
    }finally{
      client.release(broken);
    }
  }
  async resolveWahaWebhookRoute(routeHash:string){const result=await this.pool.query<WebhookRoute>("SELECT * FROM app.resolve_waha_webhook_route($1)",[routeHash]);return result.rows[0]??null}
  async resolveMessagingWebhookRoute(provider:string,routeHash:string){
    const result=await this.pool.query<MessagingWebhookRoute>(
      "SELECT * FROM app.resolve_messaging_webhook_route($1,$2)",[provider,routeHash],
    );
    return result.rows[0]??null;
  }
  async resolveMetaWebhookRoute(externalKey:string){const result=await this.pool.query<WebhookRoute>("SELECT * FROM app.resolve_meta_webhook_route($1)",[externalKey]);return result.rows[0]??null}
  async metaTestStatusRecipientLink(route:WebhookRoute,status:Record<string,unknown>,appId=process.env.META_APP_ID??""){
    return this.withTenant(route.tenant_id,client=>resolveMetaTestStatusRecipientLink(client,{
      tenantId:route.tenant_id,connectionId:route.connection_id,appId,
      scope:parseWahaTestRecipientAllowlist(process.env.WASALX_TEST_RECIPIENT_ALLOWLIST),status,
    }));
  }
  async resolveMetaWebhookApp(appId:string){
    const row=(await this.pool.query<{app_id:string;secret_reference:string;verify_token_reference:string;enabled:boolean}>("SELECT * FROM app.resolve_meta_webhook_app($1)",[appId])).rows[0];
    return row?{appId:row.app_id,secretReference:row.secret_reference,verifyTokenReference:row.verify_token_reference,enabled:row.enabled}:null;
  }
  async resolveMetaWebhookAppBySecretReference(reference:string){
    const row=(await this.pool.query<{app_id:string;secret_reference:string;verify_token_reference:string;enabled:boolean}>("SELECT * FROM app.resolve_meta_webhook_app_by_secret_reference($1)",[reference])).rows[0];
    return row?{appId:row.app_id,secretReference:row.secret_reference,verifyTokenReference:row.verify_token_reference,enabled:row.enabled}:null;
  }
  async resolveMetaIdentityWebhookRoute(externalKey:string){const result=await this.pool.query<WebhookRoute>("SELECT * FROM app.resolve_meta_identity_webhook_route($1)",[externalKey]);return result.rows[0]??null}
  async acceptMetaCoexistenceEvent(route: WebhookRoute, input: CoexistenceIngressInput, verifiedAppId?: string) {
    return this.withTenant(route.tenant_id, client => acceptCoexistence(client, route, input, verifiedAppId));
  }
  async resolveClientRoutingWebhookRoute(routeHash:string){const result=await this.pool.query<ClientRoutingWebhookRoute>("SELECT * FROM app.resolve_client_routing_webhook_route($1)",[routeHash]);return result.rows[0]??null}
  async enqueueClientRoutingWebhook(route:ClientRoutingWebhookRoute,eventSha256:string){return this.withTenant(route.tenant_id,async client=>(await client.query<{job_id:string;duplicate:boolean}>("SELECT * FROM app.enqueue_client_routing_webhook_sync($1,$2)",[route.source_state_id,eventSha256])).rows[0]!) }
  async resolveOidcMemberships(
    subject: string,
    after: string | null,
    afterNameSha256: string | null,
    requestedTenant: string | null,
    currentTenant: string | null,
  ) {
    const result = await this.pool.query<OidcMembership>(
      "SELECT * FROM app.resolve_oidc_memberships($1, $2, $3, $4, $5)",
      [subject, after, afterNameSha256, requestedTenant, currentTenant],
    );
    return result.rows;
  }
  /** The workspace whose company sign-in serves this verified email domain. */
  async companySignInWorkspace(domain: string) {
    const { rows } = await this.pool.query<{ id: string | null }>("SELECT app.company_sign_in_workspace($1) AS id", [domain]);
    return rows[0]?.id ?? null;
  }
  /** Use the same active provider as routing. A session cannot predate the current DNS proof. */
  async companySignInProtocol(tenantId: string, domain: string, authenticatedAt: number, binding: string | undefined) {
    const [provider] = await this.rows<{ protocol: "oidc" | "saml"; generation: string }>(tenantId,
      `SELECT p.protocol,extract(epoch FROM p.created_at)::text AS generation FROM tenant_sign_in_providers p
       JOIN tenant_sign_in_domains d ON d.tenant_id=p.tenant_id
       WHERE p.tenant_id=$1 AND p.tenant_id=app.company_sign_in_workspace($2) AND d.domain=$2
         AND date_trunc('second', GREATEST(d.verified_at,p.created_at)) <= to_timestamp($3)`,
      [tenantId, domain, authenticatedAt]);
    return provider && binding === `${provider.protocol}:${provider.generation}` ? provider.protocol : null;
  }
  /** Whether an identity still has an active membership in any workspace. */
  async hasActiveMembership(subject: string) {
    const { rows } = await this.pool.query<{ active: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM app.resolve_oidc_memberships($1)) AS active",
      [subject],
    );
    return rows[0]?.active === true;
  }
  async claimIdentityOffboarding(limit = 20) {
    const { rows } = await this.pool.query<{
      subject: string; user_id: string; attempts: number; max_attempts: number;
      claim_token: string;
    }>(
      `WITH exhausted AS (
         UPDATE identity_offboarding_jobs
            SET state='FAILED_TERMINAL', lease_until=NULL, claim_token=NULL,
                completed_at=COALESCE(completed_at,now()),
                last_error_code=COALESCE(last_error_code,'MAX_ATTEMPTS_EXHAUSTED'),
                updated_at=now()
          WHERE ((state IN ('PENDING','FAILED_RETRYABLE') AND available_at<=now())
             OR (state='PROCESSING' AND lease_until<now()))
            AND attempts>=max_attempts
          RETURNING subject
       ), next AS (
         SELECT subject FROM identity_offboarding_jobs
          WHERE (((state IN ('PENDING','FAILED_RETRYABLE') AND available_at<=now())
             OR (state='PROCESSING' AND lease_until<now()))
            AND attempts<max_attempts)
          ORDER BY available_at,subject FOR UPDATE SKIP LOCKED LIMIT $1
       )
       UPDATE identity_offboarding_jobs job
          SET state='PROCESSING', attempts=job.attempts+1,
              lease_until=now()+interval '5 minutes', claim_token=gen_random_uuid(), updated_at=now()
         FROM next WHERE job.subject=next.subject
        RETURNING job.subject,job.user_id,job.attempts,job.max_attempts,job.claim_token`, [limit]);
    return rows;
  }
  async completeIdentityOffboarding(subject: string, claimToken: string) {
    const result = await this.pool.query(`UPDATE identity_offboarding_jobs SET state='SUCCEEDED', lease_until=NULL, claim_token=NULL, completed_at=now(), updated_at=now() WHERE subject=$1 AND claim_token=$2 AND state='PROCESSING' AND lease_until>now()`, [subject, claimToken]);
    return result.rowCount === 1;
  }
  async cancelIdentityOffboarding(subject: string, claimToken: string) {
    const result = await this.pool.query(`UPDATE identity_offboarding_jobs SET state='SUCCEEDED', lease_until=NULL, claim_token=NULL, completed_at=now(), last_error_code='ACTIVE_MEMBERSHIP', updated_at=now() WHERE subject=$1 AND claim_token=$2 AND state='PROCESSING' AND lease_until>now()`, [subject, claimToken]);
    return result.rowCount === 1;
  }
  async failIdentityOffboarding(subject: string, claimToken: string, errorCode: string) {
    const { rows } = await this.pool.query<{
      state: 'FAILED_RETRYABLE' | 'FAILED_TERMINAL'; attempts: number;
      max_attempts: number; last_error_code: string | null;
    }>(
      `UPDATE identity_offboarding_jobs
          SET state=CASE WHEN attempts>=max_attempts THEN 'FAILED_TERMINAL' ELSE 'FAILED_RETRYABLE' END,
              lease_until=NULL, claim_token=NULL,
              available_at=CASE WHEN attempts>=max_attempts THEN available_at
                ELSE now()+make_interval(secs => LEAST(3600, GREATEST(30, attempts*30))) END,
              completed_at=CASE WHEN attempts>=max_attempts THEN COALESCE(completed_at,now()) ELSE completed_at END,
              last_error_code=$3, updated_at=now()
        WHERE subject=$1 AND claim_token=$2 AND state='PROCESSING' AND lease_until>now()
        RETURNING state,attempts,max_attempts,last_error_code`,
      [subject, claimToken, errorCode.slice(0, 120)],
    );
    return rows[0] ?? null;
  }
  /** Which of these workspaces require this person to use company sign-in. */
  async companySignInRequired(subject: string, tenantIds: string[]) {
    const { rows } = await this.pool.query<{ id: string }>(
      "SELECT DISTINCT app.company_sign_in_required($1,$2::uuid[]) AS id", [subject, tenantIds]);
    return rows.map(({ id }) => id);
  }
  async acceptWebhookEvent(route:WebhookRoute,input:WebhookEventInput,verifiedAppId?:string){return this.withTenant(route.tenant_id,async client=>{
    const identitySafety=route.provider==="META"&&input.eventType==="messages"?metaDirectIdentityChangeEvidence(input.payload,input.payloadSha256):null;
    // Tenant, event, connection, route and session locks, in that order, in one round trip.
    const admission=(await client.query<WebhookAdmission>("SELECT * FROM app.begin_webhook_admission($1,$2,$3,$4,$5,$6,$7,$8)",[
      route.connection_id,route.provider,input.providerEventId,route.hmac_secret_reference,input.routeKey,input.providerSessionKey,
      verifiedAppId??null,identitySafety!==null])).rows[0];
    const decision=await decideWebhookAdmission(client,route,input,admission,identitySafety,verifiedAppId);
    if("duplicate" in decision)return decision;
    const {metaDirectAsset,identityChange,transition,routingEvidence}=decision,preference=input.marketingPreference;
    const inserted=await client.query<{id:string}>("INSERT INTO event_inbox (tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at,meta_direct_asset,meta_direct_identity_change,meta_direct_identity_transition,meta_routing_evidence,meta_webhook_app_id,processed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $12::boolean THEN 'PROCESSED' ELSE 'ACCEPTED' END,clock_timestamp(),$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$13,CASE WHEN $12::boolean THEN clock_timestamp() END) ON CONFLICT (provider,connection_id,provider_event_id_sha256) DO NOTHING RETURNING id",[route.tenant_id,route.connection_id,route.provider,input.providerEventId,input.eventType,input.payload,input.payloadSha256,metaDirectAsset,identityChange,transition,routingEvidence,Boolean(preference),verifiedAppId??null]);
    if(!inserted.rows[0]){
      const raced=(await client.query<{id:string;event_type:string;payload_sha256:string}>("SELECT id,event_type,payload_sha256 FROM event_inbox WHERE tenant_id=$1 AND connection_id=$2 AND provider=$3 AND provider_event_id_sha256=app.webhook_event_id_sha256($1,$2,$3,$4)",[route.tenant_id,route.connection_id,route.provider,input.providerEventId])).rows[0];
      if(raced&&raced.event_type===input.eventType&&raced.payload_sha256===input.payloadSha256)return{id:raced.id,duplicate:true};
      throw new ConflictException("Webhook event admission conflicted with another request");
    }
    if(preference)await client.query(
      "SELECT app.record_whatsapp_marketing_preference($1,$2,$3,$4,'PREFERENCE_WEBHOOK',$5,$6)",
      [preference.phone,preference.bsuid,preference.optedOut,preference.observedAt,route.connection_id,inserted.rows[0].id]);
    // "Last heard from" is shown to people; writing it at most every five seconds keeps the busy connection row small.
    if(admission?.heartbeat_due)await client.query("UPDATE connections SET last_provider_event_at=clock_timestamp(),updated_at=now() WHERE tenant_id=$1 AND id=$2",[route.tenant_id,route.connection_id]);
    return{id:inserted.rows[0].id,duplicate:false};
  })}
  /**
   * Admits consecutive events of one connection in one transaction, with the outcome of admitting them one by one:
   * it stops at the first event it must refuse, keeps the ones before it and returns that refusal.
   */
  async acceptWebhookEvents(route:WebhookRoute,inputs:WebhookEventInput[],verifiedAppId?:string):Promise<WebhookBatchOutcome>{
    let storing=false;
    const first=inputs[0];
    if(inputs.length>1&&first&&inputs.every(input=>joinsWebhookBatch(route,input)
      &&input.routeKey===first.routeKey&&input.providerSessionKey===first.providerSessionKey))try{
      return await this.withTenant(route.tenant_id,async client=>{
        const admissions=(await client.query<WebhookAdmission&{event_position:number|null}>("SELECT * FROM app.begin_webhook_admission_batch($1,$2,$3,$4,$5,$6,$7)",[
          route.connection_id,route.provider,inputs.map(input=>input.providerEventId),route.hmac_secret_reference,first.routeKey,first.providerSessionKey,verifiedAppId??null])).rows;
        const stored=new Map(admissions.map(row=>[row.event_position,row])),shared=stored.get(null);
        const accepted:Array<{id:string;duplicate:boolean}>=[],added=new Map<string,WebhookEventInput>(),rows:unknown[]=[];
        let error:unknown;
        for(const [index,input] of inputs.entries())try{
          const earlier=added.get(input.providerEventId);
          if(earlier){
            if(earlier.eventType!==input.eventType||earlier.payloadSha256!==input.payloadSha256)throw new ConflictException("Webhook event ID conflicts with an earlier payload");
            accepted.push({id:"",duplicate:true});continue;
          }
          const decision=await decideWebhookAdmission(client,route,input,stored.get(index+1)??shared,null,verifiedAppId);
          if("duplicate" in decision){accepted.push(decision);continue}
          added.set(input.providerEventId,input);accepted.push({id:"",duplicate:false});
          rows.push({position:index,provider_event_id:input.providerEventId,event_type:input.eventType,payload:input.payload,payload_sha256:input.payloadSha256,
            meta_direct_asset:decision.metaDirectAsset,meta_direct_identity_transition:decision.transition,meta_routing_evidence:decision.routingEvidence});
        }catch(refusal){error=refusal;break}
        if(rows.length){
          storing=true;
          // One microsecond apart, so the events keep their order in the webhook.
          const inserted=(await client.query<{id:string;provider_event_id:string}>(`WITH started AS MATERIALIZED (SELECT clock_timestamp() AS at)
            INSERT INTO event_inbox (tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at,meta_direct_asset,meta_direct_identity_transition,meta_routing_evidence,meta_webhook_app_id)
            SELECT $1::uuid,$2::uuid,$3::text,event.provider_event_id,event.event_type,event.payload,event.payload_sha256,'ACCEPTED',started.at+event.position*interval '1 microsecond',
              event.meta_direct_asset,event.meta_direct_identity_transition,event.meta_routing_evidence,$5::text
            FROM started CROSS JOIN jsonb_to_recordset($4::jsonb) AS event(position integer,provider_event_id text,event_type text,payload jsonb,payload_sha256 text,meta_direct_asset jsonb,meta_direct_identity_transition jsonb,meta_routing_evidence jsonb)
            ORDER BY event.position RETURNING id,provider_event_id`,[route.tenant_id,route.connection_id,route.provider,JSON.stringify(rows),verifiedAppId??null])).rows;
          const ids=new Map(inserted.map(row=>[row.provider_event_id,row.id]));
          for(const [index,result] of accepted.entries())if(!result.id)result.id=ids.get(inputs[index]!.providerEventId)!;
          if(shared?.heartbeat_due)await client.query("UPDATE connections SET last_provider_event_at=clock_timestamp(),updated_at=now() WHERE tenant_id=$1 AND id=$2",[route.tenant_id,route.connection_id]);
          storing=false;
        }
        return{accepted,error};
      });
    }catch(error){if(!storing)throw error}
    // The group could not be stored and was rolled back: one by one, only the event at fault fails.
    const accepted:Array<{id:string;duplicate:boolean}>=[];
    for(const input of inputs)try{accepted.push(await this.acceptWebhookEvent(route,input,verifiedAppId))}catch(error){return{accepted,error}}
    return{accepted,error:undefined};
  }
  async resolveMetaRoutingRoutes(accountId:string,phoneId:string|null,appId:string,secretReference:string){
    return(await this.pool.query<MetaRoutingRoute>("SELECT * FROM app.resolve_meta_routing_routes($1,$2,$3,$4)",[accountId,phoneId,appId,secretReference])).rows;
  }
  async acceptMetaRoutingEvent(route:MetaRoutingRoute,input:{providerEventId:string;eventType:string;payload:unknown;payloadSha256:string;evidence:MetaRoutingEvidence},verifiedAppId?:string){
    const appId=verifiedAppId??process.env.META_APP_ID;
    return this.withTenant(route.tenant_id,async client=>{
      const active=(await client.query<{active:boolean}>("SELECT app.lock_current_active_tenant_for_event_admission() AS active")).rows[0];
      if(active?.active!==true)throw new NotFoundException("Webhook route was not found");
      await client.query("SELECT id FROM connections WHERE tenant_id=$1 AND id=$2 AND provider='META' FOR UPDATE",[route.tenant_id,route.connection_id]);
      const current=(await client.query<MetaRoutingRoute>("SELECT * FROM app.resolve_meta_routing_routes($1,$2,$3,$4) WHERE tenant_id=$5 AND connection_id=$6 AND app.meta_number_event_current($6,$7::timestamptz)",
        [input.evidence.accountId,route.phone_number_id,appId??"",route.hmac_secret_reference,route.tenant_id,route.connection_id,input.evidence.category==="UNRESOLVED_ROUTING"?null:input.evidence.observedAt])).rows;
      if(current.length!==1||current[0]!.provider_session_id!==route.provider_session_id)throw new NotFoundException("Webhook route was not found");
      const evidence={...input.evidence,providerSessionId:route.provider_session_id,phoneNumberId:route.phone_number_id,appId};
      const duplicate=(await client.query<{id:string;payload_sha256:string;event_type:string}>("SELECT id,payload_sha256,event_type FROM event_inbox WHERE tenant_id=$1 AND connection_id=$2 AND provider='META' AND provider_event_id_sha256=app.webhook_event_id_sha256($1,$2,'META',$3)",[route.tenant_id,route.connection_id,input.providerEventId])).rows[0];
      if(duplicate){if(duplicate.payload_sha256!==input.payloadSha256||duplicate.event_type!==input.eventType)throw new ConflictException("Webhook event ID conflicts with an earlier payload");return{id:duplicate.id,duplicate:true}}
      const inserted=(await client.query<{id:string}>(`INSERT INTO event_inbox(tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at,meta_routing_evidence,meta_webhook_app_id)
        VALUES($1,$2,'META',$3,$4,$5,$6,'ACCEPTED',clock_timestamp(),$7,$8) RETURNING id`,[route.tenant_id,route.connection_id,input.providerEventId,input.eventType,input.payload,input.payloadSha256,evidence,verifiedAppId??null])).rows[0]!;
      return{id:inserted.id,duplicate:false};
    });
  }
  async resolveMetaLifecycleRoutes(wabaId:string,appId:string){
    const result=await this.pool.query<MetaLifecycleRoute>("SELECT * FROM app.resolve_meta_lifecycle_routes($1,$2)",[wabaId,appId]);
    return result.rows;
  }
  async acceptMetaLifecycleEvent(route:MetaLifecycleRoute,input:{providerEventId:string;eventType:MetaLifecycleEventType;payload:unknown;payloadSha256:string},verifiedAppId?:string){return this.withTenant(route.tenant_id,async client=>{
    const tenant=(await client.query<{active:boolean}>("SELECT app.lock_current_active_tenant_for_event_admission() AS active")).rows[0];
    if(tenant?.active!==true)throw new NotFoundException("Webhook route was not found");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('webhook-admission:' || app.webhook_event_id_sha256($1,$2,'META',$3),0))",[route.tenant_id,route.connection_id,input.providerEventId]);
    const duplicate=(await client.query<{id:string;event_type:string;payload_sha256:string}>("SELECT id,event_type,payload_sha256 FROM event_inbox WHERE tenant_id=$1 AND connection_id=$2 AND provider='META' AND provider_event_id_sha256=app.webhook_event_id_sha256($1,$2,'META',$3)",[route.tenant_id,route.connection_id,input.providerEventId])).rows[0];
    if(duplicate){if(duplicate.event_type!==input.eventType||duplicate.payload_sha256!==input.payloadSha256)throw new ConflictException("Webhook event ID conflicts with an earlier payload");return{id:duplicate.id,duplicate:true}}
    const connection=await client.query("SELECT id FROM connections WHERE tenant_id=$1 AND id=$2 AND provider='META' AND engine='CLOUD_API' FOR UPDATE",[route.tenant_id,route.connection_id]);if(connection.rowCount!==1)throw new NotFoundException("Webhook route was not found");
    const payload=input.payload as {admission?:{observedAt?:unknown};entry?:Array<{time?:unknown}>}|null;
    const observedAt=payload?.admission?.observedAt,providerTime=payload?.entry?.[0]?.time;
    const providerObservedAt=typeof observedAt==="string" && typeof providerTime==="number" && Number.isSafeInteger(providerTime)
      && Date.parse(observedAt)===providerTime*1000 ? observedAt : null;
    const webhook=await client.query("SELECT connection_id FROM webhook_routes WHERE tenant_id=$1 AND connection_id=$2 AND provider='META' AND hmac_secret_reference=$3 AND state=$4 AND reservation_release_id IS NULL AND app.meta_number_event_current($2,$5::timestamptz) FOR SHARE",[route.tenant_id,route.connection_id,route.hmac_secret_reference,route.route_state,providerObservedAt]);if(webhook.rowCount!==1)throw new NotFoundException("Webhook route was not found");
    const session=await client.query("SELECT id FROM provider_sessions WHERE tenant_id=$1 AND id=$2 AND connection_id=$3 AND ownership_state=$4 FOR SHARE",[route.tenant_id,route.provider_session_id,route.connection_id,route.session_ownership_state]);if(session.rowCount!==1)throw new NotFoundException("Webhook route was not found");
    const current=(await client.query<MetaLifecycleRoute>("SELECT * FROM app.resolve_meta_lifecycle_routes($1,$2) WHERE tenant_id=$3 AND connection_id=$4 AND hmac_secret_reference=$5",[route.waba_id,route.app_id,route.tenant_id,route.connection_id,route.hmac_secret_reference])).rows;
    if(current.length!==1||current[0]!.provider_session_id!==route.provider_session_id||current[0]!.phone_number_id!==route.phone_number_id||current[0]!.route_state!==route.route_state)throw new NotFoundException("Webhook route was not found");
    const inserted=await client.query<{id:string}>("INSERT INTO event_inbox (tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status,received_at,meta_webhook_app_id) VALUES ($1,$2,'META',$3,$4,$5,$6,'ACCEPTED',clock_timestamp(),$7) ON CONFLICT (provider,connection_id,provider_event_id_sha256) DO NOTHING RETURNING id",[route.tenant_id,route.connection_id,input.providerEventId,input.eventType,input.payload,input.payloadSha256,verifiedAppId??null]);
    if(!inserted.rows[0]){const raced=(await client.query<{id:string;event_type:string;payload_sha256:string}>("SELECT id,event_type,payload_sha256 FROM event_inbox WHERE tenant_id=$1 AND connection_id=$2 AND provider='META' AND provider_event_id_sha256=app.webhook_event_id_sha256($1,$2,'META',$3)",[route.tenant_id,route.connection_id,input.providerEventId])).rows[0];if(raced&&raced.event_type===input.eventType&&raced.payload_sha256===input.payloadSha256)return{id:raced.id,duplicate:true};throw new ConflictException("Webhook event admission conflicted with another request")};
    await client.query("UPDATE connections SET last_provider_event_at=clock_timestamp(),updated_at=now() WHERE tenant_id=$1 AND id=$2",[route.tenant_id,route.connection_id]);
    return{id:inserted.rows[0].id,duplicate:false};
  })}  async onModuleDestroy(){await this.pool.end()}
}
export type WebhookEventInput={providerEventId:string;eventType:string;payload:unknown;payloadSha256:string;routeKey:string;providerSessionKey:string;providerEngine:string;metaRoutingEvidence?:MetaRoutingEvidence;metaTestRecipientLink?:MetaTestRecipientLink;marketingPreference?:ReturnType<typeof parseMetaMarketingPreferences>[number]&{accountId:string}};
type WebhookBatchOutcome={accepted:Array<{id:string;duplicate:boolean}>;error:unknown};
/** Only ordinary Meta messages and statuses: number changes and preferences have admission rules of their own. */
export function joinsWebhookBatch(route:WebhookRoute,input:WebhookEventInput){
  return route.provider==="META"&&!input.marketingPreference&&(input.eventType==="message.status"
    ||(input.eventType==="messages"&&metaDirectIdentityChangeEvidence(input.payload,input.payloadSha256)===null));
}
type WebhookEventStorage={
  metaDirectAsset:{providerSessionId:string;phoneNumberId:string;wabaId:string|null}|null;
  identityChange:ReturnType<typeof metaDirectIdentityChangeEvidence>;
  transition:ReturnType<typeof metaDirectTransitionEvidence>;
  routingEvidence:(MetaRoutingEvidence&{providerSessionId:string;appId:string|undefined})|null;
};
/** Decides one event under the locks its admission holds: already stored, refused, or what to store. */
async function decideWebhookAdmission(client:PoolClient,route:WebhookRoute,input:WebhookEventInput,admission:WebhookAdmission|undefined,identitySafety:ReturnType<typeof metaDirectIdentityChangeEvidence>,verifiedAppId?:string):Promise<{id:string;duplicate:true}|WebhookEventStorage>{
  const appId=verifiedAppId??process.env.META_APP_ID;
  if(admission?.tenant_active!==true)throw new NotFoundException("Webhook route was not found");
  if(admission.duplicate_id){
    if(admission.duplicate_event_type!==input.eventType||admission.duplicate_payload_sha256!==input.payloadSha256)throw new ConflictException("Webhook event ID conflicts with an earlier payload");
    return{id:admission.duplicate_id,duplicate:true};
  }
  const connection={provider:admission.connection_provider,engine:admission.connection_engine,state:admission.connection_state};
  if(!connection.state||connection.provider!==route.provider||connection.engine!==input.providerEngine||(connection.state==="REVOKED"||(connection.state==="PAUSED"&&!identitySafety)))throw new NotFoundException("Webhook route was not found");
  if(admission.route_count!==1||admission.session_count!==1||!admission.session_id||!admission.opaque_session_id)throw new NotFoundException("Webhook route was not found");
  const currentSession={id:admission.session_id,state:admission.session_state,opaque_session_id:admission.opaque_session_id,waba_id:admission.waba_id};
  const preference=input.marketingPreference;
  if((input.eventType==="user_preferences")!==Boolean(preference)
    ||(preference&&(route.provider!=="META"||currentSession.waba_id!==preference.accountId)))
    throw new NotFoundException("Webhook route was not found");
  const lifecycleEvent=(route.provider==="WAHA"&&input.eventType==="session.status")
    ||(route.provider==="META"&&(input.eventType==="message.status"||Boolean(preference)));
  if(!lifecycleEvent&&!identitySafety&&(connection.state!=="WORKING"||currentSession.state!=="WORKING"))throw new NotFoundException("Webhook route was not found");
  if(route.provider==="META"&&input.eventType==="message.status"&&parseWahaTestRecipientAllowlist(process.env.WASALX_TEST_RECIPIENT_ALLOWLIST)!==undefined){
    const payload=input.payload as {entry?:Array<{changes?:Array<{value?:{statuses?:Array<Record<string,unknown>>}}>}>};
    const status=payload.entry?.[0]?.changes?.[0]?.value?.statuses?.[0];
    if(status&&Object.hasOwn(status,"recipient_user_id")){
      const link=await resolveMetaTestStatusRecipientLink(client,{tenantId:route.tenant_id,connectionId:route.connection_id,
        appId:appId??"",scope:parseWahaTestRecipientAllowlist(process.env.WASALX_TEST_RECIPIENT_ALLOWLIST),status});
      if(!link||JSON.stringify(link)!==JSON.stringify(input.metaTestRecipientLink))throw new NotFoundException("Webhook route was not found");
    }
  }
  // Bind delayed direct messages to the semantic asset that admitted the signed webhook.
  let metaDirectAsset=route.provider==="META"&&input.eventType==="messages"
    ? {providerSessionId:currentSession.id,phoneNumberId:currentSession.opaque_session_id,wabaId:currentSession.waba_id} : null;
  let identityChange=metaDirectAsset ? identitySafety : null;
  if(identitySafety){
    const body=input.payload as {entry?:Array<{id?:unknown}>},account=body.entry?.[0]?.id;
    // Existing WORKING/current-account safety admission retains P03's proof
    // boundary. Only the predecessor/PAUSED exception needs sealed ancestry.
    if(account!==currentSession.waba_id||connection.state!=="WORKING"||currentSession.state!=="WORKING"||admission.route_state==="PAUSED"){
      const resolved=(await client.query<{resolution:{asset:{providerSessionId:string;phoneNumberId:string;wabaId:string};attributed:boolean}|null}>(
        "SELECT app.resolve_meta_identity_source_asset($1,$2,$3,$4) AS resolution",
        [route.connection_id,input.providerSessionKey,typeof account==="string"?account:null,appId??null])).rows[0]?.resolution;
      if(resolved){
        metaDirectAsset=resolved.asset;
        if(!resolved.attributed)identityChange={schemaVersion:1,scope:"ASSET",previous:[],payloadSha256:input.payloadSha256};
      }else if(connection.state!=="WORKING"||currentSession.state!=="WORKING"||admission.route_state==="PAUSED")throw new NotFoundException("Webhook route was not found");
      // A missing exception leaves the original pin for the incumbent strict
      // signed-account trigger; it never silently attributes foreign input.
    }
  }
  const transition=metaDirectAsset?metaDirectTransitionEvidence(input.payload,input.payloadSha256,metaDirectAsset):null;
  const routingEvidence=input.metaRoutingEvidence?{...input.metaRoutingEvidence,providerSessionId:currentSession.id,appId}:null;
  if(routingEvidence&&(routingEvidence.phoneNumberId!==currentSession.opaque_session_id||routingEvidence.payloadSha256!==input.payloadSha256
    ||(currentSession.waba_id!==null&&routingEvidence.accountId!==currentSession.waba_id)))throw new NotFoundException("Webhook route was not found");
  return{metaDirectAsset,identityChange,transition,routingEvidence};
}
export type WebhookRoute={tenant_id:string;connection_id:string;provider:"WAHA"|"META";hmac_secret_reference:string};
export type MessagingWebhookRoute={
  tenant_id:string;
  connection_id:string;
  legacy_connection_id:string|null;
  provider:"WAHA"|"META";
  provider_path:string;
  hmac_secret_reference:string|null;
  legacy_route_key:string|null;
};
type WebhookAdmission={
  tenant_active:boolean;duplicate_id:string|null;duplicate_event_type:string|null;duplicate_payload_sha256:string|null;
  connection_provider:string|null;connection_engine:string|null;connection_state:string|null;heartbeat_due:boolean|null;
  route_count:number|null;route_state:string|null;
  session_count:number|null;session_id:string|null;session_state:string|null;opaque_session_id:string|null;waba_id:string|null;
};
export type MetaRoutingRoute=WebhookRoute&{provider_session_id:string;phone_number_id:string;account_id:string|null};
export type ClientRoutingWebhookRoute={tenant_id:string;source_state_id:string;source_id:string;kind:"NOTION"|"ZOHO"|"HTTP_JSON";secret_reference:string};
type OidcAccount = {
  user_id: string;
  email: string;
  display_name: string;
  boundary_valid: boolean;
};
export type OidcMembership = OidcAccount & (
  | { tenant_id: null }
  | {
      tenant_id: string;
      tenant_name: string;
      tenant_slug: string;
      tenant_state: string;
      membership_role: TenantRole;
      mfa_required_roles: string[] | null;
      session_timeout_minutes: number | null;
    }
);
export type MetaLifecycleEventType="meta.account.lifecycle.block"|"meta.account.lifecycle.recovery"|"meta.account.lifecycle.observation";
export type MetaLifecycleRoute={tenant_id:string;connection_id:string;provider:"META";hmac_secret_reference:string;route_state:"ACTIVE"|"PAUSED"|"REVOKED";provider_session_id:string;session_ownership_state:"ACTIVE"|"RETIRED";phone_number_id:string;waba_id:string;display_phone_number:string|null;app_id:string};
