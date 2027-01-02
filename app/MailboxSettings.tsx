"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { useVisibleRefresh } from "./use-visible-refresh";
import { createLatestRequestFence } from "../lib/operator-ui";
import { PageActions, PageRecord } from "./PageActions";
import { Button } from "./design-system/primitives";
import { Card } from "./design-system/kit";
import { Field, PendingChange } from "./teams/AdminParts";
import { EditorField, EditorForm } from "./EditorForm";
import { MailboxAuthorization } from "./email-setup/MailboxAuthorization";
import { mailboxOAuthMessages, mailboxReturn, mailboxStepUp, startMailboxOAuth } from "./email-setup/oauth";
import { MailboxList } from "./email-setup/MailboxList";
import { MailboxSignature, type Signature } from "./email-setup/MailboxSignature";
import { MailboxTest } from "./email-setup/MailboxTest";
import { withAddress, withTeam } from "./email-setup/defaults";
import styles from "./teams/AdminPages.module.css";
import { availableMailboxProviders, mailboxEnrollment, type MailboxPage, type MailboxProvider, keepsSavedPassword, type MailboxConfig, type MailboxExecute, type MailboxRow } from "../lib/mailbox-contract";

type Receipt = { state: "APPLIED" | "CANCELLED" | "UNKNOWN"; mailbox_id?: string };
type Intent = { operation_id: string; kind: string; mailbox_id?: string; team_id?: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function isIntent(value: unknown): value is Intent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (typeof row.operation_id !== "string" || !UUID.test(row.operation_id) || typeof row.kind !== "string" || !/^MAILBOX_(CREATE|SAVE|VERIFY_START|VERIFY_RECHECK|ACTIVATE|PAUSE|SIGNATURE_SAVE)$/u.test(row.kind)) return false;
  const target = row.kind === "MAILBOX_CREATE" ? null : row.kind === "MAILBOX_SIGNATURE_SAVE" ? "team_id" : "mailbox_id";
  return Object.keys(row).sort().join(",") === (target ? ["operation_id", "kind", target] : ["operation_id", "kind"]).sort().join(",") && (!target || typeof row[target] === "string" && /^[1-9][0-9]{0,15}$/u.test(row[target] as string));
}
export function parseMailboxRecovery(raw: string | null): Intent | null {
  if (raw === null) return null;
  if (raw.length > 1024) throw new Error("Oversized recovery identifiers");
  const value: unknown = JSON.parse(raw);
  if (!isIntent(value)) throw new Error("Invalid recovery identifiers");
  return value;
}

const empty = (team_id: string): MailboxConfig => ({ email: "", name: "", team_id,
  inbound: { host: "", port: 993, user: "", folder: "INBOX", security: "TLS" },
  outbound: { host: "", port: 587, user: "", security: "STARTTLS" } });

export function MailboxSettings({ execute, scope, teams, mutationHeaders }: { mutationHeaders?: Record<string, string>; execute: MailboxExecute; scope: string; teams: Array<{ id: string; name: string }> }) {
  const { locale, t } = useI18n();
  const oauth = mailboxOAuthMessages[locale];
  // A new address starts with the first team and its name as the sender.
  const blank = withTeam(empty(""), teams, teams[0]?.id ?? "");
  const [rows, setRows] = useState<MailboxRow[]>([]);
  const [selected, setSelected] = useState<MailboxRow | null>(null);
  const [editing, setEditing] = useState(false);
  const [config, setConfig] = useState<MailboxConfig>(() => empty(""));
  const [providers, setProviders] = useState<MailboxProvider[]>([]);
  const [method, setMethod] = useState<MailboxProvider | null>(null);
  const [authorizing, setAuthorizing] = useState(false);
  const [authorizationFailed, setAuthorizationFailed] = useState(false);
  const [returned, setReturned] = useState<ReturnType<typeof mailboxReturn>>(null);
  const authorization = useRef<AbortController | null>(null);
  const stepUpLink = useRef<HTMLAnchorElement>(null);
  const [passwords, setPasswords] = useState({ inbound: "", outbound: "" });
  const [pending, setPending] = useState<Intent | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signature, setSignature] = useState<Signature | null>(null);
  const [signatureDraft, setSignatureDraft] = useState("");
  const [replaceFormatting, setReplaceFormatting] = useState(false);
  const [recoveryCorrupt, setRecoveryCorrupt] = useState(false);
  const [reauthenticate, setReauthenticate] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [canCreate, setCanCreate] = useState(false);
  const [mailReady, setMailReady] = useState(false);
  const [checking, setChecking] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const returnTo = useRef<string | null>(null);
  const active = useRef(false);
  const lifecycle = useRef({ mounted: false, generation: 0 });
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [denied, setDenied] = useState(false);
  const hydratedStorage = useRef<string | null>(null);
  const live = useCallback((generation: number) => lifecycle.current.mounted && lifecycle.current.generation === generation, []);
  const request = useCallback(async <T,>(operation: Parameters<typeof execute>[0], input: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    const generation = lifecycle.current.generation;
    try {
      const value = await execute<T>(operation, input, signal);
      if (!live(generation) || signal?.aborted) throw new DOMException("Stale administration request", "AbortError");
      return value;
    } catch (cause) {
      if (!live(generation) || signal?.aborted) throw new DOMException("Stale administration request", "AbortError");
      throw cause;
    }
  }, [execute, live]);
  const listFence = useRef(createLatestRequestFence());
  const selectionFence = useRef(createLatestRequestFence());
  const storageKey = `wasalx:mailbox-operation:${scope}`;
  const enrollment = selected ? null : method;
  const oauthRow = selected && selected.oauth_provider !== undefined ? selected : null;
  useLayoutEffect(() => {
    if (!oauthRow?.oauth_provider || !providers.includes(oauthRow.oauth_provider)) authorization.current?.abort();
  }, [oauthRow, providers]);
  const dirty = editing && (Boolean(enrollment) || JSON.stringify(config) !== JSON.stringify(selected?.config ?? blank) || Boolean(passwords.inbound || passwords.outbound)) || Boolean(signature && signatureDraft !== signature.body);
  const disabled = busy || Boolean(pending) || recoveryCorrupt || !recoveryReady || denied;
  const feedbackError = recoveryCorrupt ? t("mailboxes.corruptRecovery") : error;
  const dirtyRef = useRef(dirty);
  useLayoutEffect(() => { dirtyRef.current = dirty; }, [dirty]);
  const failure = useCallback((cause: unknown) => {
    if (!lifecycle.current.mounted || cause instanceof DOMException && cause.name === "AbortError") return;
    if ((cause as { code?: string } | null)?.code === "REAUTHENTICATION_REQUIRED") {
      setReauthenticate(true); setError(t("mailboxes.failed")); return;
    }
    if ([401, 403].includes((cause as { status?: number } | null)?.status ?? 0)) {
      lifecycle.current.generation++; active.current = false; setDenied(true); setBusy(false); setLoading(false); setCursor(null); setCanCreate(false); setMailReady(false); setProviders([]); setMethod(null); setReturned(null); setAuthorizing(false);
      listFence.current.invalidate(); selectionFence.current.invalidate();
      setRows([]); setSelected(null); setConfig(empty("")); setSignature(null); setSignatureDraft(""); setEditing(false); setPasswords({ inbound: "", outbound: "" });
    }
    setError(t((cause as { status?: number } | null)?.status === 503 ? "inbox.serviceUnavailable" : "mailboxes.failed"));
  }, [t]);
  const readProviders = useCallback((page: MailboxPage) => {
    setProviders(page.can_create === true && mutationHeaders?.["x-wasalx-csrf"] ? availableMailboxProviders(page.oauth_providers) : []);
  }, [mutationHeaders]);
  const load = useCallback(async (signal?: AbortSignal, before?: string) => {
    const generation = lifecycle.current.generation;
    const execution = listFence.current.begin();
    const result = await request<MailboxPage>("MAILBOX_LIST", before ? { before } : {}, signal).catch(cause => { if (!listFence.current.isCurrent(execution)) throw new DOMException("Stale list", "AbortError"); throw cause; });
    if (live(generation) && !signal?.aborted && listFence.current.isCurrent(execution)) { setRows(current => before ? [...current, ...result.items.filter(row => !current.some(existing => existing.id === row.id))] : result.items); setCursor(result.next_cursor); setCanCreate(result.can_create); setMailReady(result.mail_ready); readProviders(result); setDenied(false); }
  }, [live, readProviders, request]);
  useEffect(() => {
    const state = lifecycle.current, list = listFence.current, selection = selectionFence.current;
    state.mounted = true;
    return () => { state.mounted = false; state.generation++; authorization.current?.abort(); list.invalidate(); selection.invalidate(); };
  }, []);
  useEffect(() => {
    if (hydratedStorage.current === storageKey) return;
    const timer = window.setTimeout(() => {
      hydratedStorage.current = storageKey;
      const url = new URL(window.location.href);
      if (url.searchParams.has("mailboxOAuth")) {
        setReturned(mailboxReturn(url));
        url.searchParams.delete("mailboxOAuth");
        window.history.replaceState(window.history.state, "", url);
      }
      try { setPending(parseMailboxRecovery(sessionStorage.getItem(storageKey))); setRecoveryReady(true); }
      catch { setRecoveryCorrupt(true); }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [storageKey]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void load(controller.signal).catch(cause => { if (!controller.signal.aborted) failure(cause); })
        .finally(() => { if (!controller.signal.aborted && lifecycle.current.mounted) setLoading(false); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [failure, load]);
  useEffect(() => { const warn = (event: BeforeUnloadEvent) => { if (dirty || pending) event.preventDefault(); }; window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, [dirty, pending]);

  const reload = async (before?: string) => {
    if (active.current || !recoveryReady || recoveryCorrupt) return;
    const generation = lifecycle.current.generation;
    active.current = true; setBusy(true); setLoading(true); setError(null);
    try { await load(undefined, before); } catch (cause) { failure(cause); }
    finally { if (live(generation)) { active.current = false; setBusy(false); setLoading(false); } }
  };

  const show = async (id: string) => {
    const row = await request<MailboxRow>("MAILBOX_SHOW", { mailbox_id: id });
    if (row.id !== id) throw new Error("Mailbox changed");
    return row;
  };
  const open = async (row: MailboxRow | null) => {
    if (active.current || disabled || dirty && !window.confirm(t("mailboxes.discard"))) return;
    const generation = lifecycle.current.generation;
    const execution = selectionFence.current.begin();
    active.current = true;
    setBusy(true); setError(null); setMessage(null);
    try {
      const next = row ? await show(row.id) : null;
      if (!selectionFence.current.isCurrent(execution)) return;
      setMethod(null); setReturned(null); setAuthorizationFailed(false);
      setSelected(next); setConfig(next?.config ?? blank); setPasswords({ inbound: "", outbound: "" }); setEditing(true); setSignature(null); setReplaceFormatting(false);
    } catch (cause) { if (selectionFence.current.isCurrent(execution)) failure(cause); } finally { if (live(generation)) { active.current = false; setBusy(false); } }
  };
  const mutate = async (kind: Intent["kind"], input: Record<string, unknown>) => {
    if (active.current || disabled) return;
    const generation = lifecycle.current.generation;
    const intent: Intent = { kind, operation_id: crypto.randomUUID(), ...(kind === "MAILBOX_SIGNATURE_SAVE" ? { team_id: String(input.team_id) } : selected ? { mailbox_id: selected.id } : {}) };
    try { sessionStorage.setItem(storageKey, JSON.stringify(intent)); } catch { setError(t("mailboxes.storage")); return; }
    active.current = true; setBusy(true); setPending(intent); setError(null);
    let confirmed = false;
    try {
      const result = await request<Receipt>(kind as Parameters<MailboxExecute>[0], { ...input, operation_id: intent.operation_id });
      if (!live(generation)) return;
      if (result.state !== "APPLIED") throw new Error("unconfirmed");
      confirmed = true;
      sessionStorage.removeItem(storageKey); setPending(null); setMessage(t("mailboxes.saved"));
      setPasswords({ inbound: "", outbound: "" });
      await load();
      if (!live(generation)) return;
      if (result.mailbox_id) {
        const row = await show(result.mailbox_id);
        if (!live(generation)) return;
        setSelected(row); setConfig(row.config);
      } else if (kind === "MAILBOX_CREATE") {
        throw new Error("Missing mailbox receipt target");
      }
      if (kind === "MAILBOX_SIGNATURE_SAVE") {
        const next = await request<Signature>("MAILBOX_SIGNATURE_SHOW", { team_id: input.team_id });
        if (!live(generation)) return;
        setSignature(next); setSignatureDraft(next.body); setReplaceFormatting(false);
      }
    } catch (cause) {
      if (!live(generation)) return;
      // A confirmed draft must not be submitted twice if the following list or detail read fails.
      if (confirmed && kind === "MAILBOX_CREATE") { setEditing(false); setMethod(null); }
      if (confirmed || (cause as { code?: string })?.code === "REAUTHENTICATION_REQUIRED" || [401, 403].includes((cause as { status?: number })?.status ?? 0)) failure(cause);
      else { setPasswords({ inbound: "", outbound: "" }); setError(t("mailboxes.unknown")); }
    }
    finally { if (live(generation)) { active.current = false; setBusy(false); } }
  };
  const reconcile = async (cancel = false) => {
    if (!pending || active.current || !recoveryReady || recoveryCorrupt || denied) return;
    const generation = lifecycle.current.generation;
    active.current = true; setBusy(true);
    try {
      const result = await request<Receipt>("MAILBOX_RECEIPT", { ...pending, cancel_if_missing: cancel });
      if (!live(generation)) return;
      if (result.state !== "APPLIED" && result.state !== "CANCELLED") { setError(t("mailboxes.unknown")); return; }
      sessionStorage.removeItem(storageKey); setPending(null); setError(null); setMessage(t(result.state === "APPLIED" ? "mailboxes.saved" : "mailboxes.cancelled"));
      if (result.state === "APPLIED" && pending.kind === "MAILBOX_CREATE") { setEditing(false); setMethod(null); }
      await load();
      if (!live(generation)) return;
      if (result.state === "APPLIED" && result.mailbox_id) {
        const row = await show(result.mailbox_id);
        if (!live(generation)) return;
        setSelected(row); setConfig(row.config); setEditing(true); setPasswords({ inbound: "", outbound: "" });
      }
      if (result.state === "APPLIED" && pending.kind === "MAILBOX_SIGNATURE_SAVE") {
        const next = await request<Signature>("MAILBOX_SIGNATURE_SHOW", { team_id: pending.team_id });
        if (!live(generation)) return;
        setSignature(next); setSignatureDraft(next.body); setReplaceFormatting(false);
      }
    } catch (cause) { failure(cause); } finally { if (live(generation)) { active.current = false; setBusy(false); } }
  };
  useVisibleRefresh(async signal => {
    try { readProviders(await request<MailboxPage>("MAILBOX_LIST", {}, signal)); }
    catch (cause) { if (!signal?.aborted) { setProviders([]); failure(cause); } }
  });
  const checkTest = async (signal?: AbortSignal) => {
    if (active.current || !selected || oauthRow || selected.verification !== "RUNNING" || dirty) return;
    const execution = selectionFence.current.begin();
    try { const row = await request<MailboxRow>("MAILBOX_VERIFY_STATUS", { mailbox_id: selected.id, operation_id: selected.verification_operation_id }, signal); if (!signal?.aborted && selectionFence.current.isCurrent(execution) && !dirtyRef.current) { setSelected(row); await load(signal); } }
    catch (cause) { if (!signal?.aborted && selectionFence.current.isCurrent(execution)) failure(cause); }
  };
  useVisibleRefresh(checkTest, !disabled);
  const openSignature = async (teamId: string) => {
    if (!teamId || active.current || disabled || dirty && !window.confirm(t("mailboxes.discard"))) return;
    const generation = lifecycle.current.generation, execution = selectionFence.current.begin();
    active.current = true; setBusy(true); setError(null); setMessage(null);
    try {
      const value = await request<Signature>("MAILBOX_SIGNATURE_SHOW", { team_id: teamId });
      if (selectionFence.current.isCurrent(execution)) { setSignature(value); setSignatureDraft(value.body); setReplaceFormatting(false); }
    } catch (cause) { if (selectionFence.current.isCurrent(execution)) failure(cause); }
    finally { if (live(generation)) { active.current = false; setBusy(false); } }
  };
  const close = () => {
    if (active.current || dirty && !window.confirm(t("mailboxes.discard"))) return;
    selectionFence.current.invalidate(); returnTo.current = selected?.id ?? null;
    setMethod(null); setAuthorizationFailed(false); setEditing(false); setSelected(null); setConfig(empty("")); setPasswords({ inbound: "", outbound: "" }); setError(null); setMessage(null);
  };
  // Opening an address moves focus to its name; going back returns it to the address's line.
  useEffect(() => {
    if (editing) headingRef.current?.focus();
    else if (returnTo.current) {
      document.querySelector<HTMLElement>(`[data-mailbox="${CSS.escape(returnTo.current)}"]`)?.focus();
      returnTo.current = null;
    }
  }, [editing, selected?.id]);
  const settle = (cancel: boolean) => { setChecking(true); void reconcile(cancel).finally(() => setChecking(false)); };
  const authorize = async () => {
    if (!oauthRow || !mutationHeaders || active.current || disabled || dirty || reauthenticate) return;
    const generation = lifecycle.current.generation;
    const controller = new AbortController();
    const trigger = document.activeElement;
    authorization.current = controller;
    active.current = true; setBusy(true); setAuthorizing(true);
    setAuthorizationFailed(false); setError(null); setMessage(null);
    try {
      const url = await startMailboxOAuth(oauthRow, providers, mutationHeaders, window.location.origin, controller.signal);
      if (!live(generation) || controller.signal.aborted) return;
      if (url) window.location.assign(url);
      else setAuthorizationFailed(true);
    } catch (cause) {
      if (!live(generation) || controller.signal.aborted) return;
      if ((cause as { code?: string })?.code === "REAUTHENTICATION_REQUIRED") {
        setReauthenticate(true);
        window.requestAnimationFrame(() => {
          if (document.activeElement === trigger || document.activeElement === document.body) stepUpLink.current?.focus();
        });
      } else if ([401, 403].includes((cause as { status?: number })?.status ?? 0)) failure(cause);
      else setAuthorizationFailed(true);
    } finally {
      if (live(generation)) {
        authorization.current = null;
        active.current = false; setAuthorizing(false); setBusy(false);
      }
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    if (enrollment) {
      void mutate("MAILBOX_CREATE", mailboxEnrollment(config, enrollment));
      return;
    }
    void mutate(selected ? "MAILBOX_SAVE" : "MAILBOX_CREATE", { config,
      ...(selected ? { mailbox_id: selected.id, expected_version: selected.version } : {}),
      credentials: { ...(passwords.inbound ? { inbound: passwords.inbound } : {}), ...(passwords.outbound ? { outbound: passwords.outbound } : {}) } });
  };
  const unavailable = enrollment && (!canCreate || !providers.includes(enrollment));
  const locked = disabled || Boolean(selected && (selected.active || oauthRow || selected.editable !== true)) || Boolean(unavailable);
  const Form = enrollment ? EditorForm : "form";
  const IdentityField = enrollment ? EditorField : Field;
  const setServer = (direction: "inbound" | "outbound", value: Partial<MailboxConfig["inbound"]>) => setConfig(current => ({ ...current, [direction]: { ...current[direction], ...value } }));
  const fields = (direction: "inbound" | "outbound") => {
    const configured = direction === "inbound" ? selected?.inbound_credential_configured : selected?.outbound_credential_configured;
    const saved = configured && keepsSavedPassword(selected?.config[direction], config[direction]);
    const again = configured && !saved ? `mailbox-${direction}-password-again` : undefined;
    return <Card as="div"><fieldset className={styles.plainSet} disabled={locked}><legend className={styles.groupTitle}>{t(direction === "inbound" ? "mailboxes.inbound" : "mailboxes.outbound")}</legend>
      <div className={styles.fields}>
        <div className={`${styles.fields} ${styles.server}`}>
          <Field label={t("mailboxes.host")}><input required dir="ltr" value={config[direction].host} maxLength={253} autoComplete="off" onChange={event => setServer(direction, { host: event.target.value })}/></Field>
          <Field label={t("mailboxes.port")}><input required dir="ltr" type="number" min={1} max={65535} value={config[direction].port} onChange={event => setServer(direction, { port: Number(event.target.value) })}/></Field>
        </div>
        <div className={`${styles.fields} ${styles.pair}`} data-keep="true">
          <Field label={t("mailboxes.user")}><input required dir="ltr" value={config[direction].user} maxLength={320} autoComplete="off" onChange={event => setServer(direction, { user: event.target.value })}/></Field>
          <Field label={t("mailboxes.password")}><input type="password" autoComplete="new-password" maxLength={4096} value={passwords[direction]} placeholder={saved ? t("mailboxes.passwordHelp") : undefined} required={!saved} aria-describedby={again} onChange={event => setPasswords(current => ({ ...current, [direction]: event.target.value }))}/></Field>
        </div>
        {again ? <p id={again} className={styles.hint} role="status">{t("mailboxes.passwordAgain")}</p> : null}
      </div>
      {/* A field the browser rejects must be visible for its message. */}
      <details className={styles.moreSettings} onInvalidCapture={event => { event.currentTarget.open = true; }}><summary>{t("emailSetup.moreSettings")}</summary>
        <div className={`${styles.fields} ${styles.pair}`}>
          <Field label={t("mailboxes.security")}><select value={config[direction].security} onChange={event => setServer(direction, { security: event.target.value as "TLS" | "STARTTLS" })}><option value="TLS">TLS</option><option value="STARTTLS">STARTTLS</option></select></Field>
          {direction === "inbound" ? <Field label={t("mailboxes.folder")}><input required dir="ltr" maxLength={255} value={config.inbound.folder} onChange={event => setServer("inbound", { folder: event.target.value })}/></Field> : null}
        </div>
      </details>
    </fieldset></Card>;
  };
  const version = selected ? { mailbox_id: selected.id, expected_version: selected.version } : {};
  return <section className={styles.page} aria-labelledby="mailboxes-heading" data-unsaved={dirty || undefined}>
    <h2 id="mailboxes-heading" className="sr-only">{t("mailboxes.title")}</h2>
    <PageActions>{editing
      ? selected?.active || oauthRow ? null : <Button form="mailbox-form" type="submit" variant="primary" loading={busy} disabled={locked}>{t("mailboxes.saveDraft")}</Button>
      : <button type="button" className={`wx-button wx-button-primary ${styles.create}`} disabled={disabled || !canCreate} onClick={() => void open(null)}><MarketingIcon name="plus" /><span>{t("mailboxes.create")}</span></button>}</PageActions>
    {editing ? <PageRecord back={t("mailboxes.title")} disabled={busy} onBack={close} title={selected?.config.email ?? t("mailboxes.create")} titleRef={headingRef} /> : null}
    {!canCreate && !loading && !feedbackError ? <Card><p className="workspace-access-state" role="status">{t("mailboxes.setupRequired")}</p></Card> : null}
    {!mailReady && !loading && !feedbackError ? <Card><p className="workspace-access-state" role="status">{t("mailboxes.templateReview")}</p></Card> : null}
    {feedbackError && !(pending && feedbackError === t("mailboxes.unknown")) ? <div className={`settings-feedback error ${styles.feedback}`}><p role="alert">{feedbackError}</p><Button disabled={busy || !recoveryReady || recoveryCorrupt} onClick={() => void reload()}>{t("common.actions.retry")}</Button></div> : null}
    {reauthenticate ? <a ref={stepUpLink} className="button secondary wx-button" href={mailboxStepUp}>{t("tenant.privacy.action.reauthenticate")}</a> : null}
    {returned && providers.length > 0 && !feedbackError ? <p className={returned === "authorized" ? "settings-feedback" : "settings-feedback error"} role="status">{oauth[returned]}</p> : null}
    {authorizationFailed && !feedbackError ? <p role="alert" className="settings-feedback error">{oauth.startFailed}</p> : null}
    {message ? <p className="settings-feedback success" role="status">{message}</p> : null}
    {pending && (!busy || checking) ? <PendingChange busy={busy} message={t("mailboxes.unknown")} check={t("mailboxes.check")} cancel={t("mailboxes.cancelMissing")} onCheck={() => settle(false)} onCancel={() => settle(true)} /> : null}
    {editing ? <>
      {!selected && (providers.length > 0 || enrollment) ? <Field label={oauth.method}>
        <select disabled={disabled} value={enrollment ?? ""} onChange={event => {
          setMethod(providers.find(provider => provider === event.target.value) ?? null);
          setPasswords({ inbound: "", outbound: "" });
        }}>
          <option value="">{oauth.password}</option>
          {providers.map(provider => <option key={provider} value={provider}>{oauth[provider]}</option>)}
          {unavailable ? <option disabled value={enrollment}>{oauth.unavailable}</option> : null}
        </select>
      </Field> : null}
      <Form id="mailbox-form" className={styles.form} onSubmit={submit}>
        <Card as="div"><fieldset className={styles.plainSet} disabled={locked}><div className={`${styles.fields} ${styles.pair}`}>
          <IdentityField className={styles.field} label={t("mailboxes.address")} formatError={oauth.emailInvalid}><input required dir="ltr" type="email" maxLength={enrollment ? 255 : 320} value={config.email} onChange={event => setConfig(current => selected ? { ...current, email: event.target.value } : withAddress(current, event.target.value))}/></IdentityField>
          <IdentityField className={styles.field} label={t("mailboxes.team")}><select required value={config.team_id} onChange={event => setConfig(current => selected ? { ...current, team_id: event.target.value } : withTeam(current, teams, event.target.value))}><option value="">{t("mailboxes.chooseTeam")}</option>{selected && !teams.some(team => team.id === selected.config.team_id) ? <option value={selected.config.team_id}>{selected.team_name || t("mailboxes.currentTeam")}</option> : null}{teams.map(team => <option key={team.id} value={team.id}>{team.name}</option>)}</select></IdentityField>
          <IdentityField className={styles.field} label={t("mailboxes.name")}><input required maxLength={160} value={config.name} onChange={event => setConfig(current => ({ ...current, name: event.target.value }))}/></IdentityField>
        </div></fieldset></Card>
        {!enrollment && !oauthRow ? <>{fields("inbound")}{fields("outbound")}</> : null}
      </Form>
      {oauthRow ? <MailboxAuthorization row={oauthRow} providers={providers} disabled={disabled || reauthenticate} authorizing={authorizing} onAuthorize={() => void authorize()} onPause={() => void mutate("MAILBOX_PAUSE", version)} /> : selected ? <MailboxTest dirty={dirty} disabled={disabled} mailReady={mailReady} onActivate={() => void mutate("MAILBOX_ACTIVATE", version)} onCheck={() => void checkTest()} onPause={() => void mutate("MAILBOX_PAUSE", version)} onRecheck={() => void mutate("MAILBOX_VERIFY_RECHECK", version)} onTest={() => void mutate("MAILBOX_VERIFY_START", version)} row={selected} /> : null}
    </> : <>
      {rows.length || loading || !feedbackError ? <MailboxList disabled={disabled} loading={loading} onOpen={row => void open(row)} rows={rows} teams={teams} /> : null}
      {cursor ? <Button className={styles.more} disabled={disabled} onClick={() => void reload(cursor)}>{t("mailboxes.more")}</Button> : null}
      {rows.length || signature ? <MailboxSignature disabled={disabled} draft={signatureDraft} onDraft={setSignatureDraft} onOpen={teamId => void openSignature(teamId)} onReplace={setReplaceFormatting} onSave={value => void mutate("MAILBOX_SIGNATURE_SAVE", { team_id: value.team_id, expected_version: value.version, body: signatureDraft, replace_formatting: replaceFormatting })} replace={replaceFormatting} rows={rows} signature={signature} teams={teams} /> : null}
    </>}
  </section>;
}
