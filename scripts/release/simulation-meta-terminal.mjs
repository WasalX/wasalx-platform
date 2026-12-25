import {allowCaseReadPost} from './simulation-portal-case-contract.mjs';
import {verifyOwnerEvidence,bindOwnerEvidenceRows} from './simulation-owner-evidence.mjs';
import assert from 'node:assert/strict';import{createHash,createHmac}from'node:crypto';import{open}from'node:fs/promises';import{join}from'node:path';import{assertMetaFixtureProvenance,assertMetaRuntimeBinding}from'./simulation-meta-producer.mjs';import{createSyntheticRequest}from'./seed-simulation-group.mjs';import{metaInput}from'./simulation-meta-choice-events.mjs';
import{runDeliveryPass}from'./simulation-unknown-no-resend.mjs';
const prefix='provider-live-contracts/meta-direct-webhook-template-window-and-delivery::meta-direct-webhook-and-delivery-render-from-live-provider::';
export const metaTerminalIds=[prefix+'detail-1',prefix+'detail-2'];
export function terminalMetaBody(mode,recipient,text){assert(['template','window-closed','disconnect-after-acceptance'].includes(mode));return{messaging_product:'whatsapp',recipient_type:'individual',to:recipient,...(mode==='template'?{type:'template',template:{name:'synthetic_update',language:{code:'en'},components:[{type:'body',parameters:[{type:'text',text}]}]}}:{type:'text',text:{body:text}})};}
export function assertTerminalOutcome(mode,outcome,receipts,body){assert.equal(Number(outcome.attempts),1);assert.equal(outcome.lease_id,null);assert.equal(outcome.state,mode==='template'?'SENT':mode==='window-closed'?'FAILED_TERMINAL':'OUTCOME_UNKNOWN');assert.equal(receipts.length,mode==='window-closed'?0:1);if(mode==='template'){assert.equal(receipts[0].id,outcome.external_message_id);assert.deepEqual(receipts[0].body,body);}else if(mode==='window-closed')assert.equal(outcome.provider_code,'META_CUSTOMER_WINDOW_CLOSED');else{assert.equal(mode,'disconnect-after-acceptance');assert.equal(outcome.external_message_id,null);assert.equal(outcome.provider_code,'META_NETWORK');assert.deepEqual(receipts[0].body,body);assert.equal(receipts[0].bodySha256,createHash('sha256').update(JSON.stringify(body)).digest('hex'));}}
// Owned by remaining-quality by default; this stage emits it only when the manifest selects it here.
export const resolvedReviewId='cases-deliveries/delivery-state-retry-and-unknown-outcome-recovery::unknown-outcome-never-auto-resends::02';
async function resolveAndReadMetaReview(s,request,unknown,recipient,namespace){
 const page=s.ownerPage,origin=s.portalOrigin,startedAt=new Date().toISOString();
 const review=await request('/api/reviews/'+unknown.reviewId);
 assert.equal(review.state,'OPEN');assert.equal(review.delivery_id,unknown.deliveryId);
 const before=await request('/api/deliveries/'+unknown.deliveryId);
 assert.equal(before.state,'OUTCOME_UNKNOWN');assert.equal(before.attempts,1);
 assert.deepEqual(before.delivery_attempts.map(row=>row.id),[unknown.attemptId]);
 const receiptsBefore=(await s.metaCallbacks.providerRead()).filter(row=>row.to===recipient).map(row=>row.id);
 assert.deepEqual(receiptsBefore,[unknown.receiptId]);
 await request('/api/reviews/'+unknown.reviewId+'/resolve','POST',{expectedVersion:Number(review.version),resolutionCode:'DELIVERY_NO_FURTHER_ATTEMPTS',confirmation:'STOP'},'meta-unknown-stop');
 const worker=await runDeliveryPass(s,namespace+'-closed');
 const afterReview=await request('/api/reviews/'+unknown.reviewId);
 const after=await request('/api/deliveries/'+unknown.deliveryId);
 assert.equal(afterReview.state,'RESOLVED');assert.equal(afterReview.resolution_code,'DELIVERY_NO_FURTHER_ATTEMPTS');
 assert.equal(after.state,'OUTCOME_UNKNOWN');assert.equal(after.attempts,1);assert.equal(after.manual_retry_allowed,false);
 assert.deepEqual(after.delivery_attempts.map(row=>row.id),[unknown.attemptId]);
 assert.equal(after.delivery_attempts[0].provider_code,'META_NETWORK');
 assert.deepEqual((await s.metaCallbacks.providerRead()).filter(row=>row.to===recipient).map(row=>row.id),receiptsBefore);
 const mutations=[];
 const guard=route=>{const call=route.request();if(new URL(call.url()).origin===origin&&!['GET','HEAD','OPTIONS'].includes(call.method())&&!allowCaseReadPost(call,origin)){mutations.push({method:call.method(),path:new URL(call.url()).pathname});return route.abort();}return route.fallback();};
 let result='passed',proof;
 await page.route('**/api/**',guard);
 try{
  await page.goto(origin+'/app?view=deliveries&workspace=review&review='+unknown.reviewId);
  const dialog=page.getByRole('dialog',{name:'Checked',exact:true});await dialog.waitFor();
  await dialog.getByText('Nothing left to do. It was: Was this message sent?',{exact:true}).waitFor();
  assert.equal(await dialog.getByRole('heading',{name:'Did the message arrive?',exact:true}).count(),0);
  assert.equal(await dialog.getByRole('button',{name:'It was sent',exact:true}).count(),0);
  assert.equal(await dialog.getByRole('button',{name:'Send again…',exact:true}).count(),0);
  assert.equal(await dialog.getByText('Must be checked before trying again',{exact:true}).count(),0);
  const link=dialog.getByRole('link',{name:'Open the message',exact:true});
  assert.equal(await link.getAttribute('href'),'/app?view=deliveries&delivery='+unknown.deliveryId);
  await link.click();
  const delivery=page.getByRole('dialog',{name:'Message details',exact:true});await delivery.waitFor();
  await delivery.getByText('First try',{exact:true}).waitFor();
  const text=await delivery.innerText();assert(/(?:^|\n)To(?:\n|$)/.test(text));assert(!text.includes('WhatsApp group'));
  proof={reviewId:unknown.reviewId,deliveryId:unknown.deliveryId,attemptId:unknown.attemptId,providerCode:'META_NETWORK',worker,resolvedHeading:true,originalOperationVisible:true,noResend:true,noMutation:true};
 }catch(error){result='failed';proof={classification:'requires-review',errorClass:error.name,messageSha256:createHash('sha256').update(String(error.message)).digest('hex')};}
 finally{await page.unroute('**/api/**',guard);await s.verifyOwner(page);assert.equal(mutations.length,0,'Resolved-review probe attempted mutation');}
 const finalDelivery=await request('/api/deliveries/'+unknown.deliveryId);
 assert.equal(finalDelivery.state,'OUTCOME_UNKNOWN');assert.equal(finalDelivery.attempts,1);
 assert.deepEqual(finalDelivery.delivery_attempts.map(row=>row.id),[unknown.attemptId]);
 assert.deepEqual((await s.metaCallbacks.providerRead()).filter(row=>row.to===recipient).map(row=>row.id),receiptsBefore);
 const row={testId:resolvedReviewId,result,startedAt,finishedAt:new Date().toISOString(),contextId:'tenant_owner-en-desktop',context:{role:'tenant_owner',locale:'en',viewport:'desktop',surface:'portal'},actualViewport:page.viewportSize(),actorBinding:s.actorBinding,tenantId:s.tenantId,proof};
 await s.checkpoint({phase:'meta-resolved-review-proof',...row});return row;
}
export async function metaTerminalStage(s,{namespace,inputs,config}){
 const startedAt=new Date().toISOString();assert(/^[a-zA-Z0-9_-]{1,30}$/.test(namespace));const f=inputs.metaDeliveries,h=s.metaCallbacks;assertMetaRuntimeBinding(f,h,s);assertMetaFixtureProvenance(f,namespace);assert.equal(typeof h.providerControl,'function');await s.verifyOwner(s.ownerPage);await s.ownerPage.setViewportSize({width:1440,height:1000});const selected=new Set(config.selectedTestIds??metaTerminalIds);assert([...selected].every(id=>[...metaTerminalIds,resolvedReviewId].includes(id)));
 const recipients=config.recipients,admitted=JSON.parse(s.model.services[h.cfg.graphService].environment.META_SIM_RECIPIENTS);assert(Array.isArray(recipients)&&recipients.length===3&&new Set(recipients).size===3&&recipients.every(x=>/^\d{7,15}$/.test(x)&&admitted.includes(x)));
 assert.equal((await h.providerControl('GET','/fault')).armedFault,null);assert.equal((await s.scoped('SELECT id FROM bot_conversations WHERE tenant_id=$1 AND connection_id=$2 AND external_chat_id=ANY($3::text[])',[s.tenantId,f.connectionId,recipients])).length,0);
 const snapshot=await h.providerRead();assert(!snapshot.some(r=>recipients.includes(r.to)));const claim=await open(join(s.privateDir,'meta-terminal-'+namespace+'.claim.json'),'wx',0o600);try{await claim.writeFile(JSON.stringify({namespace,tenantId:s.tenantId,connectionId:f.connectionId,recipients,startedAt,disposition:'reconcile-before-resume'}));await claim.sync();}finally{await claim.close();}
 const request=createSyntheticRequest({page:s.ownerPage,origin:s.portalOrigin,runId:namespace+'-terminal',checkpoint:s.checkpoint}),proofs=[];let metaUnknown;
 for(const[index,mode]of['template','window-closed','disconnect-after-acceptance'].entries()){
  const recipient=recipients[index],text='Synthetic '+namespace+' '+mode,[prior]=await s.scoped('SELECT id,state FROM bot_assignments WHERE tenant_id=$1 AND connection_id=$2',[s.tenantId,f.connectionId]);assert(prior&&prior.state==='PAUSED');
  const node=mode==='template'?{id:'send',type:'send_template',templateName:'synthetic_update',languageCode:'en',bodyParameters:[text],transcriptText:text,next:'end'}:{id:'send',type:'send_text',text,next:'end'};
  const flow=await request('/api/bot-flows','POST',{schemaVersion:1,name:text,start:'send',maxSteps:4,nodes:[node,{id:'end',type:'end'}]},mode+'-flow');await request('/api/bot-flows/'+flow.id+'/activate','POST',{expectedRevision:Number(flow.revision),expectedActiveFlowVersionId:null},mode+'-activate');const assignment=await request('/api/bot-flows/assignments','POST',{connectionId:f.connectionId,familyId:flow.familyId,zammadGroupId:String(h.cfg.zammadGroupId),agentPrefix:'Agent',agentIdentityPlacement:'HEADER'},mode+'-assign');assert.equal(assignment.assignmentId,prior.id);
  const body=terminalMetaBody(mode,recipient,text);if(mode!=='template'){const bodySha256=createHash('sha256').update(JSON.stringify(body)).digest('hex');await s.checkpoint({phase:'meta-terminal-fault-arm-intent',mode,bodySha256,recipient});await h.providerControl('POST','/fault',{mode,to:recipient,bodySha256});assert.equal((await h.providerControl('GET','/fault')).armedFault.bodySha256,bodySha256);}
  const eventId='wamid.synthetic.'+namespace+'-'+mode+'.initial',bytes=Buffer.from(JSON.stringify(metaInput({...h.cfg.binding,customer:recipient,id:eventId,timestamp:Math.floor(Date.now()/1000),kind:'text',text})));await h.persistInbound({messageId:eventId,bytes});const response=await h.postInbound('/webhooks/meta',bytes,{'content-type':'application/json','x-hub-signature-256':'sha256='+createHmac('sha256',h.cfg.appSecret).update(bytes).digest('hex')});assert.equal(response.status,200);assert.equal(response.receipt.count,1);
  const expected=mode==='template'?'SENT':mode==='window-closed'?'FAILED_TERMINAL':'OUTCOME_UNKNOWN';const rows=await h.poll(()=>s.scoped("SELECT d.id,d.state,d.attempts,d.lease_id,d.external_message_id,(SELECT a.provider_code FROM delivery_attempts a WHERE a.tenant_id=d.tenant_id AND a.delivery_id=d.id AND a.attempt_number=d.attempts) AS provider_code FROM delivery_outbox d JOIN event_inbox i ON i.tenant_id=d.tenant_id AND d.idempotency_key LIKE ('bot:%:'||i.id::text||':0') WHERE d.tenant_id=$1 AND d.connection_id=$2 AND i.connection_id=$2 AND i.provider_event_id_sha256=app.webhook_event_id_sha256($1,$2,'META',$3)",[s.tenantId,f.connectionId,eventId]),rows=>rows.length===1&&rows[0].state===expected&&!rows[0].lease_id);
  const receipts=(await h.providerRead()).filter(r=>r.to===recipient);assertTerminalOutcome(mode,rows[0],receipts,body);const fault=await h.providerControl('GET','/fault');assert.equal(fault.armedFault,null);if(mode==='disconnect-after-acceptance'){const accepted=fault.faultEvents.filter(e=>e.mode===mode&&e.to===recipient&&e.bodySha256===receipts[0].bodySha256);assert.equal(accepted.length,1);assert.equal(accepted[0].accepted,true);}await h.drain({connectionId:f.connectionId,assignmentId:assignment.assignmentId,...(mode==='disconnect-after-acceptance'?{retainedUnknown:rows[0]}:{})});
  let detail;if(mode==='disconnect-after-acceptance'){const response=await s.ownerPage.request.get(s.portalOrigin+'/api/deliveries/'+rows[0].id);assert.equal(response.status(),200);detail=await response.json();assert.equal(detail.id,rows[0].id);assert.equal(detail.destination_kind,'DIRECT');assert.equal(detail.state,'OUTCOME_UNKNOWN');assert.equal(detail.attempts,1);assert.equal(detail.manual_retry_allowed,false);assert.equal(detail.delivery_attempts.length,1);assert.equal(detail.delivery_attempts[0].provider_code,'META_NETWORK');assert.match(detail.outcome_review_id,/^[a-f0-9-]{36}$/);assert.equal(typeof detail.safe_error,'string');assert(!detail.safe_error.includes('graph.facebook.com'));assert(!detail.safe_error.includes('WhatsApp group'));assert.equal((await h.providerRead()).filter(r=>r.to===recipient).length,1);}
  let ui={visible:true};try{await s.ownerPage.goto(s.portalOrigin+'/app?view=deliveries&delivery='+rows[0].id);const dialog=s.ownerPage.getByRole('dialog',{name:'Message details',exact:true});await dialog.waitFor();await dialog.getByRole('heading',{name:'Details',exact:true}).waitFor();const visibleText=await dialog.innerText();if(mode==='disconnect-after-acceptance'){assert(visibleText.includes('Not confirmed'));assert(/(?:^|\n)To(?:\n|$)/.test(visibleText));assert(visibleText.includes('First try'));assert(!visibleText.includes('WhatsApp group'));ui.directUnknownGuidanceVerified=true;}else{assert(visibleText.includes(mode==='template'?'Sent':'The customer-service window has closed.'));if(mode==='window-closed'){assert(visibleText.includes('This message was not sent.'));assert(visibleText.includes('Send an approved template from the existing conversation, or wait for the customer to message again.'));ui.windowGuidanceVerified=true;}}}catch(e){ui={visible:false,errorClass:e.name,reason:'Message details UI assertion failed'};}await s.verifyOwner(s.ownerPage);
  if(mode==='disconnect-after-acceptance'){const before={state:detail.state,attempts:detail.attempts,reviewId:detail.outcome_review_id,attemptIds:detail.delivery_attempts.map(a=>a.id),receiptIds:receipts.map(r=>r.id)};const worker=await runDeliveryPass(s,namespace+'-meta');const afterResponse=await s.ownerPage.request.get(s.portalOrigin+'/api/deliveries/'+rows[0].id);assert.equal(afterResponse.status(),200);const after=await afterResponse.json();assert.deepEqual({state:after.state,attempts:after.attempts,reviewId:after.outcome_review_id,attemptIds:after.delivery_attempts.map(a=>a.id),receiptIds:(await h.providerRead()).filter(r=>r.to===recipient).map(r=>r.id)},before);metaUnknown={result:ui.visible?'passed':'failed',at:new Date().toISOString(),deliveryId:rows[0].id,reviewId:detail.outcome_review_id,attemptId:detail.delivery_attempts[0].id,providerCode:'META_NETWORK',receiptId:receipts[0].id,acceptedOnce:true,autoResent:false,worker,ui,evidenceMode:'simulated'};await s.checkpoint({phase:'meta-unknown-diagnostic-proof',...metaUnknown});assert.equal(metaUnknown.result,'passed','Meta unknown diagnostic proof failed');continue;}
  const proof={testId:prefix+(mode==='template'?'detail-1':'detail-2'),result:ui.visible?'passed':'failed',at:new Date().toISOString(),startedAt,finishedAt:new Date().toISOString(),contextId:'tenant_owner-en-desktop',context:{role:'tenant_owner',locale:'en',viewport:'desktop',surface:'portal'},proof:{qualificationBoundary:mode==='template'?'provider-template-acceptance':'provider-window-rejection-not-elapsed-time',mode,outcome:rows[0],receipts,body,flowId:flow.id,ui,evidenceMode:'simulated'}};if(selected.has(proof.testId)){proofs.push(proof);await s.checkpoint({phase:'meta-terminal-result',...proof});}
 }
 assert(metaUnknown,'Meta unknown outcome fixture missing');
 // Settle the fixture's review with STOP (no further attempts, outcome stays UNKNOWN) so later drains see no open Meta review.
 const resolvedReview=await resolveAndReadMetaReview(s,request,metaUnknown,recipients[2],namespace);metaUnknown={...metaUnknown,resolvedReview:{reviewId:metaUnknown.reviewId,resolutionCode:'DELIVERY_NO_FURTHER_ATTEMPTS',observationResult:resolvedReview.result}};if(selected.has(resolvedReviewId))proofs.push(resolvedReview);
 const bound=bindOwnerEvidenceRows(proofs.filter(row=>selected.has(row.testId)),await verifyOwnerEvidence(s));
 // metaUnknown is a supporting fixture (one accepted send, one UNKNOWN attempt, open review), never a PASS row by itself.
 return{evidenceMode:'simulated',namespace,tenantId:s.tenantId,startedAt,finishedAt:new Date().toISOString(),proofs:bound,metaUnknown};
}
