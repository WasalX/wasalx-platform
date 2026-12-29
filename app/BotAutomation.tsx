"use client";
import { busyButton } from "./design-system/primitives";

import { PageRecordHead } from "./PageActions";
import {
  type ComponentProps,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  isTicketEventFlowRow,
  responseError,
  type BotMediaAsset,
  type Row,
  type SupportOwner,
  type SupportTeam,
} from "./bots/shared";
import {
  appendCatalogRows,
  botData,
  catalogData,
  mergeCatalogDetail,
  refreshCatalogRows,
  supportTeamData,
} from "./bots/bot-data";
import { flowDefinition } from "./bots/bot-text";
import type { BotCommand } from "./bots/BotChats";
import { BotList, BotStateTags, groupBotFamilies } from "./bots/BotList";
import styles from "./bots/bots.module.css";
import { Card, EmptyNote, IconButton, IconTile } from "./design-system/kit";
import {
  appendBotConversationPage,
  BotConversationPageError,
  fetchBotConversationEventPage,
  fetchBotConversationPage,
  isAbortError,
  refreshBotConversationPage,
  type BotConversationPage,
} from "../lib/bot-conversations";
import { formatNumber } from "../lib/i18n/format";
import { mediaAssetCatalogPath, mediaUploadSha256 } from "../lib/media-upload";
import {
  emptyWorkflowPresentation,
  parseWorkflowDraftRecovery,
  serializeWorkflowDraftRecovery,
  workflowExecutionOverlays,
  type WorkflowPresentation,
} from "../lib/workflow-graph";
import {
  defaultBotKeepOpenPolicy,
  parseBotFlow,
  type BotFlowDefinition,
} from "../packages/core/src/bot-flow";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui";
import { automationDraftKey } from "../lib/automation-drafts";
import { useI18n } from "./I18nProvider";
import { useEditorReturnFocus } from "./ModalDialog";
import { SectionLoading } from "./tenant-ui";
import { useVisibleRefresh } from "./use-visible-refresh";
import type { WorkspaceHealthState } from "./shell-waiting";
import { WhenShown } from "./WhenShown";
import {
  isCurrentUrlView,
  readUrlEnumParam,
  readWindowSearch,
  syncUrlViewParams,
} from "./url-view-state";

const FlowEditor = lazy(async () => ({
  default: (await import("./bots/editor/FlowEditor")).FlowEditor,
}));
const FlowSimulator = lazy(async () => ({
  default: (await import("./bots/editor/FlowSimulator")).FlowSimulator,
}));
const BotChats = lazy(async () => ({
  default: (await import("./bots/BotChats")).BotChats,
}));
const PublishDialog = lazy(async () => ({
  default: (await import("./bots/BotDialogs")).PublishDialog,
}));
const CommandDialog = lazy(async () => ({
  default: (await import("./bots/BotDialogs")).CommandDialog,
}));
const NumberStateDialog = lazy(async () => ({
  default: (await import("./bots/BotDialogs")).NumberStateDialog,
}));
const BotNumbers = lazy(async () => ({
  default: (await import("./bots/BotNumbers")).BotNumbers,
}));
const BotSteps = lazy(async () => ({
  default: (await import("./bots/BotSteps")).BotSteps,
}));
const BotRules = lazy(async () => ({
  default: (await import("./bots/BotSteps")).BotRules,
}));
const BotVersions = lazy(async () => ({
  default: (await import("./bots/BotVersions")).BotVersions,
}));
const TicketEventWorkflows = lazy(async () => ({
  default: (await import("./TicketEventWorkflows")).TicketEventWorkflows,
}));
const NativeRoutingSync = lazy(async () => ({
  default: (await import("./NativeRoutingSync")).NativeRoutingSync,
}));

const ToolCatalog = lazy(async () => ({
  default: (await import("./bots/ToolCatalog")).PluginCatalog,
}));

/** WasalXApp loads this export on demand, so it stays a real component: a lazy object inside lazy() crashes React. */
export function PluginCatalog(props: ComponentProps<typeof ToolCatalog>) {
  return (
    <Suspense fallback={<SectionLoading />}>
      <ToolCatalog {...props} />
    </Suspense>
  );
}

type Props = {
  canWrite: boolean;
  canOperate: boolean;
  mutationHeaders: Record<string, string>;
  connections: Row[];
  workspaceId: string;
  /** The workspace and the signed-in person; unsaved drafts belong to both. */
  recoveryScope: string;
  openTicket?: (ticket: string) => void;
  workspaceHealth?: WorkspaceHealthState;
};
const BOT_TABS = [
  "flows",
  "assignments",
  "conversations",
  "ticket-events",
  "versions",
] as const;
type Tab = (typeof BOT_TABS)[number];

const starters = (
  t: ReturnType<typeof useI18n>["t"],
): Record<string, BotFlowDefinition> => ({
  support: {
    schemaVersion: 1,
    name: t("bot.starter.support.name"),
    start: "welcome",
    maxSteps: 30,
    nodes: [
      {
        id: "welcome",
        type: "choice",
        prompt: t("bot.starter.support.prompt"),
        options: [
          {
            id: "agent",
            label: t("bot.starter.support.agent"),
            next: "handoff",
          },
          {
            id: "location",
            label: t("bot.starter.support.location"),
            next: "location",
          },
        ],
      },
      {
        id: "location",
        type: "request_location",
        prompt: t("bot.starter.support.locationPrompt"),
        next: "handoff",
      },
      {
        id: "handoff",
        type: "handoff",
        target: "CLIENT_PRIMARY",
        priority: "2 normal",
        message: t("bot.starter.handoff.message"),
      },
    ],
  },
  lookup: {
    schemaVersion: 1,
    name: t("bot.starter.lookup.name"),
    start: "welcome",
    maxSteps: 30,
    nodes: [
      {
        id: "welcome",
        type: "send_text",
        text: t("bot.starter.lookup.prompt"),
        next: "lookup",
      },
      {
        id: "lookup",
        type: "action",
        actionId: "orders.lookup",
        input: { query: "{{message.text}}" },
        onSuccess: "answer",
        onFailure: "handoff",
      },
      {
        id: "answer",
        type: "send_text",
        text: t("bot.starter.lookup.answer"),
        next: "done",
      },
      {
        id: "handoff",
        type: "handoff",
        target: "CLIENT_ESCALATION",
        priority: "3 high",
        message: t("bot.starter.lookup.failure"),
      },
      { id: "done", type: "end" },
    ],
  },
  handoff: {
    schemaVersion: 1,
    name: t("bot.starter.handoff.name"),
    start: "welcome",
    maxSteps: 10,
    nodes: [
      {
        id: "welcome",
        type: "send_text",
        text: t("bot.starter.handoff.thanks"),
        next: "handoff",
      },
      {
        id: "handoff",
        type: "handoff",
        target: "CLIENT_PRIMARY",
        priority: "2 normal",
        message: t("bot.starter.handoff.message"),
      },
    ],
  },
});

function forgetDraftRecovery(storageKey: string) {
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    /* recovery storage unavailable */
  }
}

function focusEditorTitle() {
  const frame = window.requestAnimationFrame(() => {
    const heading = document.getElementById("bot-flow-editor-title");
    heading?.focus({ preventScroll: true });
    // The bar above the title holds the way back.
    heading?.closest("form")?.scrollIntoView({ block: "start" });
  });
  return () => window.cancelAnimationFrame(frame);
}

export function BotAutomation({
  canWrite,
  canOperate,
  mutationHeaders,
  connections,
  workspaceId,
  recoveryScope,
  openTicket,
  workspaceHealth = "working",
}: Props) {
  const { direction, locale, t } = useI18n();
  const requestError = useCallback(
    (status: number) => t("automation.common.requestFailed", { status }),
    [t],
  );
  const [tab, setTab] = useState<Tab>("flows");
  const [ticketEventsVisited, setTicketEventsVisited] = useState(false);
  const [botId, setBotId] = useState<string | null>(null);
  const [chosenId, setSelectedId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{
    sourceId?: string;
    definition: BotFlowDefinition;
    presentation: WorkflowPresentation;
    storageKey: string;
    initialSnapshot: string;
    step?: string;
  } | null>(null);
  useEffect(() => {
    let active = true;
    const restoreTab = (event?: PopStateEvent) => {
      if (!active) return;
      // Back leaves the editor too; its copy on this device brings the draft back.
      if (event) setEditor(null);
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "automation")) return;
      const next = readUrlEnumParam(search, "tab", BOT_TABS, "flows");
      setTab(next);
      if (next === "ticket-events") setTicketEventsVisited(true);
      // Ticket workflows belong to no single bot.
      setBotId(
        next === "ticket-events"
          ? null
          : new URLSearchParams(search).get("bot"),
      );
      if (new URLSearchParams(search).has("tab") && next === "flows") {
        syncUrlViewParams({ tab: null }, "automation");
      }
    };
    queueMicrotask(() => restoreTab());
    window.addEventListener("popstate", restoreTab);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreTab);
      // Leaving for another view must not carry the open bot along.
      if (!isCurrentUrlView(readWindowSearch(), "automation"))
        syncUrlViewParams({ bot: null });
    };
  }, []);
  // One bot is open at a time; Back in the browser returns to the list.
  const openBot = useCallback((family: string | null, next: Tab = "flows") => {
    setBotId(family);
    setSelectedId(null);
    setTab(next);
    syncUrlViewParams(
      { bot: family, tab: next === "flows" ? null : next },
      "automation",
      "push",
    );
  }, []);
  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    if (next === "ticket-events") setTicketEventsVisited(true);
    syncUrlViewParams({ tab: next === "flows" ? null : next }, "automation");
  }, []);
  const [flows, setFlows] = useState<Row[]>([]);
  const [flowCursor, setFlowCursor] = useState<string | null>(null);
  const [loadingMoreFlows, setLoadingMoreFlows] = useState(false);
  const [flowPaginationError, setFlowPaginationError] = useState<string | null>(
    null,
  );
  const flowPagesExtended = useRef(false);
  const rememberEventFlow = useCallback((row: Row) => {
    flowPagesExtended.current = true;
    setFlows((current) => appendCatalogRows(current, [row], "flow_version_id"));
  }, []);
  const [actions, setActions] = useState<Row[]>([]);
  const [mediaAssets, setMediaAssets] = useState<BotMediaAsset[]>([]);
  const [assignments, setAssignments] = useState<Row[]>([]);
  const [conversationPage, setConversationPage] = useState<BotConversationPage>(
    {
      items: [],
      next_cursor: null,
    },
  );
  const [loadingMoreConversations, setLoadingMoreConversations] =
    useState(false);
  const [conversationPaginationError, setConversationPaginationError] =
    useState<string | null>(null);
  const [conversationPaginationNotice, setConversationPaginationNotice] =
    useState<string | null>(null);
  const conversationPagesExtended = useRef(false);
  const loadMoreController = useRef<AbortController | null>(null);
  const conversations = conversationPage.items;
  const conversationCursor = conversationPage.next_cursor;
  const [supportTeams, setSupportTeams] = useState<SupportTeam[]>([]);
  const [supportOwners, setSupportOwners] = useState<SupportOwner[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editorExecutionId, setEditorExecutionId] = useState("");
  const [editorOverlayResult, setEditorOverlayResult] = useState<{
    executionId: string;
    events: Row[];
    error: boolean;
  }>({ executionId: "", events: [], error: false });
  const rememberEditorFocus = useEditorReturnFocus(editor !== null);
  const [saving, setSaving] = useState(false);
  const [activationTarget, setActivationTarget] = useState<Row | null>(null);
  const [assignmentTarget, setAssignmentTarget] = useState<Row | null>(null);
  const [commandTarget, setCommandTarget] = useState<{
    row: Row;
    action: BotCommand;
  } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadedAt, setLoadedAt] = useState(0);
  const lastCreated = useRef<{ id: string; familyId: string | null } | null>(
    null,
  );
  const applyData = useCallback(
    ([
      nextFlowPage,
      nextActionPage,
      nextAssignments,
      nextConversations,
    ]: Awaited<ReturnType<typeof botData>>) => {
      setLoaded(true);
      setFlows((current) =>
        refreshCatalogRows(
          current,
          nextFlowPage.items,
          flowPagesExtended.current,
          "flow_version_id",
        ),
      );
      setFlowCursor((current) =>
        flowPagesExtended.current ? current : nextFlowPage.next_cursor,
      );
      setFlowPaginationError(null);
      setActions(nextActionPage.items);
      setAssignments(nextAssignments);
      setConversationPage((current) =>
        refreshBotConversationPage(
          current,
          nextConversations,
          conversationPagesExtended.current,
        ),
      );
      setConversationPaginationError(null);
      setLoadedAt(Date.now());
    },
    [],
  );
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      if (!background) {
        setLoading(true);
        setError(null);
      }
      try {
        if (workspaceHealth === "working")
          void supportTeamData(requestError, signal)
            .then((catalog) => {
              setSupportTeams(catalog.teams);
              setSupportOwners(catalog.owners);
            })
            .catch((problem) => {
              if (!isAbortError(problem)) {
                setSupportTeams([]);
                setSupportOwners([]);
              }
            });
        applyData(await botData(requestError, signal));
      } catch (problem) {
        if (isAbortError(problem)) return;
        setError(
          problem instanceof BotConversationPageError
            ? t("bot.conversations.loadFailed")
            : operatorFailureMessage(problem, t("bot.errors.unavailable")),
        );
      } finally {
        if (!background) setLoading(false);
      }
    },
    [applyData, requestError, t, workspaceHealth],
  );
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void botData(requestError, controller.signal)
      .then((data) => {
        if (active) applyData(data);
      })
      .catch((problem) => {
        if (active && !isAbortError(problem))
          setError(
            problem instanceof BotConversationPageError
              ? t("bot.conversations.loadFailed")
              : operatorFailureMessage(problem, t("bot.errors.unavailable")),
          );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    if (workspaceHealth !== "working") return () => {
      active = false;
      controller.abort();
    };
    void supportTeamData(requestError, controller.signal)
      .then((catalog) => {
        if (active) {
          setSupportTeams(catalog.teams);
          setSupportOwners(catalog.owners);
        }
      })
      .catch((problem) => {
        if (active && !isAbortError(problem)) {
          setSupportTeams([]);
          setSupportOwners([]);
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [applyData, requestError, t, workspaceHealth, workspaceId]);
  useVisibleRefresh(
    (signal) => load(true, signal),
    !saving &&
      !loadingMoreConversations &&
      editor === null &&
      activationTarget === null &&
      assignmentTarget === null &&
      commandTarget === null,
  );
  useEffect(() => () => loadMoreController.current?.abort(), []);
  useEffect(() => {
    document
      .getElementById(`bot-tab-${tab}`)
      ?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [tab]);
  const directFlows = useMemo(
    () => flows.filter((flow) => !isTicketEventFlowRow(flow)),
    [flows],
  );
  const families = useMemo(() => groupBotFamilies(directFlows), [directFlows]);
  const family = useMemo(
    () => families.find((item) => item.id === botId) ?? null,
    [botId, families],
  );
  // The newest version is the one being worked on, so a bot opens on it.
  const selected = family
    ? (family.versions.find(
        (flow) => String(flow.flow_version_id) === chosenId,
      ) ??
      family.versions[0] ??
      null)
    : null;
  const selectedId = selected ? String(selected.flow_version_id) : null;
  const [selectedDetailError, setSelectedDetailError] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const selectedDetailErrorMessage =
    selectedDetailError && selectedDetailError.id === selectedId
      ? selectedDetailError.message
      : null;
  useEffect(() => {
    if (!selectedId || selected?.definition !== undefined) return;
    const controller = new AbortController();
    void fetch(`/api/bot-flows/${encodeURIComponent(selectedId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok)
          throw operatorLocalFailure(
            await responseError(response, requestError(response.status)),
          );
        return response.json() as Promise<Row>;
      })
      .then((detail) =>
        setFlows((current) =>
          mergeCatalogDetail(current, detail, "flow_version_id"),
        ),
      )
      .catch((problem) => {
        if (!isAbortError(problem))
          setSelectedDetailError({
            id: selectedId,
            message: operatorFailureMessage(
              problem,
              t("bot.errors.unavailable"),
            ),
          });
      });
    return () => controller.abort();
  }, [requestError, selected?.definition, selectedId, t]);
  const loadMoreFlows = useCallback(async () => {
    if (!flowCursor || loadingMoreFlows) return;
    setLoadingMoreFlows(true);
    setFlowPaginationError(null);
    try {
      const page = await catalogData(
        `/api/bot-flows/catalog?limit=25&cursor=${encodeURIComponent(flowCursor)}`,
        requestError,
      );
      flowPagesExtended.current = true;
      setFlows((current) =>
        appendCatalogRows(current, page.items, "flow_version_id"),
      );
      setFlowCursor(page.next_cursor);
    } catch {
      setFlowPaginationError(t("bot.flows.loadMoreFailed"));
    } finally {
      setLoadingMoreFlows(false);
    }
  }, [flowCursor, loadingMoreFlows, requestError, t]);
  // A linked bot can sit on a later page of the list.
  const seekingBot =
    loaded &&
    Boolean(botId) &&
    !family &&
    Boolean(flowCursor) &&
    !flowPaginationError;
  useEffect(() => {
    if (!seekingBot || loadingMoreFlows) return;
    const timer = window.setTimeout(() => void loadMoreFlows(), 0);
    return () => window.clearTimeout(timer);
  }, [seekingBot, loadingMoreFlows, loadMoreFlows]);
  const editorSourceId = editor?.sourceId;
  const editorSource = editorSourceId
    ? directFlows.find(
        (flow) => String(flow.flow_version_id) === editorSourceId,
      )
    : undefined;
  const editorStorageKey = editor?.storageKey;
  const editorMediaIds = editor
    ? [
        ...new Set(
          editor.definition.nodes.flatMap((node) =>
            node.type === "send_media" && node.assetId ? [node.assetId] : [],
          ),
        ),
      ]
    : [];
  const editorMediaQuery = editorMediaIds.join(",");
  useEffect(() => {
    if (!editorStorageKey) return;
    const controller = new AbortController();
    void fetch(
      mediaAssetCatalogPath(
        editorMediaQuery ? editorMediaQuery.split(",") : [],
      ),
      { cache: "no-store", signal: controller.signal },
    )
      .then(async (response) => {
        if (!response.ok)
          throw operatorLocalFailure(
            await responseError(response, requestError(response.status)),
          );
        return response.json() as Promise<BotMediaAsset[]>;
      })
      .then(setMediaAssets)
      .catch((problem) => {
        if (!isAbortError(problem))
          setError(
            operatorFailureMessage(problem, t("bot.errors.unavailable")),
          );
      });
    return () => controller.abort();
  }, [editorMediaQuery, editorStorageKey, requestError, t, workspaceId]);
  const editorExecutions = useMemo(
    () =>
      editorSourceId
        ? conversations.filter(
            (row) => String(row.flow_version_id) === editorSourceId,
          )
        : [],
    [conversations, editorSourceId],
  );
  const effectiveEditorExecutionId = editorExecutions.some(
    (row) => String(row.id) === editorExecutionId,
  )
    ? editorExecutionId
    : String(editorExecutions[0]?.id ?? "");
  useEffect(() => {
    if (!effectiveEditorExecutionId) return;
    const controller = new AbortController();
    void fetchBotConversationEventPage({
      conversationId: effectiveEditorExecutionId,
      limit: 1,
      signal: controller.signal,
    })
      .then((page) =>
        setEditorOverlayResult({
          executionId: effectiveEditorExecutionId,
          events: page.overlay_events,
          error: false,
        }),
      )
      .catch((problem) => {
        if (!isAbortError(problem))
          setEditorOverlayResult({
            executionId: effectiveEditorExecutionId,
            events: [],
            error: true,
          });
      });
    return () => controller.abort();
  }, [effectiveEditorExecutionId, workspaceId]);
  const editorExecution = editorExecutions.find(
    (row) => String(row.id) === effectiveEditorExecutionId,
  );
  const editorOverlayLoading =
    Boolean(effectiveEditorExecutionId) &&
    editorOverlayResult.executionId !== effectiveEditorExecutionId;
  const editorOverlayError =
    editorOverlayResult.executionId === effectiveEditorExecutionId &&
    editorOverlayResult.error;
  const editorOverlays = useMemo(
    () =>
      editorExecution
        ? workflowExecutionOverlays([
            {
              ...editorExecution,
              timeline:
                editorOverlayResult.executionId === effectiveEditorExecutionId
                  ? editorOverlayResult.events
                  : [],
            },
          ])
        : {},
    [editorExecution, editorOverlayResult, effectiveEditorExecutionId],
  );
  const mutationIntents = useRef(new Map<string, string>());
  const openEditor = useCallback(
    (
      definition: BotFlowDefinition,
      sourceId?: string,
      recoveryKey = sourceId ?? "new",
      step?: string,
      focusCaptured = false,
    ) => {
      const storageKey = automationDraftKey("flow", recoveryScope, recoveryKey);
      const initialSnapshot = serializeWorkflowDraftRecovery(
        definition,
        emptyWorkflowPresentation(),
      );
      let recovered = definition;
      let presentation = emptyWorkflowPresentation();
      if (!focusCaptured)
        rememberEditorFocus(
          sourceId ? `bot-flow-version-${sourceId}` : undefined,
        );
      try {
        const stored = window.localStorage.getItem(storageKey);
        if (stored) {
          ({ definition: recovered, presentation } = parseWorkflowDraftRecovery(
            JSON.parse(stored),
          ));
          setNotice(t("bot.notice.recovered"));
        }
      } catch {
        forgetDraftRecovery(storageKey);
      }
      setEditor({
        sourceId,
        definition: recovered,
        presentation,
        storageKey,
        initialSnapshot,
        step,
      });
    },
    [rememberEditorFocus, t, recoveryScope],
  );
  const closeEditor = useCallback(() => {
    if (editor) forgetDraftRecovery(editor.storageKey);
    setEditor(null);
  }, [editor]);
  const mutate = async (
    url: string,
    body: unknown,
    success: string,
    idempotent = false,
  ) => {
    const intent = JSON.stringify([url, body]);
    const idempotencyKey = idempotent
      ? (mutationIntents.current.get(intent) ?? crypto.randomUUID())
      : null;
    if (idempotencyKey) mutationIntents.current.set(intent, idempotencyKey);
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...mutationHeaders,
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok)
        throw operatorLocalFailure(
          await responseError(
            response,
            t("automation.common.requestFailed", { status: response.status }),
          ),
        );
      if (idempotencyKey) mutationIntents.current.delete(intent);
      const result = (await response.json().catch(() => null)) as {
        id?: unknown;
        familyId?: unknown;
      } | null;
      lastCreated.current =
        typeof result?.id === "string"
          ? {
              id: result.id,
              familyId:
                typeof result.familyId === "string" ? result.familyId : null,
            }
          : null;
      setNotice(success);
      await load(true);
      return true;
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("bot.errors.change")));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const uploadMediaAsset = useCallback(
    async (file: File, replacedAssetId?: string) => {
      const contentSha256 = await mediaUploadSha256(file);
      const intent = `media:${contentSha256}`;
      const operationKey =
        mutationIntents.current.get(intent) ?? crypto.randomUUID();
      mutationIntents.current.set(intent, operationKey);
      const response = await fetch("/api/bot-flows/media-assets", {
        method: "POST",
        headers: {
          ...mutationHeaders,
          "idempotency-key": operationKey,
          "x-file-name": encodeURIComponent(file.name),
          "x-content-sha256": contentSha256,
          "content-type": file.type || "application/octet-stream",
        },
        body: file,
      });
      if (!response.ok) {
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408 &&
          response.status !== 429
        )
          mutationIntents.current.delete(intent);
        throw operatorLocalFailure(
          await responseError(response, t("bot.media.uploadFailed")),
        );
      }
      const result = (await response.json()) as { id: string };
      const list = await fetch(
        mediaAssetCatalogPath(
          editorMediaQuery ? editorMediaQuery.split(",") : [],
          result.id,
          replacedAssetId,
        ),
        { cache: "no-store" },
      );
      if (!list.ok) throw operatorLocalFailure(t("bot.media.uploadFailed"));
      const assets = (await list.json()) as BotMediaAsset[];
      setMediaAssets(assets);
      mutationIntents.current.delete(intent);
      return assets.find((asset) => asset.id === result.id) ?? null;
    },
    [editorMediaQuery, mutationHeaders, t],
  );
  const saveFlow = async () => {
    if (!editor) return;
    let definition: BotFlowDefinition;
    try {
      definition = parseBotFlow(editor.definition);
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("bot.errors.flowInvalid")));
      return;
    }
    const url = editor.sourceId
      ? `/api/bot-flows/${encodeURIComponent(editor.sourceId)}/clone`
      : "/api/bot-flows";
    if (
      await mutate(
        url,
        definition,
        editor.sourceId ? t("bot.notice.newVersion") : t("bot.notice.created"),
        true,
      )
    ) {
      closeEditor();
      // Open the draft that was just saved so it can be reviewed and published.
      const created = lastCreated.current;
      if (created) {
        const createdFamily = created.familyId ?? botId;
        if (createdFamily)
          openBot(
            createdFamily,
            createdFamily === botId && tab === "versions"
              ? "versions"
              : "flows",
          );
        setSelectedId(created.id);
      }
    }
  };
  const activate = async () => {
    if (!activationTarget) return;
    const family = String(activationTarget.family_id);
    const active = flows.find(
      (flow) => String(flow.family_id) === family && flow.state === "ACTIVE",
    );
    if (
      await mutate(
        `/api/bot-flows/${encodeURIComponent(String(activationTarget.flow_version_id))}/activate`,
        {
          expectedRevision: Number(activationTarget.revision),
          expectedActiveFlowVersionId: active?.flow_version_id ?? null,
        },
        t("bot.notice.activated"),
        true,
      )
    ) {
      setActivationTarget(null);
      // A published version is fixed, so the editor makes way for the bot.
      if (editor) closeEditor();
    }
  };
  const confirmCommand = async () => {
    if (!commandTarget) return;
    const { row, action } = commandTarget;
    const success =
      action === "RESUME_BOT"
        ? t("bot.notice.resume")
        : action === "RETRY_ACTION"
          ? t("bot.notice.retryAction")
          : action === "HANDOFF_TO_HUMAN"
            ? t("bot.notice.handoff")
            : t("bot.notice.closed");
    if (
      await mutate(
        `/api/bot-flows/conversations/${encodeURIComponent(String(row.id))}/command`,
        { action, expectedFencingToken: Number(row.fencing_token) },
        success,
        true,
      )
    )
      setCommandTarget(null);
  };
  const confirmAssignmentState = async () => {
    if (!assignmentTarget) return;
    const state = assignmentTarget.state === "ACTIVE" ? "PAUSED" : "ACTIVE";
    if (
      await mutate(
        `/api/bot-flows/assignments/${encodeURIComponent(String(assignmentTarget.id))}/state`,
        { state, expectedRevision: Number(assignmentTarget.revision) },
        t(
          state === "PAUSED"
            ? "bot.assignments.paused"
            : "bot.assignments.active",
        ),
        true,
      )
    )
      setAssignmentTarget(null);
  };
  const loadMoreConversations = useCallback(async () => {
    if (!conversationCursor || loadingMoreConversations) return;
    loadMoreController.current?.abort();
    const controller = new AbortController();
    loadMoreController.current = controller;
    setLoadingMoreConversations(true);
    setConversationPaginationError(null);
    setConversationPaginationNotice(null);
    try {
      const page = await fetchBotConversationPage({
        cursor: conversationCursor,
        signal: controller.signal,
      });
      conversationPagesExtended.current = true;
      setConversationPage((current) =>
        appendBotConversationPage(current, page),
      );
      setConversationPaginationError(null);
      setConversationPaginationNotice(t("bot.conversations.loadedMore"));
    } catch (problem) {
      if (!isAbortError(problem))
        setConversationPaginationError(t("bot.conversations.loadMoreFailed"));
    } finally {
      if (loadMoreController.current === controller) {
        loadMoreController.current = null;
        setLoadingMoreConversations(false);
      }
    }
  }, [conversationCursor, loadingMoreConversations, t]);
  const [restoring, setRestoring] = useState(false);
  const restoreVersion = async (row: Row) => {
    const id = String(row.flow_version_id);
    // Capture before loading the version can disable the Restore button.
    rememberEditorFocus(`bot-flow-version-${id}`);
    setRestoring(true);
    setError(null);
    try {
      let definition = row.definition;
      if (definition === undefined) {
        const response = await fetch(
          `/api/bot-flows/${encodeURIComponent(id)}`,
          { cache: "no-store" },
        );
        if (!response.ok)
          throw operatorLocalFailure(
            await responseError(response, requestError(response.status)),
          );
        const detail = (await response.json()) as Row;
        setFlows((current) =>
          mergeCatalogDetail(current, detail, "flow_version_id"),
        );
        definition = detail.definition;
      }
      openEditor(parseBotFlow(definition), id, undefined, undefined, true);
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("bot.errors.unavailable")));
    } finally {
      setRestoring(false);
    }
  };
  const familyByFlowVersion = useMemo(() => {
    const map = new Map<string, string>();
    for (const flow of directFlows) {
      map.set(String(flow.flow_version_id), String(flow.family_id ?? ""));
    }
    return map;
  }, [directFlows]);
  const familyOf = useCallback(
    (row: Row) =>
      String(
        row.flow_family_id ??
          familyByFlowVersion.get(String(row.flow_version_id)) ??
          "",
      ),
    [familyByFlowVersion],
  );
  const talkingToCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of conversations) {
      if (row.state === "RESOLVED" || row.resolved_at) continue;
      const id = familyOf(row);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [conversations, familyOf]);
  const talkingTo = useCallback(
    (familyId: string) => {
      const count = talkingToCounts.get(familyId) ?? 0;
      return `${formatNumber(count, locale)}${conversationCursor ? "+" : ""}`;
    },
    [conversationCursor, locale, talkingToCounts],
  );
  const visibleConversations = useMemo(
    () =>
      botId
        ? conversations.filter((row) => familyOf(row) === botId)
        : conversations,
    [botId, conversations, familyOf],
  );
  const moveTab = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]',
      ),
    ];
    const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? tabs.length - 1
          : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) %
            tabs.length;
    tabs[next]?.focus();
    tabs[next]?.click();
  };
  // Until the first load succeeds, show loading or the load failure, never "no flows yet".
  if (!loaded && error)
    return (
      <section className="panel settings-load-error" role="alert">
        <span>!</span>
        <div>
          <b>{t("bot.errors.unavailable")}</b>
          <p>{error}</p>
          <button
            className="button small"
            disabled={loading}
            {...busyButton(loading)}
            onClick={() => void load()}
          >
            {t("automation.common.reload")}
          </button>
        </div>
      </section>
    );
  if (!loaded)
    return (
      <section className="panel bot-loading" aria-busy="true">
        <p className="sr-only" role="status" aria-label={t("bot.loading")}>
          {t("bot.loading")}
        </p>
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
      </section>
    );
  // A link can name a tab that only an open bot has, and the other way round.
  const shownTab: Tab = botId
    ? tab === "ticket-events"
      ? "flows"
      : tab
    : tab === "versions"
      ? "flows"
      : tab;
  const tabs: readonly { id: Tab; label: string }[] = botId
    ? [
        { id: "flows", label: t("botList.tabs.steps") },
        { id: "conversations", label: t("bot.tabs.conversations") },
        { id: "assignments", label: t("botList.tabs.handover") },
        { id: "versions", label: t("botList.tabs.versions") },
      ]
    : [
        { id: "flows", label: t("bot.tabs.flows") },
        { id: "ticket-events", label: t("ticketEvent.workspace.tab") },
        { id: "conversations", label: t("bot.tabs.conversations") },
        { id: "assignments", label: t("bot.tabs.assignments") },
      ];
  const canEditSelected =
    selected?.definition !== undefined &&
    Boolean(flowDefinition(selected.definition));
  const editSelected = (step?: string) => {
    if (selected && canEditSelected)
      openEditor(
        parseBotFlow(selected.definition),
        String(selected.flow_version_id),
        undefined,
        step,
      );
  };
  const detail = selectedDetailErrorMessage ? (
    <section className="panel settings-load-error" role="alert">
      <span>!</span>
      <div>
        <b>{t("bot.flows.detailUnavailable")}</b>
        <p>{selectedDetailErrorMessage}</p>
        <button
          className="button small"
          onClick={() => {
            setFlows((current) =>
              current.map((row) =>
                String(row.flow_version_id) === selectedId
                  ? { ...row, definition: undefined }
                  : row,
              ),
            );
            setSelectedDetailError(null);
          }}
        >
          {t("automation.common.reload")}
        </button>
      </div>
    </section>
  ) : !selected && !seekingBot ? (
    <Card>
      <EmptyNote
        icon="bot"
        title={t(
          flowPaginationError
            ? "bot.flows.detailUnavailable"
            : "botList.missing",
        )}
      />
    </Card>
  ) : selected?.definition === undefined ? (
    <section className="panel bot-loading" aria-busy="true">
      <p
        className="sr-only"
        role="status"
        aria-label={t("bot.flows.loadingDetail")}
      >
        {t("bot.flows.loadingDetail")}
      </p>
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
    </section>
  ) : null;
  return (
    <div className="bot-automation" dir={direction}>
      {error ? (
        <div
          id="bot-feedback"
          className="settings-feedback error bot-feedback"
          role="alert"
        >
          <span>!</span>
          <p>{error}</p>
          <button className="button small" onClick={() => void load()}>
            {t("automation.common.reload")}
          </button>
        </div>
      ) : null}
      {notice ? (
        <div className="settings-feedback success bot-feedback" role="status">
          <span>✓</span>
          <p>{notice}</p>
        </div>
      ) : null}
      {editor ? (
        <PageRecordHead>
          <span data-phone-immersive hidden />
        </PageRecordHead>
      ) : null}
      <div className={styles.workspace} hidden={Boolean(editor)}>
        {botId && !editor ? (
          <PageRecordHead>
            <header data-phone-immersive className={styles.head}>
              <IconButton
                icon="chevronstart"
                label={t("botList.back")}
                onClick={() => openBot(null)}
              />
              <IconTile hue="violet" icon="bot" />
              <h2 id="bot-record-title" tabIndex={-1}>
                {family?.name ?? t("bot.tabs.flows")}
              </h2>
              {family ? (
                <BotStateTags assignments={assignments} family={family} />
              ) : null}
              {canWrite &&
              selected &&
              (shownTab === "flows" || shownTab === "versions") ? (
                <div className={`bot-heading-actions ${styles.actions}`}>
                  <button
                    id="bot-flow-edit"
                    className="button secondary small"
                    disabled={!canEditSelected}
                    onClick={() => editSelected()}
                    type="button"
                  >
                    {t("bot.flow.clone")}
                  </button>
                  {selected.state === "DRAFT" ? (
                    <button
                      className="button primary small"
                      onClick={() => {
                        setError(null);
                        setActivationTarget(selected);
                      }}
                      type="button"
                    >
                      {t("bot.flow.review")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </header>
          </PageRecordHead>
        ) : null}
        <div
          className="tabs bot-tabs"
          role="tablist"
          tabIndex={-1}
          aria-label={t("bot.tabs.label")}
          onKeyDown={moveTab}
        >
          {tabs.map((item) => (
            <button
              key={item.id}
              id={`bot-tab-${item.id}`}
              role="tab"
              aria-controls={`bot-panel-${item.id}`}
              aria-selected={shownTab === item.id}
              tabIndex={shownTab === item.id ? 0 : -1}
              className={shownTab === item.id ? "active" : ""}
              onClick={() => selectTab(item.id)}
              type="button"
            >
              {item.label}
            </button>
          ))}
        </div>
        {shownTab === "flows" ? (
          <div
            id="bot-panel-flows"
            role="tabpanel"
            aria-labelledby="bot-tab-flows"
          >
            {!botId ? (
              <BotList
                assignments={assignments}
                canWrite={canWrite}
                create={(starter) =>
                  openEditor(
                    {
                      ...starters(t)[starter],
                      keepOpenPolicy: defaultBotKeepOpenPolicy(),
                    },
                    undefined,
                    `new:${starter}`,
                  )
                }
                families={families}
                loadMore={() => void loadMoreFlows()}
                loadingMore={loadingMoreFlows}
                nextCursor={flowCursor}
                open={openBot}
                paginationError={flowPaginationError}
                talkingTo={talkingTo}
              />
            ) : (
              (detail ??
              (selected ? (
                <Suspense fallback={<SectionLoading />}>
                  <BotSteps
                    canWrite={canWrite}
                    onOpenStep={
                      canWrite && canEditSelected ? editSelected : undefined
                    }
                    row={selected}
                    supportTeams={supportTeams}
                    preview={(definition) => (
                      <Suspense fallback={<SectionLoading />}>
                        <FlowSimulator
                          key={String(selected.flow_version_id)}
                          definition={definition}
                          supportTeams={supportTeams}
                        />
                      </Suspense>
                    )}
                  />
                </Suspense>
              ) : null))
            )}
          </div>
        ) : null}
        {shownTab === "versions" ? (
          <div
            id="bot-panel-versions"
            role="tabpanel"
            aria-labelledby="bot-tab-versions"
          >
            {detail ??
              (selected && family ? (
                <Suspense fallback={<SectionLoading />}>
                  <BotVersions
                    canWrite={canWrite}
                    loadMore={() => void loadMoreFlows()}
                    loadingMore={loadingMoreFlows}
                    nextCursor={flowCursor}
                    restore={(row) => void restoreVersion(row)}
                    restoring={restoring}
                    row={selected}
                    select={setSelectedId}
                    supportTeams={supportTeams}
                    versions={family.versions}
                  />
                </Suspense>
              ) : null)}
          </div>
        ) : null}
        {ticketEventsVisited || shownTab === "ticket-events" ? (
          <div
            id="bot-panel-ticket-events"
            role="tabpanel"
            aria-labelledby="bot-tab-ticket-events"
            hidden={shownTab !== "ticket-events"}
          >
            <Suspense fallback={<SectionLoading />}>
              <TicketEventWorkflows
                key={workspaceId}
                active={shownTab === "ticket-events"}
                flows={flows}
                canWrite={canWrite}
                recoveryScope={recoveryScope}
                mutationHeaders={mutationHeaders}
                onFlow={rememberEventFlow}
                nextCursor={flowCursor}
                loadingMore={loadingMoreFlows}
                paginationError={flowPaginationError}
                loadMore={loadMoreFlows}
              />
            </Suspense>
          </div>
        ) : null}
        {shownTab === "conversations" ? (
          <div
            id="bot-panel-conversations"
            role="tabpanel"
            aria-labelledby="bot-tab-conversations"
          >
            <Suspense fallback={<SectionLoading />}>
              <BotChats
                openTicket={openTicket}
                workspaceId={workspaceId}
                mutationHeaders={mutationHeaders}
                rows={visibleConversations}
                flows={directFlows}
                now={loadedAt}
                nextCursor={conversationCursor}
                loadingMore={loadingMoreConversations}
                paginationError={conversationPaginationError}
                paginationNotice={conversationPaginationNotice}
                loadMore={loadMoreConversations}
                canOperate={canOperate}
                saving={saving}
                mutate={mutate}
                confirm={(target: NonNullable<typeof commandTarget>) => {
                  setError(null);
                  setCommandTarget(target);
                }}
              />
            </Suspense>
          </div>
        ) : null}
        {shownTab === "assignments" ? (
          <div
            id="bot-panel-assignments"
            role="tabpanel"
            aria-labelledby="bot-tab-assignments"
            className={`${styles.stack} ${styles.narrow}`}
          >
            <Suspense fallback={<SectionLoading />}>
              <BotNumbers
                key={botId ?? "all"}
                family={botId ?? undefined}
                rows={assignments}
                flows={directFlows}
                connections={connections}
                canWrite={canWrite}
                saving={saving}
                mutate={mutate}
                supportTeams={supportTeams}
                confirmState={(row: Row) => {
                  setError(null);
                  setAssignmentTarget(row);
                }}
                error={error}
              />
              {botId
                ? (detail ??
                  (selected ? (
                    <BotRules
                      action={
                        canWrite && canEditSelected ? (
                          <button
                            className="button secondary small"
                            onClick={() => editSelected()}
                            type="button"
                          >
                            {t("botList.handover.change")}
                          </button>
                        ) : null
                      }
                      assignments={assignments}
                      connections={connections}
                      row={selected}
                    />
                  ) : null))
                : null}
            </Suspense>
          </div>
        ) : null}
        {!botId && (shownTab === "flows" || shownTab === "assignments") ? (
          <Suspense fallback={<SectionLoading />}>
            <NativeRoutingSync
              canWrite={canWrite}
              mutationHeaders={mutationHeaders}
              refreshKey={JSON.stringify([
                directFlows.map((row) => [
                  row.flow_version_id,
                  row.revision,
                  row.state,
                ]),
                assignments.map((row) => [row.id, row.revision, row.state]),
              ])}
            />
          </Suspense>
        ) : null}
      </div>
      {editor ? (
        <Suspense fallback={<SectionLoading />}>
          <FlowEditor
            value={editor.definition}
            setValue={(update) =>
              setEditor((current) =>
                current
                  ? {
                      ...current,
                      definition:
                        typeof update === "function"
                          ? update(current.definition)
                          : update,
                    }
                  : null,
              )
            }
            presentation={editor.presentation}
            setPresentation={(update) =>
              setEditor((current) =>
                current
                  ? {
                      ...current,
                      presentation:
                        typeof update === "function"
                          ? update(current.presentation)
                          : update,
                    }
                  : null,
              )
            }
            executionOverlays={editorOverlays}
            executionRows={editorExecutions}
            executionId={effectiveEditorExecutionId}
            setExecutionId={setEditorExecutionId}
            executionLoading={editorOverlayLoading}
            executionError={editorOverlayError}
            actions={actions}
            mediaAssets={mediaAssets}
            uploadMediaAsset={uploadMediaAsset}
            supportTeams={supportTeams}
            supportOwners={supportOwners}
            cancel={closeEditor}
            save={() => void saveFlow()}
            publish={
              editorSource?.state === "DRAFT"
                ? () => {
                    setError(null);
                    setActivationTarget(editorSource);
                  }
                : undefined
            }
            saving={saving}
            storageKey={editor.storageKey}
            initialSnapshot={editor.initialSnapshot}
            initialStep={editor.step}
          />
          <WhenShown key={editor.storageKey} run={focusEditorTitle} />
        </Suspense>
      ) : null}
      {activationTarget ? (
        <Suspense fallback={null}>
          <PublishDialog
            activate={() => void activate()}
            close={() => setActivationTarget(null)}
            error={error}
            row={activationTarget}
            saving={saving}
          />
        </Suspense>
      ) : null}
      {commandTarget ? (
        <Suspense fallback={null}>
          <CommandDialog
            action={commandTarget.action}
            close={() => setCommandTarget(null)}
            confirm={() => void confirmCommand()}
            error={error}
            saving={saving}
          />
        </Suspense>
      ) : null}
      {assignmentTarget ? (
        <Suspense fallback={null}>
          <NumberStateDialog
            close={() => setAssignmentTarget(null)}
            confirmAssignmentState={() => void confirmAssignmentState()}
            error={error}
            row={assignmentTarget}
            saving={saving}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
