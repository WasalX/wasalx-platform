"use client";
import {Fragment,useCallback,useEffect,useRef,useState} from "react";
import {META_COST_SOURCE_MAX_BYTES,parseMetaCostStatement,parseMetaCostFinanceRetention,type MetaCostStatementInput} from "../../packages/core/src/meta-cost";
import {platformRequest,platformBinaryRequest} from "../../lib/platform-client";
import {formatDateTime,formatNumber} from "../../lib/i18n/format";
import {useI18n} from "../I18nProvider";
import {Card,EmptyNote,IconTile,SectionHead,Tag} from "../design-system/kit";
import costStyles from "../MetaCostUsage.module.css";
import {OperatorFile} from "./OperatorFile";
import {costPeriod} from "./cost-period";
import styles from "./OperatorTools.module.css";
type Row={id:string;version:number;state:string;purpose:string;evidenceMode:string;currency:string;periodFrom:string;periodTo:string;sourceState:string};
type ReviewTarget={targetId:string;state:string;bindingSha256:string;policyVersion:number;outcome:string|null;jobState:string;scopeType:string};
type Detail=Row&{description:MetaCostStatementInput;inputSha256:string;originalSha256:string|null;originalByteSize:number|null;originalMime:string|null;
 writeAttemptId:string|null;writeDisposition:string|null;scanSha256:string|null;currentHeadId:string|null;priorAdjustments:Array<{statementVersionId:string;amount:string}>;
 verificationSha256:string|null;previewSha256:string|null;preview:Record<string,unknown>|null;publication:Record<string,unknown>|null;privacyReviews:ReviewTarget[]};
type Scope={tenantId:string;csrfToken:string};
type Mutation=(path:string,body:unknown)=>Promise<boolean>;

export function MetaCostStatementManagement({scope,accountId,window,revision,mutate,busy,uncertain}:{scope:Scope;accountId:string;window:{from:string;to:string};revision:number;mutate:Mutation;busy:boolean;uncertain:boolean}){
 const{t,locale}=useI18n(),[loaded,setLoaded]=useState<{scope:string;rows:Row[]}|null>(null),[selected,setSelected]=useState("");
 const[detail,setDetail]=useState<{scope:string;value:Detail}|null>(null),[description,setDescription]=useState<MetaCostStatementInput|null>(null),[loading,setLoading]=useState(false),[transfer,setTransfer]=useState(false),[feedback,setFeedback]=useState<string|null>(null);
 const[review,setReview]=useState<Record<string,unknown>|null>(null),[recovery,setRecovery]=useState<Record<string,unknown>|null>(null),[retention,setRetention]=useState<ReturnType<typeof parseMetaCostFinanceRetention>|null>(null),[confirmed,setConfirmed]=useState(false),[importScope,setImportScope]=useState(""),[adding,setAdding]=useState(false);
 // The one pending import and its file name; a new file, scope or saved action clears both.
 const[imported,setImported]=useState({kind:"",name:""}),addButton=useRef<HTMLButtonElement>(null);
 const alive=useRef(true),sequence=useRef(0),detailSequence=useRef(0),fileSequence=useRef(0),[refresh,setRefresh]=useState(0);
 const root=`meta-costs/tenants/${scope.tenantId}/statements`,query=new URLSearchParams({accountId,from:window.from,to:window.to}).toString(),listScope=`${root}?${query}`;
 const rows=loaded?.scope===listScope?loaded.rows:[],chosen=rows.find(row=>row.id===selected),detailScope=`${listScope}/${chosen?.id??""}`;
 const current=detail?.scope===detailScope?detail.value:null,disabled=busy||uncertain||transfer;
 useEffect(()=>{const listCounter=sequence,detailCounter=detailSequence,fileCounter=fileSequence;alive.current=true;return()=>{alive.current=false;listCounter.current++;detailCounter.current++;fileCounter.current++;};},[]);
 const load=useCallback(async(signal?:AbortSignal)=>{const order=++sequence.current;setLoading(true);
  try{const result=await platformRequest<{statements:Row[]}>(scope,listScope,{signal});if(result.statements.length>1000)throw Error("limit");if(alive.current&&order===sequence.current){setLoaded({scope:listScope,rows:result.statements});setFeedback(previous=>previous==="cost.statement.failed"?null:previous);}}
  catch(error){if(!(error instanceof DOMException&&error.name==="AbortError")&&alive.current&&order===sequence.current)setFeedback("cost.statement.failed");}
  finally{if(alive.current&&order===sequence.current)setLoading(false);}
 },[scope,listScope]);
 useEffect(()=>{const controller=new AbortController(),listCounter=sequence,fileCounter=fileSequence;queueMicrotask(()=>{if(!controller.signal.aborted)void load(controller.signal);});return()=>{listCounter.current++;fileCounter.current++;controller.abort();};},[load,revision,refresh]);
 useEffect(()=>{if(!chosen)return;const controller=new AbortController(),counter=detailSequence,order=++counter.current;
  void platformRequest<Detail>(scope,`${root}/${chosen.id}`,{signal:controller.signal}).then(value=>{if(alive.current&&order===detailSequence.current)setDetail({scope:detailScope,value});})
   .catch(error=>{if(!(error instanceof DOMException&&error.name==="AbortError")&&alive.current&&order===detailSequence.current)setFeedback("cost.statement.failed");});
  return()=>{counter.current++;controller.abort();};
 },[scope,root,chosen,detailScope,revision,refresh]);
 const readFile=async(file:File|undefined,kind:"description"|"review"|"recovery"|"retention")=>{
  if(disabled)return;const order=++fileSequence.current,detailOrder=detailSequence.current;setImportScope(detailScope);
  // One pending imported action; a replacement cannot revive another scope's payload.
  setDescription(null);setReview(null);setRecovery(null);setRetention(null);
  setConfirmed(false);setImported({kind,name:file?.name??""});if(!file)return;
  try{if(file.size>524_288)throw Error("limit");const value=JSON.parse(await file.text());if(!alive.current||order!==fileSequence.current||detailOrder!==detailSequence.current)return;
   if(kind==="description"){const parsed=parseMetaCostStatement(value);if(parsed.accountId!==accountId||parsed.periodFrom!==window.from||parsed.periodTo!==window.to)throw Error("scope");setDescription(parsed);}
   else if(kind==="retention")setRetention(parseMetaCostFinanceRetention(value));
   else{if(!value||typeof value!=="object"||Array.isArray(value))throw Error("shape");if(kind==="review")setReview(value);else setRecovery(value);}
   setConfirmed(false);setFeedback(null);
  }catch{if(alive.current&&order===fileSequence.current)setFeedback("cost.statement.invalidFile");}
 };
 const submit=async(path:string,body:unknown)=>{if(disabled)return;if(await mutate(path,body)&&alive.current){if(adding&&description)addButton.current?.focus();setAdding(false);setImported({kind:"",name:""});setReview(null);setRecovery(null);setDescription(null);setRetention(null);setConfirmed(false);setRefresh(value=>value+1);}};
 const transferOriginal=async(file?:File)=>{
  if(!current||disabled||!current.originalSha256)return;if(file)setImported({kind:"original",name:file.name});const owned=current,id=owned.id,order=detailSequence.current;setTransfer(true);setFeedback(null);
  try{
   if(file){if(file.size!==owned.originalByteSize||file.size>META_COST_SOURCE_MAX_BYTES||file.type!==owned.originalMime)throw Error("source");
    const bytes=await file.arrayBuffer(),digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),value=>value.toString(16).padStart(2,"0")).join("");
    if(digest!==owned.originalSha256)throw Error("source");
    const response=await platformBinaryRequest(scope,`${root}/${id}/source`,{method:"PUT",body:bytes,mimeType:owned.originalMime!,signal:AbortSignal.timeout(125_000)});
    const result=await response.json() as {id:string;state:string};if(result.id!==id||result.state!=="READY")throw Error("source");
   }else{const response=await platformBinaryRequest(scope,`${root}/${id}/source`,{signal:AbortSignal.timeout(90_000)}),blob=await response.blob();
    if(blob.size!==owned.originalByteSize||blob.size>META_COST_SOURCE_MAX_BYTES)throw Error("source");
    if(!alive.current||order!==detailSequence.current)return;const url=URL.createObjectURL(blob),link=document.createElement("a");link.href=url;link.download=`cost-source.${owned.originalMime==="application/pdf"?"pdf":owned.originalMime==="text/csv"?"csv":"json"}`;link.click();setTimeout(()=>URL.revokeObjectURL(url),0);
   }
   if(alive.current&&order===detailSequence.current){setRefresh(value=>value+1);setFeedback("cost.statement.transferDone");}
  }catch{if(alive.current&&order===detailSequence.current){setFeedback("cost.statement.transferUnknown");setRefresh(value=>value+1);}}
  finally{if(alive.current)setTransfer(false);}
 };
 const sameDescription=importScope===detailScope&&description?.accountId===accountId&&description.periodFrom===window.from&&description.periodTo===window.to?description:null;
 const reviewMatches=Boolean(importScope===detailScope&&current&&review&&review.expectedVersion===current.version&&review.expectedInputSha256===current.inputSha256&&review.expectedCurrentHeadId===current.currentHeadId);
 const recoveryMatches=Boolean(importScope===detailScope&&current&&recovery&&recovery.expectedVersion===current.version);
 const pick=(kind:"description"|"review"|"recovery"|"retention",label:string)=><OperatorFile label={label} fileName={importScope===detailScope&&imported.kind===kind?imported.name:""} onSelect={file=>void readFile(file,kind)}/>;
 const open=(id:string)=>{setSelected(id);setDescription(null);setRetention(null);setReview(null);setRecovery(null);setConfirmed(false);setImported({kind:"",name:""});};
 return <Card aria-label={t("cost.statement.manage")} className={styles.card}>
  <SectionHead title={t("cost.statement.manage")} action={<span className={styles.end}>
   <button type="button" className={styles.secondary} disabled={loading||disabled} onClick={()=>setRefresh(value=>value+1)}>{t("cost.statement.reload")}</button>
   <button ref={addButton} type="button" className={styles.secondary} aria-expanded={adding} data-action="add" onClick={()=>setAdding(value=>!value)}>{t("operatorTools.statements.add")}</button></span>}/>
  {feedback?<p role={feedback==="cost.statement.transferDone"?"status":"alert"} className={feedback==="cost.statement.transferDone"?undefined:styles.problem}>{t(feedback)}</p>:null}{loading&&loaded?.scope!==listScope?<p role="status">{t("cost.loading")}</p>:null}
  {adding?<fieldset disabled={disabled} className={`${costStyles.fieldset} ${styles.detail}`}><legend className="wx-visually-hidden">{t("operatorTools.statements.add")}</legend>
   {pick("description",t("cost.statement.descriptionFile"))}
   {sameDescription?<><p>{t(`cost.statement.purpose.${sameDescription.basisKind==="UPSTREAM_SOURCE"?"UPSTREAM_CHARGE":"CUSTOMER_CHARGE"}`)} · <bdi>{sameDescription.currency}</bdi></p>
    <p>{costPeriod(sameDescription.periodFrom,sameDescription.periodTo,"UTC",locale)}</p>
    {sameDescription.basisKind==="UPSTREAM_SOURCE"?<p>{t("cost.statement.sourceSummary",{amount:`${sameDescription.currency} ${sameDescription.source.sourceTotal}`,count:formatNumber(sameDescription.lines.length,locale)})}</p>:<p>{t("cost.statement.derivedHelp")}</p>}
    <button type="button" className={styles.primary} onClick={()=>void submit(root,sameDescription)}>{t("cost.statement.reserve")}</button></>:null}
  </fieldset>:null}
  {rows.length?<div className={styles.list}>{rows.map((row,index)=>{const name=costPeriod(row.periodFrom,row.periodTo,"UTC",locale),version=t("cost.manage.version",{count:formatNumber(index+1,locale)}),isOpen=chosen?.id===row.id;
   const action=t(row.state==="REVIEWED"?"operatorTools.statements.publish":row.state==="SOURCE_PENDING"||row.state==="SOURCE_READY"?"operatorTools.review":"operatorTools.view");
   return <Fragment key={row.id}><article><IconTile icon="file"/><span className={styles.text}><b>{name}</b><small>{t(`cost.statement.purpose.${row.purpose}`)} · {version} · {t(`cost.mode.${row.evidenceMode}`)}</small></span>
     <span className={styles.end}>{row.state==="PUBLISHED"?<Tag className={styles.ok} hue="teal" icon="check">{t("cost.statement.state.PUBLISHED")}</Tag>:<Tag>{t(`cost.statement.state.${row.state}`)}</Tag>}
      <button type="button" className={styles.secondary} aria-expanded={isOpen} aria-label={t("operatorTools.actionFor",{action,name:`${name}, ${version}`})} data-record={row.id} onClick={()=>open(isOpen?"":row.id)}>{action}</button></span></article>
    {isOpen?statementDetail():null}</Fragment>;})}</div>:loaded?.scope===listScope&&!adding?<EmptyNote icon="file" title={t("cost.statement.empty")}/>:null}
  <details className={styles.more}><summary>{t("cost.statement.retention")}</summary><fieldset disabled={disabled} className={costStyles.fieldset}>
   <p>{t("cost.statement.retentionHelp")}</p>{pick("retention",t("cost.statement.retentionFile"))}
   {retention&&importScope===detailScope?<><p>{t("cost.statement.retentionDays",{source:formatNumber(retention.sourceDays,locale),record:formatNumber(retention.recordDays,locale)})}</p><button type="button" className={styles.primary} onClick={()=>void submit(`meta-costs/tenants/${scope.tenantId}/finance-retention`,retention)}>{t("cost.statement.approveRetention")}</button></>:null}
  </fieldset></details>
 </Card>;
 function statementDetail(){
  if(!current)return <p role="status" className={styles.detail}>{t("cost.loading")}</p>;
  return <fieldset disabled={disabled} className={`${costStyles.fieldset} ${styles.detail}`}><legend className="wx-visually-hidden">{t("cost.statement.review")}</legend>
   <p>{t(`cost.statement.sourceState.${current.sourceState}`)}</p>
   {current.originalSha256?<>
    {current.sourceState==="RESERVED"?<OperatorFile label={t("cost.statement.original")} accept=".pdf,.csv,.json,application/pdf,text/csv,application/json" fileName={imported.kind==="original"?imported.name:""} onSelect={file=>{if(file)void transferOriginal(file);}}/>:null}
    {current.sourceState==="READY"?<button type="button" className={styles.secondary} onClick={()=>void transferOriginal()}>{t("cost.statement.downloadOriginal")}</button>:null}
    <details><summary>{t("cost.manage.source")}</summary><p className={costStyles.digest}><bdi dir="ltr">{current.originalSha256}</bdi></p></details></>:null}
   {current.state==="SOURCE_READY"||current.state==="REVIEWED"?<><button type="button" className={styles.secondary} onClick={()=>downloadWorksheet({expectedVersion:current.version,expectedInputSha256:current.inputSha256,expectedCurrentHeadId:current.currentHeadId,originalSha256:current.originalSha256,
     reviewSha256:null,subjectCoverage:current.description.basisKind==="UPSTREAM_SOURCE"?"UNKNOWN":"VERIFIED_NO_SUBJECT_DATA",subjectRefs:[],priorAdjustments:current.description.basisKind==="UPSTREAM_SOURCE"&&current.description.source.sourceKind==="FULL_REPLACEMENT"?current.priorAdjustments.map(item=>({statementVersionId:item.statementVersionId,treatment:"UNKNOWN"})):[]})}>{t("cost.statement.reviewWorksheet")}</button>{pick("review",t("cost.statement.reviewFile"))}
    {review?<p>{t(reviewMatches?"cost.statement.reviewBound":"cost.statement.reviewStale")}</p>:null}
    <label className={styles.check}><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>{t("cost.statement.confirmReview")}</label>
    <button type="button" className={styles.primary} disabled={!reviewMatches||!confirmed} onClick={()=>void submit(`${root}/${current.id}/review`,review)}>{t("cost.statement.recordReview")}</button>
    {current.verificationSha256?<button type="button" className={styles.secondary} onClick={()=>void submit(`${root}/${current.id}/preview`,{expectedVersion:current.version,expectedVerificationSha256:current.verificationSha256})}>{t("cost.statement.preview")}</button>:null}
   </>:null}
   {current.preview?<><h3>{t("cost.statement.preview")}</h3><p><bdi dir="ltr">{String(current.preview.currency)} {String(current.preview.amount)}</bdi> · {t(`cost.statement.coverage.${String(current.preview.coverage)}`)}</p>
    <p>{t("cost.statement.difference")}: {current.preview.difference===null?t("cost.pending"):<bdi dir="ltr">{String(current.preview.difference)}</bdi>}</p>
    <p>{t("cost.statement.unresolved",{count:formatNumber(Number(current.preview.unresolvedAssessments)+Number(current.preview.unknownModeAssessments),locale)})}</p>
    <button type="button" className={styles.primary} disabled={current.state!=="REVIEWED"||!current.previewSha256} onClick={()=>void submit(`${root}/${current.id}/publish`,{expectedVersion:current.version,expectedInputSha256:current.inputSha256,expectedVerificationSha256:current.verificationSha256,expectedPreviewSha256:current.previewSha256,expectedCurrentHeadId:current.preview!.currentHeadId})}>{t("cost.statement.publish")}</button></>:null}
   {current.writeDisposition==="UNKNOWN"||current.writeDisposition==="ADMITTED"||current.privacyReviews.some(target=>target.state==="PENDING")?<details><summary>{t("cost.statement.recovery")}</summary><p>{t("cost.statement.recoveryHelp")}</p>
    {pick("recovery",t("cost.statement.recoveryFile"))}
    {current.writeDisposition==="UNKNOWN"||current.writeDisposition==="ADMITTED"?<><button type="button" className={styles.secondary} onClick={()=>downloadWorksheet({expectedVersion:current.version,originalSha256:current.originalSha256,writeAttemptId:current.writeAttemptId,scanSha256:current.scanSha256,outcome:"UNKNOWN",terminalDispositionEvidenceSha256:null})}>{t("cost.statement.recoveryWorksheet")}</button><button type="button" className={styles.secondary} disabled={!recoveryMatches} onClick={()=>void submit(`${root}/${current.id}/reconcile-source`,recovery)}>{t("cost.statement.recordDisposition")}</button></>:null}
    {current.privacyReviews.filter(target=>target.state==="PENDING").map((target,index)=><div key={target.targetId}><p>{t("cost.statement.privacyReview",{count:formatNumber(index+1,locale)})}</p><button type="button" className={styles.secondary} onClick={()=>downloadWorksheet({expectedVersion:current.version,targetId:target.targetId,expectedBindingSha256:target.bindingSha256,expectedPolicyVersion:target.policyVersion,outcome:"UNKNOWN",reviewSha256:null})}>{t("cost.statement.recoveryWorksheet")}</button><button type="button" className={styles.secondary} disabled={!recoveryMatches||recovery?.targetId!==target.targetId||recovery?.expectedBindingSha256!==target.bindingSha256||recovery?.expectedPolicyVersion!==target.policyVersion} onClick={()=>void submit(`${root}/${current.id}/privacy-review`,recovery)}>{t("cost.statement.recordPrivacyReview")}</button></div>)}
   </details>:null}
  </fieldset>;
 }
}

function downloadWorksheet(value:unknown){
 const url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:"application/json"})),link=document.createElement("a");
 link.href=url;link.download="cost-statement-review.json";link.click();setTimeout(()=>URL.revokeObjectURL(url),0);
}
