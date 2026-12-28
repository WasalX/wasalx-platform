"use client";

import { flushSync } from "react-dom";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { formatNumber } from "../lib/i18n/format.ts";
import { boundedTextProblem } from "../packages/core/src/operator-field-rules.ts";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { createLatestRequestFence } from "../lib/operator-ui";
import { createAbortableRequestFence } from "./table-window";
import { useVisibleRefresh } from "./use-visible-refresh";
import { PageActions, PageRecord } from "./PageActions";
import { Button } from "./design-system/primitives";
import { Card } from "./design-system/kit";
import { parseTeamRecovery, teamRecoveryKey, type TeamIntent as Intent } from "./teams/recovery";
import { sameAccess, type Access, type Team, type TeamDetail as Detail, type TeamMember } from "./teams/access";
import { Field, PendingChange, Switch } from "./teams/AdminParts";
import { TeamList } from "./teams/TeamList";
import { TeamPeople } from "./teams/TeamPeople";
import { TeamTurnOff } from "./teams/TeamTurnOff";
import { useTeamFacts } from "./teams/use-team-facts";
import styles from "./teams/AdminPages.module.css";
import { ServiceAccess } from "./ServiceAccess";
import type { IdentityOperation } from "../lib/service-access-contract";

export type TeamOperation = Intent["kind"] | "TEAM_LIST" | "TEAM_SHOW" | "TEAM_RECEIPT" | IdentityOperation;
const teamNameMaxLength = 160;
export function SupportTeams({ execute, scope, owner = false, onCountChange }: { execute: <T>(operation: TeamOperation, input: Record<string, unknown>, signal?: AbortSignal) => Promise<T>; scope: string; owner?: boolean; onCountChange?: (summary: { count: number; hasMore: boolean } | null) => void }) {
  const { locale, t } = useI18n();
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [draft, setDraft] = useState({ name: "", note: "", active: true });
  const [showNameError, setShowNameError] = useState(false);
  const [grants, setGrants] = useState<Record<string, Access[]>>({});
  const [grantVersions, setGrantVersions] = useState<Record<string, string>>({});
  const [draftVersion, setDraftVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<Intent | null>(null);
  const [loading, setLoading] = useState(true);
  const [recoveryCorrupt, setRecoveryCorrupt] = useState(false);
  const [reauthenticate, setReauthenticate] = useState(false);
  const fence = useRef(createLatestRequestFence());
  const listFence = useRef(createLatestRequestFence());
  const listAbortFence = useRef(createAbortableRequestFence());
  const detailAbortFence = useRef(createAbortableRequestFence());
  const inFlight = useRef(false);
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
  const [checking, setChecking] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const [automationOpen, setAutomationOpen] = useState(false);
  const { facts, remember } = useTeamFacts({ execute: execute as Parameters<typeof useTeamFacts>[0]["execute"], owner, teams });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const returnTo = useRef<string | null>(null);
  const storageKey = teamRecoveryKey(scope);
  const dirty = selected === "new" ? Boolean(draft.name || draft.note) : Boolean(detail && (draft.name !== detail.name || draft.note !== detail.note || draft.active !== detail.active || Object.keys(grants).length));
  const blocked = busy || Boolean(pending) || recoveryCorrupt || !recoveryReady || denied;
  const listUnavailable = teams === null && !denied && !reauthenticate && !recoveryCorrupt && pending === null;
  const feedbackError = recoveryCorrupt ? t("teamsAdmin.corruptRecovery") : error;

  const failure = useCallback((cause: unknown) => {
    if (!lifecycle.current.mounted || cause instanceof DOMException && cause.name === "AbortError") return;
    const status = (cause as { status?: number } | null)?.status;
    if ((cause as { code?: string } | null)?.code === "REAUTHENTICATION_REQUIRED") {
      setReauthenticate(true); setError(t("teamsAdmin.failed")); return;
    }
    if (status === 401 || status === 403) {
      lifecycle.current.generation++; inFlight.current = false; setDenied(true); setCursor(null);
      setTeams(null); setDetail(null); setSelected(null); setDraft({ name: "", note: "", active: true }); setGrants({}); setGrantVersions({}); setDraftVersion(null);
      fence.current.invalidate(); listFence.current.invalidate();
      setBusy(false); setLoading(false); setTurningOff(false);
    }
    setError(t("teamsAdmin.failed"));
  }, [t]);

  const load = useCallback(async (signal?: AbortSignal, before?: string) => {
    const generation = lifecycle.current.generation;
    const execution = listFence.current.begin();
    const page = await request<{ items: Team[]; next_cursor: string | null }>("TEAM_LIST", { limit: 50, ...(before ? { before } : {}) }, signal).catch(cause => { if (!listFence.current.isCurrent(execution)) throw new DOMException("Stale list", "AbortError"); throw cause; });
    if (!live(generation) || signal?.aborted || !listFence.current.isCurrent(execution)) return;
    setTeams(current => {
      if (!before || !current) return page.items;
      const existing = new Set(current.map(item => item.id));
      return [...current, ...page.items.filter(row => !existing.has(row.id))];
    });
    setCursor(page.next_cursor); setDenied(false); setError(null);
  }, [live, request]);

  useEffect(() => {
    const state = lifecycle.current, list = listFence.current, selection = fence.current, listAbort = listAbortFence.current, detailAbort = detailAbortFence.current;
    state.mounted = true;
    return () => { state.mounted = false; state.generation++; list.invalidate(); selection.invalidate(); listAbort.invalidate(); detailAbort.invalidate(); };
  }, []);
  useEffect(() => {
    if (hydratedStorage.current === storageKey) return;
    const timer = window.setTimeout(() => {
      hydratedStorage.current = storageKey;
      try { setPending(parseTeamRecovery(sessionStorage.getItem(storageKey))); setRecoveryReady(true); setAutomationOpen(sessionStorage.getItem(`wasalx:identity-operation:${scope}`) !== null); }
      catch { setRecoveryCorrupt(true); }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [scope, storageKey]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void load(controller.signal).catch(cause => { if (!controller.signal.aborted) failure(cause); })
        .finally(() => { if (!controller.signal.aborted && lifecycle.current.mounted) setLoading(false); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [failure, load]);

  useEffect(() => {
    if (denied) onCountChange?.(null);
    else if (teams !== null) onCountChange?.({ count: teams.length, hasMore: cursor !== null });
  }, [cursor, denied, onCountChange, teams]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      if (error && selected === null && !busy && !pending && recoveryReady && !recoveryCorrupt) await load(signal);
      else await request("TEAM_LIST", { limit: 1 }, signal);
    } catch (cause) { if (!signal?.aborted) failure(cause); }
  }, [error, selected, busy, pending, recoveryReady, recoveryCorrupt, load, request, failure]);
  useVisibleRefresh(refresh);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (dirty || pending) event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, pending]);

  const reload = async (before?: string) => {
    if (inFlight.current || !recoveryReady || recoveryCorrupt) return;
    const generation = lifecycle.current.generation;
    const listRequest = listAbortFence.current.begin();
    inFlight.current = true; setBusy(true); setLoading(true); setError(null);
    try { await load(listRequest.signal, before); } catch (cause) { if (listRequest.isCurrent()) failure(cause); }
    finally { if (live(generation)) { inFlight.current = false; setBusy(false); setLoading(false); } }
  };

  const open = useCallback(async (id: string, signal?: AbortSignal) => {
    if (inFlight.current || blocked || dirty && !window.confirm(t("teamsAdmin.discard"))) return;
    const generation = lifecycle.current.generation;
    const execution = fence.current.begin();
    inFlight.current = true;
    setSelected(id); setDetail(null); setGrants({}); setGrantVersions({}); setDraftVersion(null); setError(null); setNotice(null);
    setShowNameError(false);
    if (id === "new") { inFlight.current = false; setDraft({ name: "", note: "", active: true }); return; }
    setBusy(true);
    try {
      const next = await request<Detail>("TEAM_SHOW", { team_id: id }, signal);
      if (!fence.current.isCurrent(execution) || signal?.aborted) return;
      setDetail(next); setDraftVersion(next.version); setDraft({ name: next.name, note: next.note, active: next.active });
    } catch (cause) { if (fence.current.isCurrent(execution) && !signal?.aborted) failure(cause); }
    finally { if (live(generation)) { inFlight.current = false; setBusy(false); } }
  }, [blocked, dirty, failure, live, request, t]);
  const openTeam = useCallback((id: string) => {
    const detailRequest = detailAbortFence.current.begin();
    void open(id, detailRequest.signal);
  }, [open]);

  const moreMembers = async () => {
    if (inFlight.current || !detail?.members_next_cursor || blocked) return;
    const generation = lifecycle.current.generation; inFlight.current = true;
    const execution = fence.current.begin(); const id = detail.id;
    const detailRequest = detailAbortFence.current.begin();
    setBusy(true);
    try {
      const page = await request<Detail>("TEAM_SHOW", { team_id: id, members_after: detail.members_next_cursor }, detailRequest.signal);
      if (fence.current.isCurrent(execution) && detailRequest.isCurrent()) setDetail(current => {
        if (current?.id !== id) return current;
        const existing = new Set(current.members.map(member => member.id));
        return { ...current, members_next_cursor: page.members_next_cursor, members: [...current.members, ...page.members.filter(member => !existing.has(member.id))] };
      });
    } catch (cause) { if (fence.current.isCurrent(execution) && detailRequest.isCurrent()) failure(cause); }
    finally { if (live(generation)) { inFlight.current = false; setBusy(false); } }
  };

  const finish = async (result: { state: string; team_id?: string }, intent = pending) => {
    const generation = lifecycle.current.generation;
    if (result.state !== "APPLIED" && result.state !== "CANCELLED") return;
    sessionStorage.removeItem(storageKey); setPending(null);
    if (result.state === "APPLIED" && result.team_id) {
      let next = await request<Detail>("TEAM_SHOW", { team_id: result.team_id });
      // Keep everyone who was already on the page, with their current versions.
      const wanted = detail?.id === next.id ? detail.members.length : 0;
      while (next.members_next_cursor && next.members.length < wanted) {
        const page = await request<Detail>("TEAM_SHOW", { team_id: next.id, members_after: next.members_next_cursor });
        next = { ...next, members_next_cursor: page.members_next_cursor, members: [...next.members, ...page.members] };
      }
      if (!live(generation)) return;
      setSelected(next.id); setDetail(next);
      if (intent?.kind !== "TEAM_GRANT_SAVE" || detail?.id !== next.id) { setDraft({ name: next.name, note: next.note, active: next.active }); setDraftVersion(next.version); }
      if (intent?.member_id) setGrants(current => { const remaining = { ...current }; delete remaining[intent.member_id!]; return remaining; });
      if (intent?.member_id) setGrantVersions(current => { const remaining = { ...current }; delete remaining[intent.member_id!]; return remaining; });
    }
    setNotice(t(result.state === "APPLIED" ? "teamsAdmin.saved" : "teamsAdmin.cancelled"));
    await load();
  };

  /** True once the server confirmed the change and the team was read again. */
  const mutate = async (kind: Intent["kind"], input: Record<string, unknown>): Promise<boolean> => {
    if (inFlight.current || blocked) return false;
    const generation = lifecycle.current.generation;
    const intent: Intent = { operation_id: crypto.randomUUID(), kind, ...(detail ? { team_id: detail.id } : {}), ...(typeof input.member_id === "string" ? { member_id: input.member_id } : {}) };
    // Fail closed if reload-safe receipt identifiers cannot be persisted before dispatch.
    try { sessionStorage.setItem(storageKey, JSON.stringify(intent)); } catch { setError(t("teamsAdmin.storage")); return false; }
    inFlight.current = true; setBusy(true); setPending(intent); setError(null); setNotice(null);
    let confirmed = false;
    try { const result = await request<{ state: string; team_id?: string }>(kind, { ...input, operation_id: intent.operation_id }); if (!live(generation)) return false; confirmed = result.state === "APPLIED" || result.state === "CANCELLED"; await finish(result, intent); return confirmed && live(generation); }
    catch (cause) { if (confirmed || (cause as { code?: string }).code === "REAUTHENTICATION_REQUIRED" || [401, 403].includes((cause as { status?: number }).status ?? 0)) failure(cause); else if (live(generation)) setError(t("teamsAdmin.unknown")); return false; }
    finally { if (live(generation)) { inFlight.current = false; setBusy(false); } }
  };

  const reconcile = async (cancel: boolean) => {
    if (!pending || inFlight.current || !recoveryReady || recoveryCorrupt || denied) return;
    const generation = lifecycle.current.generation;
    inFlight.current = true; setBusy(true); setError(null);
    try {
      const result = await request<{ state: string; team_id?: string }>("TEAM_RECEIPT", { operation_id: pending.operation_id, kind: pending.kind,
        ...(pending.team_id ? { team_id: pending.team_id } : {}), ...(pending.member_id ? { member_id: pending.member_id } : {}), cancel_if_missing: cancel });
      if (!live(generation)) return;
      if (result.state === "UNKNOWN") setError(t("teamsAdmin.unknown")); else await finish(result);
    } catch (cause) { failure(cause); }
    finally { if (live(generation)) { inFlight.current = false; setBusy(false); } }
  };

  const settle = (cancel: boolean) => { setChecking(true); void reconcile(cancel).finally(() => setChecking(false)); };
  const detailsChanged = (active: boolean) => Boolean(detail && (draft.name !== detail.name || draft.note !== detail.note || active !== detail.active));
  const nameProblem = boundedTextProblem(draft.name.trim(), teamNameMaxLength);
  const nameError = !showNameError || !nameProblem ? null
    : nameProblem === "required" ? t("teamsAdmin.nameRequired")
    : nameProblem === "long" ? t("common.forms.tooLong", { max: formatNumber(teamNameMaxLength, locale) })
    : t("common.forms.controlCharacters");
  // Access goes first: saving the team itself gives every person a new version. Each change keeps its own receipt,
  // and the first one that is not confirmed stops the rest, which stay on the page unsaved.
  const saveAll = async (active: boolean) => {
    if (!detail) { await mutate("TEAM_CREATE", { name: draft.name.trim(), note: draft.note }); return; }
    for (const member of detail.members) {
      const access = grants[member.id];
      if (access && !(await mutate("TEAM_GRANT_SAVE", { team_id: detail.id, member_id: member.id, expected_version: grantVersions[member.id] ?? member.version, access }))) return;
    }
    if (detailsChanged(active)) await mutate("TEAM_SAVE", { name: draft.name.trim(), note: draft.note, team_id: detail.id, expected_version: draftVersion, active });
  };
  const rejectName = () => { flushSync(() => setShowNameError(true)); nameInput.current?.focus(); };
  const save = (event: FormEvent) => {
    event.preventDefault();
    // The name is checked only when it is sent, so someone who changes only access is never stopped by it.
    if (nameProblem && (!detail || detailsChanged(draft.active))) { rejectName(); return; }
    setShowNameError(false);
    void saveAll(draft.active);
  };
  const updateGrant = useCallback((member: TeamMember, access: Access[]) => {
    if (sameAccess(access, member.direct_access)) {
      setGrants(current => { const remaining = { ...current }; delete remaining[member.id]; return remaining; });
      setGrantVersions(current => { const remaining = { ...current }; delete remaining[member.id]; return remaining; });
      return;
    }
    setGrantVersions(current => ({ ...current, [member.id]: current[member.id] ?? member.version }));
    setGrants(current => ({ ...current, [member.id]: access }));
  }, []);
  const close = () => {
    if (inFlight.current || dirty && !window.confirm(t("teamsAdmin.discard"))) return;
    fence.current.invalidate(); detailAbortFence.current.invalidate(); returnTo.current = selected;
    if (detail) remember(detail);
    setSelected(null); setDetail(null); setDraft({ name: "", note: "", active: true }); setGrants({}); setGrantVersions({}); setDraftVersion(null); setError(null); setNotice(null);
  };
  // Opening a team moves focus to its name; going back returns it to the team's line.
  useEffect(() => {
    if (selected !== null) headingRef.current?.focus();
    else if (returnTo.current) {
      document.querySelector<HTMLElement>(`[data-team="${CSS.escape(returnTo.current)}"]`)?.focus();
      returnTo.current = null;
    }
  }, [selected]);

  const editing = selected === "new" || detail !== null;
  const canManage = detail?.can_manage !== false;
  const retry = () => { if (selected !== null && selected !== "new" && !detail) openTeam(selected); else void reload(); };
  return <section className={styles.page} aria-labelledby="support-teams-heading" data-unsaved={dirty || undefined}>
    <h2 id="support-teams-heading" className="sr-only">{t("teamsAdmin.title")}</h2>
    <PageActions>{selected !== null
      ? editing ? <Button form="team-form" type="submit" variant="primary" loading={busy} disabled={blocked || Boolean(detail) && !dirty}>{t("teamsAdmin.save")}</Button> : null
      : teams !== null || loading || denied ? <button type="button" className={`wx-button wx-button-primary ${styles.create}`} disabled={blocked || teams === null && !denied} onClick={() => void open("new")}><MarketingIcon name="plus" /><span>{t("teamsAdmin.createTeam")}</span></button> : null}</PageActions>
    {selected !== null ? <PageRecord back={t("teamsAdmin.title")} disabled={busy} onBack={close} title={detail?.name ?? (selected === "new" ? t("teamsAdmin.createTeam") : teams?.find(team => team.id === selected)?.name ?? "")} titleRef={headingRef} /> : null}
    {feedbackError && !(pending && feedbackError === t("teamsAdmin.unknown")) ? <div className={`settings-feedback error ${styles.feedback}`}>
      <p role="alert">{listUnavailable ? t("teamsAdmin.listFailed") : feedbackError}</p>
      <Button disabled={busy || !recoveryReady || recoveryCorrupt} onClick={retry} variant={listUnavailable ? "primary" : "secondary"}>{t("common.actions.retry")}</Button>
    </div> : null}
    {reauthenticate ? <a className="button secondary wx-button" href="/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dteam">{t("tenant.privacy.action.reauthenticate")}</a> : null}
    {notice ? <p role="status" className="settings-feedback success">{notice}</p> : null}
    {pending && (!busy || checking) ? <PendingChange busy={busy} message={t("teamsAdmin.unknown")} check={t("teamsAdmin.check")} cancel={t("teamsAdmin.cancelMissing")} onCheck={() => settle(false)} onCancel={() => settle(true)} /> : null}
    {loading && teams === null || selected !== null && !editing && busy ? <Card><p role="status">{t("teamsAdmin.loading")}</p></Card> : null}
    {teams !== null && selected === null ? <>
      {teams.length || !feedbackError ? <TeamList disabled={blocked} facts={facts} onOpen={openTeam} teams={teams} /> : null}
      {cursor ? <Button className={styles.more} disabled={blocked} onClick={() => void reload(cursor)}>{t("teamsAdmin.more")}</Button> : null}
    </> : null}
    {editing ? <>
      <form id="team-form" className={styles.form} noValidate onSubmit={save}><fieldset disabled={blocked || !canManage}><Card as="div">
        <div className={styles.fields}>
          <label className={styles.field} htmlFor="support-team-name">
            <span id="support-team-name-label">{t("teamsAdmin.name")} <small aria-hidden="true">{t("common.forms.required")}</small></span>
            <input ref={nameInput} id="support-team-name" required maxLength={teamNameMaxLength}
              aria-labelledby="support-team-name-label" aria-invalid={Boolean(nameError) || undefined}
              aria-describedby={nameError ? "support-team-name-error" : undefined}
              value={draft.name} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))}/>
            {nameError ? <small id="support-team-name-error" className="field-error">{nameError}</small> : null}
          </label>
          <Field label={t("teamsAdmin.note")}><input maxLength={250} value={draft.note} onChange={event => setDraft(current => ({ ...current, note: event.target.value }))}/></Field>
        </div>
        {detail ? <div className={styles.setting}><span aria-hidden="true">{t("teamsAdmin.active")}</span><Switch checked={draft.active} disabled={blocked || !canManage} label={t("teamsAdmin.active")} onChange={active => { if (!active && detail.active) { if (nameProblem) rejectName(); else setTurningOff(true); } else setDraft(current => ({ ...current, active })); }} /></div> : null}
      </Card></fieldset></form>
      {detail ? <TeamPeople detail={detail} disabled={blocked} grants={grants} onChange={updateGrant} onMore={() => void moreMembers()} /> : null}
    </> : null}
    {turningOff && detail ? <TeamTurnOff emails={facts.emails?.[detail.id] ?? []} name={detail.name} open={facts.open?.[detail.id]} onClose={() => setTurningOff(false)} onConfirm={() => { setTurningOff(false); setDraft(current => ({ ...current, active: false })); void saveAll(false); }} /> : null}
    {owner ? <details className={styles.moreSettings} open={automationOpen || denied || Boolean(detail)} onToggle={event => { if (!denied && !detail) setAutomationOpen(event.currentTarget.open); }}><summary>{t("teams.serviceAccess")}</summary><div className="panel"><ServiceAccess execute={execute} scope={scope} teamId={detail?.id ?? null}/></div></details> : null}
  </section>;
}
