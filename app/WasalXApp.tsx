"use client";
import {
  type ReactNode,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChatGPTUser } from "./chatgpt-auth";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { HomeOverview } from "./Home";
import { MetaCostDisclosure } from "./MetaCostDisclosure";
import { NotificationCenter } from "./NotificationCenter";
import { PAGE_ACTIONS_ID, PAGE_RECORD_ID } from "./PageActions";
import {
  DASHBOARD_VIEW_HEADER,
  dashboardCovers,
  dashboardScope,
} from "../lib/dashboard-scope.ts";
import {
  attentionCount,
  caseWorkspaceHealth,
  issueDeliveryCount,
  type DashboardData,
  type NavigationTarget,
} from "./dashboard-data";
import { formatInitials } from "../lib/i18n/format.ts";
import { Avatar, Tag } from "./design-system/kit.tsx";
import { HelpDeskNotCheckedTag } from "./HelpDeskCheck";
import type { WaitingSummary } from "../lib/reports-contract.ts";
import {
  accessCheckSignal,
  fetchAccessCheck,
  installShellFetch,
  shouldCoverOnReturn,
  trackAccessCheck,
} from "../lib/shell-validation";
import { readBoundedJson } from "../lib/bounded-json.ts";
import { LIST_CURSOR_HEADER } from "../packages/core/src/list-page.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
  confirmUnsavedNavigation,
  createLatestRequestFence,
  readReviewSummaryResponse,
  refreshReviewSummary,
  shouldPauseAutomaticRefresh,
  type ReviewSummary,
} from "../lib/operator-ui.ts";
import { forgetUnownedAutomationDrafts } from "../lib/automation-drafts.ts";
import { inboxDraftStorageKey } from "../lib/inbox-contract.ts";
import { useVisibleRefresh } from "./use-visible-refresh";
import { useWorkspaceFeature } from "./use-workspace-features";
import { listPagePath } from "../lib/list-page.ts";
import { isAbortError } from "../lib/abort-error.ts";
import {
  can,
  isTenantRole,
  type TenantRole,
} from "../lib/tenant-permissions.ts";
import { TENANT_VIEW_TITLES } from "../lib/tenant-view-titles.ts";
import { useShellTheme, type ThemeMode } from "./boundary-preferences.ts";
import { BoundaryThemeScope } from "./boundary-router.ts";
import {
  canAccessTenantView,
  hasOpenModalDialog,
  type TenantViewId,
} from "./quick-jump-access.ts";
import {
  canAccessSettingsTab,
  landingView,
  placeOf,
  settingsSectionOf,
  visiblePlaces,
  visibleSettingsGroups,
  type SettingsTab,
} from "./places.ts";
import {
  PlacesNavigation,
  SectionTabs,
  SettingsNavigation,
  type SectionViewId,
} from "./ShellNavigation";
import {
  dashboardScopeCache,
  invalidateShellCaches,
  prefetchAccountPanel,
  prefetchQuickJump,
  prefetchTenantView,
  workspaceFeaturesCache,
} from "./view-prefetch";
import styles from "./Shell.module.css";
import quickJumpTriggerStyles from "./QuickJumpTrigger.module.css";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { shouldPollShellWaiting } from "./shell-waiting";
import type { MoreWorkspacesState, WorkspaceOption } from "./WorkspaceSwitcher";
import {
  type RecordRow,
  type ConnectionDetailRow,
  isDuplicateIdentityRejection,
  apiError,
  WorkspaceLoading,
  SectionLoading,
  safeNavigationTarget,
} from "./tenant-ui";
import { readUrlQueryParam, syncUrlViewParams } from "./url-view-state";
import type { GroupsTarget } from "./number/number-sources";

const InboxWorkspace = lazy(async () => ({
  default: (await import("./InboxWorkspace")).InboxWorkspace,
}));
const SupportTeams = lazy(async () => ({
  default: (await import("./SupportTeams")).SupportTeams,
}));
const MailboxAdministration = lazy(async () => ({
  default: (await import("./MailboxAdministration")).MailboxAdministration,
}));
const BotAutomation = lazy(async () => ({
  default: (await import("./BotAutomation")).BotAutomation,
}));
const PluginCatalog = lazy(async () => ({
  default: (await import("./BotAutomation")).PluginCatalog,
}));
const ClientRouting = lazy(async () => ({
  default: (await import("./ClientRouting")).ClientRouting,
}));
const CaseLifecycle = lazy(async () => ({
  default: (await import("./CaseLifecycle")).CaseLifecycle,
}));
const Connections = lazy(async () => ({
  default: (await import("./Connections")).Connections,
}));
const ConnectionDetail = lazy(async () => ({
  default: (await import("./ConnectionDetail")).ConnectionDetail,
}));
const ConnectionModal = lazy(async () => ({
  default: (await import("./ConnectionDetail")).ConnectionModal,
}));
const Groups = lazy(async () => ({
  default: (await import("./Groups")).Groups,
}));
const Settings = lazy(async () => ({
  default: (await import("./TenantSettings")).Settings,
}));
const Rules = lazy(async () => ({ default: (await import("./Rules")).Rules }));
const Deliveries = lazy(async () => ({
  default: (await import("./Deliveries")).Deliveries,
}));
const Audit = lazy(async () => ({ default: (await import("./Audit")).Audit }));
const TeamAccess = lazy(async () => ({
  default: (await import("./TeamAccess")).TeamAccess,
}));
const Billing = lazy(async () => ({
  default: (await import("./Billing")).Billing,
}));
const SupportAccess = lazy(async () => ({
  default: (await import("./TeamAccess")).SupportAccess,
}));
const Reports = lazy(async () => ({
  default: (await import("./Reports")).Reports,
}));
const AutomationLibrary = lazy(async () => ({
  default: (await import("./AutomationLibrary")).AutomationLibrary,
}));
const WorkspaceSwitcher = lazy(async () => ({
  default: (await import("./AccountPanel")).WorkspaceSwitcher,
}));
const LanguageControl = lazy(async () => ({
  default: (await import("./LanguageControl")).LanguageControl,
}));
const AccountPanel = lazy(async () => ({
  default: (await import("./AccountPanel")).AccountPanel,
}));
const Releases = lazy(async () => ({
  default: (await import("./Releases")).Releases,
}));
const Developer = lazy(async () => ({
  default: (await import("./settings/developer/Developer")).Developer,
}));
const WorkingHours = lazy(async () => ({
  default: (await import("./settings/WorkingHours")).WorkingHours,
}));
const ReplyTargets = lazy(async () => ({
  default: (await import("./settings/ReplyTargets")).ReplyTargets,
}));
const SavedReplies = lazy(async () => ({
  default: (await import("./settings/SavedReplies")).SavedReplies,
}));
const TagsAndFields = lazy(async () => ({
  default: (await import("./settings/TagsAndFields")).TagsAndFields,
}));
const CustomerRating = lazy(async () => ({
  default: (await import("./settings/CustomerRating")).CustomerRating,
}));
const QuickJumpDialog = lazy(async () => ({
  default: (await import("./QuickJumpDialog")).QuickJumpDialog,
}));

type ToastNotice = {
  message: string;
  retry?: () => void;
  tone: "error" | "success";
};

async function readWorkspacePage(response: Response) {
  const result = await readBoundedJson<{ data?: WorkspaceOption[] }>(response);
  if (
    !Array.isArray(result?.data) ||
    !result.data.every(
      (row) =>
        row &&
        typeof row.id === "string" &&
        row.id.length > 0 &&
        typeof row.name === "string" &&
        typeof row.current === "boolean" &&
        isTenantRole(row.role),
    )
  )
    throw new Error("workspace_list_unavailable");
  return {
    rows: result.data,
    cursor: response.headers.get(LIST_CURSOR_HEADER) || null,
  };
}

// The search dialog lists every view with its own icon; the five places group them (places.ts).
const NAV = [
  ["overview", "shell.place.home", "home"],
  ["inbox", "shell.place.inbox", "inbox"],
  ["deliveries", "shell.view.deliveries", "send"],
  ["cases", "shell.view.cases", "cases"],
  ["reports", "shell.view.reports", "chart"],
  ["connections", "shell.view.connections", "phone"],
  ["groups", "shell.view.groups", "people"],
  ["library", "shell.place.automation", "bolt"],
  ["automation", "shell.view.automation", "bot"],
  ["rules", "shell.view.rules", "tag"],
  ["routing", "shell.view.routing", "route"],
  ["plugins", "shell.view.plugins", "plugin"],
  ["team", "shell.settings.people", "user"],
  ["billing", "shell.settings.billing", "money"],
  ["support", "shell.settings.support", "support"],
  ["audit", "shell.settings.audit", "list"],
  ["releases", "shell.settings.releases", "bell"],
  ["settings", "shell.place.settings", "sliders"],
] as const;

const EMPTY_PLACE_VIEWS: readonly TenantViewId[] = [];

function filterVisibleNavigation(role: TenantRole, isPrivateDemo: boolean) {
  const visibleNavigation = NAV.filter(([id]) =>
    canAccessTenantView(id, role, isPrivateDemo),
  );
  return visibleNavigation;
}

/** Views whose sections the shell itself switches through the `tab` in the address. */
const hasSections = (view: string) => view === "settings" || view === "team";

function validSectionTab(
  view: string,
  tab: string | null | undefined,
  role: TenantRole,
  isPrivateDemo: boolean,
) {
  if (!tab) return null;
  if (view === "settings")
    return (
      [tab, "general"].find((id) =>
        canAccessSettingsTab(id, role, isPrivateDemo),
      ) ?? null
    );
  if (view === "team")
    return tab === "accounts" ||
      tab === "roles" ||
      (tab === "teams" && can(role, "team:write"))
      ? tab
      : null;
  return null;
}

const SETUP_SCREENS = {
  hours: WorkingHours,
  targets: ReplyTargets,
  replies: SavedReplies,
  tags: TagsAndFields,
  rating: CustomerRating,
};
const isSetupScreen = (tab: string | null): tab is keyof typeof SETUP_SCREENS =>
  tab !== null && Object.hasOwn(SETUP_SCREENS, tab);

const SESSION_EXPIRED_EVENT = "wasalx:session-expired";

const NAVIGATION_TARGET_KEYS = [
  "connection",
  "delivery",
  "ticket",
  "group",
  "message",
  "workspace",
  "review",
] as const;
/** What a view keeps in the address for itself; none of it means anything in another view. */
const VIEW_KEYS = [
  "tab",
  "filter",
  "q",
  "bot",
  "period",
  "from",
  "to",
  "team",
  "area",
  "actor",
] as const;

function navigationUrl(
  currentHref: string,
  nextView: string,
  target: NavigationTarget = {},
  landing: string = "overview",
) {
  const url = new URL(currentHref);
  const currentView = url.searchParams.get("view") ?? landing;
  if (nextView === "overview" && landing === "overview")
    url.searchParams.delete("view");
  else url.searchParams.set("view", nextView);
  for (const key of NAVIGATION_TARGET_KEYS) url.searchParams.delete(key);
  if (nextView === "inbox" && target.workspace === "search")
    url.searchParams.set("workspace", "search");
  // What the search page keeps in the address means nothing beside a conversation.
  else
    for (const key of ["find", "in", "team", "tag", "days"])
      url.searchParams.delete(key);
  // Within the Inbox, its own filter and search (`filter`, `q`) stay while a conversation opens or closes.
  if (currentView !== nextView) {
    for (const key of VIEW_KEYS) url.searchParams.delete(key);
  } else if (nextView !== "inbox") {
    // `tab` names the open bot section, the open rule or the group filter, so a reload or a link keeps it.
    if (
      nextView !== "automation" &&
      nextView !== "rules" &&
      nextView !== "groups"
    )
      url.searchParams.delete("tab");
    if (
      (nextView !== "deliveries" ||
        target.workspace === "review" ||
        Boolean(target.review)) &&
      nextView !== "groups" &&
      nextView !== "cases" &&
      nextView !== "audit" &&
      nextView !== "library" &&
      !(nextView === "settings" && target.tab === "developer")
    ) {
      url.searchParams.delete("filter");
    }
    if (
      nextView !== "groups" &&
      nextView !== "cases" &&
      nextView !== "audit" &&
      nextView !== "team" &&
      nextView !== "library"
    )
      url.searchParams.delete("q");
  }
  if (
    (nextView === "settings" ||
      nextView === "team" ||
      nextView === "automation" ||
      nextView === "rules") &&
    target.tab
  )
    url.searchParams.set("tab", target.tab);
  if (nextView === "automation" && target.bot)
    url.searchParams.set("bot", target.bot);
  if (nextView === "connections" && target.connection)
    url.searchParams.set("connection", target.connection);
  if (nextView === "deliveries" && target.delivery)
    url.searchParams.set("delivery", target.delivery);
  if (nextView === "deliveries" && target.workspace === "review")
    url.searchParams.set("workspace", "review");
  if (nextView === "deliveries" && target.review)
    url.searchParams.set("review", target.review);
  if ((nextView === "cases" || nextView === "inbox") && target.ticket)
    url.searchParams.set("ticket", target.ticket);
  if (nextView === "inbox" && (target.workspace === "groups" || target.group)) {
    url.searchParams.delete("ticket");
    url.searchParams.set("workspace", "groups");
    if (target.group) {
      url.searchParams.set("group", target.group);
      if (target.message) url.searchParams.set("message", target.message);
    }
  }
  return url;
}

function SessionExpired({
  returnTo,
  theme,
}: {
  returnTo: string;
  theme: ThemeMode;
}) {
  const { direction, locale, t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <main
      className={`portal-session-expired theme-${theme}`}
      lang={locale}
      dir={direction}
    >
      <section aria-labelledby="session-expired-title">
        <span aria-hidden="true">!</span>
        <h1 id="session-expired-title" ref={heading} tabIndex={-1}>
          {t("tenant.session.expiredTitle")}
        </h1>
        <p>{t("tenant.session.expiredBody")}</p>
        <a
          className="button primary"
          href={`/auth/login?return_to=${encodeURIComponent(returnTo)}`}
        >
          {t("tenant.session.signIn")}
        </a>
      </section>
    </main>
  );
}

/** The language buttons; after the reload that a change needs, focus returns to them once the shell shows. */
function WorkspaceViewReady({ view }: { view: string }) {
  useLayoutEffect(() => {
    const main = document.getElementById("main-content");
    if (!main) return;

    main.dataset.workspaceViewReady = view;
    return () => {
      // Suspense cleans up layout effects when the primary view is hidden.
      if (main.dataset.workspaceViewReady === view) {
        delete main.dataset.workspaceViewReady;
      }
    };
  }, [view]);
  return null;
}

function WorkspaceView({
  view,
  children,
}: {
  view: string;
  children: ReactNode;
}) {
  return (
    <Suspense fallback={<WorkspaceLoading />}>
      {children}
      <WorkspaceViewReady view={view} />
    </Suspense>
  );
}

export function WasalXApp(props: {
  initialData: DashboardData;
  initialView?: string;
  initialTab?: string;
  user: ChatGPTUser;
}) {
  const { t, locale, direction } = useI18n();
  const tenantRole = isTenantRole(props.user.role) ? props.user.role : null;
  // A rotated session must remount the verified shell, even for the same tenant and role.
  const sessionScope = useMemo(
    () =>
      `${props.initialData.tenant.id}:${props.user.userId}:${tenantRole}:${props.user.csrfToken ? "private" : "preview"}:${crypto.randomUUID()}`,
    [
      props.initialData.tenant.id,
      props.user.userId,
      props.user.csrfToken,
      tenantRole,
    ],
  );
  useEffect(() => {
    if (!tenantRole)
      document.title = `${t("tenant.boundary.error.heading")} · WasalX`;
  }, [t, tenantRole]);
  if (tenantRole)
    return (
      <TenantWasalXApp
        key={sessionScope}
        {...props}
        role={tenantRole}
        inboxScope={sessionScope}
      />
    );
  return (
    <BoundaryThemeScope
      className="portal-session-expired"
      lang={locale}
      dir={direction}
    >
      <section role="alert" aria-labelledby="tenant-role-unavailable-title">
        <span aria-hidden="true">!</span>
        <h1 id="tenant-role-unavailable-title">
          {t("tenant.boundary.error.heading")}
        </h1>
        <p>{t("tenant.boundary.error.description")}</p>
        <a
          className="button primary"
          href="/auth/login?prompt=login&return_to=/app"
        >
          {t("tenant.session.signIn")}
        </a>
      </section>
    </BoundaryThemeScope>
  );
}

function TenantWasalXApp({
  initialData,
  initialView,
  initialTab,
  user: signedInUser,
  role,
  inboxScope,
}: {
  initialData: DashboardData;
  initialView?: string;
  initialTab?: string;
  user: ChatGPTUser;
  role: TenantRole;
  inboxScope: string;
}) {
  const { t, locale, direction, setWorkspaceTimeZone } = useI18n();
  const [shellHydrated, setShellHydrated] = useState(false);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) setShellHydrated(true);
    });
    return () => {
      active = false;
    };
  }, []);
  const runtime = String(initialData.tenant.runtime ?? "D1").toUpperCase();
  const isPrivateDemo = runtime === "D1";
  const canConfigure = !isPrivateDemo && can(role, "connection:write");
  const canOperateBot = !isPrivateDemo && can(role, "bot:operate");
  const canRetry = !isPrivateDemo && can(role, "delivery:retry");
  const canReadDeliveryContent =
    !isPrivateDemo && can(role, "delivery:content:read");
  const canReadCases = !isPrivateDemo && can(role, "case:read");
  const canDetachCases = can(role, "case:detach");
  const canAudit = can(role, "audit:read");
  const canReadReleases = canAccessTenantView("releases", role, isPrivateDemo);
  const canExportAudit = can(role, "audit:export");
  const canReadReview = !isPrivateDemo && can(role, "review:read");
  const canReadSettings = can(role, "settings:read");
  const canWriteSettings = !isPrivateDemo && can(role, "settings:write");
  const canReadTeam = !isPrivateDemo && can(role, "team:read");
  const canManageTeam = can(role, "team:write");
  const canReadBilling = !isPrivateDemo && can(role, "billing:read");
  const canReadSupport = !isPrivateDemo && can(role, "support:read");
  const canApproveSupport = can(role, "support:approve");
  const visibleNavigation = useMemo(
    () => filterVisibleNavigation(role, isPrivateDemo),
    [role, isPrivateDemo],
  );
  const places = useMemo(
    () => visiblePlaces(role, isPrivateDemo),
    [role, isPrivateDemo],
  );
  const settingsGroups = useMemo(
    () => visibleSettingsGroups(role, isPrivateDemo),
    [role, isPrivateDemo],
  );
  const landing = landingView(role, isPrivateDemo);
  const canReadBots = !isPrivateDemo && can(role, "bot:read");
  const canReadInbox = !isPrivateDemo && can(role, "ticket:read");
  const canAnswer = !isPrivateDemo && can(role, "ticket:write");
  const [liveData, setLiveData] = useState(initialData);
  const workspaceTimeZone =
    typeof liveData.tenant.time_zone === "string"
      ? liveData.tenant.time_zone
      : null;
  useEffect(
    () => setWorkspaceTimeZone(workspaceTimeZone),
    [setWorkspaceTimeZone, workspaceTimeZone],
  );
  const [dashboardFreshness, setDashboardFreshness] = useState<
    "confirmed" | "stale"
  >("confirmed");
  const [view, setView] = useState(() =>
    visibleNavigation.some(([id]) => id === initialView)
      ? initialView!
      : landing,
  );
  const screenFeatureOn = useWorkspaceFeature(
    isPrivateDemo
      ? null
      : view === "routing"
        ? "routing.customer"
        : view === "plugins"
          ? "automation.plugin-actions"
          : null,
    inboxScope,
  );
  const [sectionTab, setSectionTab] = useState<string | null>(() =>
    validSectionTab(view, initialTab, role, isPrivateDemo),
  );
  const [accountOpen, setAccountOpen] = useState(false);
  const accountHeadingRef = useRef<HTMLHeadingElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  const [waitingCount, setWaitingCount] = useState<number | null>(null);
  const [available, setAvailable] = useState(false);
  const tenantTheme = String(
    initialData.tenant.default_theme ?? "SYSTEM",
  ).toUpperCase();
  const {
    mode: themeMode,
    theme,
    chooseTheme,
  } = useShellTheme(
    "tenant",
    tenantTheme === "LIGHT"
      ? "light"
      : tenantTheme === "DARK"
        ? "dark"
        : undefined,
  );
  const applicationRootRef = useRef<HTMLDivElement>(null);
  const pageHeadingRef = useRef<HTMLHeadingElement>(null);
  const shellRetryRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [toast, setToast] = useState<ToastNotice | null>(null);
  const mutations = useRef(
    new Map<
      string,
      { fingerprint: string; key: string; pending: boolean; completed: boolean }
    >(),
  );
  const [pendingMutations, setPendingMutations] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [signingOut, setSigningOut] = useState(false);
  const leavingConfirmed = useRef(false);
  const toastTimer = useRef<number | null>(null);
  const [connectionModal, setConnectionModal] = useState(false);
  const [quickJumpOpen, setQuickJumpOpen] = useState(false);
  const [selectedConnectionId, setSelectedConnectionId] = useState<
    string | null
  >(null);
  const [connectionOverrides, setConnectionOverrides] = useState<
    Record<string, RecordRow>
  >({});
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string | null>(
    null,
  );
  const [deliveryWorkspace, setDeliveryWorkspace] = useState<
    "deliveries" | "review"
  >("deliveries");
  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  // The group or "Add a group" step that Channels or a group chat opened; closing it goes back there.
  const [groupsStart, setGroupsStart] = useState<
    (GroupsTarget & { fromChat?: boolean }) | null
  >(null);
  const [targetTicketNumber, setTargetTicketNumber] = useState<string | null>(
    null,
  );
  const [targetGroupId, setTargetGroupId] = useState<string | null>(null);
  const [targetGroupMessageId, setTargetGroupMessageId] = useState<
    string | null
  >(null);
  const [inboxMode, setInboxMode] = useState<"tickets" | "groups" | "search">(
    "tickets",
  );
  const [displayName, setDisplayName] = useState(signedInUser.displayName);
  const user = useMemo(
    () => ({ ...signedInUser, displayName }),
    [signedInUser, displayName],
  );
  const inboxRecoveryScope = String(initialData.tenant.id) + ":" + user.userId;
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [workspaceLoadState, setWorkspaceLoadState] = useState<
    "loading" | "ready" | "failed"
  >(runtime === "CONTROL_PLANE" ? "loading" : "ready");
  const [shellValidationState, setShellValidationState] = useState<
    "checking" | "ready" | "failed"
  >(runtime === "CONTROL_PLANE" ? "checking" : "ready");
  const workspaceLoadFence = useRef(createLatestRequestFence());
  const [workspacePage, setWorkspacePage] = useState<{
    request: number;
    cursor: string | null;
  } | null>(null);
  const [moreState, setMoreState] = useState<MoreWorkspacesState>("idle");
  const moreRequest = useRef<AbortController | null>(null);
  const consumedCursors = useRef(new Set<string>());
  const pickerOptions = useRef<HTMLDivElement>(null);
  const pickerFocus = useRef<{ previous: Element; firstNew?: number } | null>(
    null,
  );
  const cancelWorkspacePage = useCallback(() => {
    moreRequest.current?.abort();
    moreRequest.current = null;
    consumedCursors.current.clear();
    pickerFocus.current = null;
  }, []);
  const openReviewsLoadFence = useRef(createLatestRequestFence());
  const dashboardLoadFence = useRef(createLatestRequestFence());
  const [expiredSessionReturnTo, setExpiredSessionReturnTo] = useState<
    string | null
  >(null);
  const [openReviews, setOpenReviews] = useState<RecordRow[]>([]);
  const [reviewSummary, setReviewSummary] = useState<ReviewSummary | null>(
    null,
  );
  const [reviewQueueAvailable, setReviewQueueAvailable] = useState<
    boolean | undefined
  >();
  // Declared here so the single fetch install below can gate mutations on them.
  const shellVerified = useRef(shellValidationState === "ready");
  const accessCheck = useRef<Promise<boolean> | null>(null);
  useLayoutEffect(() => {
    dashboardScopeCache.write(inboxScope, initialData, {
      tenantId: String(initialData.tenant.id),
      role,
    });
    return () => {
      invalidateShellCaches(inboxScope);
    };
  }, [inboxScope, initialData, role]);
  useLayoutEffect(() => {
    const expire = (event: Event) => {
      workspaceLoadFence.current.invalidate();
      openReviewsLoadFence.current.invalidate();
      dashboardLoadFence.current.invalidate();
      invalidateShellCaches();
      cancelWorkspacePage();
      accessCheck.current = null;
      shellVerified.current = false;
      const returnTo = (event as CustomEvent<{ returnTo?: string }>).detail
        ?.returnTo;
      setExpiredSessionReturnTo(returnTo?.startsWith("/") ? returnTo : "/app");
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, expire);
    const restoreFetch = installShellFetch(window, {
      tenantId: String(initialData.tenant.id),
      role,
      onUnauthorized: () =>
        window.dispatchEvent(
          new CustomEvent(SESSION_EXPIRED_EVENT, {
            detail: {
              returnTo: `${window.location.pathname}${window.location.search}${window.location.hash}`,
            },
          }),
        ),
      // Mutations wait for an in-flight check and are refused unless access is still verified.
      gate:
        runtime === "CONTROL_PLANE"
          ? {
              pending: () => accessCheck.current,
              verified: () => shellVerified.current,
            }
          : undefined,
    });
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, expire);
      restoreFetch();
    };
  }, [initialData.tenant.id, role, runtime, cancelWorkspacePage]);
  const loadWorkspaces = useCallback(
    async (signal?: AbortSignal) => {
      if (runtime !== "CONTROL_PLANE") return true;
      const request = workspaceLoadFence.current.begin();
      cancelWorkspacePage();
      setMoreState("checking");
      const isCurrent = () =>
        !signal?.aborted && workspaceLoadFence.current.isCurrent(request);
      if (isCurrent()) {
        setWorkspaceLoadState((current) =>
          current === "ready" ? current : "loading",
        );
        setShellValidationState((current) =>
          current === "ready" ? current : "checking",
        );
      }
      try {
        // A transient failure retries once by itself: headless or unattended tabs never fire the focus re-check.
        const response = await fetchAccessCheck(
          (attempt) =>
            fetch("/api/workspaces", { cache: "no-store", signal: attempt }),
          signal,
        );
        if (response.status === 401 || response.status === 403)
          throw new Error("workspace_access_changed");
        if (!response.ok) throw new Error("workspace_list_unavailable");
        const { rows: next, cursor } = await readWorkspacePage(response);
        const marked = next.filter((workspace) => workspace.current);
        const current = marked[0];
        if (
          marked.length !== 1 ||
          !current ||
          next.some((row) => !row.current && row.id === current.id)
        )
          throw new Error("workspace_access_changed");
        if (
          current.id !== String(initialData.tenant.id) ||
          current.role !== role
        )
          throw new Error("workspace_changed");
        if (!isCurrent()) return false;
        if (new Set(next.map((row) => row.id)).size !== next.length)
          throw new Error("workspace_list_unavailable");
        if (
          document.activeElement &&
          pickerOptions.current?.contains(document.activeElement)
        )
          pickerFocus.current = { previous: document.activeElement };
        setWorkspacePage({ request, cursor });
        setMoreState("idle");
        setWorkspaces(next);
        setWorkspaceLoadState("ready");
        setShellValidationState("ready");
        return true;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          // A caller abort is not a verdict, but an aborted check that still owns the cover must leave Retry, not a dead end.
          if (workspaceLoadFence.current.isCurrent(request)) {
            setWorkspaceLoadState((current) =>
              current === "loading" ? "failed" : current,
            );
            setShellValidationState((current) =>
              current === "checking" ? "failed" : current,
            );
          }
          return false;
        }
        if (error instanceof Error && error.message === "workspace_changed") {
          // The session now belongs to another workspace or role: cover the page and let the server render the current one.
          if (isCurrent()) {
            invalidateShellCaches();
            applicationRootRef.current?.setAttribute(
              "data-shell-validation",
              "checking",
            );
            setShellValidationState("checking");
            window.location.reload();
          }
          return false;
        }
        if (
          error instanceof Error &&
          error.message === "workspace_access_changed"
        ) {
          if (isCurrent()) {
            invalidateShellCaches();
            applicationRootRef.current?.setAttribute(
              "data-shell-validation",
              "checking",
            );
            setShellValidationState("checking");
            window.dispatchEvent(
              new CustomEvent(SESSION_EXPIRED_EVENT, {
                detail: {
                  returnTo: `${window.location.pathname}${window.location.search}${window.location.hash}`,
                },
              }),
            );
          }
          return false;
        }
        if (isCurrent()) {
          setWorkspaceLoadState("failed");
          setShellValidationState("failed");
        }
        return false;
      }
    },
    [initialData.tenant.id, role, runtime, cancelWorkspacePage, setMoreState],
  );
  const verifyWorkspaces = useCallback(
    (signal?: AbortSignal) =>
      trackAccessCheck(
        loadWorkspaces(signal),
        accessCheck,
        shellVerified,
        signal,
      ),
    [loadWorkspaces],
  );
  // The initial check is published at layout time, before any view's mount effects, so their requests wait for it instead of being refused; the load itself starts a microtask later.
  useLayoutEffect(() => {
    const controller = new AbortController();
    const fence = workspaceLoadFence.current;
    const load = new Promise<boolean>((resolve) =>
      queueMicrotask(() =>
        resolve(
          !controller.signal.aborted && loadWorkspaces(controller.signal),
        ),
      ),
    );
    void trackAccessCheck(load, accessCheck, shellVerified, controller.signal);
    return () => {
      controller.abort();
      fence.invalidate();
      cancelWorkspacePage();
    };
  }, [loadWorkspaces, cancelWorkspacePage]);
  const maskShell = useCallback(() => {
    if (runtime !== "CONTROL_PLANE") return;
    workspaceLoadFence.current.invalidate();
    invalidateShellCaches();
    cancelWorkspacePage();
    accessCheck.current = null;
    shellVerified.current = false;
    applicationRootRef.current?.setAttribute(
      "data-shell-validation",
      "checking",
    );
    setShellValidationState("checking");
  }, [runtime, cancelWorkspacePage]);
  useLayoutEffect(() => {
    if (shellValidationState !== "ready") return;
    const focus = pickerFocus.current;
    pickerFocus.current = null;
    const list = pickerOptions.current;
    const details = list?.closest("details[open]");
    if (
      !focus ||
      (document.activeElement !== focus.previous &&
        document.activeElement !== document.body)
    )
      return;
    if (!list || !details) {
      if (!focus.previous.isConnected) {
        const switcher = applicationRootRef.current?.querySelector<HTMLElement>(
          ".workspace-switcher",
        );
        (switcher?.querySelector("summary") ?? switcher)?.focus();
      }
      return;
    }
    if (focus.firstNew !== undefined)
      list.querySelectorAll("button")[focus.firstNew]?.focus();
    else if (!focus.previous.isConnected)
      details.querySelector("summary")?.focus();
  }, [workspaces, shellValidationState]);

  const loadMoreWorkspaces = async (button: HTMLButtonElement) => {
    if (
      !workspacePage?.cursor ||
      !workspaceLoadFence.current.isCurrent(workspacePage.request) ||
      moreRequest.current ||
      consumedCursors.current.has(workspacePage.cursor) ||
      !shellVerified.current ||
      accessCheck.current ||
      leavingConfirmed.current
    )
      return;
    const { cursor, request } = workspacePage;
    const controller = new AbortController();
    moreRequest.current = controller;
    setMoreState("loading");
    try {
      const response = await fetch(
        listPagePath("/api/workspaces", { cursor }),
        { cache: "no-store", signal: accessCheckSignal(controller.signal) },
      );
      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) {
        window.dispatchEvent(
          new CustomEvent(SESSION_EXPIRED_EVENT, {
            detail: {
              returnTo:
                window.location.pathname +
                window.location.search +
                window.location.hash,
            },
          }),
        );
        return;
      }
      if (response.status === 409) {
        const restoreFocus = document.activeElement === button;
        maskShell();
        setWorkspacePage(null);
        setWorkspaces((rows) => rows.filter((row) => row.current));
        void verifyWorkspaces();
        if (restoreFocus) pickerFocus.current = { previous: button };
        return;
      }
      if (!response.ok) throw new Error("workspace_list_unavailable");
      const page = await readWorkspacePage(response);
      if (controller.signal.aborted) return;
      if (
        page.rows.some(
          (row) =>
            row.current &&
            (row.id !== String(initialData.tenant.id) || row.role !== role),
        )
      ) {
        maskShell();
        void verifyWorkspaces();
        return;
      }
      if (
        page.cursor === cursor ||
        (page.cursor && consumedCursors.current.has(page.cursor))
      )
        throw new Error("workspace_list_unavailable");
      const ids = new Set(workspaces.map((row) => row.id));
      const added = page.rows.filter((row) => {
        if (ids.has(row.id)) return false;
        ids.add(row.id);
        return true;
      });
      if (document.activeElement === button)
        pickerFocus.current = {
          previous: button,
          firstNew: added.length ? workspaces.length : undefined,
        };
      consumedCursors.current.add(cursor);
      setWorkspacePage({ request, cursor: page.cursor });
      setWorkspaces([...workspaces, ...added]);
      setMoreState(added.length ? "loaded" : "empty");
    } catch {
      if (!controller.signal.aborted) setMoreState("failed");
    } finally {
      if (moreRequest.current === controller) moreRequest.current = null;
    }
  };
  // The failed cover hides the inert shell, so keyboard focus moves to its Retry; silent re-checks never reach this state.
  useEffect(() => {
    if (shellValidationState === "failed")
      shellRetryRef.current?.focus({ preventScroll: true });
  }, [shellValidationState]);
  useEffect(() => {
    if (runtime !== "CONTROL_PLANE") return;
    let awayStartedAt: number | null = null;
    const verify = (cover: boolean) => {
      if (cover) maskShell();
      void verifyWorkspaces();
    };
    // Short absences re-check silently; the cover appears only after a long absence or when the check reports a change or fails.
    const leave = () => {
      awayStartedAt ??= Date.now();
    };
    const back = () => {
      if (signingOut) return;
      const cover = shouldCoverOnReturn(awayStartedAt, Date.now());
      awayStartedAt = null;
      if (cover || !accessCheck.current) verify(cover);
    };
    const visibility = () =>
      document.visibilityState === "visible" ? back() : leave();
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        leavingConfirmed.current = false;
        verify(true);
      }
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("blur", leave);
    window.addEventListener("focus", back);
    window.addEventListener("pagehide", maskShell);
    window.addEventListener("pageshow", restore);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", back);
      window.removeEventListener("pagehide", maskShell);
      window.removeEventListener("pageshow", restore);
    };
  }, [verifyWorkspaces, maskShell, runtime, signingOut]);
  const userInitials = formatInitials(user.displayName, locale) || "U";
  const loadOpenReviews = useCallback(
    async (signal?: AbortSignal) => {
      if (runtime === "D1" || !canReadReview) return;
      const request = openReviewsLoadFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && openReviewsLoadFence.current.isCurrent(request);
      try {
        const [response, summary] = await Promise.all([
          fetch("/api/reviews", { cache: "no-store", signal }),
          fetch("/api/reviews/summary", { cache: "no-store", signal })
            .then((summaryResponse) =>
              readReviewSummaryResponse(summaryResponse),
            )
            .catch((problem) => {
              if (isAbortError(problem)) throw problem;
              return null;
            }),
        ]);
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const rows = (await response.json()) as RecordRow[];
        if (isCurrent()) {
          setOpenReviews(rows.filter((row) => String(row.state) === "OPEN"));
          setReviewSummary(summary);
          setReviewQueueAvailable(true);
        }
      } catch (problem) {
        if (isAbortError(problem)) return;
        if (isCurrent()) {
          setOpenReviews([]);
          setReviewSummary(null);
          setReviewQueueAvailable(false);
        }
      }
    },
    [canReadReview, runtime],
  );
  const handleReviewsLoaded = useCallback(
    (rows: RecordRow[]) => {
      setOpenReviews(rows.filter((row) => String(row.state) === "OPEN"));
      setReviewQueueAvailable(true);
      if (runtime !== "D1" && canReadReview) {
        void refreshReviewSummary({
          fence: openReviewsLoadFence.current,
          apply: setReviewSummary,
        });
      } else {
        openReviewsLoadFence.current.invalidate();
        setReviewSummary(null);
      }
    },
    [canReadReview, runtime],
  );
  const handleReviewsDenied = useCallback(() => {
    openReviewsLoadFence.current.invalidate();
    setOpenReviews([]);
    setReviewSummary(null);
    setReviewQueueAvailable(false);
  }, []);
  useEffect(() => {
    if (runtime === "D1" || !canReadReview) return;
    const controller = new AbortController();
    const fence = openReviewsLoadFence.current;
    let active = true;
    queueMicrotask(() => {
      if (active) void loadOpenReviews(controller.signal);
    });
    return () => {
      active = false;
      controller.abort();
      fence.invalidate();
    };
  }, [canReadReview, loadOpenReviews, runtime]);
  const dashboardView = useRef(view);
  const navStateRef = useRef({
    view,
    sectionTab,
    accountOpen,
    liveScope: liveData.scope,
  });
  useLayoutEffect(() => {
    dashboardView.current = view;
    navStateRef.current = {
      view,
      sectionTab,
      accountOpen,
      liveScope: liveData.scope,
    };
  }, [accountOpen, liveData.scope, sectionTab, view]);
  const loadDashboard = useCallback(
    async (signal?: AbortSignal) => {
      const request = dashboardLoadFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && dashboardLoadFence.current.isCurrent(request);
      try {
        const response = await fetch("/api/dashboard", {
          cache: "no-store",
          signal,
          headers: { [DASHBOARD_VIEW_HEADER]: dashboardView.current },
        });
        if (!response.ok) {
          if (isCurrent()) setDashboardFreshness("stale");
          return false;
        }
        if (!isCurrent()) return false;
        const result = (await response.json()) as { data?: DashboardData };
        if (!isCurrent()) return false;
        if (!result.data) {
          setDashboardFreshness("stale");
          return false;
        }
        if (
          String(result.data.tenant?.id ?? "") !==
            String(initialData.tenant.id) ||
          String(result.data.tenant?.role ?? "") !== role
        ) {
          invalidateShellCaches();
          window.dispatchEvent(
            new CustomEvent(SESSION_EXPIRED_EVENT, {
              detail: {
                returnTo: `${location.pathname}${location.search}${location.hash}`,
              },
            }),
          );
          return false;
        }
        dashboardScopeCache.write(inboxScope, result.data, {
          tenantId: String(initialData.tenant.id),
          role,
        });
        setLiveData(result.data);
        setConnectionOverrides({});
        setDashboardFreshness("confirmed");
        return true;
      } catch (problem) {
        if (isCurrent() && !isAbortError(problem))
          setDashboardFreshness("stale");
        return false;
      }
    },
    [inboxScope, initialData.tenant.id, role, setConnectionOverrides],
  );
  const refreshDashboard = useCallback(
    (signal?: AbortSignal) => {
      dashboardScopeCache.invalidate(inboxScope);
      return loadDashboard(signal);
    },
    [inboxScope, loadDashboard],
  );
  useVisibleRefresh(
    async (signal) => {
      // Coming back to the window already started a check; join it instead of replacing it.
      if (shouldPauseAutomaticRefresh()) return;
      if (!(await (accessCheck.current ?? verifyWorkspaces(signal)))) return;
      const reviewsRefresh = loadOpenReviews(signal);
      if (await loadDashboard(signal)) await reviewsRefresh;
      else await reviewsRefresh;
    },
    !signingOut && expiredSessionReturnTo === null && !connectionModal,
  );
  // The page and each refresh carry only what the open view reads, so another view may have to load more first.
  const neededScope = dashboardScope(view);
  const viewLoaded = dashboardCovers(liveData.scope, neededScope);
  useEffect(() => {
    if (viewLoaded) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      const cached = dashboardScopeCache.read(inboxScope, neededScope);
      if (cached) {
        setLiveData(cached.data);
        setConnectionOverrides({});
        setDashboardFreshness("confirmed");
        if (cached.fresh) return;
      }
      const pending = dashboardScopeCache.pending(inboxScope, neededScope);
      if (pending) {
        void pending.then((data) => {
          if (controller.signal.aborted) return;
          if (data) {
            setLiveData(data);
            setConnectionOverrides({});
            setDashboardFreshness("confirmed");
          } else {
            void loadDashboard(controller.signal);
          }
        });
        return;
      }
      void loadDashboard(controller.signal);
    });
    return () => controller.abort();
  }, [inboxScope, loadDashboard, neededScope, viewLoaded]);
  // Shown beside the title only when this is not a live, healthy workspace with fresh data.
  const environment = useMemo(() => {
    const reportedHealth = String(liveData.health?.status ?? "").toLowerCase();
    // Only a failure counts here; how old a good reading is, HelpDeskNotCheckedTag says.
    const caseWorkspace = caseWorkspaceHealth(liveData.health, 0).state;
    const coreHealthy =
      (reportedHealth === "operational" ||
        reportedHealth === "healthy" ||
        reportedHealth === "ok") &&
      caseWorkspace !== "none" &&
      caseWorkspace !== "attention";
    const environment = isPrivateDemo
      ? {
          label: t("tenant.preview.title"),
          detail: t("tenant.preview.body"),
          hue: "gray" as const,
        }
      : runtime === "FIXTURE"
        ? {
            label: t("tenant.environment.previewReadOnly"),
            hue: "gray" as const,
          }
        : dashboardFreshness === "stale"
          ? {
              label: t("tenant.environment.lastConfirmed"),
              hue: "amber" as const,
            }
          : coreHealthy
            ? null
            : {
                label: t("tenant.environment.liveAttention"),
                hue:
                  caseWorkspace === "attention"
                    ? ("coral" as const)
                    : ("amber" as const),
              };
    return environment;
  }, [dashboardFreshness, isPrivateDemo, liveData.health, runtime, t]);
  const visibleViewIds = useMemo(
    () => visibleNavigation.map(([id]) => id).join(","),
    [visibleNavigation],
  );
  const applyNavigationTarget = useCallback(
    (nextView: string, target: NavigationTarget = {}) => {
      setSelectedConnectionId(
        nextView === "connections"
          ? safeNavigationTarget(target.connection ?? null, "connection")
          : null,
      );
      setSelectedDeliveryId(
        nextView === "deliveries"
          ? safeNavigationTarget(target.delivery ?? null, "delivery")
          : null,
      );
      if (
        nextView !== "inbox" ||
        (target.workspace !== "groups" && !target.group)
      )
        setTargetTicketNumber(
          nextView === "cases" || nextView === "inbox"
            ? safeNavigationTarget(target.ticket ?? null, "ticket")
            : null,
        );
      if (nextView !== "inbox" || target.workspace === "groups" || target.group)
        setTargetGroupId(
          nextView === "inbox"
            ? safeNavigationTarget(target.group ?? null, "group")
            : null,
        );
      if (nextView !== "inbox" || target.workspace === "groups" || target.group)
        setTargetGroupMessageId(
          nextView === "inbox" && target.group
            ? safeNavigationTarget(target.message ?? null, "message")
            : null,
        );
      setInboxMode(
        nextView !== "inbox"
          ? "tickets"
          : target.workspace === "groups" || target.group
            ? "groups"
            : target.workspace === "search"
              ? "search"
              : "tickets",
      );
      const review =
        nextView === "deliveries" && canReadReview
          ? safeNavigationTarget(target.review ?? null, "review")
          : null;
      setDeliveryWorkspace(
        nextView === "deliveries" &&
          canReadReview &&
          (target.workspace === "review" || review)
          ? "review"
          : "deliveries",
      );
      setSelectedReviewId(review);
    },
    [canReadReview],
  );
  const focusPageHeading = useCallback(() => {
    window.requestAnimationFrame(() =>
      pageHeadingRef.current?.focus({ preventScroll: true }),
    );
  }, []);
  const navigate = useCallback(
    (requestedView: string, target: NavigationTarget = {}, replace = false) => {
      const {
        view: currentView,
        sectionTab: currentSectionTab,
        accountOpen,
        liveScope,
      } = navStateRef.current;
      const nextView = visibleViewIds.split(",").includes(requestedView)
        ? requestedView
        : landing;
      const viewChanged = nextView !== currentView;
      const normalizedTarget: NavigationTarget = {
        connection:
          safeNavigationTarget(target.connection ?? null, "connection") ??
          undefined,
        delivery:
          safeNavigationTarget(target.delivery ?? null, "delivery") ??
          undefined,
        ticket:
          safeNavigationTarget(target.ticket ?? null, "ticket") ?? undefined,
        group: safeNavigationTarget(target.group ?? null, "group") ?? undefined,
        message: target.group
          ? (safeNavigationTarget(target.message ?? null, "message") ??
            undefined)
          : undefined,
        workspace:
          target.workspace === "groups" || target.workspace === "search"
            ? target.workspace
            : canReadReview && target.workspace === "review"
              ? "review"
              : undefined,
        review: canReadReview
          ? (safeNavigationTarget(target.review ?? null, "review") ?? undefined)
          : undefined,
        bot:
          typeof target.bot === "string" && /^[\w-]+$/u.test(target.bot)
            ? target.bot
            : undefined,
        tab:
          (hasSections(nextView) ||
            nextView === "automation" ||
            nextView === "rules") &&
          typeof target.tab === "string" &&
          /^[\w-]+$/u.test(target.tab)
            ? target.tab
            : undefined,
      };
      if (normalizedTarget.review) {
        normalizedTarget.workspace = "review";
        normalizedTarget.delivery = undefined;
      }
      const nextTab = validSectionTab(
        nextView,
        normalizedTarget.tab,
        role,
        isPrivateDemo,
      );
      if (hasSections(nextView)) normalizedTarget.tab = nextTab ?? undefined;
      const sectionChanged = !viewChanged && nextTab !== currentSectionTab;
      if (
        (viewChanged || sectionChanged || normalizedTarget.tab !== undefined) &&
        !confirmUnsavedNavigation(t("tenant.settings.confirmLeave"))
      )
        return;
      const targetScope = dashboardScope(nextView);
      if (!dashboardCovers(liveScope, targetScope)) {
        const cached = dashboardScopeCache.read(inboxScope, targetScope);
        if (cached) {
          setLiveData(cached.data);
          setConnectionOverrides({});
          setDashboardFreshness("confirmed");
          if (!cached.fresh) {
            dashboardView.current = nextView;
            void loadDashboard();
          }
        }
      }
      setView(nextView);
      setSectionTab(nextTab);
      setAccountOpen(false);
      if (viewChanged) setQuery("");
      setGroupsStart(null);
      applyNavigationTarget(nextView, normalizedTarget);
      if (typeof window !== "undefined") {
        window.history[replace ? "replaceState" : "pushState"](
          { wasalxView: nextView },
          "",
          navigationUrl(
            window.location.href,
            nextView,
            normalizedTarget,
            landing,
          ),
        );
        if (
          !viewChanged &&
          (sectionChanged || normalizedTarget.tab !== undefined)
        )
          window.dispatchEvent(new Event("wasalx:settings-tab"));
        if (viewChanged || sectionChanged || accountOpen) focusPageHeading();
      }
    },
    [
      applyNavigationTarget,
      canReadReview,
      focusPageHeading,
      inboxScope,
      isPrivateDemo,
      landing,
      loadDashboard,
      role,
      t,
      visibleViewIds,
      setConnectionOverrides,
      setAccountOpen,
      setQuery,
    ],
  );
  // Stable, so a memoized number card is not drawn again while the search is typed.
  const openConnection = useCallback(
    (id: string) => navigate("connections", { connection: id }),
    [navigate],
  );
  const openAutomation = useCallback(() => navigate("automation"), [navigate]);
  const openGroups = useCallback(
    (target: GroupsTarget & { fromChat?: boolean }) => {
      navigate("groups");
      if (target.group || target.add) setGroupsStart(target);
      // The groups screen reads its number filter from the address when it opens.
      else syncUrlViewParams({ filter: target.connection }, "groups");
    },
    [navigate],
  );
  const canPrefetchData =
    shellValidationState === "ready" &&
    expiredSessionReturnTo === null &&
    !signingOut;
  const handlePrefetchView = useCallback(
    (targetView: string, tab?: string) => {
      prefetchTenantView(targetView, tab);
      if (!canPrefetchData) return;
      const targetScope = dashboardScope(targetView);
      if (!dashboardCovers(navStateRef.current.liveScope, targetScope)) {
        void dashboardScopeCache.prefetch(
          inboxScope,
          targetScope,
          async (signal) => {
            const response = await fetch("/api/dashboard", {
              cache: "no-store",
              signal,
              headers: { [DASHBOARD_VIEW_HEADER]: targetView },
            });
            if (!response.ok) return null;
            const result = (await response.json()) as { data?: DashboardData };
            if (!result.data) return null;
            if (
              String(result.data.tenant?.id ?? "") !==
                String(initialData.tenant.id) ||
              String(result.data.tenant?.role ?? "") !== role
            ) {
              invalidateShellCaches();
              window.dispatchEvent(
                new CustomEvent(SESSION_EXPIRED_EVENT, {
                  detail: {
                    returnTo: `${location.pathname}${location.search}${location.hash}`,
                  },
                }),
              );
              return null;
            }
            return result.data;
          },
          { tenantId: String(initialData.tenant.id), role },
        );
      }
      if (
        !isPrivateDemo &&
        (targetView === "routing" || targetView === "plugins")
      ) {
        const cachedFeatures = workspaceFeaturesCache.read(inboxScope);
        if (!cachedFeatures?.fresh) {
          void workspaceFeaturesCache.fetch(inboxScope, async (signal) => {
            const response = await fetch("/api/features", {
              cache: "no-store",
              signal,
            });
            if (!response.ok) return null;
            const { features } = (await response.json()) as {
              features?: Partial<Record<string, boolean>>;
            };
            return features ?? {};
          });
        }
      }
    },
    [canPrefetchData, inboxScope, initialData.tenant.id, isPrivateDemo, role],
  );
  useLayoutEffect(() => {
    const restore = (event?: PopStateEvent) => {
      const requested =
        new URL(window.location.href).searchParams.get("view") ?? landing;
      const next = visibleViewIds.split(",").includes(requested)
        ? requested
        : landing;
      const tabParameter = new URL(window.location.href).searchParams.get(
        "tab",
      );
      const requestedTab = validSectionTab(
        next,
        tabParameter,
        role,
        isPrivateDemo,
      );
      // The router can re-render during Back and drop this listener before it hears the event, so the address is compared on every run.
      const sectionChanged =
        next === view &&
        requestedTab !== sectionTab &&
        (Boolean(event) ||
          settingsSectionOf(next, requestedTab, role, isPrivateDemo) !==
            settingsSectionOf(view, sectionTab, role, isPrivateDemo));
      if (
        (next !== view || sectionChanged) &&
        !confirmUnsavedNavigation(t("tenant.settings.confirmLeave"))
      ) {
        window.history.pushState(
          { wasalxView: view },
          "",
          navigationUrl(
            window.location.href,
            view,
            {
              connection: selectedConnectionId ?? undefined,
              delivery: selectedDeliveryId ?? undefined,
              ticket: targetTicketNumber ?? undefined,
              group: targetGroupId ?? undefined,
              message: targetGroupMessageId ?? undefined,
              workspace:
                view === "inbox" && inboxMode !== "tickets"
                  ? inboxMode
                  : deliveryWorkspace === "review"
                    ? "review"
                    : undefined,
              review: selectedReviewId ?? undefined,
              tab: sectionTab ?? undefined,
            },
            landing,
          ),
        );
        return;
      }
      if (event) {
        const account = Boolean(
          (event.state as { wasalxAccount?: boolean } | null)?.wasalxAccount,
        );
        setAccountOpen(account);
        if (accountOpen && !account && next === view && !sectionChanged)
          window.requestAnimationFrame(() =>
            accountTriggerRef.current?.focus({ preventScroll: true }),
          );
        setGroupsStart(null);
      }
      setSectionTab(requestedTab);
      const url = new URL(window.location.href);
      setView(next);
      setQuery(
        next === "groups" ? readUrlQueryParam(url.searchParams, "q") : "",
      );
      const rawTarget = {
        connection: url.searchParams.get("connection"),
        delivery: url.searchParams.get("delivery"),
        ticket: url.searchParams.get("ticket"),
        group: url.searchParams.get("group"),
        message: url.searchParams.get("message"),
        workspace: url.searchParams.get("workspace"),
        review: url.searchParams.get("review"),
      };
      const normalizedTarget: NavigationTarget = {
        connection:
          safeNavigationTarget(rawTarget.connection, "connection") ?? undefined,
        delivery:
          safeNavigationTarget(rawTarget.delivery, "delivery") ?? undefined,
        ticket: safeNavigationTarget(rawTarget.ticket, "ticket") ?? undefined,
        group: safeNavigationTarget(rawTarget.group, "group") ?? undefined,
        message: rawTarget.group
          ? (safeNavigationTarget(rawTarget.message, "message") ?? undefined)
          : undefined,
        workspace:
          rawTarget.workspace === "groups" ||
          (rawTarget.workspace === "search" &&
            next === "inbox" &&
            !rawTarget.ticket)
            ? rawTarget.workspace
            : canReadReview && rawTarget.workspace === "review"
              ? "review"
              : undefined,
        review: canReadReview
          ? (safeNavigationTarget(rawTarget.review, "review") ?? undefined)
          : undefined,
      };
      if (normalizedTarget.review) {
        normalizedTarget.workspace = "review";
        normalizedTarget.delivery = undefined;
      }
      applyNavigationTarget(next, normalizedTarget);
      const invalidTarget = Object.entries(rawTarget).some(
        ([key, value]) =>
          value !== null && !normalizedTarget[key as keyof NavigationTarget],
      );
      const nextUrl = navigationUrl(
        window.location.href,
        next,
        {
          ...normalizedTarget,
          tab:
            requestedTab ??
            (next === "automation" ? url.searchParams.get("tab") : null) ??
            undefined,
        },
        landing,
      );
      if (
        requested !== next ||
        invalidTarget ||
        nextUrl.search !== url.search
      ) {
        window.history.replaceState({ wasalxView: next }, "", nextUrl);
      }
      if (sectionChanged || (event && next !== view)) focusPageHeading();
    };
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [
    accountOpen,
    applyNavigationTarget,
    canReadReview,
    deliveryWorkspace,
    focusPageHeading,
    selectedConnectionId,
    selectedDeliveryId,
    selectedReviewId,
    t,
    targetTicketNumber,
    targetGroupId,
    targetGroupMessageId,
    inboxMode,
    isPrivateDemo,
    landing,
    role,
    sectionTab,
    view,
    visibleViewIds,
  ]);
  const mutationHeaders = useMemo(
    () => ({
      "content-type": "application/json",
      ...(user.csrfToken ? { "x-wasalx-csrf": user.csrfToken } : {}),
    }),
    [user.csrfToken],
  );
  const executeWorkspace = useCallback(
    async <T,>(
      operation: string,
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> => {
      const response = await fetch("/api/inbox", {
        method: "POST",
        headers: mutationHeaders,
        signal,
        body: JSON.stringify({ operation, input }),
      });
      const result = (await response.json()) as { code?: string };
      if (!response.ok)
        throw Object.assign(new Error(t("teamsAdmin.failed")), {
          status: response.status,
          code: result.code,
        });
      return result as T;
    },
    [mutationHeaders, t],
  );
  // Any screen that reads the waiting summary also refreshes the number beside Inbox.
  const executeCounted = useCallback<WorkspaceExecutor>(
    async <T,>(
      operation: string,
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ) => {
      const counted = operation === "WAITING_SUMMARY";
      try {
        const result = await executeWorkspace<T>(operation, input, signal);
        const waiting = (result as Partial<WaitingSummary> | null)?.totals
          ?.waiting;
        if (counted && !signal?.aborted)
          setWaitingCount(
            typeof waiting === "number" && waiting > 0 ? waiting : null,
          );
        return result;
      } catch (problem) {
        if (counted && !signal?.aborted && !isAbortError(problem))
          setWaitingCount(null);
        throw problem;
      }
    },
    [executeWorkspace],
  );
  // Home polls that summary itself. Other views use the shell badge only when the
  // tenant has a working help-desk instance. An unlinked or stopped instance
  // deliberately returns 503 from /api/inbox, so avoid repeating that request
  // on every non-Inbox view while preserving Inbox's existing error contract.
  const shellReadsWaiting = shouldPollShellWaiting({
    canReadInbox,
    view,
    workspaceHealth: caseWorkspaceHealth(liveData.health, 0).state,
  });
  const loadWaiting = useCallback(
    async (signal?: AbortSignal) => {
      if (shellReadsWaiting)
        await executeCounted("WAITING_SUMMARY", {}, signal).catch(
          () => undefined,
        );
    },
    [shellReadsWaiting, executeCounted],
  );
  // The avatar shows the person's availability; the account page changes it through the same executor.
  const executeAvailability = useCallback<WorkspaceExecutor>(
    async <T,>(
      operation: string,
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ) => {
      const result = await executeWorkspace<T & { available?: unknown }>(
        operation,
        input,
        signal,
      );
      if (typeof result.available === "boolean") setAvailable(result.available);
      return result;
    },
    [executeWorkspace, setAvailable],
  );
  const canPollShell =
    shellValidationState === "ready" &&
    expiredSessionReturnTo === null &&
    !signingOut;
  useEffect(() => {
    if (!canPollShell) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void loadWaiting(controller.signal);
    });
    return () => controller.abort();
  }, [canPollShell, loadWaiting]);
  useEffect(() => {
    if (!canPollShell || !canAnswer) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted)
        void executeAvailability(
          "AVAILABILITY_SHOW",
          {},
          controller.signal,
        ).catch(() => undefined);
    });
    return () => controller.abort();
  }, [canAnswer, canPollShell, executeAvailability]);
  useVisibleRefresh(
    (signal) => loadWaiting(signal),
    shellReadsWaiting && !signingOut && expiredSessionReturnTo === null,
  );
  useEffect(() => {
    // The account page is one step of the tab's history, so Back closes it and a language reload keeps it open.
    queueMicrotask(() => {
      if (
        (window.history.state as { wasalxAccount?: boolean } | null)
          ?.wasalxAccount
      )
        setAccountOpen(true);
    });
  }, []);
  // A reload, such as a language change, keeps the account page open. `account` opens it on the way back from a sign-in.
  useLayoutEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("account")) {
      url.searchParams.delete("account");
      window.history.replaceState(window.history.state, "", url);
      window.history.pushState(
        { ...window.history.state, wasalxAccount: true },
        "",
        url,
      );
    }
    if (
      (window.history.state as { wasalxAccount?: boolean } | null)
        ?.wasalxAccount
    )
      queueMicrotask(() => setAccountOpen(true));
  }, []);
  const openAccount = useCallback(() => {
    const current = navStateRef.current;
    if (current.accountOpen) return;
    window.history.pushState(
      {
        ...window.history.state,
        wasalxView: current.view,
        wasalxAccount: true,
      },
      "",
      window.location.href,
    );
    setAccountOpen(true);
    window.requestAnimationFrame(() =>
      accountHeadingRef.current?.focus({ preventScroll: true }),
    );
  }, [setAccountOpen]);
  const closeAccount = useCallback(() => {
    if (
      (window.history.state as { wasalxAccount?: boolean } | null)
        ?.wasalxAccount
    )
      window.history.back();
    else setAccountOpen(false);
  }, [setAccountOpen]);
  const [supportTeamCount, setSupportTeamCount] = useState<{
    scope: string;
    count: number;
    hasMore: boolean;
  } | null>(null);
  const reportSupportTeamCount = useCallback(
    (summary: { count: number; hasMore: boolean } | null) => {
      setSupportTeamCount(
        summary === null ? null : { scope: inboxScope, ...summary },
      );
    },
    [inboxScope],
  );
  useEffect(() => forgetUnownedAutomationDrafts(() => window.localStorage), []);
  // Unsaved settings drafts mark themselves data-unsaved; warn before a reload, tab close or language switch discards them.
  // Capture runs before the screens' own guards, so a confirmed sign-out stops them and asks only once.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (leavingConfirmed.current) event.stopImmediatePropagation();
      else if (document.querySelector('[data-unsaved="true"]'))
        event.preventDefault();
    };
    window.addEventListener("beforeunload", warn, { capture: true });
    return () =>
      window.removeEventListener("beforeunload", warn, { capture: true });
  }, []);
  const signOut = async () => {
    if (
      leavingConfirmed.current ||
      !confirmUnsavedNavigation(t("tenant.settings.confirmLeave"))
    )
      return;
    leavingConfirmed.current = true;
    invalidateShellCaches();
    cancelWorkspacePage();
    setMoreState("idle");
    // A kept Inbox reply is customer-facing text; it must not outlive the session on a shared machine.
    try {
      window.sessionStorage.removeItem(
        inboxDraftStorageKey(inboxRecoveryScope),
      );
    } catch {
      /* Closing the tab still discards session storage. */
    }
    setSigningOut(true);
    try {
      const response = await fetch("/auth/logout", {
        method: "POST",
        headers: mutationHeaders,
        body: "{}",
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const result = (await response.json()) as { redirectTo?: unknown };
      if (typeof result.redirectTo !== "string")
        throw operatorLocalFailure(t("common.errors.generic"));
      window.location.replace(result.redirectTo);
    } catch (problem) {
      leavingConfirmed.current = false;
      setSigningOut(false);
      showToast({
        message: operatorFailureMessage(problem, t("common.errors.generic")),
        tone: "error",
      });
    }
  };
  const connections = useMemo(() => {
    const initialConnectionIds = new Set(
      liveData.connections.map((connection) => String(connection.id)),
    );
    return [
      ...Object.values(connectionOverrides).filter(
        (connection) => !initialConnectionIds.has(String(connection.id)),
      ),
      ...liveData.connections.map((connection) => ({
        ...connection,
        ...connectionOverrides[String(connection.id)],
      })),
    ];
  }, [liveData.connections, connectionOverrides]);
  const connectionActionCount = useMemo(
    () =>
      connections.filter(
        (c) =>
          c.state === "ACTION_REQUIRED" &&
          !isDuplicateIdentityRejection(c.action_reason),
      ).length,
    [connections],
  );
  const assignableConnections = useMemo(
    () =>
      connections.filter(
        (connection) => String(connection.state).toUpperCase() !== "REVOKED",
      ),
    [connections],
  );
  const dashboardData = useMemo(
    () => ({
      ...liveData,
      connections,
      reviews: openReviews,
      reviewSummary,
      reviewQueueAvailable,
    }),
    [liveData, connections, openReviews, reviewSummary, reviewQueueAvailable],
  );
  const homeAttentionCount = useMemo(
    () => (role === "agent" ? 0 : attentionCount(dashboardData, canReadReview)),
    [role, dashboardData, canReadReview],
  );
  const placeCounts = useMemo(
    () => ({
      inbox: waitingCount ?? 0,
      home: homeAttentionCount,
      channels: connectionActionCount,
    }),
    [waitingCount, homeAttentionCount, connectionActionCount],
  );
  const attentionDeliveryCount = useMemo(
    () => issueDeliveryCount(dashboardData),
    [dashboardData],
  );
  const reconcileConnection = useCallback(
    (detail: ConnectionDetailRow) => {
      dashboardLoadFence.current.invalidate();
      setConnectionOverrides((current) => ({
        ...current,
        [detail.id]: {
          id: detail.id,
          name: detail.name,
          provider: detail.provider,
          state: detail.state,
          ...(detail.engine ? { engine: detail.engine } : {}),
          ...((detail.phone_e164 ?? detail.phone)
            ? { phone: detail.phone_e164 ?? detail.phone }
            : {}),
          ...(detail.group_count === undefined
            ? {}
            : { group_count: detail.group_count }),
          ...(detail.last_provider_event_at
            ? { last_event_at: detail.last_provider_event_at }
            : {}),
          last_heartbeat_at: detail.last_heartbeat_at ?? null,
          last_provider_event_at: detail.last_provider_event_at ?? null,
          last_processed_provider_message_at:
            detail.last_processed_provider_message_at ?? null,
          meta_routing_configuration_ready:
            detail.meta_routing_configuration_ready ?? false,
          meta_routing_reason: detail.meta_routing_reason ?? null,
          webhook_admission_opened_at:
            detail.webhook_admission_opened_at ?? null,
          provider_session_state: detail.provider_session_state ?? null,
          provider_state: detail.provider_state ?? null,
          worker_ready: detail.worker_ready ?? false,
          onboarding_working_at: detail.onboarding_working_at ?? null,
          webhook_state: detail.webhook_state ?? null,
          action_reason: detail.action_reason ?? null,
        },
      }));
    },
    [setConnectionOverrides],
  );
  useEffect(() => {
    if (Object.keys(connectionOverrides).length > 0) {
      dashboardScopeCache.invalidate(inboxScope);
    }
  }, [connectionOverrides, inboxScope]);
  const showToast = useCallback(
    (notice: ToastNotice) => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
      setToast(notice);
      if (notice.tone === "success") {
        toastTimer.current = window.setTimeout(() => {
          setToast(null);
          toastTimer.current = null;
        }, 3500);
      }
    },
    [setToast],
  );
  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [],
  );
  const switchWorkspace = useCallback(
    (tenantId: string) => {
      if (
        !workspacePage ||
        !workspaceLoadFence.current.isCurrent(workspacePage.request) ||
        !shellVerified.current ||
        accessCheck.current ||
        leavingConfirmed.current ||
        !workspaces.some(
          (workspace) => workspace.id === tenantId && !workspace.current,
        )
      )
        return;
      if (!confirmUnsavedNavigation(t("tenant.settings.confirmLeave"))) return;
      leavingConfirmed.current = true;
      invalidateShellCaches();
      maskShell();
      const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- Full navigation to OIDC login route handler, not a Next.js page.
      window.location.assign(
        `/auth/login?tenant_id=${encodeURIComponent(tenantId)}&return_to=${encodeURIComponent(returnTo)}`,
      );
    },
    [maskShell, t, workspacePage, workspaces],
  );

  const mutate = useCallback(
    (
      url: string,
      body: Record<string, unknown>,
      success: string,
      revision?: string,
    ) => {
      const fingerprint = JSON.stringify([body, revision]);
      const previous = mutations.current.get(url);
      if (
        previous?.pending ||
        (previous?.fingerprint === fingerprint && previous.completed)
      )
        return;
      const operation =
        previous?.fingerprint === fingerprint
          ? previous
          : {
              fingerprint,
              key: crypto.randomUUID(),
              pending: false,
              completed: false,
            };
      mutations.current.set(url, operation);
      const attempt = async () => {
        if (
          operation.pending ||
          operation.completed ||
          mutations.current.get(url) !== operation
        )
          return;
        operation.pending = true;
        setPendingMutations((current) => new Set(current).add(url));
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: { ...mutationHeaders, "idempotency-key": operation.key },
            body: JSON.stringify(body),
          });
          if (!response.ok)
            throw operatorLocalFailure(await apiError(response));
          operation.completed = true;
          showToast({ message: success, tone: "success" });
          await refreshDashboard();
        } catch (problem) {
          const detail = operatorFailureMessage(
            problem,
            t("common.errors.network"),
          );
          showToast({
            message: detail,
            tone: "error",
            retry: () => void attempt(),
          });
        } finally {
          operation.pending = false;
          setPendingMutations((current) => {
            const next = new Set(current);
            next.delete(url);
            return next;
          });
        }
      };
      void attempt();
    },
    [mutationHeaders, refreshDashboard, showToast, t],
  );

  const canOpenQuickJump =
    shellValidationState === "ready" &&
    expiredSessionReturnTo === null &&
    !signingOut;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLocaleLowerCase("en") !== "k") return;
      if (!canOpenQuickJump) return;
      if (quickJumpOpen) {
        event.preventDefault();
        setQuickJumpOpen(false);
        return;
      }
      if (
        connectionModal ||
        selectedConnectionId !== null ||
        hasOpenModalDialog(document)
      ) {
        return;
      }
      event.preventDefault();
      setQuickJumpOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canOpenQuickJump, connectionModal, quickJumpOpen, selectedConnectionId]);

  const place = placeOf(view);
  // An agent may open "What's new" without having the Settings place.
  const settingsPlace = useMemo(
    () => places.some((item) => item.id === "settings"),
    [places],
  );
  const currentPlace = useMemo(
    () => (places.some((item) => item.id === place) ? place : null),
    [places, place],
  );
  const placeViews = useMemo(
    () => places.find((item) => item.id === place)?.views ?? EMPTY_PLACE_VIEWS,
    [places, place],
  );
  const settingsAccountNode = useMemo(
    () => (
      <button type="button" className={styles.person} onClick={openAccount}>
        <Avatar initials={userInitials} name={user.displayName} />
        <b dir="auto" title={user.displayName}>
          {user.displayName}
        </b>
        <span className={styles.settingsChevron} aria-hidden="true">
          <MarketingIcon name="chevronend" />
        </span>
      </button>
    ),
    [openAccount, user.displayName, userInitials],
  );
  const settingsSection = settingsSectionOf(
    view,
    sectionTab,
    role,
    isPrivateDemo,
  );
  // On phones Settings opens as a list; choosing a section adds its tab to the address.
  const settingsRoot = view === "settings" && sectionTab === null;
  const settingsTab: SettingsTab =
    view === "settings" && sectionTab
      ? (sectionTab as SettingsTab)
      : isPrivateDemo
        ? "privacy"
        : "general";
  const title = TENANT_VIEW_TITLES[view] ?? TENANT_VIEW_TITLES.overview!;
  const sectionTitle =
    place === "settings" ? t(`shell.settings.${settingsSection}`) : t(title[0]);
  // A view outside the person's places (opened by link) is named by itself, not by a place they do not have.
  const heading =
    place === "settings" || !placeViews.includes(view as TenantViewId)
      ? sectionTitle
      : t(`shell.place.${place}`);
  const pageTitle = accountOpen ? t("shell.account") : sectionTitle;
  const documentTitle = expiredSessionReturnTo
    ? t("tenant.session.expiredTitle")
    : pageTitle;
  useEffect(() => {
    document.title = `${documentTitle} · WasalX`;
  }, [documentTitle]);
  if (expiredSessionReturnTo) {
    return <SessionExpired returnTo={expiredSessionReturnTo} theme={theme} />;
  }
  const SetupScreen = isSetupScreen(settingsTab)
    ? SETUP_SCREENS[settingsTab]
    : null;
  const workspaceSwitcher = (
    <WorkspaceSwitcher
      tenant={liveData.tenant}
      loadState={workspaceLoadState}
      moreState={moreState}
      workspaces={workspaces}
      hasMore={Boolean(workspacePage?.cursor)}
      signingOut={signingOut}
      optionsRef={pickerOptions}
      onRetry={() => void verifyWorkspaces()}
      onSwitch={switchWorkspace}
      onLoadMore={(button) => void loadMoreWorkspaces(button)}
    />
  );
  const toastNotice = toast ? (
    <div
      className={`toast ${styles.toast} ${toast.tone}`}
      role={toast.tone === "error" ? "alert" : "status"}
    >
      <span aria-hidden="true">{toast.tone === "error" ? "!" : "✓"}</span>
      <p>{toast.message}</p>
      {toast.retry ? (
        <button className="toast-action" onClick={toast.retry}>
          {t("tenant.actions.retrySameRequest")}
        </button>
      ) : null}
      <button
        className="toast-dismiss"
        aria-label={t("tenant.notifications.dismiss")}
        onClick={() => setToast(null)}
      >
        ×
      </button>
    </div>
  ) : null;
  return (
    <>
      <div
        ref={applicationRootRef}
        className={`theme-${theme}`}
        data-application-ready={
          shellHydrated && shellValidationState === "ready" ? "true" : "false"
        }
        data-shell-validation={shellValidationState}
        data-locale={locale}
        lang={locale}
        dir={direction}
      >
        <a className="skip-link" href="#main-content">
          {t("tenant.accessibility.skipToContent")}
        </a>
        {runtime === "CONTROL_PLANE" && shellValidationState !== "ready" ? (
          <div
            className="shell-validation-mask"
            role={shellValidationState === "failed" ? "alert" : "status"}
            aria-live="polite"
          >
            <div>
              <span aria-hidden="true" className="brand-mark">
                W
              </span>
              <b>
                {t(
                  shellValidationState === "failed"
                    ? "tenant.workspace.verificationFailed"
                    : "tenant.workspace.verifyingAccess",
                )}
              </b>
              {shellValidationState === "failed" ? (
                <>
                  <button
                    ref={shellRetryRef}
                    type="button"
                    className="button primary"
                    onClick={() => void verifyWorkspaces()}
                  >
                    {t("common.actions.retry")}
                  </button>
                  <a
                    className="button secondary"
                    href="/auth/login?prompt=login&return_to=/app"
                  >
                    {t("tenant.session.signIn")}
                  </a>
                </>
              ) : null}
            </div>
          </div>
        ) : null}
        <div
          className={`app-shell ${styles.shell}`}
          inert={shellValidationState !== "ready" || undefined}
          aria-hidden={shellValidationState !== "ready" || undefined}
          data-place={accountOpen ? "account" : place}
          data-settings={
            !accountOpen && place === "settings"
              ? settingsRoot
                ? "list"
                : "section"
              : undefined
          }
        >
          <div className={styles.rail}>
            <span className={styles.logo} role="img" aria-label="WasalX">
              W
            </span>
            <PlacesNavigation
              places={places}
              current={currentPlace}
              navigate={navigate}
              onPrefetch={handlePrefetchView}
              counts={placeCounts}
            />
            <div className={styles.tools}>
              <button
                type="button"
                className={quickJumpTriggerStyles.trigger}
                aria-label={t("shell.search")}
                title={t("shell.search")}
                aria-haspopup="dialog"
                aria-expanded={quickJumpOpen && canOpenQuickJump}
                aria-keyshortcuts="Control+K Meta+K"
                disabled={!canOpenQuickJump}
                onMouseEnter={prefetchQuickJump}
                onFocus={prefetchQuickJump}
                onTouchStart={prefetchQuickJump}
                onClick={() => {
                  if (!canOpenQuickJump) return;
                  setQuickJumpOpen(true);
                }}
              >
                <MarketingIcon name="search" />
              </button>
              <NotificationCenter
                canManageTeam={canReadTeam && canManageTeam}
                data={dashboardData}
                navigate={navigate}
                canReadReview={canReadReview}
                mutationHeaders={mutationHeaders}
                openPreferences={openAccount}
              />
              <button
                ref={accountTriggerRef}
                type="button"
                className={styles.account}
                title={t("shell.account")}
                aria-current={accountOpen ? "page" : undefined}
                onMouseEnter={prefetchAccountPanel}
                onFocus={prefetchAccountPanel}
                onTouchStart={prefetchAccountPanel}
                onClick={openAccount}
              >
                <Avatar initials={userInitials} name={user.displayName} />
                <span className="wx-visually-hidden">{t("shell.account")}</span>
                {available ? <i aria-hidden="true" /> : null}
              </button>
            </div>
          </div>

          <main id="main-content" className={styles.main} tabIndex={-1}>
            {accountOpen ? (
              <section
                className={styles.accountPage}
                aria-labelledby="account-title"
              >
                <div className={styles.heading}>
                  <button
                    type="button"
                    className={styles.back}
                    aria-label={t("shell.back")}
                    title={t("shell.back")}
                    onClick={closeAccount}
                  >
                    <MarketingIcon name="chevronstart" />
                  </button>
                  <h1 id="account-title" ref={accountHeadingRef} tabIndex={-1}>
                    {t("shell.account")}
                  </h1>
                </div>
                <Suspense fallback={<SectionLoading />}>
                  <AccountPanel
                    person={{
                      name: user.displayName,
                      email: user.email,
                      role: t(`tenant.role.${role}`),
                      initials: userInitials,
                    }}
                    workspace={workspaceSwitcher}
                    language={
                      <LanguageControl
                        ready={shellValidationState === "ready"}
                      />
                    }
                    theme={themeMode}
                    onThemeChange={chooseTheme}
                    availability={canAnswer ? executeAvailability : undefined}
                    contactEmail={
                      typeof liveData.tenant.contact_email === "string"
                        ? liveData.tenant.contact_email
                        : null
                    }
                    mutationHeaders={mutationHeaders}
                    onOpenReleases={
                      canReadReleases ? () => navigate("releases") : undefined
                    }
                    onRenamed={setDisplayName}
                    signingOut={signingOut}
                    onSignOut={() => void signOut()}
                  />
                </Suspense>
              </section>
            ) : null}
            {/* The open screen stays mounted under the account page, so nothing typed in it is lost. */}
            <div className={styles.page} hidden={accountOpen}>
              <div className={`page-heading ${styles.heading}`}>
                {place === "settings" ? (
                  <button
                    type="button"
                    className={styles.back}
                    aria-label={t("shell.back")}
                    title={t("shell.back")}
                    onClick={() =>
                      navigate(settingsPlace ? "settings" : landing)
                    }
                  >
                    <MarketingIcon name="chevronstart" />
                  </button>
                ) : null}
                <h1 ref={pageHeadingRef} tabIndex={-1}>
                  {settingsRoot ? (
                    <>
                      <span className={styles.wideTitle}>{heading}</span>
                      <span className={styles.phoneTitle}>
                        {t("shell.place.settings")}
                      </span>
                    </>
                  ) : (
                    heading
                  )}
                </h1>
                <div id={PAGE_RECORD_ID} className={styles.record} />
                {environment ? (
                  <span
                    className={styles.environment}
                    title={environment.detail}
                  >
                    <Tag filled hue={environment.hue}>
                      {environment.label}
                    </Tag>
                    {environment.detail ? (
                      <span className="wx-visually-hidden">
                        {environment.detail}
                      </span>
                    ) : null}
                  </span>
                ) : view === "overview" ? null : (
                  // Home says it below, in place of "Nothing needs you".
                  <HelpDeskNotCheckedTag
                    className={styles.environment}
                    health={liveData.health}
                  />
                )}
                <div id={PAGE_ACTIONS_ID} className={styles.actions} />
              </div>
              {place === "settings" && settingsPlace ? (
                <SettingsNavigation
                  groups={settingsGroups}
                  current={settingsSection}
                  navigate={navigate}
                  onPrefetch={handlePrefetchView}
                  account={settingsAccountNode}
                />
              ) : view !== "library" &&
                placeViews.length > 1 &&
                placeViews.includes(view as TenantViewId) ? (
                <SectionTabs
                  views={placeViews}
                  current={view}
                  navigate={navigate}
                  onPrefetch={handlePrefetchView}
                />
              ) : null}
              <section
                className={`content ${styles.content}`}
                aria-label={
                  place === "home" ||
                  place === "channels" ||
                  place === "automation"
                    ? t(`shell.view.${view as SectionViewId}`)
                    : undefined
                }
              >
                {runtime === "CONTROL_PLANE" &&
                dashboardFreshness === "stale" ? (
                  <div
                    className="connection-detail-alert connection-detail-alert-warning dashboard-refresh-alert"
                    role="status"
                  >
                    <span aria-hidden="true">!</span>
                    <p>{t("tenant.data.refreshFailed")}</p>
                    <button
                      type="button"
                      className="button small"
                      onClick={() => void refreshDashboard()}
                    >
                      {t("common.actions.retry")}
                    </button>
                  </div>
                ) : null}
                {viewLoaded ? null : <SectionLoading />}
                {viewLoaded && view === "overview" && (
                  <WorkspaceView view={view}>
                    <HomeOverview
                      execute={isPrivateDemo ? undefined : executeCounted}
                      data={dashboardData}
                      navigate={navigate}
                      onConnect={
                        canConfigure
                          ? () => setConnectionModal(true)
                          : undefined
                      }
                      canConfigure={canConfigure}
                      canReadCases={can(role, "ticket:read")}
                      canReadReview={canReadReview}
                      canManageTeam={canReadTeam && canManageTeam}
                      availability={canAnswer ? executeAvailability : undefined}
                    />
                  </WorkspaceView>
                )}
                {viewLoaded && view === "connections" && (
                  <WorkspaceView view={view}>
                    <Connections
                      rows={connections}
                      query={query}
                      setQuery={setQuery}
                      open={openConnection}
                      onConnect={
                        canConfigure
                          ? () => setConnectionModal(true)
                          : undefined
                      }
                      canConfigure={canConfigure}
                      mutationHeaders={mutationHeaders}
                      groups={liveData.groups}
                      canReadBots={canReadBots}
                      openBots={canReadBots ? openAutomation : undefined}
                      openGroups={openGroups}
                    />
                    {!isPrivateDemo && can(role, "billing:read") && (
                      <MetaCostDisclosure
                        key={String(initialData.tenant.id)}
                        canExport={can(role, "billing:export")}
                      />
                    )}
                  </WorkspaceView>
                )}
                {screenFeatureOn ? null : (
                  <p className="inline-warning" role="status">
                    {t("shell.feature.off")}
                  </p>
                )}
                {view === "reports" && !isPrivateDemo && (
                  <WorkspaceView view={view}>
                    <Reports key={inboxScope} execute={executeWorkspace} />
                  </WorkspaceView>
                )}
                {viewLoaded && view === "library" && (
                  <WorkspaceView view={view}>
                    <AutomationLibrary
                      key={String(liveData.tenant.id)}
                      views={placeViews}
                      canWrite={canConfigure}
                      connections={assignableConnections}
                      rules={liveData.rules}
                      groups={liveData.groups}
                      open={(target, { tab, id } = {}) =>
                        navigate(
                          target,
                          target === "automation"
                            ? { tab, bot: id }
                            : target === "rules"
                              ? { tab: id ?? tab }
                              : { tab },
                        )
                      }
                    />
                  </WorkspaceView>
                )}
                {viewLoaded && view === "groups" && (
                  <WorkspaceView view={view}>
                    <Groups
                      key={inboxScope}
                      canManageInvites={
                        !isPrivateDemo &&
                        can(role, "group:write") &&
                        shellValidationState === "ready" &&
                        !signingOut
                      }
                      rows={liveData.groups}
                      connections={connections}
                      query={query}
                      setQuery={setQuery}
                      toggle={(id, enabled, expectedRevision) =>
                        mutate(
                          `/api/groups/${id}/toggle`,
                          { enabled, expectedRevision },
                          enabled
                            ? t("tenant.groups.activated")
                            : t("tenant.groups.paused"),
                        )
                      }
                      canToggle={canConfigure}
                      canConfigure={canConfigure}
                      execute={executeWorkspace}
                      mutationHeaders={mutationHeaders}
                      onSaved={() => {
                        showToast({
                          message: t("tenant.groups.saved"),
                          tone: "success",
                        });
                        void refreshDashboard();
                      }}
                      reload={() => void refreshDashboard()}
                      start={groupsStart}
                      startClosed={() =>
                        groupsStart?.fromChat
                          ? navigate("inbox", {
                              workspace: "groups",
                              group: groupsStart.group,
                            })
                          : navigate("connections")
                      }
                    />
                  </WorkspaceView>
                )}
                {viewLoaded && view === "rules" && (
                  <WorkspaceView view={view}>
                    <Rules
                      key={String(liveData.tenant.id)}
                      rows={liveData.rules}
                      groups={liveData.groups}
                      mutationHeaders={mutationHeaders}
                      canCreate={canConfigure}
                      onSaved={() => {
                        showToast({
                          message: t("tenant.rules.updated"),
                          tone: "success",
                        });
                        void refreshDashboard();
                      }}
                    />
                  </WorkspaceView>
                )}
                {view === "automation" && (
                  <WorkspaceView view={view}>
                    <BotAutomation
                      key={String(liveData.tenant.id)}
                      canWrite={canConfigure}
                      canOperate={canOperateBot}
                      mutationHeaders={mutationHeaders}
                      connections={assignableConnections}
                      workspaceId={String(liveData.tenant.id)}
                      recoveryScope={inboxRecoveryScope}
                      openTicket={
                        !isPrivateDemo && can(role, "ticket:read")
                          ? (ticket) => navigate("inbox", { ticket })
                          : undefined
                      }
                    />
                  </WorkspaceView>
                )}
                {view === "plugins" && (
                  <WorkspaceView view={view}>
                    <PluginCatalog
                      canWrite={canConfigure && screenFeatureOn}
                      mutationHeaders={mutationHeaders}
                    />
                  </WorkspaceView>
                )}
                {view === "routing" && (
                  <WorkspaceView view={view}>
                    <ClientRouting
                      canWrite={canConfigure && screenFeatureOn}
                      mutationHeaders={mutationHeaders}
                      connections={assignableConnections}
                    />
                  </WorkspaceView>
                )}
                {view === "inbox" &&
                  !isPrivateDemo &&
                  can(role, "ticket:read") && (
                    <WorkspaceView view={view}>
                      <InboxWorkspace
                        key={inboxScope}
                        mutationHeaders={mutationHeaders}
                        selectedTicket={targetTicketNumber}
                        mode={inboxMode}
                        selectedGroup={targetGroupId}
                        selectedMessage={targetGroupMessageId}
                        selectGroup={(group, message) =>
                          navigate("inbox", {
                            workspace: "groups",
                            ...(group ? { group, message } : {}),
                          })
                        }
                        selectTicket={(ticket) =>
                          navigate("inbox", ticket ? { ticket } : {})
                        }
                        onSearch={() =>
                          navigate("inbox", { workspace: "search" })
                        }
                        onOpenTeamAccess={
                          canReadTeam && canManageTeam
                            ? () => navigate("team")
                            : undefined
                        }
                        onSetUpGroup={
                          canConfigure
                            ? (group) =>
                                openGroups({
                                  connection: "",
                                  group,
                                  fromChat: true,
                                })
                            : undefined
                        }
                        canWrite={can(role, "ticket:write")}
                        scope={inboxScope}
                        recoveryScope={inboxRecoveryScope}
                        owner={role === "tenant_owner"}
                        signingOut={signingOut}
                      />
                    </WorkspaceView>
                  )}
                {view === "cases" && canReadCases && (
                  <WorkspaceView view={view}>
                    <CaseLifecycle
                      key={targetTicketNumber ?? "all-cases"}
                      openTicket={
                        can(role, "ticket:read")
                          ? (ticket) => navigate("inbox", { ticket })
                          : undefined
                      }
                      canDetach={canDetachCases}
                      canAssign={role !== "agent" && can(role, "ticket:write")}
                      execute={isPrivateDemo ? undefined : executeWorkspace}
                      recoveryScope={inboxRecoveryScope}
                      openGroup={
                        isPrivateDemo
                          ? undefined
                          : (group) =>
                              navigate("inbox", { workspace: "groups", group })
                      }
                      mutationHeaders={mutationHeaders}
                      targetTicketNumber={targetTicketNumber}
                    />
                  </WorkspaceView>
                )}
                {viewLoaded && view === "deliveries" && (
                  <WorkspaceView view={view}>
                    <Deliveries
                      rows={liveData.deliveries}
                      canRetry={canRetry}
                      canReadReview={canReadReview}
                      canReview={canRetry}
                      canInspect={!isPrivateDemo}
                      canReadContent={canReadDeliveryContent}
                      showDiagnostics={role === "auditor"}
                      openReviewCount={reviewSummary?.open ?? null}
                      connections={connections}
                      reviewsLoaded={handleReviewsLoaded}
                      reviewsDenied={handleReviewsDenied}
                      mutationHeaders={mutationHeaders}
                      selectedDeliveryId={selectedDeliveryId}
                      selectDelivery={(id) =>
                        navigate("deliveries", id ? { delivery: id } : {})
                      }
                      mode={deliveryWorkspace}
                      selectedReviewId={selectedReviewId}
                      selectMode={(mode) =>
                        navigate(
                          "deliveries",
                          mode === "review" ? { workspace: "review" } : {},
                        )
                      }
                      selectReview={(id) =>
                        navigate(
                          "deliveries",
                          id
                            ? { workspace: "review", review: id }
                            : { workspace: "review" },
                        )
                      }
                      openCase={
                        can(role, "ticket:read")
                          ? (ticket) => navigate("inbox", { ticket })
                          : undefined
                      }
                      retryPending={(id) =>
                        pendingMutations.has(`/api/deliveries/${id}/retry`)
                      }
                      retry={(id, confirmOutcomeUnknown = false, revision) =>
                        mutate(
                          `/api/deliveries/${id}/retry`,
                          { confirmOutcomeUnknown },
                          t("tenant.deliveries.retryScheduled"),
                          revision,
                        )
                      }
                    />
                  </WorkspaceView>
                )}
                {view === "team" && canReadTeam && (
                  <WorkspaceView view={view}>
                    <TeamAccess
                      key={settingsSection}
                      role={role}
                      currentUserId={user.userId}
                      canManage={canManageTeam}
                      mutationHeaders={mutationHeaders}
                      supportTeamCount={
                        supportTeamCount?.scope === inboxScope
                          ? supportTeamCount
                          : null
                      }
                      readTeams={canManageTeam ? executeWorkspace : undefined}
                      recoveryScope={inboxRecoveryScope}
                      onChangeRole={
                        canManageTeam ? () => navigate("team") : undefined
                      }
                      supportTeams={
                        canManageTeam ? (
                          <Suspense fallback={<SectionLoading />}>
                            <SupportTeams
                              key={inboxScope}
                              execute={executeWorkspace}
                              scope={inboxRecoveryScope}
                              owner={role === "tenant_owner"}
                              onCountChange={reportSupportTeamCount}
                            />
                          </Suspense>
                        ) : null
                      }
                    />
                  </WorkspaceView>
                )}
                {view === "billing" && canReadBilling && (
                  <WorkspaceView view={view}>
                    <Billing
                      canExport={can(role, "billing:export")}
                      canManage={can(role, "billing:write")}
                      mutationHeaders={mutationHeaders}
                    />
                  </WorkspaceView>
                )}
                {view === "support" && canReadSupport && (
                  <WorkspaceView view={view}>
                    <SupportAccess
                      canApprove={canApproveSupport}
                      mutationHeaders={mutationHeaders}
                    />
                  </WorkspaceView>
                )}
                {viewLoaded && view === "audit" && canAudit && (
                  <WorkspaceView view={view}>
                    <Audit
                      rows={liveData.audit}
                      showDiagnostics={role === "auditor"}
                      canExport={canExportAudit}
                    />
                  </WorkspaceView>
                )}
                {view === "releases" && canReadReleases && (
                  <WorkspaceView view={view}>
                    <Releases />
                  </WorkspaceView>
                )}
                {view === "settings" && SetupScreen && (
                  <WorkspaceView view={view}>
                    <SetupScreen
                      key={`${inboxScope}:${settingsTab}`}
                      execute={executeWorkspace}
                      recoveryScope={inboxRecoveryScope}
                    />
                  </WorkspaceView>
                )}
                {view === "settings" && settingsTab === "developer" && (
                  <WorkspaceView view={view}>
                    <Developer
                      key={inboxScope}
                      mutationHeaders={mutationHeaders}
                      role={role}
                    />
                  </WorkspaceView>
                )}
                {view === "settings" &&
                  canReadSettings &&
                  !SetupScreen &&
                  settingsTab !== "developer" && (
                    <WorkspaceView view={view}>
                      <Settings
                        key={inboxScope}
                        recoveryScope={inboxRecoveryScope}
                        editable={canWriteSettings}
                        role={role}
                        isPrivateDemo={isPrivateDemo}
                        isFixturePreview={runtime === "FIXTURE"}
                        mutationHeaders={mutationHeaders}
                        saved={() => void refreshDashboard()}
                        mailboxAdministration={
                          canWriteSettings ? (
                            <Suspense fallback={<SectionLoading />}>
                              <MailboxAdministration
                                key={inboxScope}
                                execute={executeWorkspace}
                                scope={inboxRecoveryScope}
                              />
                            </Suspense>
                          ) : null
                        }
                      />
                    </WorkspaceView>
                  )}
              </section>
            </div>
          </main>
          {/* Always there, so a result that appears is read out; an error interrupts by itself. */}
          <div aria-live="polite">
            {toast?.tone === "error" ? null : toastNotice}
          </div>
          {toast?.tone === "error" ? toastNotice : null}
          {/* Overlays load their module on open; an inline fallback would shift the shell layout. */}
          {quickJumpOpen && canOpenQuickJump && (
            <Suspense fallback={null}>
              <QuickJumpDialog
                role={role}
                isPrivateDemo={isPrivateDemo}
                currentView={view}
                navigation={visibleNavigation}
                workspaces={workspaces}
                canSwitchWorkspace={Boolean(
                  workspacePage &&
                  !signingOut &&
                  shellValidationState === "ready",
                )}
                attentionDeliveryCount={attentionDeliveryCount}
                openReviewCount={reviewSummary?.open ?? openReviews.length}
                onNavigate={(targetView, target) =>
                  navigate(targetView, target)
                }
                onPrefetch={handlePrefetchView}
                onSwitchWorkspace={switchWorkspace}
                execute={executeWorkspace}
                onOpenConversation={
                  !isPrivateDemo && can(role, "ticket:read")
                    ? (conversation) =>
                        navigate(
                          "inbox",
                          conversation.kind === "group"
                            ? { workspace: "groups", group: conversation.id }
                            : {
                                ticket: conversation.ticket_number ?? undefined,
                              },
                        )
                    : undefined
                }
                close={() => setQuickJumpOpen(false)}
              />
            </Suspense>
          )}
          {connectionModal && (
            <Suspense fallback={null}>
              <ConnectionModal
                mutationHeaders={mutationHeaders}
                dashboardChanged={refreshDashboard}
                close={() => setConnectionModal(false)}
                created={(id) => {
                  setConnectionModal(false);
                  navigate("connections", { connection: id });
                }}
              />
            </Suspense>
          )}
          {viewLoaded && selectedConnectionId && (
            <Suspense fallback={null}>
              <ConnectionDetail
                key={selectedConnectionId}
                id={selectedConnectionId}
                tenantId={String(liveData.tenant.id)}
                actorId={user.userId}
                canConfigure={canConfigure}
                canReadSettings={!isPrivateDemo && canReadSettings}
                canWriteSettings={canWriteSettings}
                canReadAudit={!isPrivateDemo && canAudit}
                canReadBots={canReadBots}
                canReadCosts={!isPrivateDemo && can(role, "billing:read")}
                canExportCosts={can(role, "billing:export")}
                groups={liveData.groups}
                openView={(target) =>
                  target === "groups"
                    ? openGroups({ connection: selectedConnectionId })
                    : navigate(target)
                }
                onConnect={
                  canConfigure
                    ? () => {
                        navigate("connections");
                        setConnectionModal(true);
                      }
                    : undefined
                }
                mutationHeaders={mutationHeaders}
                updated={reconcileConnection}
                close={() => navigate("connections")}
              />
            </Suspense>
          )}
        </div>
      </div>
    </>
  );
}
