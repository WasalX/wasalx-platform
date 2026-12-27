"use client";
import { Fragment, useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { useI18n } from "../I18nProvider";
import { formatDateTime } from "../../lib/i18n/format.ts";
import { IconTile, Tag } from "../design-system/kit";
import { OperatorFile } from "./OperatorFile";
import styles from "./PlatformConsole.module.css";
import tools from "./OperatorTools.module.css";

type Receipt={id:string;state:string;reason?:string;receivedAt:string;expiresAt:string;version:number|string};
type Page={items:Receipt[];nextCursor?:string|null;refusalAvailable:boolean};
export function MetaDeletionReview({csrfToken,active}:{csrfToken:string;active:boolean}) {
  const {t,locale}=useI18n();const [page,setPage]=useState<Page>();const [busy,setBusy]=useState(false);const [feedback,setFeedback]=useState<string>(),[fileMissing,setFileMissing]=useState(false);
  const [selected,setSelected]=useState<Receipt>();const [state,setState]=useState("NEEDS_INFORMATION");const [file,setFile]=useState<File>();
  const [intent,setIntent]=useState<{key:string;body:Record<string,unknown>;id:string}>();
  const [code,setCode]=useState("");
  async function request(path:string,options:{body?:Record<string,unknown>;key?:string}={}){
    const response=await fetch(`/api/platform-console/meta-deletion${path}`,{method:options.body?"POST":"GET",headers:{"content-type":"application/json","x-wasalx-platform-csrf":csrfToken,...(options.key?{"idempotency-key":options.key}:{})},body:options.body?JSON.stringify(options.body):undefined,cache:"no-store",redirect:"error",signal:AbortSignal.timeout(10000)});
    if (response.status === 401) {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- Full navigation to OIDC login route handler, not a Next.js page.
      window.location.assign("/platform/auth/login?return_to=/platform%23meta-deletion");
    }
    if(!response.ok)throw Object.assign(new Error("Review unavailable"),{status:response.status});return response.json();
  }
  async function load(more=false){setBusy(true);setFeedback(undefined);try{const value=readPage(await request(more&&page?.nextCursor?`?cursor=${page.nextCursor}`:""));setPage({items:more?[...(page?.items??[]),...value.items]:value.items,nextCursor:value.nextCursor,refusalAvailable:value.refusalAvailable});}catch{setFeedback(t("platform.deletion.error"));}finally{setBusy(false);}}
  // The list loads the first time an operator opens this place, not on every console visit.
  const opened=useRef(false),loadFirst=useEffectEvent(()=>{opened.current=true;void load();});
  useEffect(()=>{if(!active||opened.current)return;let current=true;queueMicrotask(()=>{if(current)loadFirst();});return()=>{current=false;};},[active]);
  async function lookup(event:FormEvent<HTMLFormElement>){event.preventDefault();setBusy(true);setFeedback(undefined);try{setPage(readPage(await request("/lookup",{body:{code}})));}catch{setFeedback(t("platform.deletion.error"));}finally{setBusy(false);}}
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(!selected)return;if(!intent&&!file){setFileMissing(true);return;}setBusy(true);setFeedback(undefined);
    try{
      let active=intent;
      if(!active){if(!file||file.size<1||file.size>1048576)throw new Error("Evidence unavailable");const bytes=await file.arrayBuffer();const hash=await crypto.subtle.digest("SHA-256",bytes);const evidenceSha256=[...new Uint8Array(hash)].map(value=>value.toString(16).padStart(2,"0")).join("");
        active={key:crypto.randomUUID(),id:selected.id,body:{expectedVersion:Number(selected.version),state,reason:state==="REFUSED"?"LAWFUL_RETENTION":state==="HELD"?"OUTCOME_UNRESOLVED":"SCOPE_EVIDENCE_REQUIRED",evidenceSha256}};setIntent(active);}
      const outcome=await request(`/${active.id}/review`,{body:active.body,key:active.key}) as Record<string,unknown>;
      if(!outcome||outcome.id!==active.id||outcome.state!==active.body.state||Number(outcome.version)!==Number(active.body.expectedVersion)+1)throw new Error("Review outcome unconfirmed");
      setIntent(undefined);setSelected(undefined);setFile(undefined);await load();
    }catch(error){const status=error&&typeof error==="object"&&"status" in error?Number(error.status):0;
      // Only a lost or server-side failure keeps the same request for reconciliation; a definite rejection admitted nothing.
      if(status>=400&&status<500&&status!==408)setIntent(undefined);
      if(status===409){setSelected(undefined);setFile(undefined);await load();}setFeedback(t("platform.deletion.reviewFailed"));}finally{setBusy(false);}
  }
  // The form stays beside its request, or below the list when that request is no longer in it.
  const inList=Boolean(selected&&page?.items.some(row=>row.id===selected.id));
  const reviewForm=selected?<form className={`${styles.deletionForm} ${tools.detail}`} onSubmit={submit}><p>{t("platform.deletion.reviewNotice")}</p><label>{t("platform.deletion.disposition")}<select disabled={busy||Boolean(intent)} value={state} onChange={event=>setState(event.target.value)}><option value="NEEDS_INFORMATION">{t("operatorTools.deletion.state.NEEDS_INFORMATION")}</option><option value="HELD">{t("operatorTools.deletion.state.HELD")}</option><option value="REFUSED" disabled={!page?.refusalAvailable}>{t("operatorTools.deletion.state.REFUSED")}</option></select></label>
      <fieldset className={tools.plain} disabled={busy||Boolean(intent)}><OperatorFile label={t("platform.deletion.evidence")} accept=".pdf,.txt,.json" fileName={file?.name??""} onSelect={next=>{setFile(next);setFileMissing(false);}} /></fieldset>{fileMissing?<p className="field-error" role="alert">{t("operatorTools.deletion.fileRequired")}</p>:null}<p className={tools.help}>{t("platform.deletion.evidenceHelp")}</p>
      <div className={styles.deletionActions}><button className={styles.primaryButton} type="submit" disabled={busy}>{t(intent?"platform.deletion.retry":"platform.deletion.saveReview")}</button><button className={styles.secondaryButton} type="button" disabled={busy||Boolean(intent)} onClick={()=>setSelected(undefined)}>{t("platform.deletion.cancel")}</button></div>
    </form>:null;
  return <section className={styles.panel} id="meta-deletion" aria-labelledby="meta-deletion-title"><div className={styles.panelHeader}><h2 id="meta-deletion-title">{t("platform.deletion.reviewTitle")}</h2><button className={styles.secondaryButton} type="button" disabled={busy} onClick={()=>void load()}>{t("platform.deletion.refresh")}</button></div>
    {feedback?<p className={styles.dialogFeedback} role="alert">{feedback}</p>:null}
    {!page&&busy?<p className={tools.loading} role="status">{t("platform.deletion.loading")}</p>:null}
    <div className={`${tools.list} ${tools.inset}`}>{page?.items.map(row=>{const code=row.id.slice(-8).toUpperCase(),name=t("operatorTools.deletion.request",{code});return <Fragment key={row.id}><article><IconTile icon="user" /><span className={tools.text}><b>{name}</b><small>{t("operatorTools.deletion.received",{date:formatDateTime(row.receivedAt,locale,{dateStyle:"medium",timeStyle:"short"})})}</small></span>
      <span className={tools.end}><Tag filled={row.state==="SCOPE_REVIEW_REQUIRED"} hue={row.state==="SCOPE_REVIEW_REQUIRED"?"amber":"gray"}>{t(`operatorTools.deletion.state.${row.state}`)}</Tag>{row.state==="REFUSED"?null:<button className={styles.secondaryButton} type="button" aria-label={t("operatorTools.deletion.reviewFor",{name})} disabled={busy||Boolean(intent)} onClick={()=>{setSelected(row);setState("NEEDS_INFORMATION");setFile(undefined);setFileMissing(false);}}>{t("operatorTools.review")}</button>}</span></article>{selected?.id===row.id?reviewForm:null}</Fragment>;})}</div>
    {page&&!page.items.length?<p className={styles.empty}>{t("platform.deletion.empty")}</p>:null}
    {page?.nextCursor?<div className={styles.pagination}><button className={styles.secondaryButton} disabled={busy} type="button" onClick={()=>void load(true)}>{t("platform.deletion.more")}</button></div>:null}
    {inList?null:reviewForm}
    <details className={`${tools.more} ${tools.inset}`}><summary>{t("operatorTools.deletion.find")}</summary><form className={styles.deletionForm} onSubmit={lookup}><label>{t("platform.deletion.code")}<input value={code} disabled={busy||Boolean(intent)} onChange={event=>setCode(event.target.value.trim().toLowerCase())} autoComplete="off" dir="ltr" maxLength={64} pattern="[0-9a-f]{64}" required /></label><div className={styles.deletionActions}><button className={styles.primaryButton} type="submit" disabled={busy||Boolean(intent)}>{t("platform.deletion.find")}</button></div></form></details>
  </section>;
}
function readPage(value:unknown):Page{
  if(!value||typeof value!=="object"||!("refusalAvailable" in value)||typeof value.refusalAvailable!=="boolean"||!("items" in value)||!Array.isArray(value.items)||value.items.length>100)throw new Error("Review unavailable");
  const items=value.items as Receipt[];
  if(items.some(row=>!row||typeof row.id!=="string"||!/^[0-9a-f-]{36}$/iu.test(row.id)||!["SCOPE_REVIEW_REQUIRED","NEEDS_INFORMATION","HELD","REFUSED"].includes(row.state)||!Number.isSafeInteger(Number(row.version))||Number(row.version)<1||!Number.isFinite(Date.parse(row.receivedAt))||!Number.isFinite(Date.parse(row.expiresAt))))throw new Error("Review unavailable");
  const cursor="nextCursor" in value?value.nextCursor:undefined;if(cursor!==undefined&&cursor!==null&&(typeof cursor!=="string"||!/^[0-9a-f-]{36}$/iu.test(cursor)))throw new Error("Review unavailable");
  return{items,nextCursor:cursor as string|null|undefined,refusalAvailable:value.refusalAvailable};
}
