import {withFixtureTenant} from './meta-routing-fixture.mjs';
import { pollFor } from "./support/poll-for.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { Client, Pool } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";

const EVENTS_PER_TENANT=24;
const ACCEPT_P95_LIMIT_MS=10_000;
const QUEUE_P95_LIMIT_MS=15_000;

test("webhook inbox stays bounded, isolated, replay safe, and recoverable across restarts",{timeout:30_000},async t=>{
  const adminUrl=required("DATABASE_ADMIN_URL");
  const appUrl=required("DATABASE_APP_URL");
  const suffix=randomUUID();
  const tenants=[randomUUID(),randomUUID()];
  const connections=[randomUUID(),randomUUID()];
  const providerSessions=[`load-session-a-${suffix}`,`load-session-b-${suffix}`];
  const routeKeys=tenants.map((tenantId)=>createHash("sha256").update(`load-route-${tenantId}`).digest("hex"));
  const admin=new Client({connectionString:adminUrl});
  const suspender=new Client({connectionString:adminUrl});
  const apis=new Set();
  const workers=new Set();
  const previousDatabaseUrl=process.env.DATABASE_URL;
  const previousPoolSize=process.env.DATABASE_POOL_SIZE;
  process.env.DATABASE_URL=appUrl;
  process.env.DATABASE_POOL_SIZE="16";
  await admin.connect();
  await suspender.connect();
  try{
    await admin.query(`INSERT INTO tenants (id,name,slug,state) VALUES ($1,'Load gate A',$3,'ACTIVE'),($2,'Load gate B',$4,'ACTIVE')`,[tenants[0],tenants[1],`load-a-${suffix}`,`load-b-${suffix}`]);
    await admin.query(`INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference) VALUES ($1,$3,'Load gate A','WAHA','GOWS','WORKING','secret://load/a'),($2,$4,'Load gate B','WAHA','GOWS','WORKING','secret://load/b')`,[connections[0],connections[1],tenants[0],tenants[1]]);
    for(let index=0;index<tenants.length;index++)await withFixtureTenant(admin,tenants[index],async()=>{
      await admin.query("INSERT INTO provider_sessions(tenant_id,connection_id,opaque_session_id,state,session_storage_reference) VALUES($1,$2,$3,'WORKING',$4)",[tenants[index],connections[index],providerSessions[index],`storage://load/${connections[index]}`]);
      await admin.query("INSERT INTO webhook_routes(tenant_id,connection_id,provider,route_token_sha256,hmac_secret_reference,state) VALUES($1,$2,'WAHA',$3,$4,'ACTIVE')",[tenants[index],connections[index],routeKeys[index],`secret://${tenants[index]}/connections/${connections[index]}/webhook`]);
    });

    const routes=tenants.map((tenant_id,index)=>({tenant_id,connection_id:connections[index],provider:"WAHA",hmac_secret_reference:`secret://${tenant_id}/connections/${connections[index]}/webhook`}));
    const inputs=routes.flatMap((route,tenantIndex)=>Array.from({length:EVENTS_PER_TENANT},(_,eventIndex)=>{
      const providerEventId=`load-${suffix}-${eventIndex}`;
      const payload={tenant:tenantIndex,event:eventIndex};
      return{route,input:{providerEventId,eventType:"message",payload,payloadSha256:createHash("sha256").update(JSON.stringify(payload)).digest("hex"),routeKey:routeKeys[tenantIndex],providerSessionKey:providerSessions[tenantIndex],providerEngine:"GOWS"}};
    }));

    const api=new DatabaseService();apis.add(api);
    const acceptanceLatencies=[];
    const accepted=await Promise.all(inputs.flatMap(({route,input})=>[0,1].map(async()=>{
      const started=performance.now();
      const result=await api.acceptWebhookEvent(route,input);
      acceptanceLatencies.push(performance.now()-started);
      return{tenantId:route.tenant_id,providerEventId:input.providerEventId,...result};
    })));
    for(const tenantId of tenants){
      const outcomes=accepted.filter(result=>result.tenantId===tenantId);
      assert.equal(outcomes.filter(result=>!result.duplicate).length,EVENTS_PER_TENANT);
      assert.equal(outcomes.filter(result=>result.duplicate).length,EVENTS_PER_TENANT);
      assert.equal(new Set(outcomes.map(result=>result.id)).size,EVENTS_PER_TENANT);
    }
    const acceptanceP95=p95(acceptanceLatencies);
    t.diagnostic(`webhook acceptance p95=${Math.round(acceptanceP95)}ms; limit=${ACCEPT_P95_LIMIT_MS}ms`);
    assert.ok(acceptanceP95<ACCEPT_P95_LIMIT_MS,`webhook acceptance p95 ${Math.round(acceptanceP95)}ms exceeded ${ACCEPT_P95_LIMIT_MS}ms`);

    await api.onModuleDestroy();apis.delete(api);
    const restartedApi=new DatabaseService();apis.add(restartedApi);
    const replayed=await Promise.all(inputs.map(({route,input})=>restartedApi.acceptWebhookEvent(route,input)));
    assert.ok(replayed.every(result=>result.duplicate));
    assert.deepEqual(new Set(replayed.map(result=>result.id)),new Set(accepted.map(result=>result.id)));

    const persisted=await admin.query(`SELECT tenant_id,count(*)::int AS rows,count(DISTINCT provider_event_id)::int AS unique_events FROM event_inbox WHERE tenant_id=ANY($1::uuid[]) GROUP BY tenant_id ORDER BY tenant_id`,[tenants]);
    assert.equal(persisted.rowCount,2);
    assert.ok(persisted.rows.every(row=>row.rows===EVENTS_PER_TENANT&&row.unique_events===EVENTS_PER_TENANT));

    const firstWorkers=Array.from({length:4},()=>{const worker=new InboundRepository(new Pool({connectionString:appUrl,max:2}));workers.add(worker);return worker});
    const firstClaims=await Promise.all([
      firstWorkers[0].claim(tenants[0],randomUUID(),12),firstWorkers[1].claim(tenants[0],randomUUID(),EVENTS_PER_TENANT),
      firstWorkers[2].claim(tenants[1],randomUUID(),12),firstWorkers[3].claim(tenants[1],randomUUID(),EVENTS_PER_TENANT),
    ]);
    const tailClaims=await Promise.all(tenants.map((tenantId,index)=>firstWorkers[index*2].claim(tenantId,randomUUID(),EVENTS_PER_TENANT)));
    const claimedByTenant=tenants.map((_,index)=>[...firstClaims[index*2],...firstClaims[index*2+1],...tailClaims[index]]);
    for(const [index,claims] of claimedByTenant.entries()){
      assert.equal(claims.length,EVENTS_PER_TENANT);
      assert.equal(new Set(claims.map(event=>event.id)).size,EVENTS_PER_TENANT);
      assert.ok(claims.every(event=>event.tenantId===tenants[index]));
    }
    assert.equal(new Set(claimedByTenant.flat().map(event=>event.id)).size,EVENTS_PER_TENANT*2);
    const queueLatencies=claimedByTenant.flat().map(event=>Math.max(0,Date.now()-new Date(event.receivedAt).getTime()));
    assert.ok(p95(queueLatencies)<QUEUE_P95_LIMIT_MS,`inbox queue-to-claim p95 exceeded ${QUEUE_P95_LIMIT_MS}ms`);

    await Promise.all(firstWorkers.map(worker=>worker.close()));firstWorkers.forEach(worker=>workers.delete(worker));
    await admin.query("UPDATE event_inbox SET lease_expires_at=now()-interval '1 second' WHERE tenant_id=ANY($1::uuid[])",[tenants]);
    const restartedWorkers=tenants.map(()=>{const worker=new InboundRepository(new Pool({connectionString:appUrl,max:2}));workers.add(worker);return worker});
    const recovered=await Promise.all(restartedWorkers.map((worker,index)=>worker.claim(tenants[index],randomUUID(),EVENTS_PER_TENANT)));
    for(const [index,events] of recovered.entries()){
      assert.equal(events.length,EVENTS_PER_TENANT);
      assert.deepEqual(new Set(events.map(event=>event.id)),new Set(claimedByTenant[index].map(event=>event.id)));
      assert.ok(events.every(event=>event.tenantId===tenants[index]&&event.attempts===2));
    }

    const suspendedEvent=admissionInput(routes[1],routeKeys[1],providerSessions[1],`load-suspended-${suffix}`);
    await admin.query("UPDATE tenants SET state='SUSPENDED' WHERE id=$1",[tenants[1]]);
    await assert.rejects(()=>restartedApi.acceptWebhookEvent(routes[1],suspendedEvent),error=>error?.getStatus?.()===404);
    const existingSuspended=inputs.find(({route})=>route.tenant_id===tenants[1]);
    await assert.rejects(()=>restartedApi.acceptWebhookEvent(existingSuspended.route,existingSuspended.input),error=>error?.getStatus?.()===404);
    assert.equal((await admin.query("SELECT count(*)::int AS count FROM event_inbox WHERE tenant_id=$1 AND provider_event_id=$2",[tenants[1],suspendedEvent.providerEventId])).rows[0].count,0);
    await admin.query("UPDATE tenants SET state='ACTIVE' WHERE id=$1",[tenants[1]]);

    const racedEvent=admissionInput(routes[0],routeKeys[0],providerSessions[0],`load-suspension-race-${suffix}`);
    await suspender.query("BEGIN");
    await suspender.query("UPDATE tenants SET state='SUSPENDED' WHERE id=$1",[tenants[0]]);
    const racedAdmission=restartedApi.acceptWebhookEvent(routes[0],racedEvent).then(
      value=>({status:"fulfilled",value}),error=>({status:"rejected",error}),
    );
    await waitForTenantFence(admin);
    assert.equal((await admin.query("SELECT count(*)::int AS count FROM event_inbox WHERE tenant_id=$1 AND provider_event_id=$2",[tenants[0],racedEvent.providerEventId])).rows[0].count,0);
    await suspender.query("COMMIT");
    const racedOutcome=await racedAdmission;
    assert.equal(racedOutcome.status,"rejected");
    assert.equal(racedOutcome.error?.getStatus?.(),404);
    assert.equal((await admin.query("SELECT count(*)::int AS count FROM event_inbox WHERE tenant_id=$1 AND provider_event_id=$2",[tenants[0],racedEvent.providerEventId])).rows[0].count,0);
    await admin.query("UPDATE tenants SET state='ACTIVE' WHERE id=$1",[tenants[0]]);

    const heldEvent=inputs[0];
    await admin.query("BEGIN");
    await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('webhook-admission:' || app.webhook_event_id_sha256($1,$2,$3,$4),0))",[
      heldEvent.route.tenant_id,heldEvent.route.connection_id,heldEvent.route.provider,heldEvent.input.providerEventId,
    ]);
    const changedPayload={changed:true};
    const sameIdentity=Promise.allSettled([
      restartedApi.acceptWebhookEvent(heldEvent.route,heldEvent.input),
      restartedApi.acceptWebhookEvent(heldEvent.route,{...heldEvent.input,payload:changedPayload,payloadSha256:createHash("sha256").update(JSON.stringify(changedPayload)).digest("hex")}),
    ]);
    await waitForEventFence(admin);
    let independentDeadline;
    try {
      const independent=await Promise.race([
        restartedApi.acceptWebhookEvent(inputs[1].route,inputs[1].input),
        new Promise((_,reject)=>{independentDeadline=setTimeout(()=>reject(new Error("An unrelated event waited for the held event identity")),2_000)}),
      ]);
      assert.equal(independent.duplicate,true);
    } finally { clearTimeout(independentDeadline) }
    await admin.query("COMMIT");
    const sameIdentityResults=await sameIdentity;
    assert.equal(sameIdentityResults[0].status,"fulfilled");
    assert.equal(sameIdentityResults[0].value.duplicate,true);
    assert.equal(sameIdentityResults[1].status,"rejected");
    assert.equal(sameIdentityResults[1].reason.getStatus(),409);

    t.diagnostic(JSON.stringify({concurrent_requests:EVENTS_PER_TENANT*4,accepted_events:EVENTS_PER_TENANT*2,duplicate_rows:0,acceptance_p95_ms:Math.round(p95(acceptanceLatencies)),queue_to_claim_p95_ms:Math.round(p95(queueLatencies)),tenant_isolation:"passed",tenant_lifecycle_fence:"passed",api_restart_replay:"passed",worker_restart_recovery:"passed"}));
  }finally{
    await admin.query("ROLLBACK").catch(()=>undefined);
    await suspender.query("ROLLBACK").catch(()=>undefined);
    await Promise.allSettled([...workers].map(worker=>worker.close()));
    await Promise.allSettled([...apis].map(api=>api.onModuleDestroy()));
    await admin.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])",[tenants]).catch(()=>undefined);
    await suspender.end();
    await admin.end();
    if(previousDatabaseUrl===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previousDatabaseUrl;
    if(previousPoolSize===undefined)delete process.env.DATABASE_POOL_SIZE;else process.env.DATABASE_POOL_SIZE=previousPoolSize;
  }
});

test("inbound ingestion keeps its fences with one admission round trip and no repeated row writes",{timeout:60_000},async t=>{
  const adminUrl=required("DATABASE_ADMIN_URL"),appUrl=required("DATABASE_APP_URL");
  const suffix=randomUUID(),tenantId=randomUUID(),connectionId=randomUUID(),session=`ingest-session-${suffix}`;
  const routeKey=createHash("sha256").update(`ingest-route-${suffix}`).digest("hex");
  const route={tenant_id:tenantId,connection_id:connectionId,provider:"WAHA",hmac_secret_reference:`secret://${tenantId}/connections/${connectionId}/webhook`};
  const admin=new Client({connectionString:adminUrl}),rival=new Client({connectionString:adminUrl});
  const previousDatabaseUrl=process.env.DATABASE_URL;
  process.env.DATABASE_URL=appUrl;
  const api=new DatabaseService(),workerPool=new Pool({connectionString:appUrl,max:2}),worker=new InboundRepository(workerPool);
  if(previousDatabaseUrl===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previousDatabaseUrl;
  await admin.connect();await rival.connect();
  const input=name=>admissionInput(route,routeKey,session,`${name}-${suffix}`);
  const accept=name=>api.acceptWebhookEvent(route,input(name));
  const outcome=promise=>promise.then(value=>({value}),error=>({error}));
  const settled=async(promise,ms)=>{let timer;try{return await Promise.race([promise.then(()=>true),new Promise(done=>{timer=setTimeout(()=>done(false),ms)})])}finally{clearTimeout(timer)}};
  const stored=async name=>(await admin.query("SELECT count(*)::int AS count FROM event_inbox WHERE tenant_id=$1 AND provider_event_id=$2",[tenantId,`${name}-${suffix}`])).rows[0].count;
  const lockedConnection=client=>withFixtureTenant(client,tenantId,()=>client.query("SELECT 1 FROM connections WHERE id=$1 FOR UPDATE NOWAIT",[connectionId]));
  const heartbeat=async()=>(await admin.query("SELECT xmin::text AS version,last_provider_event_at AS at FROM connections WHERE id=$1",[connectionId])).rows[0];
  const statements=[];
  const record=pool=>{const connect=pool.connect.bind(pool);pool.connect=async()=>{
    const client=await connect();
    return new Proxy(client,{get(target,key){
      if(key==="query")return(...args)=>{statements.push(String(args[0]?.text??args[0]).trim());return target.query(...args)};
      const value=Reflect.get(target,key);return typeof value==="function"?value.bind(target):value;
    }});
  }};
  try{
    await admin.query("INSERT INTO tenants(id,name,slug,state) VALUES($1,'Ingestion gate',$2,'ACTIVE')",[tenantId,`ingest-${suffix}`]);
    await admin.query("INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference) VALUES($1,$2,'Ingestion gate','WAHA','GOWS','WORKING','secret://ingest/a')",[connectionId,tenantId]);
    await withFixtureTenant(admin,tenantId,async()=>{
      await admin.query("INSERT INTO provider_sessions(tenant_id,connection_id,opaque_session_id,state,session_storage_reference) VALUES($1,$2,$3,'WORKING','storage://ingest/a')",[tenantId,connectionId,session]);
      await admin.query("INSERT INTO webhook_routes(tenant_id,connection_id,provider,route_token_sha256,hmac_secret_reference,state) VALUES($1,$2,'WAHA',$3,$4,'ACTIVE')",[tenantId,connectionId,routeKey,route.hmac_secret_reference]);
    });

    await t.test("a hot connection costs five statements per event and one row write per five seconds",async()=>{
      record(api.pool);
      await accept("first");
      const first=await heartbeat();assert.ok(first.at,"The first event records when the connection was last heard from");
      statements.length=0;
      const replay=await accept("second");assert.equal(replay.duplicate,false);
      assert.equal(statements.length,5,statements.join("\n"));
      assert.equal((await heartbeat()).version,first.version,"A second event within five seconds must not rewrite the connection");
      statements.length=0;
      assert.deepEqual(await accept("second"),{id:replay.id,duplicate:true});
      assert.equal(statements.length,4,statements.join("\n"));
      await withFixtureTenant(admin,tenantId,()=>admin.query("UPDATE connections SET last_provider_event_at=now()-interval '6 seconds' WHERE id=$1",[connectionId]));
      const stale=await heartbeat();await accept("third");
      assert.ok((await heartbeat()).at>stale.at,"A later event refreshes when the connection was last heard from");
    });

    for(const [state,table,column] of [["PAUSED","connections","id"],["REVOKED","connections","id"],["PAUSED","webhook_routes","connection_id"],["PAUSED","provider_sessions","connection_id"]])
      await t.test(`an event that waits for ${table} to become ${state} is refused`,async()=>{
        const name=`raced-${table}-${state}`,before=(await admin.query(`SELECT state FROM ${table} WHERE ${column}=$1`,[connectionId])).rows[0].state;
        await rival.query("BEGIN");
        await rival.query("SELECT set_config('app.tenant_id',$1,true)",[tenantId]);
        await rival.query(`UPDATE ${table} SET state=$1 WHERE ${column}=$2`,[state,connectionId]);
        const raced=outcome(accept(name));
        try{assert.equal(await settled(raced,300),false,"Admission must wait for the change in progress")}finally{await rival.query("COMMIT")}
        assert.equal((await raced).error?.getStatus?.(),404);assert.equal(await stored(name),0);
        await withFixtureTenant(admin,tenantId,()=>admin.query(`UPDATE ${table} SET state=$1 WHERE ${column}=$2`,[before,connectionId]));
      });

    await t.test("a pause waits for an event already being admitted",async()=>{
      await rival.query("BEGIN");
      await rival.query("SELECT set_config('app.tenant_id',$1,true)",[tenantId]);
      await rival.query("SELECT 1 FROM provider_sessions WHERE connection_id=$1 FOR UPDATE",[connectionId]);
      const admitted=outcome(accept("before-pause"));
      try{await pollFor(async()=>lockedConnection(admin).then(()=>false,error=>error.code==="55P03"),"Admission did not hold the connection",5_000,25)}finally{await rival.query("COMMIT")}
      assert.equal((await admitted).value?.duplicate,false);await lockedConnection(admin);
    });

    await t.test("the same event sent twice at once is stored once",async()=>{
      const results=await Promise.all(Array.from({length:8},()=>accept("twins")));
      assert.equal(results.filter(result=>!result.duplicate).length,1);assert.equal(new Set(results.map(result=>result.id)).size,1);assert.equal(await stored("twins"),1);
    });

    await t.test("another workspace's tenant context cannot admit an event for this connection",async()=>{
      const foreign=randomUUID();
      await admin.query("INSERT INTO tenants(id,name,slug,state) VALUES($1,'Foreign ingestion',$2,'ACTIVE')",[foreign,`foreign-${suffix}`]);
      try{
        await assert.rejects(api.acceptWebhookEvent({...route,tenant_id:foreign},input("foreign")),error=>error.getStatus?.()===404);
        assert.equal(await stored("foreign"),0);
      }finally{await admin.query("DELETE FROM tenants WHERE id=$1",[foreign])}
    });

    await t.test("an unchanged participant is not rewritten and finishing an event finds its message by index",async()=>{
      const lease=randomUUID(),events=await worker.claim(tenantId,lease,25);assert.ok(events.length>=2);
      const message=(id,participantName)=>({provider:"waha",connectionId,eventId:id,messageId:`message-${id}-${suffix}`,groupId:"120363000000000001@g.us",participantId:"12025550129@c.us",
        participantName,participantPhone:"+12025550129",text:"Synthetic",fromApi:false,timestamp:new Date().toISOString()});
      const participant=async()=>(await admin.query("SELECT xmin::text AS version,display_name FROM participant_identities WHERE connection_id=$1",[connectionId])).rows[0];
      assert.equal(await worker.normalize(events[0],message("one","Synthetic Person")),"new");const saved=await participant();
      assert.equal(await worker.normalize(events[1],message("two","Synthetic Person")),"new");
      assert.deepEqual(await participant(),saved,"Repeating the stored name and phone must not write the row");
      assert.equal(await worker.normalize(events[1],message("three","Renamed Person")),"new");assert.equal((await participant()).display_name,"Renamed Person");
      await worker.complete(events[0],lease,"PROCESSED",false);
      assert.equal((await admin.query("SELECT processing_status FROM normalized_messages WHERE event_inbox_id=$1",[events[0].id])).rows[0].processing_status,"COMPLETE");
      const client=await workerPool.connect();
      try{
        await client.query("BEGIN");await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('enable_seqscan','off',true)",[tenantId]);
        const plan=(await client.query("EXPLAIN UPDATE normalized_messages SET processing_status='COMPLETE' WHERE tenant_id=$1 AND event_inbox_id=$2",[tenantId,events[0].id])).rows.map(row=>row["QUERY PLAN"]).join("\n");
        assert.match(plan,/normalized_messages_event_inbox_idx/u,plan);
      }finally{await client.query("ROLLBACK");client.release()}
    });

    await t.test("a claim reads the queue in order instead of sorting the whole backlog",async()=>{
      const {rows:[{body}]}=await admin.query("SELECT prosrc AS body FROM pg_proc WHERE oid='app.claim_inbound_events(uuid,integer)'::regprocedure");
      const client=await workerPool.connect();
      try{
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('enable_seqscan','off',true),set_config('enable_bitmapscan','off',true)",[tenantId]);
        const plan=(await client.query("EXPLAIN "+body.replace("worker_lease","gen_random_uuid()").replace("claim_limit","25"))).rows.map(row=>row["QUERY PLAN"]).join("\n");
        assert.match(plan,/Presorted Key: event_inbox_\d+\.available_at\s+->  Index Scan using event_inbox_pending_idx/u,plan);
      }finally{await client.query("ROLLBACK");client.release()}
    });
  }finally{
    await rival.query("ROLLBACK").catch(()=>undefined);
    await Promise.allSettled([api.onModuleDestroy(),worker.close()]);
    await admin.query("DELETE FROM tenants WHERE id=$1",[tenantId]).catch(()=>undefined);
    await rival.end();await admin.end();
  }
});

function p95(values){return [...values].sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]}
function admissionInput(route,routeKey,providerSessionKey,providerEventId){const payload={event:providerEventId};return{providerEventId,eventType:"message",payload,payloadSha256:createHash("sha256").update(JSON.stringify(payload)).digest("hex"),routeKey,providerSessionKey,providerEngine:"GOWS"}}
async function waitForTenantFence(admin){
  await pollFor(async () => {
    const result=await admin.query(`SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity
       WHERE pid<>pg_backend_pid() AND wait_event_type='Lock'
         AND query LIKE '%begin_webhook_admission%'
    ) AS blocked`);
    return result.rows[0].blocked;
  }, "Webhook admission did not wait for the tenant lifecycle fence", 5_000, 50);
}
async function waitForEventFence(admin){
  await pollFor(async () => {
    const result=await admin.query(`SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname=current_database() AND application_name='wasalx-control-api'
        AND wait_event_type='Lock' AND wait_event='advisory'`);
    return result.rows[0].waiting === 2;
  }, "Same event identity with different payloads did not share the admission lock", 5_000, 50);
}
function required(name){const value=process.env[name];if(!value)throw new Error(`${name} is required`);return value}
