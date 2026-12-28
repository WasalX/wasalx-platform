"use client";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { parseMetaTransitionOperatorRequest, type MetaTransitionOperatorAction, type MetaTransitionOperatorRequest, type MetaTransitionOperatorReview, type MetaTransitionOperatorSummary } from "../../packages/core/src/meta-transition-operator-contract.ts";
import { META_TRANSITION_RECEIVER_MAX_LENGTH, META_TRANSITION_TERMS_TEXT_MAX_BYTES, META_TRANSITION_TERMS_VERSION_MAX_LENGTH, metaTransitionReceiverIdProblem, metaTransitionTermsTextProblem, metaTransitionTermsVersionProblem, sha256HexProblem } from "../../packages/core/src/operator-field-rules.ts";
import { isOperatorReview, isOperatorReviewSummary, operatorReviewActions, operatorReviewSettled, operatorReviewStorageKey, parseOperatorReviewIntent, type OperatorReviewIntent } from "../../lib/meta-transition-operator-intent.ts";
import { formatDateTime, formatNumber } from "../../lib/i18n/format.ts";
import { createLatestRequestFence } from "../../lib/operator-ui.ts";
import { useI18n } from "../I18nProvider";
import { Tag } from "../design-system/kit";
import { guardBusyButton } from "../design-system/primitives";
import { MarketingIcon } from "../MarketingIcon";
import { InlineConfirmation, ModalDialog } from "../ModalDialog";
import { useVisibleRefresh } from "../use-visible-refresh";
import styles from "./PlatformConsole.module.css";
import tools from "./OperatorTools.module.css";

type Request = <T>(path: string, options?: { method?: string; body?: Record<string, unknown>; idempotencyKey?: string; signal?: AbortSignal }) => Promise<T>;
type Props = { tenantId: string; tenantName: string; recoveryScope: string; request: Request; close: () => void };
const prefix = "platform.metaTransition.";
const status = (error: unknown) => error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
const doneProof = new Set<string>(["CURRENT", "VERIFIED", "CLONE", "FINAL"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const deadline = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000);

export function MetaTransitionOperator(props: Props) {
  const { t } = useI18n();
  const [plans, setPlans] = useState<MetaTransitionOperatorSummary[]>([]), [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(true), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null), depth = useRef(1);
  const loadFence = useRef(createLatestRequestFence()), alive = useRef(false);
  const pending = useRef<"list" | "write" | null>(null);
  const refreshListRef = useRef<HTMLButtonElement>(null), loadMoreRef = useRef<HTMLButtonElement>(null);
  // A completed list is admissible only after its selected-plan render commits.
  useLayoutEffect(() => { if (!loading && pending.current === "list") pending.current = null; }, [loading]);
  function beginWrite() {
    if (!alive.current || pending.current !== null) return false;
    pending.current = "write"; setBusy(true); return true;
  }
  function endWrite() {
    if (pending.current !== "write") return;
    pending.current = null;
    if (alive.current) setBusy(false);
  }
  function loseAuthority() {
    loadFence.current.invalidate();
    if (pending.current === "list") { pending.current = null; setLoading(false); }
    setPlans([]); setSelected(""); setCursor(null); setFailed(true);
  }
  const base = `operations/tenants/${props.tenantId}/meta/account-transitions`;
  // One page of at most 50 plans; nextCursor continues in the service's stable order.
  async function page(after: string | null, signal?: AbortSignal) {
    const value = await props.request<{ tenantId: string; plans: unknown[]; nextCursor?: unknown }>(after ? `${base}?cursor=${encodeURIComponent(after)}` : base, { signal: deadline(signal) });
    const next = value.nextCursor ?? null;
    if (value.tenantId !== props.tenantId || !Array.isArray(value.plans) || value.plans.length > 50 || !value.plans.every(isOperatorReviewSummary) || new Set(value.plans.map(x => x.id)).size !== value.plans.length
      || (next !== null && (typeof next !== "string" || !uuid.test(next) || next === after))) throw Error("Invalid plan list");
    return { plans: value.plans, next };
  }
  // A refresh rereads as many pages as were shown, so a selected later plan stays listed.
  async function read(signal?: AbortSignal) {
    if (!alive.current || signal?.aborted || pending.current !== null) return;
    pending.current = "list"; setLoading(true);
    const version = loadFence.current.begin();
    const isCurrent = () => !signal?.aborted && loadFence.current.isCurrent(version);
    try {
      let current = await page(null, signal);
      const rows = new Map(current.plans.map(plan => [plan.id, plan]));
      for (let shown = 1; shown < depth.current && current.next; shown++) {
        current = await page(current.next, signal);
        for (const plan of current.plans) rows.set(plan.id, plan);
      }
      if (isCurrent()) { setPlans([...rows.values()]); setCursor(current.next); setFailed(false); }
    } catch { if (isCurrent()) { setPlans([]); setSelected(""); setCursor(null); setFailed(true); } }
    finally { if (isCurrent()) setLoading(false); }
  }
  async function readMore() {
    if (!alive.current || !cursor || pending.current !== null) return;
    const focused = document.activeElement === loadMoreRef.current;
    pending.current = "list"; setLoading(true);
    const version = loadFence.current.begin();
    const isCurrent = () => loadFence.current.isCurrent(version);
    try {
      const next = await page(cursor);
      if (isCurrent()) {
        depth.current += 1;
        setPlans(current => { const ids = new Set(current.map(plan => plan.id)); return [...current, ...next.plans.filter(plan => !ids.has(plan.id))]; });
        setCursor(next.next); setFailed(false);
        if (focused && !next.next) window.requestAnimationFrame(() => refreshListRef.current?.focus());
      }
    } catch { if (isCurrent()) setFailed(true); }
    finally { if (isCurrent()) setLoading(false); }
  }
  // Parent keys this dialog to tenant and authenticated operator context, so the first read runs once per lifetime.
  const readOnMount = useEffectEvent(read);
  useEffect(() => {
    alive.current = true; const controller = new AbortController(), fence = loadFence.current;
    Promise.resolve().then(() => { if (!controller.signal.aborted) void readOnMount(controller.signal); });
    return () => { alive.current = false; fence.invalidate(); controller.abort(); };
  }, []);
  const close = () => { if (pending.current !== "write") props.close(); };
  return <ModalDialog close={close} className={styles.backdrop} aria-labelledby="transition-operator-title"><section className={styles.dialog}>
    <header><div><p className={styles.eyebrow}><bdi>{props.tenantName}</bdi></p><h2 id="transition-operator-title">{t(`${prefix}title`)}</h2></div><button type="button" disabled={busy} aria-label={t("platform.actions.closeDialog")} onClick={close}>×</button></header>
    <section className={styles.detailSection}><p>{t(`${prefix}purpose`)} {t(`${prefix}simulated`)}</p>
      {loading ? <p role="status">{t(`${prefix}loading`)}</p> : null}{failed ? <p role="alert">{t(`${prefix}unavailable`)}</p> : null}
      <label className={styles.transitionSelect}>{t(`${prefix}plan`)}<select value={selected} disabled={busy || loading} onChange={e => setSelected(e.target.value)}><option value="">{t(`${prefix}choose`)}</option>{plans.map(plan => <option key={plan.id} value={plan.id}>{plan.name}</option>)}</select></label>
      {!loading && !failed && !plans.length ? <p>{t(`${prefix}empty`)}</p> : null}
      <div className={styles.transitionActions}>
        <button ref={refreshListRef} className={styles.secondaryButton} type="button" disabled={busy && !loading} aria-busy={loading || undefined} aria-disabled={loading || undefined} onClickCapture={guardBusyButton} onClick={() => void read()}>{t(`${prefix}refreshList`)}</button>
        {cursor ? <button ref={loadMoreRef} className={styles.secondaryButton} type="button" disabled={busy && !loading} aria-busy={loading || undefined} aria-disabled={loading || undefined} onClickCapture={guardBusyButton} onClick={() => void readMore()}>{t(`${prefix}more`)}</button> : null}
      </div>
    </section>
    {selected && plans.some(plan => plan.id === selected) ? <ReviewSession key={`${props.recoveryScope}:${props.tenantId}:${selected}`} {...props} planId={selected} base={`${base}/${selected}/review`} parentLoading={loading} beginWrite={beginWrite} endWrite={endWrite} authorityLost={loseAuthority} /> : null}
  </section></ModalDialog>;
}
function ReviewSession({ planId, base, parentLoading, beginWrite, endWrite, authorityLost, ...props }: Props & { planId: string; base: string; parentLoading: boolean; beginWrite: () => boolean; endWrite: () => void; authorityLost: () => void }) {
  const { t, locale } = useI18n();
  const storageKey = operatorReviewStorageKey(props.recoveryScope, props.tenantId, planId);
  const [view, setView] = useState<MetaTransitionOperatorReview | null>(null), [loading, setLoading] = useState(true);
  const [recoverable, setRecoverable] = useState(false);
  const [saving, setSaving] = useState(false), [held, setHeld] = useState(false), [storageFailed, setStorageFailed] = useState(false);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const intent = useRef<OperatorReviewIntent | null>(null), writing = useRef(false), loadFence = useRef(createLatestRequestFence());
  const statusRef = useRef<HTMLParagraphElement>(null), refreshReviewRef = useRef<HTMLButtonElement>(null);
  const focusAfterWrite = useRef(false);
  useEffect(() => {
    if (saving || !focusAfterWrite.current) return;
    focusAfterWrite.current = false;
    if (document.activeElement === document.body) (statusRef.current ?? refreshReviewRef.current)?.focus();
  }, [saving, held, notice, error]);
  function settle(value: unknown) {
    if (!intent.current || !operatorReviewSettled(intent.current, value)) return false;
    try { window.sessionStorage.removeItem(storageKey); intent.current = null; setRecoverable(false); setHeld(false); setNotice(value.state); return true; }
    catch { setStorageFailed(true); return false; }
  }
  async function read(signal?: AbortSignal) {
    if (writing.current) return;
    const version = loadFence.current.begin();
    const isCurrent = () => !signal?.aborted && loadFence.current.isCurrent(version);
    try {
      const query = intent.current ? `?requestKey=${encodeURIComponent(intent.current.key)}` : "";
      const value = await props.request<unknown>(base + query, { signal: deadline(signal) });
      if (!isOperatorReview(value, props.tenantId, planId)) throw Error("Invalid current review");
      if (isCurrent()) { setView(value); setError(null); settle(value.pendingCommand); }
    } catch (failure) { if (isCurrent()) {
      setView(null); setError(status(failure) === 401 || status(failure) === 403 ? "authority" : "unavailable");
      if (status(failure) === 401 || status(failure) === 403) authorityLost();
    } }
    finally { if (isCurrent()) setLoading(false); }
  }
  // Parent unmounts on tenant, plan or authenticated operator context change, so recovery runs once per lifetime.
  const restoreAndRead = useEffectEvent((signal: AbortSignal) => {
    try { const saved = window.sessionStorage.getItem(storageKey); intent.current = saved === null ? null : parseOperatorReviewIntent(saved, props.recoveryScope, props.tenantId, planId); setHeld(saved !== null); setRecoverable(intent.current !== null); if (saved !== null && !intent.current) setStorageFailed(true); }
    catch { setStorageFailed(true); }
    void read(signal);
  });
  useEffect(() => {
    const controller = new AbortController(), fence = loadFence.current;
    Promise.resolve().then(() => { if (!controller.signal.aborted) restoreAndRead(controller.signal); });
    return () => { fence.invalidate(); controller.abort(); };
  }, []);
  useVisibleRefresh(read, !saving);
  async function submit(action: MetaTransitionOperatorAction, body: MetaTransitionOperatorRequest, resolve = false) {
    if (!view || loading || parentLoading || writing.current || storageFailed) return;
    if (!resolve && (held || intent.current || !view.actions[action] || body.expectedRevision !== view.revision || body.expectedReviewSha256 !== view.reviewSha256)) return;
    let saved = intent.current;
    if (resolve && (!saved || saved.scope !== props.recoveryScope || saved.tenantId !== props.tenantId || saved.planId !== planId)) return;
    // The synchronous parent admission also covers a list request whose loading
    // render has not committed yet. The parent owns release after child removal.
    if (!beginWrite()) return;
    focusAfterWrite.current = true;
    writing.current = true; const version = loadFence.current.begin(), isCurrent = () => loadFence.current.isCurrent(version);
    setSaving(true); setError(null); setNotice(null);
    try {
      if (!resolve) {
        saved = { scope: props.recoveryScope, tenantId: props.tenantId, planId, key: crypto.randomUUID(), action, request: body };
        try { window.sessionStorage.setItem(storageKey, JSON.stringify(saved)); }
        catch { setStorageFailed(true); return; }
        intent.current = saved; setRecoverable(true); setHeld(true);
      }
      if (!saved) return;
      const result = await props.request<unknown>(`${base}/${saved.action.toLowerCase()}${resolve ? "/resolve" : ""}`, { method: "POST", body: { ...saved.request }, idempotencyKey: saved.key, signal: deadline() });
      if (isCurrent() && !settle(result)) setError("uncertain");
    } catch (failure) { if (isCurrent()) { setError(status(failure) === 401 || status(failure) === 403 ? "authority" : "uncertain"); if (status(failure) === 401 || status(failure) === 403) { setView(null); authorityLost(); } } }
    finally { writing.current = false; endWrite(); if (isCurrent()) setSaving(false); }
    // Authenticated read only; a POST is never automatically repeated or resolved.
    if (isCurrent()) await read();
  }
  return <section className={styles.detailSection}>
    {loading ? <p role="status">{t(`${prefix}loading`)}</p> : null}{error ? <p ref={statusRef} tabIndex={-1} role="alert">{t(`${prefix}${error}`)}</p> : null}
    {notice ? <p ref={error ? undefined : statusRef} tabIndex={-1} role="status">{t(`${prefix}result.${notice}`)}</p> : null}
    {held ? <p ref={error || notice ? undefined : statusRef} tabIndex={-1} role="status">{t(`${prefix}held`)}</p> : null}{storageFailed ? <p role="alert">{t(`${prefix}storage`)}</p> : null}
    {view ? <>
      <header className={tools.planHead}><h3><bdi>{view.name}</bdi></h3><Tag>{t(`${prefix}phase.${view.phase}`)}</Tag></header>
      {view.reasons.length ? <ul className={tools.reasons}>{view.reasons.map(reason => <li key={reason}>{t(`${prefix}reason.${reason}`)}</li>)}</ul> : null}
      <dl className={tools.facts}><div><dt>{t(`${prefix}mode`)}</dt><dd>{t(`${prefix}mode.${view.requestedMode}`)}</dd></div><div><dt>{t(`${prefix}currencies`)}</dt><dd><bdi>{view.sourceCurrency ?? t(`${prefix}unknown`)}</bdi> <span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span> <bdi>{view.targetCurrency}</bdi></dd></div><div><dt>{t(`${prefix}connections`)} ({formatNumber(view.connectionCount, locale)})</dt><dd>{view.connectionNames.map((name, i) => <bdi key={i}>{name}</bdi>)}</dd></div></dl>
      <ol className={`${styles.steps} ${tools.steps}`}>{Object.entries(view.proof).map(([name, value]) => <li key={name} data-progress={doneProof.has(value) ? "done" : "waiting"}><i aria-hidden="true" /><span>{t(`${prefix}proof.${name}`)}</span><small>{t(`${prefix}proofState.${value}`)}</small></li>)}
        {view.checkpoints.map(item => <li key={item.stage} data-progress={item.outcome === "SUCCEEDED" ? "done" : item.outcome === "REJECTED" ? "failed" : "current"}><i aria-hidden="true" /><span>{t(`${prefix}stage.${item.stage}`)}</span><small>{t(`${prefix}outcome.${item.outcome}`)}</small></li>)}</ol>
      {!held && !storageFailed ? <ReviewForm key={`${view.revision}:${view.reviewSha256}`} view={view} busy={saving || loading || parentLoading} saving={saving} submit={submit} /> : null}
    </> : null}
    <div className={styles.transitionActions}><button ref={refreshReviewRef} type="button" className={styles.secondaryButton} disabled={(saving || parentLoading) && !loading} aria-busy={loading || undefined} aria-disabled={loading || undefined} onClickCapture={guardBusyButton} onClick={() => { setLoading(true); void read(); }}>{t(`${prefix}refresh`)}</button>
      {held && recoverable && view && !storageFailed ? <button type="button" className={styles.secondaryButton} disabled={(loading || parentLoading) && !saving} aria-busy={saving || undefined} aria-disabled={saving || undefined} onClickCapture={guardBusyButton} onClick={() => { const saved = intent.current; if (saved) void submit(saved.action, saved.request, true); }}>{t(`${prefix}resolve`)}</button> : null}
    </div>
  </section>;
}
type ReviewFieldKey = "reviewKind" | "evidence" | "sourcePayment" | "arrangement" | "receiver" | "termsVersion" | "terms" | "acceptTerms" | "templates" | "flows" | "reviewed";
function ReviewForm({ view, busy, saving, submit }: { view: MetaTransitionOperatorReview; busy: boolean; saving: boolean; submit: (action: MetaTransitionOperatorAction, body: MetaTransitionOperatorRequest) => Promise<void> }) {
  const { t, locale } = useI18n();
  const [action, setAction] = useState<MetaTransitionOperatorAction | "">(""), [confirmation, setConfirmation] = useState<MetaTransitionOperatorRequest | null>(null);
  const [evidence, setEvidence] = useState(""), [templates, setTemplates] = useState(""), [flows, setFlows] = useState("");
  const [payment, setPayment] = useState(view.originalGrant?.sourcePayment ?? ""), [arrangement, setArrangement] = useState(view.originalGrant?.managed?.arrangementVersionId ?? "");
  const [receiver, setReceiver] = useState(view.originalGrant?.managed?.targetReceivingBusinessId ?? ""), [terms, setTerms] = useState(view.originalGrant?.managed?.targetTermsDocumentText ?? ""), [version, setVersion] = useState(view.originalGrant?.managed?.targetTermsVersion ?? "");
  const [accepted, setAccepted] = useState(false), [reviewed, setReviewed] = useState(false), [invalid, setInvalid] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<ReviewFieldKey, string>>>({});
  const fieldRefs = {
    reviewKind: useRef<HTMLSelectElement>(null),
    evidence: useRef<HTMLInputElement>(null),
    sourcePayment: useRef<HTMLSelectElement>(null),
    arrangement: useRef<HTMLSelectElement>(null),
    receiver: useRef<HTMLInputElement>(null),
    termsVersion: useRef<HTMLInputElement>(null),
    terms: useRef<HTMLTextAreaElement>(null),
    acceptTerms: useRef<HTMLInputElement>(null),
    templates: useRef<HTMLInputElement>(null),
    flows: useRef<HTMLInputElement>(null),
    reviewed: useRef<HTMLInputElement>(null),
  };
  const managed = view.requestedMode === "WASALX_MANAGED", fixed = view.originalGrant !== null;
  const selectedArrangement = managed && !fixed && action === "PREREQUISITES"
    ? view.arrangements.find(item => item.id === arrangement)
    : undefined;
  const clearError = (key: ReviewFieldKey) => setErrors(current => current[key] ? { ...current, [key]: undefined } : current);
  const digestError = (value: string, requiredKey: "evidenceRequired" | "templatesRequired" | "flowsRequired") => {
    const problem = sha256HexProblem(value);
    if (!problem) return undefined;
    return t(`${prefix}${problem === "required" ? requiredKey : "evidenceInvalid"}`);
  };
  const receiverError = (value: string) => {
    const problem = metaTransitionReceiverIdProblem(value);
    if (!problem) return undefined;
    if (problem === "long") return t(`${prefix}receiverTooLong`, { max: formatNumber(META_TRANSITION_RECEIVER_MAX_LENGTH, locale) });
    return t(`${prefix}${problem === "required" ? "receiverRequired" : "receiverInvalid"}`);
  };
  const termsVersionError = (value: string) => {
    const problem = metaTransitionTermsVersionProblem(value);
    if (!problem) return undefined;
    if (problem === "long") return t(`${prefix}termsVersionTooLong`, { max: formatNumber(META_TRANSITION_TERMS_VERSION_MAX_LENGTH, locale) });
    return t(`${prefix}${problem === "required" ? "termsVersionRequired" : "termsVersionInvalid"}`);
  };
  const termsTextError = (value: string) => {
    const problem = metaTransitionTermsTextProblem(value);
    if (!problem) return undefined;
    return problem === "long"
      ? t(`${prefix}termsTooLong`, { max: formatNumber(META_TRANSITION_TERMS_TEXT_MAX_BYTES, locale) })
      : t(`${prefix}termsRequired`);
  };

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const nextErrors: Partial<Record<ReviewFieldKey, string>> = {};
    if (!action) {
      nextErrors.reviewKind = t(`${prefix}reviewKindRequired`);
    } else {
      const evidenceProblem = digestError(evidence, "evidenceRequired");
      if (evidenceProblem) nextErrors.evidence = evidenceProblem;
      if (action === "PREREQUISITES") {
        if (!payment) nextErrors.sourcePayment = t(`${prefix}sourcePaymentRequired`);
        if (managed) {
          if (!arrangement) nextErrors.arrangement = t(`${prefix}arrangementRequired`);
          const receiverProblem = receiverError(receiver);
          if (receiverProblem) nextErrors.receiver = receiverProblem;
          const versionProblem = termsVersionError(version);
          if (versionProblem) nextErrors.termsVersion = versionProblem;
          const termsProblem = termsTextError(terms);
          if (termsProblem) nextErrors.terms = termsProblem;
          if (!accepted) nextErrors.acceptTerms = t(`${prefix}acceptTermsRequired`);
        }
      }
      if (action === "TARGET") {
        const templatesProblem = digestError(templates, "templatesRequired");
        if (templatesProblem) nextErrors.templates = templatesProblem;
        const flowsProblem = digestError(flows, "flowsRequired");
        if (flowsProblem) nextErrors.flows = flowsProblem;
      }
      if (!reviewed) nextErrors.reviewed = t(`${prefix}confirmEvidenceRequired`);
    }
    const order: ReviewFieldKey[] = ["reviewKind", "evidence", "sourcePayment", "arrangement", "receiver", "termsVersion", "terms", "acceptTerms", "templates", "flows", "reviewed"];
    const firstInvalid = order.find(key => Boolean(nextErrors[key]));
    if (firstInvalid) {
      flushSync(() => { setInvalid(false); setConfirmation(null); setErrors(nextErrors); });
      fieldRefs[firstInvalid].current?.focus();
      return;
    }
    setErrors({});
    if (!action || !view.actions[action]) return;
    const parsed = parseMetaTransitionOperatorRequest(action, { expectedRevision: view.revision, expectedReviewSha256: view.reviewSha256, evidenceSha256: evidence, confirmed: true,
      ...(action === "PREREQUISITES" ? { sourcePayment: payment, ...(managed ? { managed: { arrangementVersionId: arrangement, targetReceivingBusinessId: receiver, targetTermsDocumentText: terms, targetTermsVersion: version } } : {}) } : {}),
      ...(action === "TARGET" ? { templateEvidenceSha256: templates, flowEvidenceSha256: flows } : {}) });
    if (!parsed || new TextEncoder().encode(JSON.stringify(parsed)).byteLength > 65536 || action === "PREREQUISITES" && (view.requestedMode === "CUSTOMER" ? parsed.sourcePayment !== "CARD" : !accepted || !fixed && !view.arrangements.some(x => x.id === arrangement))) { setInvalid(true); return; }
    setInvalid(false); setConfirmation(parsed);
  }
  const changeCommercial = (change: () => void) => { change(); setAccepted(false); setConfirmation(null); };
  return <form noValidate onSubmit={prepare} onChangeCapture={() => setConfirmation(null)}>
    <div className={styles.transitionFields}><label><span id="transition-review-kind-label">{t(`${prefix}reviewKind`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><select ref={fieldRefs.reviewKind} name="reviewKind" required value={action} disabled={busy} aria-labelledby="transition-review-kind-label" aria-invalid={Boolean(errors.reviewKind) || undefined} aria-describedby={errors.reviewKind ? "transition-review-kind-error" : undefined} onChange={e => { setAction(e.target.value as typeof action); setAccepted(false); setReviewed(false); setInvalid(false); setErrors({}); }}><option value="">{t(`${prefix}choose`)}</option>{operatorReviewActions.filter(a => view.actions[a]).map(a => <option key={a} value={a}>{t(`${prefix}action.${a}`)}</option>)}</select>{errors.reviewKind ? <small id="transition-review-kind-error" className="field-error">{errors.reviewKind}</small> : null}</label>
      {action ? <>
        <p>{t(`${prefix}help.${action}`)}</p>
        <label><span id="transition-evidence-label">{t(`${prefix}evidence`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={fieldRefs.evidence} name="evidence" required value={evidence} dir="ltr" autoComplete="off" disabled={busy} aria-labelledby="transition-evidence-label" aria-invalid={Boolean(errors.evidence) || undefined} aria-describedby={errors.evidence ? "transition-evidence-input-error" : undefined} onChange={e => { const next = e.target.value; setEvidence(next); if (errors.evidence && !sha256HexProblem(next)) clearError("evidence"); }} />{errors.evidence ? <small id="transition-evidence-input-error" className="field-error">{errors.evidence}</small> : null}</label>
        {action === "PREREQUISITES" ? <>
          {fixed ? <p>{t(`${prefix}originalGrant`)}</p> : null}
          <label><span id="transition-source-payment-label">{t(`${prefix}sourcePayment`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><select ref={fieldRefs.sourcePayment} required value={payment} disabled={busy || fixed} aria-labelledby="transition-source-payment-label" aria-invalid={Boolean(errors.sourcePayment) || undefined} aria-describedby={errors.sourcePayment ? "transition-source-payment-error" : undefined} onChange={e => { const next = e.target.value as typeof payment; changeCommercial(() => setPayment(next)); if (errors.sourcePayment && next) clearError("sourcePayment"); }}><option value="">{t(`${prefix}choose`)}</option><option value="CARD">{t(`${prefix}payment.CARD`)}</option>{managed ? <option value="LINE">{t(`${prefix}payment.LINE`)}</option> : null}</select>{errors.sourcePayment ? <small id="transition-source-payment-error" className="field-error">{errors.sourcePayment}</small> : null}</label>
          {managed ? <>
            <div className={styles.transitionSelect}>
              <label><span id="transition-arrangement-label">{t(`${prefix}arrangement`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><select ref={fieldRefs.arrangement} value={arrangement} required disabled={busy || fixed} aria-labelledby="transition-arrangement-label" aria-invalid={Boolean(errors.arrangement) || undefined} aria-describedby={errors.arrangement ? "transition-arrangement-error" : undefined} onChange={e => { const next = e.target.value; changeCommercial(() => setArrangement(next)); if (errors.arrangement && next) clearError("arrangement"); }}><option value="">{t(`${prefix}choose`)}</option>{fixed ? <option value={arrangement}>{t(`${prefix}originalArrangement`)}</option> : view.arrangements.map(item => <option key={item.id} value={item.id}>{item.label} · {formatDateTime(item.expiresAt, locale)}</option>)}</select>{errors.arrangement ? <small id="transition-arrangement-error" className="field-error">{errors.arrangement}</small> : null}</label>
              {selectedArrangement ? <p aria-hidden="true">{t(`${prefix}arrangementExpiry`)} <time dateTime={selectedArrangement.expiresAt}><bdi>{formatDateTime(selectedArrangement.expiresAt, locale)}</bdi></time></p> : null}
            </div>
            <label><span id="transition-receiver-label">{t(`${prefix}receiver`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={fieldRefs.receiver} required value={receiver} onChange={e => { const next = e.target.value; changeCommercial(() => setReceiver(next)); if (errors.receiver && !metaTransitionReceiverIdProblem(next)) clearError("receiver"); }} dir="ltr" inputMode="numeric" readOnly={fixed} disabled={busy} aria-labelledby="transition-receiver-label" aria-invalid={Boolean(errors.receiver) || undefined} aria-describedby={errors.receiver ? "transition-receiver-error" : undefined} />{errors.receiver ? <small id="transition-receiver-error" className="field-error">{errors.receiver}</small> : null}</label>
            <label><span id="transition-terms-version-label">{t(`${prefix}termsVersion`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={fieldRefs.termsVersion} required value={version} onChange={e => { const next = e.target.value; changeCommercial(() => setVersion(next)); if (errors.termsVersion && !metaTransitionTermsVersionProblem(next)) clearError("termsVersion"); }} dir="ltr" readOnly={fixed} disabled={busy} aria-labelledby="transition-terms-version-label" aria-invalid={Boolean(errors.termsVersion) || undefined} aria-describedby={errors.termsVersion ? "transition-terms-version-error" : undefined} />{errors.termsVersion ? <small id="transition-terms-version-error" className="field-error">{errors.termsVersion}</small> : null}</label>
            <label><span id="transition-terms-text-label">{t(`${prefix}terms`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><textarea ref={fieldRefs.terms} required value={terms} onChange={e => { const next = e.target.value; changeCommercial(() => setTerms(next)); if (errors.terms && !metaTransitionTermsTextProblem(next)) clearError("terms"); }} dir="auto" readOnly={fixed} disabled={busy} aria-labelledby="transition-terms-text-label" aria-invalid={Boolean(errors.terms) || undefined} aria-describedby={errors.terms ? "transition-terms-text-error" : undefined} />{errors.terms ? <small id="transition-terms-text-error" className="field-error">{errors.terms}</small> : null}</label>
            <div>
              <label className={styles.transitionCheck}>
                <input ref={fieldRefs.acceptTerms} type="checkbox" name="acceptTerms" required checked={accepted} disabled={busy}
                  aria-invalid={Boolean(errors.acceptTerms) || undefined} aria-describedby={errors.acceptTerms ? "transition-terms-error" : undefined}
                  onChange={e => { setAccepted(e.target.checked); if (e.target.checked) clearError("acceptTerms"); }} />
                <span>{t(`${prefix}acceptTerms`)} <small aria-hidden="true">{t("common.forms.required")}</small></span>
              </label>
              {errors.acceptTerms ? <small id="transition-terms-error" className="field-error">{errors.acceptTerms}</small> : null}
            </div>
          </> : null}
        </> : null}
        {action === "TARGET" ? <><label><span id="transition-templates-label">{t(`${prefix}templates`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={fieldRefs.templates} name="templates" required value={templates} dir="ltr" disabled={busy} aria-labelledby="transition-templates-label" aria-invalid={Boolean(errors.templates) || undefined} aria-describedby={errors.templates ? "transition-templates-error" : undefined} onChange={e => { const next = e.target.value; setTemplates(next); if (errors.templates && !sha256HexProblem(next)) clearError("templates"); }} />{errors.templates ? <small id="transition-templates-error" className="field-error">{errors.templates}</small> : null}</label><label><span id="transition-flows-label">{t(`${prefix}flows`)} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={fieldRefs.flows} name="flows" required value={flows} dir="ltr" disabled={busy} aria-labelledby="transition-flows-label" aria-invalid={Boolean(errors.flows) || undefined} aria-describedby={errors.flows ? "transition-flows-error" : undefined} onChange={e => { const next = e.target.value; setFlows(next); if (errors.flows && !sha256HexProblem(next)) clearError("flows"); }} />{errors.flows ? <small id="transition-flows-error" className="field-error">{errors.flows}</small> : null}</label></> : null}
        <div>
          <label className={styles.transitionCheck}>
            <input ref={fieldRefs.reviewed} type="checkbox" name="reviewed" required checked={reviewed} disabled={busy}
              aria-invalid={Boolean(errors.reviewed) || undefined} aria-describedby={errors.reviewed ? "transition-evidence-error" : undefined}
              onChange={e => { setReviewed(e.target.checked); if (e.target.checked) clearError("reviewed"); }} />
            <span>{t(`${prefix}confirmEvidence`)} <small aria-hidden="true">{t("common.forms.required")}</small></span>
          </label>
          {errors.reviewed ? <small id="transition-evidence-error" className="field-error">{errors.reviewed}</small> : null}
        </div>
      </> : null}
    </div>
    {invalid ? <p role="alert">{t(`${prefix}invalid`)}</p> : null}
    {confirmation && action ? <InlineConfirmation className={styles.supportConfirmation} busy={busy} aria-labelledby="transition-review-confirm" cancel={() => setConfirmation(null)}><div><b id="transition-review-confirm">{t(`${prefix}confirmTitle`)}</b><p>{t(`${prefix}confirmBody`)}</p></div><div><button type="button" data-inline-confirm-initial-focus className={styles.secondaryButton} disabled={busy} onClick={() => setConfirmation(null)}>{t("platform.actions.cancel")}</button><button type="button" className={styles.primaryButton} disabled={!saving && (busy || !view.actions[action])} aria-busy={saving || undefined} aria-disabled={saving || undefined} onClickCapture={guardBusyButton} onClick={() => void submit(action, confirmation)}>{t(`${prefix}record`)}</button></div></InlineConfirmation> : <div className={styles.transitionActions}><button type="submit" className={styles.primaryButton} disabled={busy || !operatorReviewActions.some(a => view.actions[a]) || (action !== "" && !view.actions[action])}>{t(`${prefix}review`)}</button></div>}
  </form>;
}
