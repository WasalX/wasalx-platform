"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./I18nProvider";
import { ModalDialog } from "./ModalDialog";
import { useVisibleRefresh } from "./use-visible-refresh";
import { operatorFailureMessage, createLatestRequestFence, operatorResponseFailure, type CodedOperatorError } from "../lib/operator-ui";
import type { NativeAccountObservation } from "../lib/control-plane-data";
import { NativeAccountStatus } from "./NativeAccountStatus";

type Member = { user_id: string; display_name: string; email: string };
type Projection = { user_id: string; revision: string | number; applied_revision?: string | number; native_user_id?: string | null; sync_state: string; member_state: string; nativeObservation?: NativeAccountObservation };
type State = { enabled: boolean; available?: boolean; members: Projection[]; next_cursor?: string | null };
type Candidate = { id: string; name: string; email: string; active: boolean };
type CandidatePage = { candidates: Candidate[]; next_cursor: string | null };
type Failure = { message: string; code?: string };
type ObservationMember = { user_id: string; nativeObservation?: NativeAccountObservation };

async function fetchWorkspaceAccessPage(cursor: string | null, signal?: AbortSignal): Promise<State> {
  const path = cursor ? `/api/team/workspace-access?cursor=${encodeURIComponent(cursor)}` : "/api/team/workspace-access";
  const response = await fetch(path, { cache: "no-store", signal });
  if (!response.ok) throw new Error();
  const page = await response.json() as State;
  const nextCursor = typeof page.next_cursor === "string" && page.next_cursor ? page.next_cursor : null;
  if (nextCursor && nextCursor === cursor) throw new Error();
  return { ...page, next_cursor: nextCursor };
}

async function fetchWorkspaceAccessCandidatesPage(
  userId: string,
  cursor: string | null,
  fallbackError: string,
  signal?: AbortSignal,
): Promise<CandidatePage> {
  const path = cursor
    ? `/api/team/workspace-access?userId=${encodeURIComponent(userId)}&cursor=${encodeURIComponent(cursor)}`
    : `/api/team/workspace-access?userId=${encodeURIComponent(userId)}`;
  const response = await fetch(path, { cache: "no-store", signal });
  if (!response.ok) throw await operatorResponseFailure(response, fallbackError);
  const result = await response.json() as { candidates: Candidate[]; next_cursor?: string | null };
  const nextCursor = typeof result.next_cursor === "string" && result.next_cursor ? result.next_cursor : null;
  if (nextCursor && nextCursor === cursor) throw new Error();
  return { candidates: result.candidates, next_cursor: nextCursor };
}

export function WorkspaceAccess({ members, owner, mutationHeaders, nativeObservations, nativeObservationUnavailable, beginNativeObservationRead, completeNativeObservationRead }: {
  members: Member[]; owner: boolean; mutationHeaders: Record<string, string>;
  nativeObservations: Record<string, NativeAccountObservation | undefined>;
  nativeObservationUnavailable: boolean;
  beginNativeObservationRead: () => number;
  completeNativeObservationRead: (request: number, members: ObservationMember[] | null) => void;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [enable, setEnable] = useState(false);
  const [selected, setSelected] = useState<Projection | null>(null);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [candidatesCursor, setCandidatesCursor] = useState<string | null>(null);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [loadingMoreCandidates, setLoadingMoreCandidates] = useState(false);
  const [candidateId, setCandidateId] = useState("");
  const [prerequisite, setPrerequisite] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const fence = useRef(createLatestRequestFence());
  const listControllers = useRef<Set<AbortController>>(new Set());
  const loadMoreController = useRef<AbortController | null>(null);
  const depth = useRef(1);
  const candidateFence = useRef(createLatestRequestFence());
  const candidateController = useRef<AbortController | null>(null);
  const selectedUserIdRef = useRef<string | null>(null);
  const abortListReads = useCallback(() => {
    fence.current.invalidate();
    const controllers = [...listControllers.current];
    listControllers.current.clear();
    for (const controller of controllers) controller.abort();
    loadMoreController.current?.abort();
    loadMoreController.current = null;
  }, []);
  const invalidateCandidateReads = useCallback(() => {
    candidateFence.current.invalidate();
    candidateController.current?.abort();
    candidateController.current = null;
  }, []);
  const isCurrentCandidateRequest = (request: number, signal: AbortSignal, userId: string) =>
    !signal.aborted && candidateFence.current.isCurrent(request) && selectedUserIdRef.current === userId;
  const load = useCallback(async (signal?: AbortSignal) => {
    if (signal?.aborted) return null;
    loadMoreController.current?.abort();
    loadMoreController.current = null;
    const controller = new AbortController();
    listControllers.current.add(controller);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const request = fence.current.begin();
    const observationRequest = beginNativeObservationRead();
    setLoadingMore(false);
    setMoreError(null);
    try {
      let page = await fetchWorkspaceAccessPage(null, controller.signal);
      if (controller.signal.aborted || !fence.current.isCurrent(request)) return null;
      const rows = new Map(page.members.map(member => [member.user_id, member]));
      const seen = new Set<string>();
      for (let shown = 1; shown < depth.current && page.enabled && page.next_cursor; shown += 1) {
        if (seen.has(page.next_cursor)) throw new Error();
        seen.add(page.next_cursor);
        page = await fetchWorkspaceAccessPage(page.next_cursor, controller.signal);
        if (controller.signal.aborted || !fence.current.isCurrent(request)) return null;
        for (const member of page.members) rows.set(member.user_id, member);
      }
      const next: State = { ...page, members: [...rows.values()] };
      if (!controller.signal.aborted && fence.current.isCurrent(request)) { setState(next); setError(false); setMoreError(null); completeNativeObservationRead(observationRequest, next.members); return next; }
    } catch { if (!controller.signal.aborted && fence.current.isCurrent(request)) { setError(true); completeNativeObservationRead(observationRequest, null); } }
    finally {
      signal?.removeEventListener("abort", onAbort);
      listControllers.current.delete(controller);
    }
    return null;
  }, [beginNativeObservationRead, completeNativeObservationRead]);
  const loadMoreMembers = async () => {
    const nextCursor = state?.next_cursor ?? null;
    if (!nextCursor || loadingMore || busy) return;
    loadMoreController.current?.abort();
    const controller = new AbortController();
    loadMoreController.current = controller;
    const request = fence.current.begin();
    const observationRequest = beginNativeObservationRead();
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await fetchWorkspaceAccessPage(nextCursor, controller.signal);
      if (controller.signal.aborted || !fence.current.isCurrent(request)) return;
      depth.current += 1;
      const rows = new Map((state?.members ?? []).map(member => [member.user_id, member]));
      for (const member of page.members) rows.set(member.user_id, member);
      const mergedMembers = [...rows.values()];
      setState({ ...page, members: mergedMembers });
      completeNativeObservationRead(observationRequest, mergedMembers);
    } catch {
      if (!controller.signal.aborted && fence.current.isCurrent(request)) setMoreError(t("tenant.workspaceAccess.error"));
    } finally {
      if (loadMoreController.current === controller) loadMoreController.current = null;
      if (!controller.signal.aborted && fence.current.isCurrent(request)) setLoadingMore(false);
    }
  };
  // Role changes, suspensions and removals re-queue synchronization, so re-read whenever the team list reloads.
  useEffect(() => { const controller = new AbortController(); const timer = window.setTimeout(() => void load(controller.signal), 0); return () => { window.clearTimeout(timer); controller.abort(); abortListReads(); }; }, [abortListReads, load, members]);
  useEffect(() => () => { invalidateCandidateReads(); }, [invalidateCandidateReads]);
  useVisibleRefresh(async signal => { await load(signal); }, !busy && !loadingMore && !enable && !selected);
  const close = () => {
    if (busy) return;
    invalidateCandidateReads();
    selectedUserIdRef.current = null;
    setEnable(false); setSelected(null); setCandidates(null); setCandidatesCursor(null); setLoadingCandidates(false); setLoadingMoreCandidates(false); setCandidateId(""); setAcknowledged(false); setPrerequisite(""); setFailure(null);
  };
  const fail = (cause: unknown) => setFailure({ message: operatorFailureMessage(cause, t("tenant.workspaceAccess.error")), code: (cause as Partial<CodedOperatorError> | null)?.code });
  const mutate = async () => {
    if (busy || loadingCandidates || loadingMoreCandidates) return;
    invalidateCandidateReads();
    setBusy(true); setFailure(null); setNotice(null);
    try {
      const body = enable ? { action: "enable" } : { action: "reconcile", userId: selected?.user_id, expectedRevision: Number(selected?.revision), adoptUserId: candidateId || undefined, prerequisiteChange: prerequisite.trim() || undefined };
      const response = await fetch("/api/team/workspace-access", { method: "POST", headers: mutationHeaders, body: JSON.stringify(body) });
      if (!response.ok) throw await operatorResponseFailure(response, t("tenant.workspaceAccess.error"));
      setNotice(t(enable ? "tenant.workspaceAccess.enabled" : "tenant.workspaceAccess.requested"));
      selectedUserIdRef.current = null;
      setEnable(false); setSelected(null); setCandidates(null); setCandidatesCursor(null); setLoadingCandidates(false); setLoadingMoreCandidates(false); setAcknowledged(false); setCandidateId(""); setPrerequisite(""); await load();
    } catch (cause) {
      fail(cause);
      // A stale revision is rejected; refresh it so the reviewed action can be applied again without losing the owner's input.
      const next = await load();
      const row = selected ? next?.members.find(item => item.user_id === selected.user_id) : undefined;
      if (row) setSelected(row);
    } finally { setBusy(false); }
  };
  const review = async (row: Projection) => {
    if (busy) return;
    invalidateCandidateReads();
    selectedUserIdRef.current = row.user_id;
    setSelected(row); setCandidates(null); setCandidatesCursor(null); setLoadingCandidates(false); setLoadingMoreCandidates(false); setCandidateId(""); setAcknowledged(false); setPrerequisite(""); setFailure(null); setNotice(null);
    if (row.sync_state !== "ADOPTION_REQUIRED") return;
    const controller = new AbortController();
    candidateController.current = controller;
    const request = candidateFence.current.begin();
    setLoadingCandidates(true);
    try {
      const result = await fetchWorkspaceAccessCandidatesPage(row.user_id, null, t("tenant.workspaceAccess.error"), controller.signal);
      if (!isCurrentCandidateRequest(request, controller.signal, row.user_id)) return;
      setCandidates(result.candidates);
      setCandidatesCursor(result.next_cursor);
    } catch (cause) {
      if (isCurrentCandidateRequest(request, controller.signal, row.user_id)) fail(cause);
    } finally {
      if (candidateController.current === controller) candidateController.current = null;
      if (isCurrentCandidateRequest(request, controller.signal, row.user_id)) setLoadingCandidates(false);
    }
  };
  const loadMoreCandidates = async () => {
    const targetUserId = selected?.user_id ?? null;
    const cursor = candidatesCursor;
    if (!targetUserId || !cursor || busy || loadingCandidates || loadingMoreCandidates) return;
    candidateController.current?.abort();
    const controller = new AbortController();
    candidateController.current = controller;
    const request = candidateFence.current.begin();
    setLoadingMoreCandidates(true); setFailure(null);
    try {
      const result = await fetchWorkspaceAccessCandidatesPage(targetUserId, cursor, t("tenant.workspaceAccess.error"), controller.signal);
      if (!isCurrentCandidateRequest(request, controller.signal, targetUserId)) return;
      setCandidates(current => {
        const existing = current ?? [];
        const seen = new Set(existing.map(candidate => candidate.id));
        return [...existing, ...result.candidates.filter(candidate => !seen.has(candidate.id))];
      });
      setCandidatesCursor(result.next_cursor);
    } catch (cause) {
      if (isCurrentCandidateRequest(request, controller.signal, targetUserId)) fail(cause);
    } finally {
      if (candidateController.current === controller) candidateController.current = null;
      if (isCurrentCandidateRequest(request, controller.signal, targetUserId)) setLoadingMoreCandidates(false);
    }
  };
  const person = (id: string) => members.find(member => member.user_id === id);
  const states = new Set(["PENDING", "READY", "ADOPTION_REQUIRED", "CONFLICT", "PROTECTED", "UNAVAILABLE"]);
  const adoption = !enable && selected?.sync_state === "ADOPTION_REQUIRED";
  const ready = acknowledged && (enable || (adoption ? Boolean(candidateId) : prerequisite.trim().length >= 8));
  return <section className="panel team-members-panel" aria-labelledby="workspace-access-title">
    <div className="panel-heading"><div><h2 id="workspace-access-title">{t("tenant.workspaceAccess.title")}</h2><p>{t("tenant.workspaceAccess.body")}</p></div><button className="button small secondary" disabled={busy || loadingMore} onClick={() => void load()}>{t("tenant.team.actions.reload")}</button></div>
    <div className="team-access-note"><span aria-hidden="true">i</span><p><small>{t("tenant.workspaceAccess.onboarding")}</small></p></div>
    {error && !enable && !selected ? <div className="settings-feedback error" role="alert"><span aria-hidden="true">!</span><p>{t("tenant.workspaceAccess.error")}</p></div> : null}
    {notice && !enable && !selected ? <div className="settings-feedback success" role="status"><span aria-hidden="true">✓</span><p>{notice}</p></div> : null}
    {!state ? error ? null : <p className="workspace-access-state workspace-access-loading" role="status">{t("tenant.team.loading")}</p> : !state.enabled ? <div className="workspace-access-state"><p>{t("tenant.workspaceAccess.disabled")}</p>{state.available === false ? <p>{t("tenant.workspaceAccess.unavailable")}</p> : owner ? <button className="button primary" onClick={() => { if (busy) return; invalidateCandidateReads(); selectedUserIdRef.current = null; setAcknowledged(false); setFailure(null); setNotice(null); setEnable(true); }}>{t("tenant.workspaceAccess.enable")}</button> : <p>{t("tenant.workspaceAccess.ownerOnly")}</p>}</div> : !state.members.length ? <p className="workspace-access-state">{t("tenant.workspaceAccess.empty")}</p> : <><ul className="team-invites">{state.members.map(row => <li key={row.user_id} className="team-invite"><div><b><bdi>{person(row.user_id)?.display_name ?? t("tenant.workspaceAccess.former")}</bdi></b>{person(row.user_id) ? <p><bdi dir="ltr">{person(row.user_id)?.email}</bdi></p> : null}<p>{t(`tenant.workspaceAccess.state.${states.has(row.sync_state) ? row.sync_state : "UNAVAILABLE"}`)}</p><NativeAccountStatus observation={row.sync_state === "READY" && Number(row.revision) === Number(row.applied_revision) ? nativeObservations[row.user_id] : undefined} expected={{revision:row.revision,nativeUserId:row.native_user_id ?? null}} unavailable={nativeObservationUnavailable}/>{row.member_state !== "ACTIVE" ? <p>{t("tenant.workspaceAccess.revoked")}</p> : null}</div>{owner && ["ADOPTION_REQUIRED", "CONFLICT", "UNAVAILABLE"].includes(row.sync_state) ? <button className="button small secondary" disabled={busy || loadingMore} onClick={() => void review(row)}>{t("tenant.workspaceAccess.review")}</button> : null}</li>)}</ul>{state.next_cursor ? <div className="audit-pagination"><button type="button" className="button secondary" disabled={busy || loadingMore} onClick={() => void loadMoreMembers()}>{t(loadingMore ? "common.status.loading" : "tenant.workspaceAccess.loadMore")}</button></div> : null}{moreError ? <p className="audit-load-error" role="alert">{moreError}</p> : null}</>}
    {enable || selected ? <ModalDialog className="modal-backdrop" close={close} aria-labelledby="workspace-access-review"><form className="modal team-dialog workspace-access-dialog" onSubmit={event => { event.preventDefault(); void mutate(); }}>
      <div className="modal-head"><div><h2 id="workspace-access-review">{t(enable ? "tenant.workspaceAccess.enable" : "tenant.workspaceAccess.review")}</h2>{selected ? <p><bdi>{person(selected.user_id)?.email ?? t("tenant.workspaceAccess.former")}</bdi></p> : null}</div><button type="button" disabled={busy} aria-label={t("tenant.team.invite.close")} onClick={close}>×</button></div>
      {enable ? <><p>{t("tenant.workspaceAccess.enableDetail")}</p><ul>{members.map(member => <li key={member.user_id}><bdi>{member.display_name} — {member.email}</bdi></li>)}</ul></> : adoption ? <><p>{t("tenant.workspaceAccess.adoptDetail")}</p><label htmlFor="workspace-account">{t("tenant.workspaceAccess.account")}<select id="workspace-account" required value={candidateId} disabled={busy || loadingCandidates || loadingMoreCandidates || !candidates?.length} aria-describedby={candidates && !candidates.length ? "workspace-account-empty" : undefined} onChange={event => setCandidateId(event.target.value)}><option value="">{t(candidates ? "tenant.workspaceAccess.select" : "tenant.team.loading")}</option>{candidates?.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name} — {candidate.email} ({t(candidate.active ? "tenant.team.member.stateActive" : "tenant.team.member.stateSuspended")})</option>)}</select>{candidates && !candidates.length ? <small id="workspace-account-empty">{t("tenant.workspaceAccess.noCandidates")}</small> : null}</label>{candidatesCursor ? <div className="audit-pagination"><button type="button" className="button small secondary" disabled={busy || loadingCandidates || loadingMoreCandidates} onClick={() => void loadMoreCandidates()}>{t(loadingMoreCandidates ? "common.status.loading" : "tenant.workspaceAccess.loadMoreCandidates")}</button></div> : null}</> : <label htmlFor="workspace-prerequisite">{t("tenant.workspaceAccess.prerequisite")}<textarea id="workspace-prerequisite" aria-describedby="workspace-prerequisite-help" required minLength={8} maxLength={240} disabled={busy} value={prerequisite} onChange={event => setPrerequisite(event.target.value)} /><small id="workspace-prerequisite-help">{t("tenant.workspaceAccess.noSecrets")}</small></label>}
      <label className="workspace-access-confirm"><input type="checkbox" required checked={acknowledged} disabled={busy} onChange={event => setAcknowledged(event.target.checked)} /><span>{t("tenant.workspaceAccess.confirm")}</span></label>
      {failure ? <div className="settings-feedback error" role="alert"><span aria-hidden="true">!</span><p>{failure.message}</p>{failure.code === "REAUTHENTICATION_REQUIRED" ? <a className="button small secondary" href={`/auth/login?step_up=privileged&return_to=${encodeURIComponent("/app?view=team")}`}>{t("tenant.support.actions.reauthenticate")}</a> : null}</div> : null}
      <div className="modal-actions"><button type="button" className="button secondary" disabled={busy} onClick={close}>{t("tenant.team.actions.cancel")}</button><button className="button primary" disabled={busy || loadingCandidates || loadingMoreCandidates || !ready}>{t(busy ? "tenant.team.actions.saving" : "tenant.workspaceAccess.apply")}</button></div>
    </form></ModalDialog> : null}
  </section>;
}
