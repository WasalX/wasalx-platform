import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {spawn} from 'node:child_process';
import {platform} from 'node:os';
import {sha256} from '../scripts/release/simulation-mail-fixtures.mjs';
import {assertNativeMailEffects,assertNativeMailQuiet,assertFrozenMailBudget,parseSmtpEffectRows,assertNativeAuthenticationPrefix,assertRetainedInitialEmail} from '../scripts/release/simulation-mail-assertions.mjs';
import {parsePrivateMail} from '../scripts/release/simulation-private-mail.mjs';
import {isOwnedMailPath} from '../scripts/release/simulation-mail-record.mjs';
const hash='a'.repeat(64),clone=x=>structuredClone(x),recipient='fixture-0032@example.test',customer='customer@alpha.invalid',failure='failure-owned@alpha.invalid';
const config={group_ids:[],matrix:{create:{criteria:{owned_by_nobody:true},channel:{email:true,online:true}},update:{criteria:{owned_by_nobody:true},channel:{email:true,online:true}}}};
const users=[3,4].map(id=>({id,active:true,agent:true,groupFull:true,outOfOffice:false,replacementId:null,mailDeliveryBlockedDays:0,emailSha256:sha256(id===3?recipient:'fixture-0033@example.test'),preferencesSha256:hash,notificationConfig:config}));
const ticket={ownerId:1,groupId:2,mentions:[]};
const customerArticle={articleId:1,ticketId:7,sender:'Customer',type:'email',routingPayloadPresent:true,routingState:'APPLIED',routingAckState:'SUCCEEDED'};
const base={evidenceMode:'simulated',namespace:'owned',groupId:2,channelId:10,configSha256:hash,sourceHashes:{'lib/transaction_dispatcher.rb':hash,'app/jobs/ticket_article_communicate_email_job.rb':hash},fqdn:'qualification.example.test',systemBccBlank:true,accountPlainOwnedSink:true,notificationPlainOwnedSink:true,accountFromSha256:sha256('support@alpha.invalid'),notificationFromSha256:sha256('fixture-0034@example.test'),notificationUsers:users,notificationHistory:[],tickets:[{id:7,...ticket}],queue:{total:0,futureDue:0,failed:0,locked:0,unparsed:0},articles:[customerArticle]};
const notification=(userId,actorKind='agent')=>({userId,type:'update',actorKind,recipient:userId===3?recipient:'fixture-0033@example.test',preferencesSha256:hash});
const spec={actorKind:'agent',interfaceHandle:'application_server',notificationActorKind:'agent',notificationInterfaceHandle:'application_server',notificationType:'update',ticketBefore:ticket,ticketAfter:ticket,notifications:[notification(3)],deliveries:[{sender:'Agent',performOrigin:null,subjectArticle:true,recipient:customer}]};
const budget={namespace:'owned',groupId:2,channelId:10,configSha256:hash,sourceHashes:base.sourceHashes,fqdn:base.fqdn,agentId:4,steps:{reply:spec}};
const outgoing={articleId:2,ticketId:7,createdById:4,messageId:'<reply@alpha.invalid>',sender:'Agent',type:'email',internal:false,performOrigin:null,deliveryStatus:'success',deliveryRetry:1,deliveryChannelId:10,ccBlank:true};
const notifyRow=(id,userId,createdById)=>({id,ticketId:7,userId,type:'update',channels:['online','email'],recipientSha256:users.find(u=>u.id===userId).emailSha256,createdById});
const smtpNotify=userId=>({type:'accepted',from:'fixture-0034@example.test',messageId:`notification.20261003010000.7.${userId}.00000000-0000-4000-8000-000000000001@qualification.example.test`,recipients:[userId===3?recipient:'fixture-0033@example.test']});
function reply(){const after={...clone(base),articles:[customerArticle,outgoing],notificationHistory:[notifyRow(10,3,4)]};return{before:clone(base),after,baseline:[],rows:[{type:'accepted',from:'support@alpha.invalid',messageId:'reply@alpha.invalid',recipients:[customer]},smtpNotify(3)],budget:clone(budget),step:'reply',ticketId:7,articleId:2,operation:{actorId:4,interfaceHandle:'application_server'}};}
test('exact reply plus source-eligible agent notification reconciles; native articleId is preserved',()=>{const p=assertNativeMailEffects(reply());assert.equal(p.deliveries.length,1);assert.equal(p.notifications.length,1);assert.equal(p.unknown,0);});
test('duplicates, unknown accepted effects, wrong recipients/users/history and source drift fail',()=>{for(const mutate of[p=>p.rows.push(clone(p.rows[0])),p=>p.rows.push({type:'accepted',messageId:'unknown',recipients:[customer]}),p=>p.rows[0].recipients=['wrong@alpha.invalid'],p=>p.rows[1]=smtpNotify(4),p=>p.after.notificationHistory[0].createdById=1,p=>p.after.sourceHashes={'changed':hash},p=>p.after.configSha256='b'.repeat(64),p=>p.operation.actorId=3,p=>p.operation.interfaceHandle=null,p=>p.after.tickets[0].ownerId=4]){const p=reply();mutate(p);assert.throws(()=>assertNativeMailEffects(p));}});
test('pending/future/failed/locked/unknown jobs and incomplete route acknowledgments block',()=>{for(const key of['total','futureDue','failed','locked','unparsed']){const s=clone(base);s.queue[key]=1;assert.throws(()=>assertNativeMailQuiet(s));}const s=clone(base);s.articles[0].routingAckState='PENDING';assert.throws(()=>assertNativeMailQuiet(s));});
test('eligibility freeze rejects missing expected recipient, suppression mismatch and blocked mail',()=>{for(const mutate of[p=>p.budget.steps.reply.notifications=[],p=>p.before.notificationUsers[0].mailDeliveryBlockedDays=7,p=>p.budget.steps.reply.notificationInterfaceHandle=null,p=>p.before.notificationUsers[0].outOfOffice=true,p=>p.before.notificationUsers[0].notificationConfig.matrix.update.channel.email=false]){const p=reply();mutate(p);assert.throws(()=>assertFrozenMailBudget(p.before,p.budget,'reply'));}});
function failed(){const p=reply();p.before=clone(p.after);p.baseline=clone(p.rows);p.budget.steps.failure={...clone(spec),interfaceHandle:null,notificationActorKind:'system',notificationInterfaceHandle:'nil-or-scheduler-equivalent',notificationInterfaceEvidence:'source-inferred-not-runtime-observed',deliveries:[],notifications:[notification(3,'system'),notification(4,'system')],failed:{recipient:failure,faultIds:Array.from({length:4},(_,i)=>'owned-reject-'+i)}};p.step='failure';delete p.articleId;p.failedArticleId=3;p.operation={actorId:4,interfaceHandle:null};p.after=clone(p.before);p.after.articles.push({...outgoing,articleId:3,messageId:'<failed@alpha.invalid>',deliveryStatus:'fail',deliveryRetry:4},{articleId:4,ticketId:7,relatedDeliveryArticleId:3,sender:'System',type:'note',internal:true});p.after.notificationHistory.push(notifyRow(11,3,1),notifyRow(12,4,1));p.rows=[...p.baseline,...Array.from({length:4},(_,i)=>[{type:'fault-consumed',faultId:'owned-reject-'+i,kind:'reject'},{type:'rejected',from:'support@alpha.invalid',messageId:'failed@alpha.invalid',recipients:[failure]}]).flat(),smtpNotify(3),smtpNotify(4)];return p;}
test('four exact failed-message rejections coexist with separately reconciled terminal notifications',()=>{const p=assertNativeMailEffects(failed());assert.equal(p.rejectedCount,4);assert.equal(p.deliveries.length,0);assert.equal(p.notifications.length,2);});
test('accepted failed message, wrong rejected MIME, missing fault or unexpected native article fails',()=>{for(const mutate of[p=>p.rows.push({type:'accepted',messageId:'failed@alpha.invalid',recipients:[failure]}),p=>p.rows.find(r=>r.type==='rejected').messageId='wrong@alpha.invalid',p=>p.rows.find(r=>r.type==='fault-consumed').faultId='other',p=>p.after.articles.push({...outgoing,articleId:8}),p=>p.after.articles.find(a=>a.articleId===4).internal=false]){const p=failed();mutate(p);assert.throws(()=>assertNativeMailEffects(p));}});
test('accepted and rejected independent MIME captures are hash-bound and retain thread headers',async()=>{const raw=Buffer.from('Message-ID: <native@alpha.invalid>\r\nReferences: <parent@alpha.invalid>\r\nContent-Type: text/plain\r\n\r\nFixture');const rows=['accepted','rejected'].map(type=>({type,from:'support@alpha.invalid',recipients:[customer],bytesBase64:raw.toString('base64'),sha256:sha256(raw)}));const parse=bytes=>parsePrivateMail(bytes,{python:process.platform==='win32'?'python':'python3'});const proof=await parseSmtpEffectRows(Buffer.from(rows.map(JSON.stringify).join('\n')),parse);assert(proof.every(r=>r.messageId==='native@alpha.invalid'&&r.inReplyTo===''&&r.references==='<parent@alpha.invalid>'));rows[1].sha256='b'.repeat(64);await assert.rejects(parseSmtpEffectRows(Buffer.from(rows.map(JSON.stringify).join('\n')),parse));});
test('owned path containment works on the current OS and rejects siblings/parent/root',()=>{assert(isOwnedMailPath('private','private/email'));assert(!isOwnedMailPath('private','private-other/email'));assert(!isOwnedMailPath('private','private'));assert(!isOwnedMailPath('private','outside'));});
test('headers-only parser supports native HTML mail without weakening default body validation or header uniqueness',async()=>{const raw=Buffer.from('Message-ID: <html@alpha.invalid>\r\nContent-Type: text/html\r\n\r\n<p>Fixture</p>');const opts={python:process.platform==='win32'?'python':'python3',headersOnly:true};assert.equal((await parsePrivateMail(raw,opts)).messageId,'<html@alpha.invalid>');await assert.rejects(parsePrivateMail(raw,{...opts,headersOnly:false}));await assert.rejects(parsePrivateMail(Buffer.from('Message-ID: <one@alpha.invalid>\r\nMessage-ID: <two@alpha.invalid>\r\n\r\nFixture'),opts));});

test('phase-specific native routing requires initial acknowledgment and proves excluded followup/DSN',()=>{for(const step of ['followup','bounce']){const p=reply();p.step=step;p.operation={actorId:5,interfaceHandle:null,ingressEntryPoint:'Channel::EmailParser.process'};p.budget.steps[step]={...clone(spec),actorKind:'inbound',interfaceHandle:null,notificationActorKind:'inbound',notificationInterfaceHandle:null,deliveries:[],notifications:[notification(3,'inbound'),notification(4,'inbound')]};p.before.tickets[0].clientRouteStatus='MATCHED';p.articleId=3;const incoming={articleId:3,ticketId:7,createdById:5,sender:'Customer',type:'email',internal:false,autoResponse:false,routingPayloadPresent:false,routingState:null,routingAckState:null};p.after=clone(p.before);p.after.articles.push(incoming);p.after.notificationHistory=[notifyRow(11,3,5),notifyRow(12,4,5)];p.rows=[smtpNotify(3),smtpNotify(4)];assert.equal(assertNativeMailEffects(p).notifications.length,2);for(const change of [a=>a.autoResponse=true,a=>a.routingState='PENDING',a=>a.routingPayloadPresent=true]){const q=clone(p);change(q.after.articles.at(-1));assert.throws(()=>assertNativeMailEffects(q));}}});

test('private MIME parser works without a process global and honors interpreter and timeout overrides',async()=>{
 const source=readFileSync(new URL('../scripts/release/simulation-private-mail.mjs',import.meta.url),'utf8'),commands=[];
 const timeouts=[];
 const sandbox={
   assert,platform,Buffer,clearTimeout,
   setTimeout(callback,delay){timeouts.push(delay);return setTimeout(callback,delay);},
   spawn(command,args,options){commands.push(command);return spawn(command,args,options);},
 };
 assert.equal(runInNewContext('typeof process',sandbox),'undefined');
 const parse=runInNewContext(source.replace(/^import .*;\r?$/gm,'').replace('export async function','async function')+'\nparsePrivateMail',sandbox);
 const raw=Buffer.from('Message-ID: <processless@alpha.invalid>\r\nContent-Type: text/html\r\n\r\n<p>Fixture</p>');
 assert.equal((await parse(raw,{headersOnly:true})).messageId,'<processless@alpha.invalid>');
 assert.equal(commands[0],platform()==='win32'?'python':'python3');
 assert.equal((await parse(raw,{headersOnly:true,timeoutMs:5_000})).messageId,'<processless@alpha.invalid>');
 assert.deepEqual(timeouts,[10_000,5_000]);
 await assert.rejects(parse(raw,{python:'wasalx-deliberately-missing-python-override',headersOnly:true}));
 assert.equal(commands.at(-1),'wasalx-deliberately-missing-python-override');
 await assert.rejects(parse(Buffer.from('Message-ID: <one@alpha.invalid>\r\nMessage-ID: <two@alpha.invalid>\r\n\r\nFixture'),{headersOnly:true}));
});

test('authentication prefix retains exact captured mail and rejects counterfeit device, actor, time and message provenance',()=>{
 const hash=x=>sha256(typeof x==='string'?x:JSON.stringify(x)),emails=['admin@alpha.invalid','agent@alpha.invalid'];
 const sourceHashes=Object.fromEntries(['app/controllers/application_controller/handles_devices.rb','app/jobs/user_device_log_job.rb','app/models/user_device.rb',...Array.from({length:9},(_,i)=>'email-source-'+i)].map(p=>[p,'a'.repeat(64)]));
 const native={evidenceMode:'simulated',namespace:'owned',notificationPlainOwnedSink:true,channelId:null,tickets:[],articles:[],notificationHistory:[],queue:{total:0,futureDue:0,failed:0,locked:0,unparsed:0},configSha256:'b'.repeat(64),productName:'Fixture',sourceHashes,notificationFromSha256:hash('notice@alpha.invalid'),notificationUsers:emails.map((email,i)=>({id:i+3,roles:i?[2]:[1,2],active:true,agent:true,groupFull:true,emailSha256:hash(email)})),authDevices:emails.map((_,i)=>({id:i+10,userId:i+3,createdAt:'2026-10-03T01:00:02Z'}))};
 const rows=emails.map((email,i)=>({type:'accepted',from:'notice@alpha.invalid',recipients:[email],messageId:'auth-'+i+'@fixture.mail',subject:'Fixture login from a new device',inReplyTo:'',references:'',at:'2026-10-03T01:00:03Z'}));
 const bytes=Buffer.from(rows.map(JSON.stringify).join('\n')+'\n'),baseline={kind:'native-authentication-prefix',evidenceMode:'simulated',namespace:'owned',tenantId:'tenant',sinkId:'c'.repeat(64),preAuthJournalSha256:sha256(Buffer.alloc(0)),rawJournalSha256:sha256(bytes),journalSha256:hash(rows),nativeSha256:hash(native),configSha256:native.configSha256,sourceHashes,productName:'Fixture',observedAt:'2026-10-03T01:00:05Z',actors:emails.map((_,i)=>({userId:i+3,deviceId:i+10,roles:i?[2]:[1,2],startedAt:'2026-10-03T01:00:01Z',completedAt:'2026-10-03T01:00:04Z',signInReceiptSha256:'d'.repeat(64)}))};
 const input={bytes,rows,native,baseline,namespace:'owned',tenantId:'tenant',sinkId:'c'.repeat(64)};
 assert.equal(assertNativeAuthenticationPrefix(input).rows,2);
 for(const mutate of [p=>p.baseline.tenantId='other',p=>p.baseline.rawJournalSha256='e'.repeat(64),p=>p.rows.push({...p.rows[0]}),p=>p.rows[0].subject='Unrelated mail',p=>p.rows[0].from='unknown@alpha.invalid',p=>p.rows[0].inReplyTo='ticket@alpha.invalid',p=>p.rows[0].references='ticket@alpha.invalid',p=>p.rows[0].recipients=[emails[1]],p=>p.rows[0].messageId=p.rows[1].messageId,p=>p.rows[0].type='rejected',p=>p.rows[0].at='2026-10-03T00:59:00Z',p=>p.baseline.actors[0].deviceId=999,p=>p.native.authDevices[0].createdAt='2026-10-03T00:59:00Z',p=>p.baseline.actors[0].completedAt='2026-10-03T01:00:01Z',p=>p.baseline.actors[0].signInReceiptSha256='',p=>delete p.native.sourceHashes['app/models/user_device.rb'],p=>p.native.notificationUsers[0].roles=[2],p=>p.native.queue.total=1,p=>p.native.notificationHistory.push({id:1}),p=>p.native.tickets.push({id:1}),p=>p.native.notificationPlainOwnedSink=false]){
   const p=structuredClone(input);p.bytes=Buffer.from(input.bytes);mutate(p);
   // Rebind hashes so semantic counterexamples cannot pass merely because a caller attests a new digest.
   p.baseline.journalSha256=hash(p.rows);p.baseline.nativeSha256=hash(p.native);p.baseline.sourceHashes=p.native.sourceHashes;
   assert.throws(()=>assertNativeAuthenticationPrefix(p));
 }
 assert.equal(assertNativeAuthenticationPrefix({...input,bytes:Buffer.alloc(0),rows:[],baseline:undefined}),undefined);
});

test('MIME Subject is decoded uniquely while an absent Subject remains compatible',async()=>{
 const raw=Buffer.from('Message-ID: <subject@alpha.invalid>\r\nSubject: =?UTF-8?Q?Fixture_login_from_a_new_device?=\r\nContent-Type: text/html\r\n\r\n<p>Fixture</p>');
 assert.equal((await parsePrivateMail(raw,{headersOnly:true})).subject,'Fixture login from a new device');
 await assert.rejects(parsePrivateMail(Buffer.from('Message-ID: <subject@alpha.invalid>\r\nSubject: First\r\nSubject: Second\r\n\r\nFixture'),{headersOnly:true}));
 assert.equal((await parsePrivateMail(Buffer.from('Message-ID: <absent@alpha.invalid>\r\n\r\nFixture'))).subject,'');
});

test('native port-bearing IDs remain as delivered while parsed defects are explicit',async()=>{
 const raw=Buffer.from('Message-ID: <notification.20261003010000.7.3.00000000-0000-4000-8000-000000000001@qualification.example.test:18526>\r\nIn-Reply-To: <parent@qualification.example.test:18526>\r\nReferences: <ancestor@qualification.example.test:18526>\r\n\t<second@alpha.invalid>\r\nSubject: =?UTF-8?Q?Native_ticket?=\r\nContent-Type: text/plain\r\n\r\nFixture');
 const headers=await parsePrivateMail(raw);assert(headers.messageId.endsWith('@qualification.example.test:18526>'));assert(headers.parsedHeaders.messageId.endsWith('@qualification.example.test>'));assert(headers.headerDefects.messageId.includes('InvalidHeaderDefect'));assert.equal(headers.inReplyTo,'<parent@qualification.example.test:18526>');assert.equal(headers.references,'<ancestor@qualification.example.test:18526> \t<second@alpha.invalid>');assert.equal(headers.subject,'Native ticket');assert.equal(headers.text,'Fixture');
 const p=reply();p.before.fqdn=p.after.fqdn=p.budget.fqdn='qualification.example.test:18526';p.rows[1]={...smtpNotify(3),...headers,messageId:headers.messageId.replaceAll(/[<>]/g,'')};assert.equal(assertNativeMailEffects(p).notifications.length,1);p.budget.fqdn=p.before.fqdn=p.after.fqdn='foreign.local:18526';assert.throws(()=>assertNativeMailEffects(p));
 for(const field of ['Message-ID','In-Reply-To','References'])await assert.rejects(parsePrivateMail(Buffer.concat([Buffer.from(field+': <duplicate@alpha.invalid>\r\n'),raw])));
});

test('retained initial binds exact prior producer, original MIME intent and applied article; foreign or incomplete input fails',()=>{
 const bytes=Buffer.from('Original initial mail'),setup={channel:{channelId:10,groupId:2},routing:{routingVersionId:'route'},ownership:{sinkId:'sink'},effectReceipt:{nativeSha256:hash,journalSha256:hash,configSha256:hash,lastStep:'setup'}};
 const initialIntent={runId:'owned',evidenceMode:'simulated',isolated:true,channelId:10,messageId:'<owned.initial@alpha.invalid>',sha256:sha256(bytes),bytesBase64:bytes.toString('base64')};
 const retained={kind:'reconciled-native-email-initial',evidenceMode:'simulated',namespace:'owned',tenantId:'tenant',channelId:10,sinkId:'sink',routingVersionId:'route',setupEffectReceiptSha256:sha256(JSON.stringify(setup.effectReceipt)),initialIntent,initialIntentSha256:sha256(JSON.stringify(initialIntent)),initial:{ticketId:7,articleId:1},initialReadback:{articles:[{articleId:1,ticketId:7,groupId:2,messageId:initialIntent.messageId,routingState:'APPLIED',routingAckState:'SUCCEEDED'}]},effectReceipt:{...setup.effectReceipt,lastStep:'initial'}};
 assert.equal(assertRetainedInitialEmail(retained,setup,'owned','tenant'),retained);
 const fresh={at:'2026-10-03T05:00:00Z',articles:clone(retained.initialReadback.articles)};assert.equal(assertRetainedInitialEmail(retained,setup,'owned','tenant',fresh),retained);for(const change of [r=>r.at='invalid',r=>r.articles[0].groupId=3,r=>r.articles[0].routingAckState='PENDING',r=>r.articles[0].attachmentIds=[99]]){const observed=clone(fresh);change(observed);assert.throws(()=>assertRetainedInitialEmail(retained,setup,'owned','tenant',observed));}
 for(const mutate of [r=>r.namespace='other',r=>r.tenantId='other',r=>r.channelId=11,r=>r.sinkId='other',r=>r.routingVersionId='other',r=>r.setupEffectReceiptSha256=hash,r=>r.initialIntent.bytesBase64='changed',r=>r.initialIntentSha256=hash,r=>r.initialReadback.articles[0].articleId=2,r=>r.initialReadback.articles[0].groupId=3,r=>r.initialReadback.articles[0].routingAckState='PENDING',r=>r.effectReceipt.lastStep='reply',r=>r.effectReceipt.nativeSha256='',r=>r.effectReceipt.configSha256='b'.repeat(64)]){const copy=clone(retained);mutate(copy);assert.throws(()=>assertRetainedInitialEmail(copy,setup,'owned','tenant'));}
});


test('setup mail settlement observes delayed jobs without submitting any operation again',async()=>{
 const {waitNativeMailQuiet}=await import('../scripts/release/simulation-mail-assertions.mjs');
 const sourceHashes={installed:'a'.repeat(64)},snapshot=total=>({evidenceMode:'simulated',sourceHashes,queue:{total,futureDue:0,failed:0,locked:0,unparsed:0},articles:[]});
 let clock=0,reads=0;const quiet=snapshot(0);
 const result=await waitNativeMailQuiet(async()=>++reads<3?snapshot(1):quiet,sourceHashes,{now:()=>clock,pause:async ms=>{assert.equal(ms,500);clock+=ms;}});
 assert.equal(result,quiet);assert.equal(reads,3);assert.equal(clock,1000);
});
test('setup mail settlement times out without resubmission and rejects unsafe queue/source drift immediately',async()=>{
 const {waitNativeMailQuiet}=await import('../scripts/release/simulation-mail-assertions.mjs');
 const sourceHashes={installed:'a'.repeat(64)},snapshot=()=>({evidenceMode:'simulated',sourceHashes,queue:{total:1,futureDue:0,failed:0,locked:0,unparsed:0},articles:[]});
 let clock=0,reads=0;await assert.rejects(waitNativeMailQuiet(async()=>{reads++;return snapshot();},sourceHashes,{now:()=>clock,pause:async()=>{clock+=120000;}}),/unsettled; reconcile without replay/);assert.equal(reads,2);
 for(const change of [value=>value.queue.failed=1,value=>value.queue.unparsed=1,value=>value.sourceHashes={},value=>{value.queue.total=0;value.queue.locked=1;}]){
  let observed=0;const value=snapshot();change(value);await assert.rejects(waitNativeMailQuiet(async()=>{observed++;return value;},sourceHashes,{pause:async()=>assert.fail('Unsafe observation must fail before waiting')}));assert.equal(observed,1);
 }
});
