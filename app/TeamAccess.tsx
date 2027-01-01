"use client";
import "./TeamAccess.css";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { NativeAccountObservation } from "../lib/control-plane-data";
import { formatInitials, formatNumber } from "../lib/i18n/format.ts";
import { pluralCategory } from "../lib/i18n/translate.ts";
import { teamNativeAccountObservation } from "../lib/native-account-observation";
import {
  createLatestRequestFence,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import { isAbortError } from "../lib/bot-conversations";
import { Avatar, Card, EmptyNote, Tag } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import {
  nativeAccountStatusState,
  nativeAccountTone,
} from "./NativeAccountStatus";
import { PageActions, PageRecord } from "./PageActions";
import { InvitationPanel } from "./people/InvitationPanel";
import { AddTeamDialog } from "./people/AddTeamDialog";
import { InviteDialog } from "./people/InviteDialog";
import { MemberPanel } from "./people/MemberPanel";
import { ActiveMark } from "./people/ActiveMark";
import {
  useMemberTeams,
  type MemberTeam,
  type MemberTeams,
} from "./people/member-teams.ts";
import { ScopedRbacPanel } from "./teams/ScopedRbacPanel";
import { can, isTenantRole } from "../lib/tenant-permissions";
import { RolesTable } from "./people/RolesTable";
import {
  invitationDeliveryUnknown,
  type TeamData,
  type TeamInvitation,
  type TeamMember,
} from "./people/types";
import type { Execute } from "./teams/access";
import styles from "./people/People.module.css";
import {
  createAbortableRequestFence,
  spacerCellStyle,
  spacerRowStyle,
  useDebouncedValue,
  useTableWindow,
  type TableWindowResult,
} from "./table-window";
import {
  apiError,
  RelativeTime,
  SectionLoading,
  Status,
  Toolbar,
  WideTable,
} from "./tenant-ui";
import {
  isCurrentUrlView,
  normalizeUrlQueryValue,
  readUrlEnumParam,
  readUrlQueryParam,
  readWindowSearch,
  syncUrlViewParams,
} from "./url-view-state";
import { useVisibleRefresh } from "./use-visible-refresh";

export { SupportAccess } from "./people/SupportAccess";

const WorkspaceAccess = lazy(async () => ({
  default: (await import("./WorkspaceAccess")).WorkspaceAccess,
}));

// "members" is People and has no tab in the address; Settings lists "roles" and "teams" as sections of their own.
const TEAM_TABS = ["members", "teams", "accounts", "roles"] as const;
type TeamTab = (typeof TEAM_TABS)[number];
const PEOPLE_TABS: readonly TeamTab[] = ["members", "accounts", "roles"];

const isFinished = (invitation: TeamInvitation) =>
  invitation.state === "ACCEPTED" || invitation.state === "REVOKED";

/** The shell sends this when it changes the tab in the address itself. */
const SECTION_TAB_EVENT = "wasalx:settings-tab";

function subscribeToAddress(changed: () => void) {
  window.addEventListener("popstate", changed);
  window.addEventListener(SECTION_TAB_EVENT, changed);
  return () => {
    window.removeEventListener("popstate", changed);
    window.removeEventListener(SECTION_TAB_EVENT, changed);
  };
}

/** The address decides the tab: Back, Forward and a new Settings section all land here without a remount. */
function useTeamTab(hasSupportTeams: boolean) {
  const allowed = hasSupportTeams ? TEAM_TABS : PEOPLE_TABS;
  const [readTab] = useState(() => {
    let last = "";
    return () => {
      const params = new URLSearchParams(readWindowSearch());
      // While the person leaves for another view, keep what they were looking at.
      if (isCurrentUrlView(params, "team")) last = params.get("tab") ?? "";
      return last;
    };
  });
  const requested = useSyncExternalStore(subscribeToAddress, readTab, () => "");
  return readUrlEnumParam(
    new URLSearchParams(requested ? { tab: requested } : {}),
    "tab",
    allowed,
    "members",
  );
}

function openTab(next: TeamTab) {
  if (
    !syncUrlViewParams(
      { tab: next === "members" ? null : next },
      "team",
      "push",
    )
  )
    return;
  // pushState is silent. Teams is another Settings section, so the shell reads the address again too;
  // inside People a popstate would make the router fetch the page and drop what the lists just learned.
  window.dispatchEvent(
    next === "teams"
      ? new PopStateEvent("popstate", { state: window.history.state })
      : new Event(SECTION_TAB_EVENT),
  );
}

export function TeamAccess({
  role,
  canManage,
  currentUserId,
  mutationHeaders,
  supportTeams = null,
  readTeams,
  recoveryScope,
  onChangeRole,
}: {
  role: string;
  currentUserId: string;
  canManage: boolean;
  mutationHeaders: Record<string, string>;
  /** The Teams section, rendered alone at `tab=teams`. */
  supportTeams?: ReactNode;
  /** Reads the support teams of the people; absent when this account may not. */
  readTeams?: Execute;
  /** Names the record of a team change whose result is unknown; the Teams section uses the same one. */
  recoveryScope?: string;
  /** From the Roles section, rendered alone at `tab=roles`, to People. */
  onChangeRole?: () => void;
  supportTeamCount?: { count: number; hasMore: boolean } | null;
}) {
  const { locale, t } = useI18n();
  const hasSupportTeams = Boolean(supportTeams);
  const activeTab = useTeamTab(hasSupportTeams);
  const showsTeams = activeTab === "teams";
  const showsRoles = activeTab === "roles";
  const showsPeople = !showsTeams && !showsRoles;
  const [memberQuery, setMemberQuery] = useState("");
  useEffect(() => {
    let active = true;
    const restoreUrlState = () => {
      if (!active) return;
      const params = new URLSearchParams(readWindowSearch());
      if (!isCurrentUrlView(params, "team")) return;
      const nextTab = readUrlEnumParam(
        params,
        "tab",
        hasSupportTeams ? TEAM_TABS : PEOPLE_TABS,
        "members",
      );
      const nextQuery = readUrlQueryParam(params, "q");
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
  const updateMemberQuery = useCallback((value: string) => {
    setMemberQuery(value);
    const normalized = normalizeUrlQueryValue(value);
    syncUrlViewParams({ q: normalized || null }, "team");
  }, []);
  const clearMemberQuery = useCallback(() => {
    setMemberQuery("");
    syncUrlViewParams({ q: null }, "team");
  }, []);
  const [data, setData] = useState<TeamData | null>(null);
  const [nativeAccountRead, setNativeAccountRead] = useState<{
    observations: Record<string, NativeAccountObservation | undefined>;
    unavailable: boolean;
  }>({ observations: {}, unavailable: false });
  const nativeObservationFence = useRef(createLatestRequestFence());
  const beginNativeObservationRead = useCallback(
    () => nativeObservationFence.current.begin(),
    [],
  );
  const completeNativeObservationRead = useCallback(
    (
      request: number,
      members: Array<{
        user_id: string;
        nativeObservation?: NativeAccountObservation;
      }> | null,
    ) => {
      if (!nativeObservationFence.current.isCurrent(request)) return;
      setNativeAccountRead({
        observations: Object.fromEntries(
          (members ?? []).map((member) => [
            member.user_id,
            member.nativeObservation,
          ]),
        ),
        unavailable: members === null,
      });
    },
    [],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteKey, setInviteKey] = useState(() => crypto.randomUUID());
  const [editing, setEditing] = useState<TeamMember | null>(null);
  const [addingTeam, setAddingTeam] = useState(false);
  const [invitationId, setInvitationId] = useState<string | null>(null);
  const [invitationError, setInvitationError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"resend" | "revoke" | null>(null);
  const actionKeys = useRef(new Map<string, string>());
  const loadFence = useRef(createLatestRequestFence());
  const loadAbortFence = useRef(createAbortableRequestFence());
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      const request = loadFence.current.begin();
      const owned = signal ? null : loadAbortFence.current.begin();
      const activeSignal = signal ?? owned?.signal;
      const isCurrent = () =>
        !activeSignal?.aborted && loadFence.current.isCurrent(request);
      const observationRequest = beginNativeObservationRead();
      if (!background) setLoading(true);
      setError(null);
      try {
        const response = await fetch("/api/team", {
          cache: "no-store",
          signal: activeSignal,
        });
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const next = (await response.json()) as TeamData;
        if (isCurrent()) {
          setData(next);
          completeNativeObservationRead(observationRequest, next.members);
        }
      } catch (loadError) {
        if (isCurrent() && !isAbortError(loadError)) {
          completeNativeObservationRead(observationRequest, null);
          setError(
            operatorFailureMessage(loadError, t("tenant.team.errors.load")),
          );
        }
      } finally {
        if (!background && isCurrent()) setLoading(false);
      }
    },
    [t, beginNativeObservationRead, completeNativeObservationRead],
  );
  useEffect(() => {
    if (!showsPeople) return;
    const fence = loadFence.current;
    const abortFence = loadAbortFence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => void load(false, controller.signal),
      0,
    );
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      fence.invalidate();
      abortFence.invalidate();
    };
  }, [load, showsPeople]);
  useVisibleRefresh(
    (signal) => load(true, signal),
    showsPeople &&
      !inviteOpen &&
      editing === null &&
      invitationId === null &&
      busy === null,
  );
  const [teams, rememberTeam] = useMemberTeams(
    readTeams,
    showsPeople && data
      ? data.members
          .map((member) => `${member.user_id}:${member.role}:${member.state}`)
          .join()
      : null,
  );
  const keyFor = (action: string) => {
    const existing = actionKeys.current.get(action);
    if (existing) return existing;
    const next = crypto.randomUUID();
    actionKeys.current.set(action, next);
    return next;
  };
  const completeAction = (action: string) => actionKeys.current.delete(action);
  const mutateInvitation = async (
    invitation: TeamInvitation,
    action: "resend" | "revoke",
    confirmUnknownDelivery = false,
  ) => {
    const actionId = `${action}:${invitation.id}`;
    setBusy(action);
    setInvitationError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/team/invitations/${encodeURIComponent(invitation.id)}/${action}`,
        {
          method: "POST",
          headers:
            action === "resend"
              ? { ...mutationHeaders, "idempotency-key": keyFor(actionId) }
              : mutationHeaders,
          body: JSON.stringify(
            action === "resend"
              ? { expiresInDays: 7, confirmUnknownDelivery }
              : { expectedVersion: invitation.version },
          ),
        },
      );
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      completeAction(actionId);
      setNotice(
        t(
          action === "resend"
            ? "tenant.team.notice.resent"
            : "tenant.team.notice.revoked",
          { email: `\u2068${invitation.email}\u2069` },
        ),
      );
      setInvitationId(null);
      await load();
    } catch (actionError) {
      setInvitationError(
        operatorFailureMessage(
          actionError,
          t(
            action === "resend"
              ? "tenant.team.errors.resend"
              : "tenant.team.errors.revoke",
          ),
        ),
      );
    } finally {
      setBusy(null);
    }
  };
  const observationFor = useCallback(
    (member: TeamMember) =>
      teamNativeAccountObservation(
        nativeAccountRead.observations[member.user_id],
        member.nativeObservation,
      ),
    [nativeAccountRead.observations],
  );
  const accountState = useCallback(
    (member: TeamMember) =>
      nativeAccountStatusState(
        observationFor(member),
        undefined,
        nativeAccountRead.unavailable,
      ),
    [nativeAccountRead.unavailable, observationFor],
  );
  const accountStates = useMemo(
    () =>
      (data?.members ?? [])
        .filter((member) => member.state === "ACTIVE")
        .map(accountState),
    [accountState, data],
  );
  const accountAttention = useMemo(
    () => accountStates.filter((state) => state !== "VERIFIED").length,
    [accountStates],
  );
  const accountDanger = useMemo(
    () =>
      accountStates.some(
        (state) => state === "DRIFT" || state === "UNAVAILABLE",
      ),
    [accountStates],
  );
  const debouncedMemberQuery = useDebouncedValue(memberQuery, 120);
  const deferredMemberQuery = useDeferredValue(debouncedMemberQuery);
  const searchNeedle = deferredMemberQuery.trim().toLocaleLowerCase(locale);
  const matches = useCallback(
    (name: string | null, email: string, personRole: TeamMember["role"]) =>
      !searchNeedle ||
      [
        name ?? "",
        email,
        t(`tenant.role.${personRole}`),
        personRole.replaceAll("_", " "),
      ].some((value) => value.toLocaleLowerCase(locale).includes(searchNeedle)),
    [locale, searchNeedle, t],
  );
  const members = useMemo(
    () =>
      (data?.members ?? []).filter((member) =>
        matches(member.display_name, member.email, member.role),
      ),
    [data, matches],
  );
  const canInvite = data
    ? data.capabilities.can_invite
    : role === "tenant_owner" || role === "tenant_admin";
  const allInvitations = useMemo(
    () => (data?.capabilities.can_invite ? data.invitations : []),
    [data],
  );
  const invitations = useMemo(
    () =>
      allInvitations.filter((invitation) =>
        matches(invitation.display_name, invitation.email, invitation.role),
      ),
    [allInvitations, matches],
  );
  const waiting = useMemo(
    () => invitations.filter((invitation) => !isFinished(invitation)),
    [invitations],
  );
  const past = useMemo(() => invitations.filter(isFinished), [invitations]);
  const peopleEntries = useMemo(
    () => [
      ...members.map((member) => ({ kind: "member" as const, member })),
      ...waiting.map((invitation) => ({
        kind: "invitation" as const,
        invitation,
      })),
    ],
    [members, waiting],
  );
  const peopleWindow = useTableWindow<HTMLTableElement>({
    count: peopleEntries.length,
    rowHeight: 64,
    mobileRowHeight: 132,
    overscan: 8,
  });
  const pastWindow = useTableWindow<HTMLTableElement>({
    count: past.length,
    rowHeight: 64,
    mobileRowHeight: 132,
    overscan: 8,
  });
  const visiblePeopleEntries = peopleWindow.virtualized
    ? peopleEntries.slice(peopleWindow.startIndex, peopleWindow.endIndex)
    : peopleEntries;
  const visiblePast = pastWindow.virtualized
    ? past.slice(pastWindow.startIndex, pastWindow.endIndex)
    : past;
  const shown = peopleEntries.length;
  const total =
    (data?.members.length ?? 0) +
    allInvitations.filter((invitation) => !isFinished(invitation)).length;
  const handleEditMember = useCallback((member: TeamMember) => {
    setNotice(null);
    setAddingTeam(false);
    setEditing(member);
  }, []);
  const handleOpenInvitation = useCallback((invitation: TeamInvitation) => {
    setInvitationError(null);
    setNotice(null);
    setInvitationId(invitation.id);
  }, []);
  // Administrators never change an owner; the server enforces the same rule.
  const ownerOnly = (personRole: TeamMember["role"]) =>
    role === "tenant_admin" && personRole === "tenant_owner";
  const selectedInvitation =
    data?.invitations.find((invitation) => invitation.id === invitationId) ??
    null;
  if (showsTeams) return <div className="team-layout">{supportTeams}</div>;
  if (showsRoles)
    return (
      <div className="team-layout">
        {canManage &&
        readTeams &&
        isTenantRole(role) &&
        can(role, "team:write") ? (
          <ScopedRbacPanel
            key={recoveryScope}
            role={role}
            execute={readTeams}
            mutationHeaders={mutationHeaders}
          />
        ) : null}
        <RolesTable onChangeRole={onChangeRole} />
      </div>
    );
  return (
    <div className="team-layout">
      {activeTab === "members" ? null : (
        <PageRecord
          back={t("people.back")}
          onBack={() => openTab("members")}
          title={t("people.accounts")}
          titleId="people-record-title"
        />
      )}
      {/* The invite button holds its place while the list loads, so the page does not move. */}
      {activeTab === "members" && canInvite && (data || loading) ? (
        <PageActions>
          <Button
            className={styles.invite}
            disabled={!data}
            onClick={() => setInviteOpen(true)}
            variant="primary"
          >
            <MarketingIcon name="plus" />
            {t("tenant.team.actions.invite")}
          </Button>
        </PageActions>
      ) : null}
      {loading && !data ? (
        <section className="panel team-skeleton" aria-busy="true">
          <p
            className="sr-only"
            role="status"
            aria-label={t("tenant.team.loading")}
          >
            {t("tenant.team.loading")}
          </p>
          <span
            aria-hidden="true"
            className="group-skeleton group-skeleton-title"
          />
          <span aria-hidden="true" className="group-skeleton" />
          <span aria-hidden="true" className="group-skeleton" />
        </section>
      ) : !data ? (
        <section className="panel settings-load-error" role="alert">
          <span aria-hidden="true">!</span>
          <div>
            <b>{t("tenant.team.errors.unavailable")}</b>
            <p>{error ?? t("tenant.team.errors.empty")}</p>
            <button className="button small" onClick={() => void load()}>
              {t("tenant.team.actions.tryAgain")}
            </button>
          </div>
        </section>
      ) : (
        <>
          {error ? (
            <div className="settings-feedback error team-feedback" role="alert">
              <span aria-hidden="true">!</span>
              <p>{error}</p>
              <button className="button small" onClick={() => void load()}>
                {t("tenant.team.actions.reload")}
              </button>
            </div>
          ) : null}
          {notice ? (
            <div
              className="settings-feedback success team-feedback"
              role="status"
            >
              <span aria-hidden="true">✓</span>
              <p>{notice}</p>
            </div>
          ) : null}
          {activeTab === "accounts" ? (
            <Suspense fallback={<SectionLoading />}>
              <WorkspaceAccess
                members={data.members}
                owner={role === "tenant_owner"}
                mutationHeaders={mutationHeaders}
                nativeObservations={nativeAccountRead.observations}
                nativeObservationUnavailable={nativeAccountRead.unavailable}
                beginNativeObservationRead={beginNativeObservationRead}
                completeNativeObservationRead={completeNativeObservationRead}
              />
            </Suspense>
          ) : (
            <>
              <div className={styles.search}>
                <Toolbar
                  query={memberQuery}
                  setQuery={updateMemberQuery}
                  placeholder={t("tenant.team.search.placeholder")}
                >
                  {searchNeedle ? (
                    <span className="team-search-meta">
                      <span role="status">
                        {t("tenant.team.search.count", {
                          visible: formatNumber(shown, locale),
                          total: formatNumber(total, locale),
                        })}
                      </span>
                      <button
                        type="button"
                        className="button small secondary"
                        onClick={clearMemberQuery}
                      >
                        {t("tenant.team.search.clear")}
                      </button>
                    </span>
                  ) : null}
                </Toolbar>
                <nav aria-label={t("people.more")} className={styles.more}>
                  <Button onClick={() => openTab("accounts")}>
                    {t("people.accounts")}
                    {accountAttention ? (
                      <Tag
                        className="team-account-attention"
                        filled
                        hue={accountDanger ? "coral" : "amber"}
                        icon="alert"
                      >
                        {formatNumber(accountAttention, locale)}
                        <span className="sr-only">
                          {" "}
                          {t("people.accountsAttention")}
                        </span>
                      </Tag>
                    ) : null}
                  </Button>
                  {data.capabilities.can_manage_members ? null : (
                    <Tag icon="eye">{t("tenant.team.readOnly")}</Tag>
                  )}
                </nav>
              </div>
              <Card
                className={`team-panel ${styles.people}`}
                flush
                aria-label={t("people.list")}
              >
                {shown ? (
                  <PeopleTable teams={teams !== null} win={peopleWindow}>
                    {visiblePeopleEntries.map((entry, offset) => {
                      const rowIndex = peopleWindow.rowIndex(
                        peopleWindow.startIndex + offset,
                      );
                      if (entry.kind === "member") {
                        const { member } = entry;
                        return (
                          <PersonRow
                            action={
                              data.capabilities.can_manage_members
                                ? ownerOnly(member.role)
                                  ? "owner"
                                  : handleEditMember
                                : null
                            }
                            actionTarget={member}
                            ariaRowIndex={rowIndex}
                            email={member.email}
                            id={member.id}
                            key={member.id}
                            name={member.display_name}
                            role={member.role}
                            teams={
                              teams === null ? undefined : (
                                <TeamNames
                                  own={teams?.people.get(member.user_id) ?? []}
                                  total={teams?.total}
                                />
                              )
                            }
                            you={
                              member.user_id === currentUserId ||
                              member.is_current_user
                            }
                          >
                            <MemberStatus
                              accountState={accountState(member)}
                              state={member.state}
                            />
                          </PersonRow>
                        );
                      }
                      const { invitation } = entry;
                      const invitationTeams = invitedTeams(invitation, teams);
                      return (
                        <InvitationRow
                          ariaRowIndex={rowIndex}
                          invitation={invitation}
                          key={invitation.id}
                          teams={
                            teams ===
                            null ? undefined : invitationTeams.length ? (
                              <TeamNames
                                own={invitationTeams}
                                total={teams?.total}
                              />
                            ) : null
                          }
                          open={
                            ownerOnly(invitation.role)
                              ? "owner"
                              : handleOpenInvitation
                          }
                        />
                      );
                    })}
                  </PeopleTable>
                ) : (
                  <EmptyNote
                    action={
                      searchNeedle ? (
                        <Button onClick={clearMemberQuery}>
                          {t("tenant.team.search.clear")}
                        </Button>
                      ) : null
                    }
                    icon="people"
                    title={t(
                      searchNeedle ? "people.noMatches" : "people.empty",
                    )}
                  />
                )}
              </Card>
              {past.length ? (
                <details
                  className={styles.past}
                  open={searchNeedle ? true : undefined}
                >
                  <summary>
                    {t("people.past", {
                      count: formatNumber(past.length, locale),
                    })}
                  </summary>
                  <Card as="div" className={styles.people} flush>
                    <PeopleTable label={t("people.pastList")} win={pastWindow}>
                      {visiblePast.map((invitation, offset) => (
                        <InvitationRow
                          ariaRowIndex={pastWindow.rowIndex(
                            pastWindow.startIndex + offset,
                          )}
                          invitation={invitation}
                          key={invitation.id}
                          open={null}
                        />
                      ))}
                    </PeopleTable>
                  </Card>
                </details>
              ) : null}
              {data.capabilities.can_invite ? null : (
                <p className={styles.note}>
                  {t("tenant.team.invitations.restrictedBody")}
                </p>
              )}
            </>
          )}
        </>
      )}
      {selectedInvitation ? (
        <InvitationPanel
          busy={busy}
          close={() => setInvitationId(null)}
          error={invitationError}
          invitation={selectedInvitation}
          teams={invitedTeams(selectedInvitation, teams)}
          key={selectedInvitation.id}
          mutate={(action, confirmUnknownDelivery) =>
            void mutateInvitation(
              selectedInvitation,
              action,
              confirmUnknownDelivery,
            )
          }
        />
      ) : null}
      {data && inviteOpen ? (
        <InviteDialog
          role={role}
          mutationHeaders={mutationHeaders}
          idempotencyKey={inviteKey}
          readTeams={
            data.capabilities.can_invite_to_teams ? readTeams : undefined
          }
          close={() => setInviteOpen(false)}
          complete={async () => {
            setInviteKey(crypto.randomUUID());
            setInviteOpen(false);
            setNotice(t("tenant.team.notice.scheduled"));
            await load();
          }}
        />
      ) : null}
      {data && editing ? (
        <MemberPanel
          member={editing}
          role={role}
          mutationHeaders={mutationHeaders}
          observation={observationFor(editing)}
          observationUnavailable={nativeAccountRead.unavailable}
          teams={teams}
          addTeam={
            readTeams &&
            recoveryScope &&
            editing.state === "ACTIVE" &&
            editing.role !== "auditor" &&
            // Without a case account there is nobody to add.
            (!teams || teams.people.has(editing.user_id))
              ? () => setAddingTeam(true)
              : null
          }
          openTeams={
            hasSupportTeams
              ? () => {
                  setEditing(null);
                  openTab("teams");
                }
              : null
          }
          close={() => setEditing(null)}
          complete={async (message) => {
            setEditing(null);
            setNotice(message);
            await load();
          }}
        />
      ) : null}
      {editing && addingTeam && readTeams && recoveryScope ? (
        <AddTeamDialog
          member={editing}
          own={teams?.people.get(editing.user_id)}
          execute={readTeams}
          scope={recoveryScope}
          close={() => setAddingTeam(false)}
          added={(team) => {
            rememberTeam(editing.user_id, team);
            setAddingTeam(false);
            setNotice(
              t("people.member.teamAdded", {
                name: `\u2068${editing.display_name}\u2069`,
                team: `\u2068${team.name}\u2069`,
              }),
            );
          }}
        />
      ) : null}
    </div>
  );
}

/** The teams an invitation names that still exist; an older server does not send any. */
function invitedTeams(
  invitation: TeamInvitation,
  teams: MemberTeams | null | undefined,
): MemberTeam[] {
  return (invitation.teams ?? []).flatMap(({ team_id, access }) => {
    const name = teams?.names.get(team_id);
    return name ? [{ id: team_id, name, access }] : [];
  });
}

function PeopleTable({
  label,
  teams = false,
  win,
  children,
}: {
  label?: string;
  /** Adds the support teams column. */
  teams?: boolean;
  win?: TableWindowResult<HTMLTableElement>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const colSpan = teams ? 5 : 4;
  const bindContainer = win?.bindContainer;
  const ariaRowCount = win?.ariaRowCount;
  const virtualized = win?.virtualized ?? false;
  const topHeight = win?.topHeight ?? 0;
  const bottomHeight = win?.bottomHeight ?? 0;
  return (
    <WideTable label={label}>
      <table
        ref={bindContainer}
        className="stacked-table team-members-table"
        data-teams={teams || undefined}
        aria-rowcount={ariaRowCount}
      >
        <thead>
          <tr aria-rowindex={virtualized ? 1 : undefined}>
            <th>{t("tenant.team.columns.member")}</th>
            <th>{t("tenant.team.columns.role")}</th>
            {teams ? <th>{t("teamsAdmin.title")}</th> : null}
            <th>{t("people.columns.status")}</th>
            <th>
              <span className="sr-only">
                {t("tenant.team.columns.actions")}
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {topHeight > 0 ? (
            <tr
              aria-hidden="true"
              data-table-window-spacer="top"
              style={spacerRowStyle(topHeight)}
            >
              <td colSpan={colSpan} style={spacerCellStyle(topHeight)} />
            </tr>
          ) : null}
          {children}
          {bottomHeight > 0 ? (
            <tr
              aria-hidden="true"
              data-table-window-spacer="bottom"
              style={spacerRowStyle(bottomHeight)}
            >
              <td colSpan={colSpan} style={spacerCellStyle(bottomHeight)} />
            </tr>
          ) : null}
        </tbody>
      </table>
    </WideTable>
  );
}

const PersonRow = memo(function PersonRow<T = undefined>({
  id,
  name,
  email,
  role,
  you = false,
  teams,
  action,
  actionTarget,
  ariaRowIndex,
  children,
}: {
  id: string;
  name: string;
  /** Null when the name already is the address. */
  email: string | null;
  role: TeamMember["role"];
  you?: boolean;
  /** Undefined without a teams column, null for an invitation that names none. */
  teams?: ReactNode;
  /** Opens the person; "owner" says why it cannot; null shows nothing. */
  action: ((target: T) => void) | "owner" | null;
  actionTarget?: T;
  ariaRowIndex?: number;
  children: ReactNode;
}) {
  const { locale, t } = useI18n();
  return (
    <tr
      aria-rowindex={ariaRowIndex}
      data-invited={teams === null || undefined}
      data-opens={typeof action === "function" || undefined}
    >
      <td>
        <div className={styles.person}>
          <Avatar initials={formatInitials(name, locale) || "U"} name={name} />
          <span>
            <b id={`person-${id}`}>
              <bdi>{name}</bdi>
              {you ? ` (${t("tenant.team.you")})` : ""}
            </b>
            {email ? (
              <small>
                <bdi dir="ltr">{email}</bdi>
              </small>
            ) : null}
          </span>
        </div>
      </td>
      <td>
        <span className={styles.role}>{t(`tenant.role.${role}`)}</span>
      </td>
      {teams === undefined ? null : <td className={styles.teams}>{teams}</td>}
      <td>{children}</td>
      <td className="team-row-actions">
        {typeof action === "function" ? (
          <button
            aria-describedby={`person-${id}`}
            aria-label={t("tenant.team.actions.manage")}
            className={styles.open}
            onClick={() => action(actionTarget as T)}
            type="button"
          >
            <MarketingIcon name="chevronend" />
          </button>
        ) : action === "owner" ? (
          <span className="team-protected">{t("tenant.team.ownerOnly")}</span>
        ) : null}
      </td>
    </tr>
  );
}) as <T = undefined>(props: {
  id: string;
  name: string;
  email: string | null;
  role: TeamMember["role"];
  you?: boolean;
  teams?: ReactNode;
  action: ((target: T) => void) | "owner" | null;
  actionTarget?: T;
  ariaRowIndex?: number;
  children: ReactNode;
}) => ReactNode;

/** One team by name, more as a count; nothing for a person the help desk does not know. */
const TeamNames = memo(function TeamNames({
  own,
  total,
}: {
  own: readonly MemberTeam[];
  /** How many teams there are; undefined while they are read. */
  total: number | undefined;
}) {
  const { locale, t } = useI18n();
  if (!own.length) return null;
  if (own.length === 1) return <bdi title={own[0]!.name}>{own[0]!.name}</bdi>;
  return (
    <span>
      {own.length === total
        ? t("reports.allTeams")
        : t(
            `workspaceSetup.targets.teams.${pluralCategory(locale, own.length)}`,
            { count: formatNumber(own.length, locale) },
          )}
    </span>
  );
});

const MemberStatus = memo(function MemberStatus({
  state,
  accountState,
}: {
  state: TeamMember["state"];
  accountState: NativeAccountObservation["state"];
}) {
  const { t } = useI18n();
  const tone = nativeAccountTone[accountState];
  return (
    <span className={styles.status} data-native-observation={accountState}>
      {state === "ACTIVE" && !tone ? (
        <ActiveMark />
      ) : (
        <Status value={state} tone={state === "ACTIVE" ? tone : undefined} />
      )}
      {tone ? (
        <small className={`${tone}-text`}>
          {t(`people.account.${accountState}`)}
        </small>
      ) : null}
    </span>
  );
});

const InvitationRow = memo(function InvitationRow({
  invitation,
  teams,
  open,
  ariaRowIndex,
}: {
  invitation: TeamInvitation;
  teams?: ReactNode;
  open: ((invitation: TeamInvitation) => void) | "owner" | null;
  ariaRowIndex?: number;
}) {
  const { t } = useI18n();
  return (
    <PersonRow
      action={open}
      actionTarget={invitation}
      ariaRowIndex={ariaRowIndex}
      email={invitation.display_name ? invitation.email : null}
      id={invitation.id}
      name={invitation.display_name || invitation.email}
      role={invitation.role}
      teams={teams}
    >
      <span className={styles.status}>
        {invitation.state === "PENDING" ? (
          <Tag filled hue="amber" icon="clock">
            {t("people.invited")}
          </Tag>
        ) : (
          <Status value={invitation.state} />
        )}
        {invitation.state === "ACCEPTED" &&
        invitation.teams_result?.state === "PARTIAL" ? (
          <small className="danger-text">
            {t("people.invitation.partialTeams")}
          </small>
        ) : isFinished(invitation) ? null : invitationDeliveryUnknown(
            invitation,
          ) || invitation.delivery_error ? (
          <small className="danger-text">
            {t("people.invitation.problem")}
          </small>
        ) : invitation.state === "PENDING" ? (
          <small>
            {t("tenant.team.invitations.expires")}{" "}
            <RelativeTime value={invitation.expires_at} />
          </small>
        ) : null}
      </span>
    </PersonRow>
  );
});
