"use client";
import "./TeamAccess.css";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { hasControlCharacters, INVITATION_DISPLAY_NAME_MAX_LENGTH, INVITATION_EXPIRY_DAYS, invitationDisplayNameProblem, invitationEmailValid, invitationExpiryValid } from "../packages/core/src/operator-field-rules.ts";
import type { NativeAccountObservation } from "../lib/control-plane-data";
import { NativeAccountStatus, nativeAccountStatusState, nativeAccountTone } from "./NativeAccountStatus";
import { teamNativeAccountObservation } from "../lib/native-account-observation";
import { InlineConfirmation, ModalDialog } from "./ModalDialog";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatDuration, formatInitials, formatNumber } from "../lib/i18n/format.ts";
import { pluralCategory } from "../lib/i18n/translate.ts";
import { operatorFailureMessage, operatorLocalFailure, confirmUnsavedNavigation, createLatestRequestFence } from "../lib/operator-ui.ts";
import { useVisibleRefresh } from "./use-visible-refresh";
import { ListPagingControl, useListPaging } from "./list-paging";
import { listAccessDenied } from "../lib/list-page.ts";
import { isAbortError } from "../lib/bot-conversations";
import { type RecordRow, RelativeTime, exactTime, apiError, requiresPrivilegedReauthentication, privilegedStepUpHref, Status, Empty, SectionLoading, WideTable, ScrollRegion, Toolbar } from "./tenant-ui";
import { useDialogCloseGuard, DirtyCloseConfirmation } from "./dialog-close-guard";
import { isCurrentUrlView, normalizeUrlQueryValue, readUrlEnumParam, readUrlQueryParam, readWindowSearch, syncUrlViewParams } from "./url-view-state";

const WorkspaceAccess = lazy(async () => ({ default: (await import("./WorkspaceAccess")).WorkspaceAccess }));

type TeamMember = {
  id: string; user_id: string; email: string; display_name: string;
  role: "tenant_owner" | "tenant_admin" | "supervisor" | "agent" | "auditor";
  state: "ACTIVE" | "SUSPENDED"; version: number; created_at: string; updated_at: string; is_current_user: boolean; whatsapp_numbers?: string[]; nativeObservation?: NativeAccountObservation;
};
type TeamInvitation = {
  id: string; email: string; display_name: string | null; role: TeamMember["role"];
  state: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED"; expires_at: string;
  version: number; created_at: string; updated_at: string; delivery_state: string | null;
  delivery_attempts?: number; delivery_error_code?: string | null; delivery_error?: string | null; delivery_updated_at?: string | null;
};
type TeamData = { members: TeamMember[]; invitations: TeamInvitation[]; capabilities: { can_invite: boolean; can_manage_members: boolean; can_manage_owners: boolean } };
const TEAM_TABS = ["members", "teams", "accounts"] as const;
type TeamTab = (typeof TEAM_TABS)[number];
const invitationDeliveryUnknown = (invitation: TeamInvitation) => invitation.delivery_state === "FAILED_TERMINAL" && invitation.delivery_error_code === "INVITATION_DELIVERY_OUTCOME_UNKNOWN";

export function TeamAccess({ role, currentUserId, canManage, mutationHeaders, supportTeams = null, supportTeamCount = null }: { role: string; currentUserId: string; canManage: boolean; mutationHeaders: Record<string,string>; supportTeams?: ReactNode; supportTeamCount?: { count: number; hasMore: boolean } | null }) {
  const { direction, locale, t } = useI18n();
  const hasSupportTeams = Boolean(supportTeams);
  const [tab, setTab] = useState<TeamTab>("members");
  const [memberQuery, setMemberQuery] = useState("");
  const tabsRef = useRef<HTMLDivElement>(null);
  const visibleTabs: readonly TeamTab[] = hasSupportTeams ? TEAM_TABS : ["members", "accounts"];
  const activeTab: TeamTab = tab === "teams" && !hasSupportTeams ? "members" : tab;
  useEffect(() => {
    let active = true;
    const restoreUrlState = () => {
      if (!active) return;
      const search = readWindowSearch();
      const params = new URLSearchParams(search);
      if (!isCurrentUrlView(params, "team")) return;
      const allowed: readonly TeamTab[] = hasSupportTeams ? TEAM_TABS : ["members", "accounts"];
      const nextTab = readUrlEnumParam(params, "tab", allowed, "members");
      const nextQuery = readUrlQueryParam(params, "q");
      setTab(nextTab);
      setMemberQuery(nextQuery);
      const cleanup: Record<string, string | null> = {};
      if (params.has("tab") && nextTab === "members") cleanup.tab = null;
      if (params.has("q") && !nextQuery) cleanup.q = null;
      if (Object.keys(cleanup).length) syncUrlViewParams(cleanup, "team");
    };
    queueMicrotask(restoreUrlState);
    window.addEventListener("popstate", restoreUrlState);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreUrlState);
    };
  }, [hasSupportTeams]);
  const selectTab = useCallback((next: TeamTab) => {
    if (next === activeTab) return true;
    if (activeTab === "teams" && !confirmUnsavedNavigation(t("teamsAdmin.discard"))) return false;
    setTab(next);
    syncUrlViewParams({ tab: next === "members" ? null : next }, "team");
    return true;
  }, [activeTab, t]);
  const updateMemberQuery = useCallback((value: string) => {
    setMemberQuery(value);
    const normalized = normalizeUrlQueryValue(value);
    syncUrlViewParams({ q: normalized || null }, "team");
  }, []);
  const clearMemberQuery = useCallback(() => {
    setMemberQuery("");
    syncUrlViewParams({ q: null }, "team");
  }, []);
  const moveTab = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = Math.max(0, visibleTabs.indexOf(activeTab));
    const step = event.key === "ArrowRight" ? (direction === "rtl" ? -1 : 1) : (direction === "rtl" ? 1 : -1);
    const index = event.key === "Home" ? 0 : event.key === "End" ? visibleTabs.length - 1 : (current + step + visibleTabs.length) % visibleTabs.length;
    const next = visibleTabs[index]!;
    if (selectTab(next)) window.requestAnimationFrame(() => document.getElementById(`team-tab-${next}`)?.focus());
  };
  const [data, setData] = useState<TeamData | null>(null);
  const [nativeAccountRead, setNativeAccountRead] = useState<{ observations: Record<string, NativeAccountObservation | undefined>; unavailable: boolean }>({ observations: {}, unavailable: false });
  const nativeObservationFence = useRef(createLatestRequestFence());
  const beginNativeObservationRead = useCallback(() => nativeObservationFence.current.begin(), []);
  const completeNativeObservationRead = useCallback((request: number, members: Array<{user_id: string; nativeObservation?: NativeAccountObservation}> | null) => {
    if (!nativeObservationFence.current.isCurrent(request)) return;
    setNativeAccountRead({ observations: Object.fromEntries((members ?? []).map(member => [member.user_id, member.nativeObservation])), unavailable: members === null });
  }, []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteKey, setInviteKey] = useState(() => crypto.randomUUID());
  const [editing, setEditing] = useState<TeamMember | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [resendConfirmation, setResendConfirmation] = useState<TeamInvitation | null>(null);
  const [resendText, setResendText] = useState("");
  const resendTrigger = useRef<HTMLButtonElement | null>(null);
  const actionKeys = useRef(new Map<string,string>());
  const loadFence = useRef(createLatestRequestFence());
  const load = useCallback(async (background = false, signal?: AbortSignal) => {
    const request=loadFence.current.begin();const isCurrent=()=>!signal?.aborted&&loadFence.current.isCurrent(request);
    const observationRequest = beginNativeObservationRead();
    if (!background) setLoading(true); setError(null);
    try { const response = await fetch("/api/team", { cache: "no-store", signal }); if (!response.ok) throw operatorLocalFailure(await apiError(response));const next=await response.json() as TeamData;if(isCurrent()){setData(next);completeNativeObservationRead(observationRequest, next.members);} }
    catch (loadError) { if(isCurrent()&&!isAbortError(loadError)){completeNativeObservationRead(observationRequest, null);setError(operatorFailureMessage(loadError, t("tenant.team.errors.load")));} }
    finally { if (!background&&isCurrent()) setLoading(false); }
  }, [t, beginNativeObservationRead, completeNativeObservationRead]);
  useEffect(() => { const fence=loadFence.current;const controller=new AbortController();const timer = window.setTimeout(() => void load(false,controller.signal), 0); return () => {controller.abort();window.clearTimeout(timer);fence.invalidate()}; }, [load]);
  useVisibleRefresh((signal) => load(true, signal), !inviteOpen && editing === null && busyId === null);
  const keyFor = (action: string) => { const existing = actionKeys.current.get(action); if (existing) return existing; const next = crypto.randomUUID(); actionKeys.current.set(action,next); return next; };
  const completeAction = (action: string) => actionKeys.current.delete(action);
  const mutateInvitation = async (invitation: TeamInvitation, action: "resend" | "revoke", confirmUnknownDelivery = false) => {
    const actionId = `${action}:${invitation.id}`; setBusyId(actionId); setError(null); setNotice(null);
    try {
      const response = await fetch(`/api/team/invitations/${encodeURIComponent(invitation.id)}/${action}`, { method:"POST", headers: action === "resend" ? { ...mutationHeaders, "idempotency-key": keyFor(actionId) } : mutationHeaders, body:JSON.stringify(action === "resend" ? { expiresInDays:7, confirmUnknownDelivery } : { expectedVersion:invitation.version }) });
      if (!response.ok) throw operatorLocalFailure(await apiError(response)); completeAction(actionId); setNotice(t(action === "resend" ? "tenant.team.notice.resent" : "tenant.team.notice.revoked", { email: `\u2068${invitation.email}\u2069` })); await load();
    } catch (actionError) { setError(operatorFailureMessage(actionError, t(action === "resend" ? "tenant.team.errors.resend" : "tenant.team.errors.revoke"))); }
    finally { setBusyId(null); }
  };
  const closeResendConfirmation = () => { setResendConfirmation(null); setResendText(""); window.requestAnimationFrame(() => resendTrigger.current?.focus()); };
  const hasData = Boolean(data);
  useLayoutEffect(() => {
    if (hasData) tabsRef.current?.querySelector<HTMLElement>(`#team-tab-${activeTab}`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab, hasData]);
  const activeMembers = useMemo(() => (data ? data.members.filter((member) => member.state === "ACTIVE") : []), [data]);
  const active = activeMembers.length;
  const pending = data ? data.invitations.filter((invitation) => invitation.state === "PENDING").length : 0;
  const ticketStates = useMemo(
    () =>
      activeMembers.map((member) =>
        nativeAccountStatusState(
          teamNativeAccountObservation(nativeAccountRead.observations[member.user_id], member.nativeObservation),
          undefined,
          nativeAccountRead.unavailable,
        ),
      ),
    [activeMembers, nativeAccountRead.observations, nativeAccountRead.unavailable],
  );
  const ticketAttention = ticketStates.filter((state) => state !== "VERIFIED").length;
  const ticketDanger = ticketStates.some((state) => state === "DRIFT" || state === "UNAVAILABLE");
  const searchNeedle = memberQuery.trim().toLocaleLowerCase(locale);
  const filteredMembers = useMemo(() => {
    if (!data) return [];
    if (!searchNeedle) return data.members;
    return data.members.filter((member) =>
      [member.display_name, member.email, t(`tenant.role.${member.role}`), member.role.replaceAll("_", " ")]
        .some((value) => value.toLocaleLowerCase(locale).includes(searchNeedle)),
    );
  }, [data, locale, searchNeedle, t]);
  const filteredInvitations = useMemo(() => {
    if (!data || !data.capabilities.can_invite) return [];
    if (!searchNeedle) return data.invitations;
    return data.invitations.filter((invitation) =>
      [invitation.display_name ?? "", invitation.email, t(`tenant.role.${invitation.role}`), invitation.role.replaceAll("_", " ")]
        .some((value) => value.toLocaleLowerCase(locale).includes(searchNeedle)),
    );
  }, [data, locale, searchNeedle, t]);
  return <div className="team-layout">
    {loading && !data ? <section className="panel team-skeleton" aria-busy="true"><p className="sr-only" role="status" aria-label={t("tenant.team.loading")}>{t("tenant.team.loading")}</p><span aria-hidden="true" className="group-skeleton group-skeleton-title" /><span aria-hidden="true" className="group-skeleton" /><span aria-hidden="true" className="group-skeleton" /></section>
      : !data ? <section className="panel settings-load-error" role="alert"><span aria-hidden="true">!</span><div><b>{t("tenant.team.errors.unavailable")}</b><p>{error ?? t("tenant.team.errors.empty")}</p><button className="button small" onClick={() => void load()}>{t("tenant.team.actions.tryAgain")}</button></div></section>
      : <>
        <section className="team-summary" aria-label={t("tenant.team.summary.label")}><div><small>{t("tenant.team.summary.active")}</small><strong>{formatNumber(active, locale)}</strong><span>{t(`tenant.team.summary.identities.${pluralCategory(locale, data.members.length)}`, { count: formatNumber(data.members.length, locale) })}</span></div><div><small>{t("tenant.team.summary.pending")}</small><strong className={data.capabilities.can_invite ? undefined : "team-role-value"}>{data.capabilities.can_invite ? formatNumber(pending, locale) : t("tenant.team.readOnly")}</strong><span>{t(data.capabilities.can_invite ? pending ? "tenant.team.summary.awaiting" : "tenant.team.summary.none" : "tenant.team.invitations.restrictedTitle")}</span></div><div><small>{t("tenant.team.summary.yourRole")}</small><strong className="team-role-value">{t(`tenant.role.${role}`)}</strong><span>{t(canManage ? "tenant.team.summary.management" : "tenant.team.summary.readOnly")}</span></div></section>
        {error ? <div className="settings-feedback error team-feedback" role="alert"><span aria-hidden="true">!</span><p>{error}</p><button className="button small" onClick={() => void load()}>{t("tenant.team.actions.reload")}</button></div> : null}
        {notice ? <div className="settings-feedback success team-feedback" role="status"><span aria-hidden="true">✓</span><p>{notice}</p></div> : null}
        <div ref={tabsRef} className="tabs team-tabs" role="tablist" aria-label={t("tenant.team.tabs.label")}>
          {visibleTabs.map((item) => (
            <button
              key={item}
              id={`team-tab-${item}`}
              type="button"
              role="tab"
              aria-selected={activeTab === item}
              aria-controls={`team-panel-${item}`}
              tabIndex={activeTab === item ? 0 : -1}
              className={activeTab === item ? "active" : ""}
              onKeyDown={moveTab}
              onClick={() => selectTab(item)}
            >
              {t(`tenant.team.tabs.${item}`)}
              {item === "members" ? (
                <>
                  <span>{formatNumber(data.members.length, locale)}</span>
                  {data.capabilities.can_invite && pending > 0 ? (
                    <span className="team-tab-badge team-tab-badge-warning">
                      {t("tenant.team.tabs.pendingBadge", { count: formatNumber(pending, locale) })}
                    </span>
                  ) : null}
                </>
              ) : item === "teams" ? (
                supportTeamCount !== null ? (
                  supportTeamCount.hasMore ? (
                    <span title={t("tenant.list.loadedRecords")}>
                      <bdi dir="ltr" aria-hidden="true">{formatNumber(supportTeamCount.count, locale)}+</bdi>
                      <span className="sr-only">
                        {" "}
                        {t("tenant.team.tabs.moreCountLabel", {
                          count: formatNumber(supportTeamCount.count, locale),
                        })}
                      </span>
                    </span>
                  ) : (
                    <span>{formatNumber(supportTeamCount.count, locale)}</span>
                  )
                ) : null
              ) : ticketAttention > 0 ? (
                <span className={`team-tab-badge ${ticketDanger ? "team-tab-badge-danger" : "team-tab-badge-warning"}`}>
                  <span aria-hidden="true">!</span>
                  {formatNumber(ticketAttention, locale)}
                  <span className="sr-only"> {t("tenant.team.tabs.attentionLabel")}</span>
                </span>
              ) : (
                <span>{formatNumber(active, locale)}</span>
              )}
            </button>
          ))}
        </div>
        <div id={`team-panel-${activeTab}`} role="tabpanel" aria-labelledby={`team-tab-${activeTab}`} className="team-tab-panel">
          {activeTab === "members" ? (
            <>
              <section className="panel table-panel team-panel">
                <div className="panel-heading"><div><h2>{t("tenant.team.members.title")}</h2><p>{t("tenant.team.members.body")}</p></div>{data.capabilities.can_invite ? <button className="button primary icon-action" onClick={() => setInviteOpen(true)}><MarketingIcon name="plus" />{t("tenant.team.actions.invite")}</button> : <span className="tag">{t("tenant.team.readOnly")}</span>}</div>
                <Toolbar query={memberQuery} setQuery={updateMemberQuery} placeholder={t("tenant.team.search.placeholder")}>
                  {searchNeedle ? (
                    <span className="team-search-meta">
                      <span>{t("tenant.team.search.count", { visible: formatNumber(filteredMembers.length, locale), total: formatNumber(data.members.length, locale) })}</span>
                      <button type="button" className="button small secondary" onClick={clearMemberQuery}>{t("tenant.team.search.clear")}</button>
                    </span>
                  ) : null}
                </Toolbar>
                {filteredMembers.length || !searchNeedle ? (
                  <WideTable><table className={filteredMembers.length ? "stacked-table team-members-table" : undefined}><thead><tr><th>{t("tenant.team.columns.member")}</th><th>{t("tenant.team.columns.role")}</th><th>{t("tenant.team.columns.access")}</th><th>{t("tenant.team.columns.changed")}</th><th><span className="sr-only">{t("tenant.team.columns.actions")}</span></th></tr></thead><tbody>{filteredMembers.map((member) => <tr key={member.id}><td><div className="cell-main"><span className="avatar" aria-hidden="true">{formatInitials(member.display_name, locale) || "U"}</span><span><b><bdi>{member.display_name}</bdi>{member.user_id === currentUserId || member.is_current_user ? ` (${t("tenant.team.you")})` : ""}</b><small dir="ltr"><bdi>{member.email}</bdi></small></span></div></td><td><span className="tag">{t(`tenant.role.${member.role}`)}</span></td><td data-label={t("tenant.team.columns.access")}><Status value={member.state} tone={member.state === "ACTIVE" ? nativeAccountTone[nativeAccountStatusState(teamNativeAccountObservation(nativeAccountRead.observations[member.user_id], member.nativeObservation), undefined, nativeAccountRead.unavailable)] : undefined} /><br/><NativeAccountStatus observation={teamNativeAccountObservation(nativeAccountRead.observations[member.user_id], member.nativeObservation)} unavailable={nativeAccountRead.unavailable}/></td><td data-label={t("tenant.team.columns.changed")}><RelativeTime value={member.updated_at} pastOnly/></td><td className="team-row-actions">{data.capabilities.can_manage_members && !(role === "tenant_admin" && member.role === "tenant_owner") ? <button className="button small secondary" onClick={() => setEditing(member)}>{t("tenant.team.actions.manage")}</button> : <span className="team-protected">{t(member.is_current_user ? "tenant.team.protected" : !data.capabilities.can_manage_members ? "tenant.team.readOnly" : "tenant.team.ownerOnly")}</span>}</td></tr>)}</tbody></table></WideTable>
                ) : (
                  <Empty
                    title={t("tenant.team.search.noMembersTitle")}
                    body={t("tenant.team.search.noMembersBody")}
                    action={<button type="button" className="button secondary" onClick={clearMemberQuery}>{t("tenant.team.search.clear")}</button>}
                  />
                )}
              </section>
              <section className="panel table-panel team-panel">
                <div className="panel-heading"><div><h2>{t("tenant.team.invitations.title")}</h2><p>{t("tenant.team.invitations.body")}</p></div></div>
                {data.capabilities.can_invite ? data.invitations.length ? filteredInvitations.length ? <div className="team-invitations">{filteredInvitations.map((invitation) => <article key={invitation.id}><span className="team-invite-icon mirror-rtl" aria-hidden="true">↗</span><div><b><bdi>{invitation.display_name || invitation.email}</bdi></b>{invitation.display_name ? <small dir="ltr"><bdi>{invitation.email}</bdi></small> : null}<p><Status value={invitation.state} /> <span className="tag">{t(`tenant.role.${invitation.role}`)}</span> <span className="team-delivery">{t("tenant.team.invitations.emailState")} <Status value={invitation.delivery_state ?? "UNKNOWN"} /></span></p>{invitationDeliveryUnknown(invitation) ? <em>{t("tenant.team.errors.deliveryUnknown")}</em> : invitation.delivery_state === "SENDING" ? <em>{t("tenant.team.invitations.deliveryInProgress")}</em> : invitation.delivery_error ? <em>{t("tenant.team.errors.delivery")}</em> : null}</div><div className="team-invite-meta">{invitation.state === "PENDING" ? <small>{t("tenant.team.invitations.expires")} <RelativeTime value={invitation.expires_at} /></small> : null}{invitation.state !== "ACCEPTED" && invitation.state !== "REVOKED" && !(role === "tenant_admin" && invitation.role === "tenant_owner") ? <span><button className="button small secondary" disabled={busyId !== null || invitation.delivery_state === "SENDING"} onClick={(event) => { if (invitationDeliveryUnknown(invitation)) { resendTrigger.current=event.currentTarget; setResendText(""); setResendConfirmation(invitation); } else void mutateInvitation(invitation,"resend"); }}>{t(busyId === `resend:${invitation.id}` ? "tenant.team.actions.scheduling" : invitationDeliveryUnknown(invitation) ? "tenant.team.actions.reviewResend" : invitation.delivery_state === "SENDING" ? "tenant.team.actions.sending" : "tenant.team.actions.resend")}</button><button className="button small connection-detail-danger-button" disabled={busyId !== null || invitation.delivery_state === "SENDING"} onClick={() => void mutateInvitation(invitation,"revoke")}>{t(busyId === `revoke:${invitation.id}` ? "tenant.team.actions.revoking" : "tenant.team.actions.revoke")}</button></span> : null}</div></article>)}</div> : <Empty title={t("tenant.team.search.noInvitationsTitle")} body={t("tenant.team.search.noInvitationsBody")} action={<button type="button" className="button secondary" onClick={clearMemberQuery}>{t("tenant.team.search.clear")}</button>} /> : <Empty title={t("tenant.team.invitations.emptyTitle")} body={t("tenant.team.invitations.emptyBody")} /> : <div className="team-readonly-invitations"><span aria-hidden="true">◉</span><p><b>{t("tenant.team.invitations.restrictedTitle")}</b><small>{t("tenant.team.invitations.restrictedBody")}</small></p></div>}
              </section>
            </>
          ) : activeTab === "teams" && hasSupportTeams ? (
            supportTeams
          ) : (
            <Suspense fallback={<SectionLoading />}><WorkspaceAccess members={data.members} owner={role==="tenant_owner"} mutationHeaders={mutationHeaders} nativeObservations={nativeAccountRead.observations} nativeObservationUnavailable={nativeAccountRead.unavailable} beginNativeObservationRead={beginNativeObservationRead} completeNativeObservationRead={completeNativeObservationRead}/></Suspense>
          )}
        </div>
      </>}
    {data && resendConfirmation ? <InlineConfirmation className="team-remove-confirm" aria-labelledby="invitation-resend-title" cancel={closeResendConfirmation}>
      <div>
        <b id="invitation-resend-title">{t("tenant.team.resendConfirmation.title")}</b>
        <p>{t("tenant.team.resendConfirmation.body")} <span id="invitation-resend-instruction">{t("tenant.team.resendConfirmation.type")} <code dir="ltr">{t("tenant.team.resendConfirmation.token")}</code></span></p>
        <label htmlFor="invitation-resend-confirmation">
          {t("tenant.team.resendConfirmation.label")}
          <input id="invitation-resend-confirmation" aria-describedby="invitation-resend-instruction" data-inline-confirm-initial-focus dir="ltr" required pattern="RESEND" maxLength={6} autoComplete="off" spellCheck={false} value={resendText} onChange={(event)=>setResendText(event.target.value)} />
        </label>
        <span>
          <button className="button secondary" onClick={closeResendConfirmation}>{t("tenant.team.actions.cancel")}</button>
          <button className="button connection-detail-danger-button" disabled={resendText!=="RESEND"} onClick={()=>{const invitation=resendConfirmation;setResendConfirmation(null);setResendText("");void mutateInvitation(invitation,"resend",true)}}>{t("tenant.team.actions.verifiedResend")}</button>
        </span>
      </div>
    </InlineConfirmation> : null}
    {data && inviteOpen ? <InviteMemberDialog role={role} mutationHeaders={mutationHeaders} idempotencyKey={inviteKey} close={() => setInviteOpen(false)} complete={async () => { setInviteKey(crypto.randomUUID()); setInviteOpen(false); setNotice(t("tenant.team.notice.scheduled")); await load(); }} /> : null}
    {data && editing ? <MemberAccessDialog member={editing} role={role} mutationHeaders={mutationHeaders} close={() => setEditing(null)} complete={async (message) => { setEditing(null); setNotice(message); await load(); }} /> : null}
  </div>;
}

function InviteMemberDialog({ role, mutationHeaders, idempotencyKey, close, complete }: { role:string; mutationHeaders:Record<string,string>; idempotencyKey:string; close:()=>void; complete:()=>Promise<void> }) {
  const { t, locale } = useI18n();
  const [email,setEmail]=useState("");const [displayName,setDisplayName]=useState("");const [memberRole,setMemberRole]=useState<TeamMember["role"]>("agent");const [expires,setExpires]=useState(String(INVITATION_EXPIRY_DAYS.default));const [saving,setSaving]=useState(false);const [error,setError]=useState<string|null>(null);const [invalidField,setInvalidField]=useState<"email"|"name"|"role"|"expiry"|null>(null);
  const closeGuard=useDialogCloseGuard(close,saving);
  // Field errors are catalogue text linked to their field (WCAG 3.3.1); Send stays enabled and moves focus to the first one.
  // The checks are the control API's own rule (operator-field-rules), and a named server rejection lands under its field too.
  const [showFieldErrors,setShowFieldErrors]=useState(false);const emailInput=useRef<HTMLInputElement>(null);const nameInput=useRef<HTMLInputElement>(null);const roleInput=useRef<HTMLSelectElement>(null);const expiryInput=useRef<HTMLInputElement>(null);
  const expiryRange=t("tenant.team.invite.fieldErrors.expiryRange",{min:formatNumber(INVITATION_EXPIRY_DAYS.min,locale),max:formatNumber(INVITATION_EXPIRY_DAYS.max,locale)});
  const emailError=!email.trim()?t("tenant.team.invite.fieldErrors.emailRequired"):invitationEmailValid(email)?null:t("tenant.team.invite.fieldErrors.emailFormat");
  const nameProblem=invitationDisplayNameProblem(displayName);
  const nameError=nameProblem==="long"?t("common.forms.tooLong",{max:formatNumber(INVITATION_DISPLAY_NAME_MAX_LENGTH,locale)}):nameProblem?t("tenant.team.invite.fieldErrors.nameControl"):null;
  const expiryError=invitationExpiryValid(expires)?null:expiryRange;
  const emailFieldError=(showFieldErrors?emailError:null)??(invalidField==="email"?t("tenant.team.errors.email"):null);
  const nameFieldError=(showFieldErrors?nameError:null)??(invalidField==="name"?t("tenant.team.errors.displayName"):null);
  const roleFieldError=invalidField==="role"?t("tenant.team.errors.role"):null;
  const expiryFieldError=(showFieldErrors?expiryError:null)??(invalidField==="expiry"?expiryRange:null);
  const submit=async(event:React.FormEvent<HTMLFormElement>)=>{event.preventDefault();if(saving)return;if(emailError||nameError||expiryError){flushSync(()=>setShowFieldErrors(true));(emailError?emailInput:nameError?nameInput:expiryInput).current?.focus();return;}setShowFieldErrors(false);setSaving(true);setError(null);setInvalidField(null);try{const response=await fetch("/api/team/invitations",{method:"POST",headers:{...mutationHeaders,"idempotency-key":idempotencyKey},body:JSON.stringify({email:email.trim().toLowerCase(),displayName:displayName.trim()||undefined,role:memberRole,expiresInDays:Number(expires)})});if(!response.ok){const code=((await response.clone().json().catch(()=>({}))) as {code?:unknown}).code;const field=code==="INVITATION_EMAIL_INVALID"?"email":code==="INVITATION_DISPLAY_NAME_INVALID"?"name":code==="WORKSPACE_ROLE_INVALID"?"role":code==="INVITATION_EXPIRY_INVALID"?"expiry":null;if(field){flushSync(()=>setInvalidField(field));({email:emailInput,name:nameInput,role:roleInput,expiry:expiryInput}[field]).current?.focus();return;}throw operatorLocalFailure(await apiError(response));}await complete();}catch(inviteError){setError(operatorFailureMessage(inviteError, t("tenant.team.errors.schedule")));}finally{setSaving(false)}};
  return <ModalDialog close={closeGuard.requestClose} className="modal-backdrop" aria-labelledby="invite-member-title"><form className="modal team-dialog" data-unsaved={closeGuard.dirty||undefined} onChangeCapture={closeGuard.markDirty} noValidate onSubmit={submit}><div className="modal-head"><div><span className="eyebrow">{t("tenant.team.invite.eyebrow")}</span><h2 id="invite-member-title">{t("tenant.team.invite.title")}</h2><p>{t("tenant.team.invite.body")}</p></div><button type="button" aria-label={t("tenant.team.invite.close")} onClick={closeGuard.requestClose}>×</button></div><DirtyCloseConfirmation guard={closeGuard}/>{error?<div id="invite-member-error" className="settings-feedback error" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>:null}<label htmlFor="invite-email"><span id="invite-email-label">{t("tenant.team.invite.email")} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={emailInput} id="invite-email" data-modal-initial-focus dir="ltr" type="email" required aria-labelledby="invite-email-label" aria-invalid={Boolean(emailFieldError)||undefined} aria-describedby={emailFieldError?"invite-email-error":undefined} value={email} onChange={(event)=>{setEmail(event.target.value);if(invalidField==="email")setInvalidField(null)}} placeholder={t("tenant.team.invite.emailPlaceholder")} />{emailFieldError?<small id="invite-email-error" className="field-error">{emailFieldError}</small>:null}</label><label htmlFor="invite-name"><span>{t("tenant.team.invite.name")} <small>{t("tenant.team.optional")}</small></span><input ref={nameInput} id="invite-name" value={displayName} maxLength={INVITATION_DISPLAY_NAME_MAX_LENGTH} aria-invalid={Boolean(nameFieldError)||undefined} aria-describedby={nameFieldError?"invite-name-error":undefined} onChange={(event)=>{setDisplayName(event.target.value);if(invalidField==="name")setInvalidField(null)}} />{nameFieldError?<small id="invite-name-error" className="field-error">{nameFieldError}</small>:null}</label><div className="team-dialog-grid"><label htmlFor="invite-role">{t("tenant.team.invite.role")}<select ref={roleInput} id="invite-role" aria-invalid={Boolean(roleFieldError)||undefined} aria-describedby={roleFieldError?"invite-role-error":undefined} value={memberRole} onChange={(event)=>{setMemberRole(event.target.value as TeamMember["role"]);if(invalidField==="role")setInvalidField(null)}}>{role==="tenant_owner"?<option value="tenant_owner">{t("tenant.role.tenant_owner")}</option>:null}<option value="tenant_admin">{t("tenant.role.tenant_admin")}</option><option value="supervisor">{t("tenant.role.supervisor")}</option><option value="agent">{t("tenant.role.agent")}</option><option value="auditor">{t("tenant.role.auditor")}</option></select>{roleFieldError?<small id="invite-role-error" className="field-error">{roleFieldError}</small>:null}</label><label htmlFor="invite-expiry"><span id="invite-expiry-label">{t("tenant.team.invite.expiry")} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={expiryInput} id="invite-expiry" type="number" required min={INVITATION_EXPIRY_DAYS.min} max={INVITATION_EXPIRY_DAYS.max} step={1} aria-labelledby="invite-expiry-label" aria-invalid={Boolean(expiryFieldError)||undefined} aria-describedby={expiryFieldError?"invite-expiry-error":undefined} value={expires} onChange={(event)=>{setExpires(event.target.value);if(invalidField==="expiry")setInvalidField(null)}} />{expiryFieldError?<small id="invite-expiry-error" className="field-error">{expiryFieldError}</small>:null}</label></div><div className="modal-actions"><button type="button" className="button secondary" onClick={closeGuard.requestClose}>{t("tenant.team.actions.cancel")}</button><button className="button primary" disabled={saving}>{t(saving?"tenant.team.actions.scheduling":"tenant.team.invite.send")}</button></div></form></ModalDialog>;
}

function MemberAccessDialog({ member, role, mutationHeaders, close, complete }: { member:TeamMember; role:string; mutationHeaders:Record<string,string>; close:()=>void; complete:(message:string)=>Promise<void> }) {
  const { t } = useI18n();
  const [whatsappNumber,setWhatsappNumber]=useState((member.whatsapp_numbers??[]).join("\n"));const [memberRole,setMemberRole]=useState(member.role);const [state,setState]=useState(member.state);const [saving,setSaving]=useState(false);const [error,setError]=useState<string|null>(null);const [removeOpen,setRemoveOpen]=useState(false);
  const closeGuard=useDialogCloseGuard(close,saving);
  const save=async()=>{setSaving(true);setError(null);try{const numbers=whatsappNumber.split(/[,\n]/).map(value=>value.trim()).filter(Boolean);const normalized=numbers.map(value=>value.replace(/[\s()-]/g,""));if(normalized.some(value=>!/^\+[1-9][0-9]{1,14}$/.test(value)))throw operatorLocalFailure(t("tenant.team.errors.numberFormat"));if(new Set(normalized).size!==normalized.length)throw operatorLocalFailure(t("tenant.team.errors.numberDuplicate"));const response=await fetch(`/api/team/members/${encodeURIComponent(member.id)}`,{method:"PATCH",headers:mutationHeaders,body:JSON.stringify({role:memberRole,state,expectedVersion:member.version,whatsappNumbers:numbers})});if(!response.ok)throw operatorLocalFailure(await apiError(response));await complete(t("tenant.team.notice.updated",{name:`\u2068${member.display_name}\u2069`}));}catch(saveError){setError(operatorFailureMessage(saveError, t("tenant.team.errors.update")));}finally{setSaving(false)}};
  const remove=async()=>{setSaving(true);setError(null);try{const response=await fetch(`/api/team/members/${encodeURIComponent(member.id)}`,{method:"DELETE",headers:mutationHeaders,body:JSON.stringify({expectedVersion:member.version})});if(!response.ok)throw operatorLocalFailure(await apiError(response));await complete(t("tenant.team.notice.removed",{name:`\u2068${member.display_name}\u2069`}));}catch(removeError){setError(operatorFailureMessage(removeError, t("tenant.team.errors.remove")));}finally{setSaving(false)}};
  return <ModalDialog close={closeGuard.requestClose} className="modal-backdrop" aria-labelledby="member-access-title"><div className="modal team-dialog" data-unsaved={closeGuard.dirty||undefined} onChangeCapture={closeGuard.markDirty}><div className="modal-head"><div><span className="eyebrow">{t("tenant.team.member.eyebrow")}</span><h2 id="member-access-title">{t("tenant.team.member.title")} <bdi>{member.display_name}</bdi></h2><p dir="ltr"><bdi>{member.email}</bdi></p></div><button aria-label={t("tenant.team.member.close")} onClick={closeGuard.requestClose}>×</button></div><DirtyCloseConfirmation guard={closeGuard}/>{error?<div className="settings-feedback error" role="alert"><span aria-hidden="true">!</span><p>{error}</p></div>:null}{removeOpen?<InlineConfirmation busy={saving} className="team-remove-confirm" aria-labelledby="team-remove-title" cancel={() => setRemoveOpen(false)}><span className="warning-box" aria-hidden="true">!</span><div><b id="team-remove-title">{t("tenant.team.member.removeTitle")}</b><p>{t("tenant.team.member.removeBody")}</p><span><button className="button secondary" data-inline-confirm-initial-focus disabled={saving} onClick={()=>setRemoveOpen(false)}>{t("tenant.team.member.keep")}</button><button className="button connection-detail-danger-button" disabled={saving} onClick={()=>void remove()}>{t(saving?"tenant.team.member.removing":"tenant.team.member.removeAccess")}</button></span></div></InlineConfirmation>:<><div className="team-dialog-grid"><label htmlFor="member-role">{t("tenant.team.invite.role")}<select id="member-role" disabled={member.is_current_user} value={memberRole} onChange={(event)=>setMemberRole(event.target.value as TeamMember["role"])}>{role==="tenant_owner"?<option value="tenant_owner">{t("tenant.role.tenant_owner")}</option>:null}<option value="tenant_admin">{t("tenant.role.tenant_admin")}</option><option value="supervisor">{t("tenant.role.supervisor")}</option><option value="agent">{t("tenant.role.agent")}</option><option value="auditor">{t("tenant.role.auditor")}</option></select></label><label htmlFor="member-state">{t("tenant.team.member.state")}<select id="member-state" disabled={member.is_current_user} value={state} onChange={(event)=>setState(event.target.value as TeamMember["state"])}><option value="ACTIVE">{t("tenant.team.member.stateActive")}</option><option value="SUSPENDED">{t("tenant.team.member.stateSuspended")}</option></select></label></div><label htmlFor="member-whatsapp">{t("tenant.team.member.whatsapp")}<textarea id="member-whatsapp" rows={3} dir="ltr" autoComplete="off" value={whatsappNumber} onChange={(event)=>setWhatsappNumber(event.target.value)} aria-describedby="member-whatsapp-help"/><small id="member-whatsapp-help">{t("tenant.team.member.whatsappHelp")}</small></label><div className="team-access-note"><span><MarketingIcon name="shield"/></span><p><small>{t("tenant.team.member.protection")}</small></p></div><div className="modal-actions team-member-actions"><button className="button connection-detail-danger-button" disabled={member.is_current_user} onClick={()=>setRemoveOpen(true)}>{t("tenant.team.member.remove")}</button><span><button className="button secondary" onClick={closeGuard.requestClose}>{t("tenant.team.actions.cancel")}</button><button className="button primary" disabled={saving||(memberRole===member.role&&state===member.state&&whatsappNumber===(member.whatsapp_numbers??[]).join("\n"))} onClick={()=>void save()}>{t(saving?"tenant.team.actions.saving":"tenant.team.member.save")}</button></span></div></>}</div></ModalDialog>;
}

type SupportAccessRequest = RecordRow & {
  id: string;
  operator_email: string;
  operator_display_name: string;
  reason: string;
  scope: string;
  requested_duration_seconds: number;
  state: string;
  requested_at: string;
  request_expires_at: string;
  access_expires_at?: string | null;
  decision_reason?: string | null;
  version: number;
};

export function SupportAccess({
  canApprove,
  mutationHeaders,
}: {
  canApprove: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { locale, t } = useI18n();
  const pages = useListPaging<SupportAccessRequest>("/api/support-access", t("tenant.support.errors.load"));
  const { read, replace, pending: paginationPending, clear } = pages;
  const [loaded, setLoaded] = useState(false);
  const rows = loaded ? pages.items : null;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SupportAccessRequest | null>(null);
  const loadFence = useRef(createLatestRequestFence());
  const accessDenied = useCallback((problem: unknown) => {
    loadFence.current.invalidate();
    clear();
    setSelected(null);
    setLoaded(false);
    setLoading(false);
    setError(operatorFailureMessage(problem, t("tenant.support.errors.load")));
  }, [clear, t]);
  const load = useCallback(async (background = false, signal?: AbortSignal) => {
    if (paginationPending()) return;
    const request = loadFence.current.begin();
    const isCurrent = () => !signal?.aborted && loadFence.current.isCurrent(request);
    if (!background) setLoading(true);
    setError(null);
    try {
      const page = await read(signal);
      if (!isCurrent()) return;
      replace(page);
      setLoaded(true);
      setSelected((current) => current ? page.items.find((item) => item.id === current.id) ?? null : null);
    } catch (problem) {
      if (!isCurrent() || isAbortError(problem)) return;
      if (listAccessDenied(problem)) accessDenied(problem);
      else setError(operatorFailureMessage(problem, t("tenant.support.errors.load")));
    } finally {
      if (!background && isCurrent()) setLoading(false);
    }
  }, [accessDenied, paginationPending, read, replace, t]);
  useEffect(() => {
    const fence = loadFence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(false, controller.signal), 0);
    return () => { controller.abort(); window.clearTimeout(timer); fence.invalidate(); };
  }, [load]);
  useVisibleRefresh((signal) => load(true, signal), selected === null);
  const requests = rows ?? [];
  const pending = requests.filter((item) => item.state === "PENDING").length;
  const approved = requests.filter((item) => item.state === "APPROVED").length;
  return (
    <div className="support-layout">
      <section className="support-summary" aria-label={t("tenant.support.summaryLabel")}>
        <div><small>{t("tenant.support.pendingDecision")}</small><strong>{formatNumber(pending,locale)}</strong><span>{t(pages.cursor ? "tenant.list.loadedRecords" : pending ? "tenant.support.accessBlocked" : "tenant.support.noneWaiting")}</span></div>
        <div><small>{t("tenant.support.activeSessions")}</small><strong>{formatNumber(approved,locale)}</strong><span>{t(pages.cursor ? "tenant.list.loadedRecords" : "tenant.support.maxOneHour")}</span></div>
        <div><small>{t("tenant.support.authorizedScope")}</small><strong className="support-scope-value">{t("tenant.support.operationalMetadata")}</strong><span>{t("tenant.support.noMessageContent")}</span></div>
      </section>
      <section className="panel support-boundary" aria-labelledby="support-boundary-title">
        <div className="panel-heading"><div><h2 id="support-boundary-title">{t("tenant.support.boundaryTitle")}</h2><p>{t("tenant.support.boundaryBody")}</p></div><span className="status status-success"><i />{t("tenant.support.metadataOnly")}</span></div>
        <div className="support-boundary-grid">
          <div><b>{t("tenant.support.visibleTitle")}</b><ul><li>{t("tenant.support.visibleConnections")}</li><li>{t("tenant.support.visibleDeliveries")}</li><li>{t("tenant.support.visibleRouting")}</li></ul></div>
          <div><b>{t("tenant.support.neverVisibleTitle")}</b><ul><li>{t("tenant.support.neverMessages")}</li><li>{t("tenant.support.neverDetails")}</li><li>{t("tenant.support.neverCredentials")}</li></ul></div>
        </div>
        <p className="support-origin-note"><span aria-hidden="true">i</span>{t("tenant.support.originNote")}</p>
      </section>
      <section className="panel table-panel support-requests">
        <div className="panel-heading"><div><h2>{t("tenant.support.requestsTitle")}</h2><p>{t("tenant.support.requestsBody")}</p></div></div>
        {loading && rows === null ? <div className="review-loading" role="status"><span /><span /><b>{t("tenant.support.loading")}</b></div>
          : error && rows === null ? <div className="connection-detail-error" role="alert"><span aria-hidden="true">!</span><div><b>{t("tenant.support.unavailable")}</b><p>{error}</p><button className="button small" onClick={() => void load()}>{t("tenant.support.actions.retry")}</button></div></div>
            : requests.length ? <WideTable><table className="stacked-table support-requests-table"><thead><tr><th>{t("tenant.support.operator")}</th><th>{t("tenant.support.reason")}</th><th>{t("tenant.support.requested")}</th><th>{t("tenant.support.status")}</th><th>{t("tenant.support.requestedAt")}</th><th><span className="sr-only">{t("tenant.support.action")}</span></th></tr></thead><tbody>{requests.map((item) => <tr key={item.id}><td><div className="cell-main"><span className="avatar small" aria-hidden="true">{formatInitials(item.operator_display_name, locale) || "OP"}</span><span><b><bdi>{item.operator_display_name}</bdi></b><small><bdi>{item.operator_email}</bdi></small></span></div></td><td data-label={t("tenant.support.reason")}><span className="support-reason"><bdi>{item.reason}</bdi></span></td><td data-label={t("tenant.support.requested")}>{formatDuration(Number(item.requested_duration_seconds),locale)}</td><td><Status value={item.state} /></td><td data-label={t("tenant.support.requestedAt")}><RelativeTime value={item.requested_at} pastOnly/></td><td><button className="button small secondary" onClick={() => setSelected(item)}>{t("tenant.support.actions.review")}</button></td></tr>)}</tbody></table></WideTable>
              : error ? null : <Empty title={t("tenant.support.emptyTitle")} body={t("tenant.support.emptyBody")} />}
        <ListPagingControl {...pages} onLoad={() => void pages.loadMore(() => {
          loadFence.current.invalidate();
          setLoading(false);
        }, accessDenied)} />
        {error && rows !== null ? <div className="review-inline-error" role="alert"><span>{t("tenant.data.refreshFailed")}</span><button className="text-button" onClick={() => void load()}>{t("tenant.support.actions.retry")}</button></div> : null}
      </section>
      {selected ? <SupportAccessDrawer request={selected} canApprove={canApprove} mutationHeaders={mutationHeaders} close={() => setSelected(null)} changed={async (value) => { setSelected(value); await load(); }} /> : null}
    </div>
  );
}

const minimumMinutes = 5;
const decisionReasonLength = { min: 3, max: 500 };

function SupportAccessDrawer({
  request,
  canApprove,
  mutationHeaders,
  close,
  changed,
}: {
  request: SupportAccessRequest;
  canApprove: boolean;
  mutationHeaders: Record<string, string>;
  close: () => void;
  changed: (value: SupportAccessRequest) => Promise<void>;
}) {
  const { locale, t } = useI18n();
  const [action, setAction] = useState<"approve" | "deny" | "revoke" | null>(null);
  const maximumSeconds = Math.min(Number(request.requested_duration_seconds), 3_600);
  const [minutes, setMinutes] = useState(String(Math.floor(maximumSeconds / 60)));
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showFieldError, setShowFieldError] = useState(false);
  const minutesInput = useRef<HTMLInputElement>(null);
  const reasonInput = useRef<HTMLTextAreaElement>(null);
  const approving = action === "approve";
  const durationSeconds = Number(minutes) * 60;
  const decisionReason = reason.trim();
  const fieldProblem = () => {
    if (approving) {
      if (durationSeconds < minimumMinutes * 60 || durationSeconds > maximumSeconds) {
        return t("tenant.support.drawer.minutesRange", {
          min: formatNumber(minimumMinutes, locale),
          max: formatDuration(maximumSeconds, locale),
        });
      }
      return Number.isInteger(durationSeconds) ? null : t("tenant.support.drawer.minutesPrecision");
    }
    if (decisionReason.length < decisionReasonLength.min)
      return t("tenant.support.drawer.reasonShort", { min: formatNumber(decisionReasonLength.min, locale) });
    if (decisionReason.length > decisionReasonLength.max)
      return t("common.forms.tooLong", { max: formatNumber(decisionReasonLength.max, locale) });
    return hasControlCharacters(decisionReason) ? t("tenant.support.drawer.reasonControl") : null;
  };
  const fieldError = showFieldError ? fieldProblem() : null;
  const cancelDecision = () => {
    setAction(null);
    setError(null);
    setShowFieldError(false);
  };
  const decide = async () => {
    if (!action || pending) return;
    if (fieldProblem()) {
      flushSync(() => setShowFieldError(true));
      (approving ? minutesInput : reasonInput).current?.focus();
      return;
    }
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/support-access/${encodeURIComponent(request.id)}/${action}`, {
        method: "POST",
        headers: mutationHeaders,
        body: JSON.stringify({
          expectedVersion: Number(request.version),
          ...(approving ? { durationSeconds } : { reason: decisionReason }),
        }),
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      await changed(await response.json() as SupportAccessRequest);
      cancelDecision();
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("tenant.support.errors.decision")));
    } finally {
      setPending(false);
    }
  };
  const active = request.state === "APPROVED";
  return <ModalDialog close={pending ? () => {} : close} className="modal-backdrop group-drawer-backdrop" aria-labelledby="support-access-title" onMouseDown={(event) => { if (!pending && event.target === event.currentTarget) close(); }}><div className="modal group-drawer operational-drawer"><div className="modal-head group-drawer-head"><div><span className="eyebrow">{t("tenant.support.drawer.eyebrow")}</span><h2 id="support-access-title"><bdi>{request.operator_display_name}</bdi></h2><p><bdi>{request.operator_email}</bdi></p></div><button disabled={pending} aria-label={t("tenant.support.drawer.close")} onClick={close}>×</button></div><ScrollRegion className="operational-drawer-body" aria-labelledby="support-access-title">
    {!canApprove ? <div className="group-config-readonly"><span aria-hidden="true">i</span><p><b>{t("tenant.support.drawer.readOnly")}</b>{t("tenant.support.drawer.readOnlyBody")}</p></div> : null}
    {error ? <div className="connection-detail-alert connection-detail-alert-danger" role="alert"><span aria-hidden="true">!</span><div><b>{t("tenant.support.drawer.decisionUnconfirmed")}</b><p>{error}</p>{requiresPrivilegedReauthentication(error)?<a className="button small secondary" href={privilegedStepUpHref("/app?view=support")}>{t("tenant.support.actions.reauthenticate")}</a>:null}</div></div> : null}
    <section className="connection-detail-section"><div className="connection-detail-section-head"><div><h3>{t("tenant.support.drawer.investigation")}</h3><p><bdi>{request.reason}</bdi></p></div><Status value={request.state} /></div><dl className="support-request-facts"><div><dt>{t("tenant.support.drawer.scope")}</dt><dd>{t(`tenant.support.scope.${request.scope.toLowerCase()}`)}</dd></div><div><dt>{t("tenant.support.drawer.requestedDuration")}</dt><dd>{formatDuration(Number(request.requested_duration_seconds),locale)}</dd></div><div><dt>{t("tenant.support.drawer.requestExpires")}</dt><dd>{exactTime(request.request_expires_at, locale, t("tenant.time.invalid"))}</dd></div>{active ? <div><dt>{t("tenant.support.drawer.accessExpires")}</dt><dd>{exactTime(request.access_expires_at, locale, t("tenant.time.invalid"))}</dd></div> : null}</dl></section>
    <section className="connection-detail-section"><div className="connection-detail-section-head"><div><h3>{t("tenant.support.drawer.evidenceTitle")}</h3><p>{t("tenant.support.drawer.evidenceBody")}</p></div></div><div className="support-metadata-preview"><span><b>{t("tenant.support.drawer.connectionHealth")}</b><small>{t("tenant.support.drawer.connectionHealthBody")}</small></span><span><b>{t("tenant.support.drawer.deliveryHealth")}</b><small>{t("tenant.support.drawer.deliveryHealthBody")}</small></span><span><b>{t("tenant.support.drawer.auditMetadata")}</b><small>{t("tenant.support.drawer.auditMetadataBody")}</small></span></div></section>
    {request.decision_reason ? <section className="connection-detail-section"><div className="connection-detail-section-head"><div><h3>{t("tenant.support.drawer.decisionReason")}</h3><p><bdi>{request.decision_reason}</bdi></p></div></div></section> : null}
    {canApprove && request.state === "PENDING" && !action ? <div className="support-decision-actions"><button className="button secondary" onClick={() => setAction("deny")}>{t("tenant.support.actions.denyEllipsis")}</button><button className="button primary" onClick={() => setAction("approve")}>{t("tenant.support.actions.approveEllipsis")}</button></div> : null}
    {canApprove && active && !action ? <div className="support-decision-actions"><button className="button connection-detail-danger-button" onClick={() => setAction("revoke")}>{t("tenant.support.actions.revokeEllipsis")}</button></div> : null}
    {action ? <InlineConfirmation busy={pending} className={`support-decision-confirm ${approving ? "approve" : "danger"}`} aria-labelledby="support-decision-title" cancel={cancelDecision}>
      <div>
        <h3 id="support-decision-title">{t(approving ? "tenant.support.drawer.approveTitle" : action === "deny" ? "tenant.support.drawer.denyTitle" : "tenant.support.drawer.revokeTitle")}</h3>
        <p id="support-decision-help">{t(approving ? "tenant.support.drawer.approveBody" : "tenant.support.drawer.reasonBody")}</p>
      </div>
      <label htmlFor="support-decision-field">
        <span id="support-decision-label">{t(approving ? "tenant.support.drawer.grantedMinutes" : "tenant.support.drawer.decisionReason")} <small aria-hidden="true">{t("common.forms.required")}</small></span>
        {approving ? (
          <input ref={minutesInput} id="support-decision-field" type="number" required min={minimumMinutes} max={maximumSeconds / 60} step="any"
            aria-labelledby="support-decision-label" aria-invalid={Boolean(fieldError) || undefined}
            aria-describedby={fieldError ? "support-decision-error support-decision-help" : "support-decision-help"}
            value={minutes} onChange={(event) => setMinutes(event.target.value)} />
        ) : (
          <textarea ref={reasonInput} id="support-decision-field" required maxLength={decisionReasonLength.max}
            aria-labelledby="support-decision-label" aria-invalid={Boolean(fieldError) || undefined}
            aria-describedby={fieldError ? "support-decision-error support-decision-help" : "support-decision-help"}
            value={reason} onChange={(event) => setReason(event.target.value)} placeholder={t("tenant.support.drawer.reasonPlaceholder")} />
        )}
        {fieldError ? <small id="support-decision-error" className="field-error">{fieldError}</small> : null}
      </label>
      <div>
        <button className="button secondary" data-inline-confirm-initial-focus disabled={pending} onClick={cancelDecision}>{t("tenant.support.actions.cancel")}</button>
        <button className={approving ? "button primary" : "button connection-detail-danger-button"} disabled={pending} onClick={() => void decide()}>{t(pending ? "tenant.support.actions.recording" : approving ? "tenant.support.actions.approve" : action === "deny" ? "tenant.support.actions.deny" : "tenant.support.actions.revoke")}</button>
      </div>
    </InlineConfirmation> : null}
  </ScrollRegion></div></ModalDialog>;
}
