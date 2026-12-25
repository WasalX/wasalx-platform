"use client";

import { MetaThreadControl } from "./MetaRouting";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { boundedTextProblem } from "../packages/core/src/operator-field-rules.ts";
import {
  appendBotConversationPage,
  botConversationTicketNumber,
  appendBotConversationEventPage,
  BotConversationPageError,
  fetchBotConversationEventPage,
  fetchBotConversationPage,
  isAbortError,
  refreshBotConversationEventPage,
  refreshBotConversationPage,
  type BotConversationEventPage,
  type BotConversationPage,
} from "../lib/bot-conversations";
import { formatNumber } from "../lib/i18n/format";
import { mediaAssetCatalogPath, mediaUploadSha256 } from "../lib/media-upload";
import {
  emptyWorkflowPresentation,
  compareWorkflowDefinitions,
  parseWorkflowDraftRecovery,
  serializeWorkflowDraftRecovery,
  workflowExecutionOverlays,
  type WorkflowPresentation,
} from "../lib/workflow-graph";
import {
  defaultBotKeepOpenPolicy,
  directMessageCapabilities,
  parseBotFlow,
  type BotFlowDefinition,
} from "../packages/core/src/bot-flow";
import { operatorFailure, operatorFailureMessage, operatorLocalFailure, createLatestRequestFence, operatorResponseFailure, type OperatorFailure } from "../lib/operator-ui";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { ModalDialog } from "./ModalDialog";
import { useVisibleRefresh } from "./use-visible-refresh";
import { TicketEventWorkflows, isTicketEventFlowRow } from "./TicketEventWorkflows";
import { NativeRoutingSync } from "./NativeRoutingSync";
import { isCurrentUrlView, readUrlEnumParam, readWindowSearch, syncUrlViewParams } from "./url-view-state";

import { FlowEditor } from "./bots/editor/FlowEditor";
import { FlowSimulator } from "./bots/editor/FlowSimulator";
import { ActionForm } from "./bots/editor/ActionForm";
import { nodeDescription, nodeTitle, workflowStepLabel } from "./bots/editor/flow-model";
import { type Row, type SupportTeam, type SupportOwner, type BotMediaAsset, State, statusLabel, EmptyState, formatTime, isolate, actionPart, pluginLabel, groupActions, responseError } from "./bots/shared";

type CatalogPage = { items: Row[]; next_cursor: string | null };
type Props = {
  canWrite: boolean;
  canOperate: boolean;
  mutationHeaders: Record<string, string>;
  connections: Row[];
  workspaceId: string;
  openTicket?: (ticket: string) => void;
};
const BOT_TABS = ["flows", "assignments", "conversations", "ticket-events"] as const;
type Tab = (typeof BOT_TABS)[number];

const starters = (t: ReturnType<typeof useI18n>["t"]): Record<string, BotFlowDefinition> => ({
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
          { id: "agent", label: t("bot.starter.support.agent"), next: "handoff" },
          { id: "location", label: t("bot.starter.support.location"), next: "location" },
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
  try { window.localStorage.removeItem(storageKey); } catch { /* recovery storage unavailable */ }
}

export function BotAutomation({
  canWrite,
  canOperate,
  mutationHeaders,
  connections,
  workspaceId,
  openTicket,
}: Props) {
  const { direction, locale, t } = useI18n();
  const requestError = useCallback((status: number) => t("automation.common.requestFailed", { status }), [t]);
  const [tab, setTab] = useState<Tab>("flows");
  useEffect(() => {
    let active = true;
    const restoreTab = () => {
      if (!active) return;
      const search = readWindowSearch();
      if (!isCurrentUrlView(search, "automation")) return;
      const next = readUrlEnumParam(search, "tab", BOT_TABS, "flows");
      setTab(next);
      if (new URLSearchParams(search).has("tab") && next === "flows") {
        syncUrlViewParams({ tab: null }, "automation");
      }
    };
    queueMicrotask(restoreTab);
    window.addEventListener("popstate", restoreTab);
    return () => {
      active = false;
      window.removeEventListener("popstate", restoreTab);
    };
  }, []);
  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    syncUrlViewParams({ tab: next === "flows" ? null : next }, "automation");
  }, []);
  const [flows, setFlows] = useState<Row[]>([]);
  const [flowCursor, setFlowCursor] = useState<string | null>(null);
  const [loadingMoreFlows, setLoadingMoreFlows] = useState(false);
  const [flowPaginationError, setFlowPaginationError] = useState<string | null>(null);
  const flowPagesExtended = useRef(false);
  const rememberEventFlow = useCallback((row: Row) => {
    flowPagesExtended.current = true;
    setFlows((current) => appendCatalogRows(current, [row], "flow_version_id"));
  }, []);
  const [actions, setActions] = useState<Row[]>([]);
  const [mediaAssets,setMediaAssets]=useState<BotMediaAsset[]>([]);
  const [assignments, setAssignments] = useState<Row[]>([]);
  const [conversationPage, setConversationPage] = useState<BotConversationPage>({
    items: [],
    next_cursor: null,
  });
  const [loadingMoreConversations, setLoadingMoreConversations] = useState(false);
  const [conversationPaginationError, setConversationPaginationError] = useState<string | null>(null);
  const [conversationPaginationNotice, setConversationPaginationNotice] = useState<string | null>(null);
  const conversationPagesExtended = useRef(false);
  const loadMoreController = useRef<AbortController | null>(null);
  const conversations = conversationPage.items;
  const conversationCursor = conversationPage.next_cursor;
  const [supportTeams, setSupportTeams] = useState<SupportTeam[]>([]);
  const [supportOwners, setSupportOwners] = useState<SupportOwner[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editorExecutionId, setEditorExecutionId] = useState("");
  const [editorOverlayResult, setEditorOverlayResult] = useState<{
    executionId: string;
    events: Row[];
    error: boolean;
  }>({ executionId: "", events: [], error: false });
  const [editor, setEditor] = useState<{
    sourceId?: string;
    definition: BotFlowDefinition;
    presentation: WorkflowPresentation;
    storageKey: string;
    initialSnapshot: string;
  } | null>(null);
  const editorReturnFocus = useRef<HTMLElement | null>(null);
  const [saving, setSaving] = useState(false);
  const [activationTarget, setActivationTarget] = useState<Row | null>(null);
  const [assignmentTarget, setAssignmentTarget] = useState<Row | null>(null);
  const [commandTarget, setCommandTarget] = useState<{
    row: Row;
    action: "RESUME_BOT" | "RETRY_ACTION" | "HANDOFF_TO_HUMAN" | "CLOSE";
  } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const lastCreatedId = useRef<string | null>(null);
  const applyData = useCallback(
    ([nextFlowPage, nextActionPage, nextAssignments, nextConversations]: Awaited<
      ReturnType<typeof botData>
    >) => {
      setLoaded(true);
      setFlows((current) => refreshCatalogRows(current, nextFlowPage.items, flowPagesExtended.current, "flow_version_id"));
      setFlowCursor((current) => flowPagesExtended.current ? current : nextFlowPage.next_cursor);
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
      setSelectedId((current) =>
        current &&
        (flowPagesExtended.current || nextFlowPage.items.some((flow) => !isTicketEventFlowRow(flow) && String(flow.flow_version_id) === current))
          ? current
          : String(nextFlowPage.items.find((flow) => !isTicketEventFlowRow(flow))?.flow_version_id ?? ""),
      );
    },
    [],
  );
  const load = useCallback(async (background = false, signal?: AbortSignal) => {
    if (!background) { setLoading(true); setError(null); }
    try {
      applyData(await botData(requestError, signal));
      void supportTeamData(requestError, signal)
        .then(catalog => { setSupportTeams(catalog.teams); setSupportOwners(catalog.owners); })
        .catch((problem) => { if (!isAbortError(problem)) { setSupportTeams([]); setSupportOwners([]); } });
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
  }, [applyData, requestError, t]);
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
    void supportTeamData(requestError, controller.signal)
      .then((catalog) => { if (active) { setSupportTeams(catalog.teams); setSupportOwners(catalog.owners); } })
      .catch((problem) => { if (active && !isAbortError(problem)) { setSupportTeams([]); setSupportOwners([]); } });
    return () => {
      active = false;
      controller.abort();
    };
  }, [applyData, requestError, t, workspaceId]);
  useVisibleRefresh((signal) => load(true, signal), !saving && !loadingMoreConversations && editor === null && activationTarget === null && assignmentTarget === null && commandTarget === null);
  useEffect(() => () => loadMoreController.current?.abort(), []);
  useEffect(() => {
    document
      .getElementById(`bot-tab-${tab}`)
      ?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [tab]);
  const directFlows = flows.filter((flow) => !isTicketEventFlowRow(flow));
  const selected =
    directFlows.find((flow) => String(flow.flow_version_id) === selectedId) ?? null;
  const [selectedDetailError, setSelectedDetailError] = useState<{ id: string; message: string } | null>(null);
  const selectedDetailErrorMessage = selectedDetailError?.id === selectedId ? selectedDetailError.message : null;
  useEffect(() => {
    if (!selectedId || selected?.definition !== undefined) return;
    const controller = new AbortController();
    void fetch(`/api/bot-flows/${encodeURIComponent(selectedId)}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw operatorLocalFailure(await responseError(response, requestError(response.status)));
        return response.json() as Promise<Row>;
      })
      .then((detail) => setFlows((current) => mergeCatalogDetail(current, detail, "flow_version_id")))
      .catch((problem) => { if (!isAbortError(problem)) setSelectedDetailError({ id: selectedId, message: operatorFailureMessage(problem, t("bot.errors.unavailable")) }); });
    return () => controller.abort();
  }, [requestError, selected?.definition, selectedId, t]);
  const loadMoreFlows = useCallback(async () => {
    if (!flowCursor || loadingMoreFlows) return;
    setLoadingMoreFlows(true);
    setFlowPaginationError(null);
    try {
      const page = await catalogData(`/api/bot-flows/catalog?limit=25&cursor=${encodeURIComponent(flowCursor)}`, requestError);
      flowPagesExtended.current = true;
      setFlows((current) => appendCatalogRows(current, page.items, "flow_version_id"));
      setFlowCursor(page.next_cursor);
    } catch {
      setFlowPaginationError(t("bot.flows.loadMoreFailed"));
    } finally {
      setLoadingMoreFlows(false);
    }
  }, [flowCursor, loadingMoreFlows, requestError, t]);
  const editorSourceId = editor?.sourceId;
  const editorSource = editorSourceId ? directFlows.find((flow) => String(flow.flow_version_id) === editorSourceId) : undefined;
  const editorStorageKey = editor?.storageKey;
  const editorMediaIds=editor?[...new Set(editor.definition.nodes.flatMap(node=>node.type==="send_media"&&node.assetId?[node.assetId]:[]))]:[];
  const editorMediaQuery=editorMediaIds.join(",");
  useEffect(()=>{if(!editorStorageKey)return;const controller=new AbortController();void fetch(mediaAssetCatalogPath(editorMediaQuery?editorMediaQuery.split(","):[]),{cache:"no-store",signal:controller.signal}).then(async response=>{if(!response.ok)throw operatorLocalFailure(await responseError(response,requestError(response.status)));return response.json() as Promise<BotMediaAsset[]>}).then(setMediaAssets).catch(problem=>{if(!isAbortError(problem))setError(operatorFailureMessage(problem, t("bot.errors.unavailable")))});return()=>controller.abort()},[editorMediaQuery,editorStorageKey,requestError,t,workspaceId]);
  const editorExecutions = useMemo(() => editorSourceId
    ? conversations.filter((row) => String(row.flow_version_id) === editorSourceId)
    : [], [conversations, editorSourceId]);
  const effectiveEditorExecutionId = editorExecutions.some((row) => String(row.id) === editorExecutionId)
    ? editorExecutionId
    : String(editorExecutions[0]?.id ?? "");
  useEffect(() => {
    if (!effectiveEditorExecutionId) return;
    const controller = new AbortController();
    void fetchBotConversationEventPage({ conversationId: effectiveEditorExecutionId, limit: 1, signal: controller.signal })
      .then((page) => setEditorOverlayResult({ executionId: effectiveEditorExecutionId, events: page.overlay_events, error: false }))
      .catch((problem) => {
        if (!isAbortError(problem)) setEditorOverlayResult({ executionId: effectiveEditorExecutionId, events: [], error: true });
      });
    return () => controller.abort();
  }, [effectiveEditorExecutionId, workspaceId]);
  const editorExecution = editorExecutions.find((row) => String(row.id) === effectiveEditorExecutionId);
  const editorOverlayLoading = Boolean(effectiveEditorExecutionId) && editorOverlayResult.executionId !== effectiveEditorExecutionId;
  const editorOverlayError = editorOverlayResult.executionId === effectiveEditorExecutionId && editorOverlayResult.error;
  const editorOverlays = useMemo(() => editorExecution
    ? workflowExecutionOverlays([{
        ...editorExecution,
        timeline: editorOverlayResult.executionId === effectiveEditorExecutionId ? editorOverlayResult.events : [],
      }])
    : {}, [editorExecution, editorOverlayResult, effectiveEditorExecutionId]);
  const mutationIntents = useRef(new Map<string,string>());
  const openEditor = useCallback((definition: BotFlowDefinition, sourceId?: string, recoveryKey = sourceId ?? "new") => {
    const storageKey = `wasalx:workflow-draft:${workspaceId}:${recoveryKey}`;
    const initialSnapshot = serializeWorkflowDraftRecovery(definition, emptyWorkflowPresentation());
    let recovered = definition;
    let presentation = emptyWorkflowPresentation();
    editorReturnFocus.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    try {
      const stored = window.localStorage.getItem(storageKey);
      if (stored) {
        ({ definition: recovered, presentation } = parseWorkflowDraftRecovery(JSON.parse(stored)));
        setNotice(t("bot.notice.recovered"));
      }
    } catch {
      forgetDraftRecovery(storageKey);
    }
    setEditor({ sourceId, definition: recovered, presentation, storageKey, initialSnapshot });
  }, [t, workspaceId]);
  const closeEditor = useCallback(() => {
    if (editor) forgetDraftRecovery(editor.storageKey);
    setEditor(null);
    window.requestAnimationFrame(() => editorReturnFocus.current?.focus({ preventScroll: true }));
  }, [editor]);
  useEffect(() => {
    if (!editorStorageKey) return;
    const frame = window.requestAnimationFrame(() => {
      const heading = document.getElementById("bot-flow-editor-title");
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [editorStorageKey]);
  const mutate = async (
    url: string,
    body: unknown,
    success: string,
    idempotent = false,
  ) => {
    const intent=JSON.stringify([url,body]);
    const idempotencyKey=idempotent?(mutationIntents.current.get(intent)??crypto.randomUUID()):null;
    if(idempotencyKey)mutationIntents.current.set(intent,idempotencyKey);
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
      if (!response.ok) throw operatorLocalFailure(await responseError(response, t("automation.common.requestFailed", { status: response.status })));
      if(idempotencyKey)mutationIntents.current.delete(intent);
      const result = await response.json().catch(() => null) as { id?: unknown } | null;
      lastCreatedId.current = typeof result?.id === "string" ? result.id : null;
      setNotice(success);
      await load(true);
      return true;
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("bot.errors.change")),
      );
      return false;
    } finally {
      setSaving(false);
    }
  };
  const uploadMediaAsset=useCallback(async(file:File,replacedAssetId?:string)=>{
    const contentSha256=await mediaUploadSha256(file);const intent=`media:${contentSha256}`;const operationKey=mutationIntents.current.get(intent)??crypto.randomUUID();mutationIntents.current.set(intent,operationKey);
    const response=await fetch("/api/bot-flows/media-assets",{method:"POST",headers:{...mutationHeaders,"idempotency-key":operationKey,"x-file-name":encodeURIComponent(file.name),"x-content-sha256":contentSha256,"content-type":file.type||"application/octet-stream"},body:file});
    if(!response.ok){if(response.status>=400&&response.status<500&&response.status!==408&&response.status!==429)mutationIntents.current.delete(intent);throw operatorLocalFailure(await responseError(response,t("bot.media.uploadFailed")))}
    const result=await response.json() as {id:string};const list=await fetch(mediaAssetCatalogPath(editorMediaQuery?editorMediaQuery.split(","):[],result.id,replacedAssetId),{cache:"no-store"});if(!list.ok)throw operatorLocalFailure(t("bot.media.uploadFailed"));
    const assets=await list.json() as BotMediaAsset[];setMediaAssets(assets);mutationIntents.current.delete(intent);return assets.find(asset=>asset.id===result.id)??null;
  },[editorMediaQuery,mutationHeaders,t]);
  const saveFlow = async () => {
    if (!editor) return;
    let definition: BotFlowDefinition;
    try {
      definition = parseBotFlow(editor.definition);
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("bot.errors.flowInvalid")),
      );
      return;
    }
    const url = editor.sourceId
      ? `/api/bot-flows/${encodeURIComponent(editor.sourceId)}/clone`
      : "/api/bot-flows";
    if (await mutate(
        url,
        definition,
        editor.sourceId
          ? t("bot.notice.newVersion")
          : t("bot.notice.created"),
        true,
      )) {
      forgetDraftRecovery(editor.storageKey);
      setEditor(null);
      // Select the draft that was just saved so it can be reviewed and activated.
      if (lastCreatedId.current) setSelectedId(lastCreatedId.current);
      window.requestAnimationFrame(() => editorReturnFocus.current?.focus({ preventScroll: true }));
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
    )
      setActivationTarget(null);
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
        t(state === "PAUSED" ? "bot.assignments.paused" : "bot.assignments.active"),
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
      setConversationPage((current) => appendBotConversationPage(current, page));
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
  const summary = {
    active: directFlows.filter((flow) => flow.state === "ACTIVE").length,
    assigned: assignments.filter((item) => item.state === "ACTIVE").length,
    actions: actions.filter((item) => item.state === "ACTIVE").length,
    human: conversations.filter(
      (item) => item.state === "HUMAN" || item.state === "HANDOFF_PENDING",
    ).length,
  };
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
    return <section className="panel settings-load-error" role="alert"><span>!</span><div><b>{t("bot.errors.unavailable")}</b><p>{error}</p><button className="button small" disabled={loading} onClick={() => void load()}>{t("automation.common.reload")}</button></div></section>;
  if (!loaded)
    return (
      <section
        className="panel bot-loading"
        aria-busy="true"
      >
        <p className="sr-only" role="status" aria-label={t("bot.loading")}>{t("bot.loading")}</p>
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
      </section>
    );
  return (
    <div className="bot-automation" dir={direction}>
      <section className="bot-command-bar" aria-label={t("bot.summary.label")}>
        <div>
          <strong>{formatNumber(summary.active, locale)}</strong>
          <span>{t("bot.summary.active")}</span>
        </div>
        <div>
          <strong>{formatNumber(summary.assigned, locale)}</strong>
          <span>{t(summary.assigned === 1 ? "bot.summary.assignedOne" : "bot.summary.assigned")}</span>
        </div>
        <div>
          <strong>{formatNumber(summary.actions, locale)}</strong>
          <span>{t("bot.summary.actions")}</span>
        </div>
        <div>
          <strong>{formatNumber(summary.human, locale)}</strong>
          <span>{t("bot.summary.human")}</span>
        </div>
        <p>
          {t("bot.summary.help")}
        </p>
      </section>
      <div
        className="tabs bot-tabs"
        role="tablist"
        tabIndex={-1}
        aria-label={t("bot.tabs.label")}
        onKeyDown={moveTab}
      >
        <button
          id="bot-tab-flows"
          role="tab"
          aria-controls="bot-panel-flows"
          aria-selected={tab === "flows"}
          tabIndex={tab === "flows" ? 0 : -1}
          className={tab === "flows" ? "active" : ""}
          onClick={() => selectTab("flows")}
        >
          {t("bot.tabs.flows")}
        </button>
        <button
          id="bot-tab-ticket-events"
          role="tab"
          aria-controls="bot-panel-ticket-events"
          aria-selected={tab === "ticket-events"}
          tabIndex={tab === "ticket-events" ? 0 : -1}
          className={tab === "ticket-events" ? "active" : ""}
          onClick={() => selectTab("ticket-events")}
        >
          {t("ticketEvent.workspace.tab")}
        </button>
        <button
          id="bot-tab-conversations"
          role="tab"
          aria-controls="bot-panel-conversations"
          aria-selected={tab === "conversations"}
          tabIndex={tab === "conversations" ? 0 : -1}
          className={tab === "conversations" ? "active" : ""}
          onClick={() => selectTab("conversations")}
        >
          {t("bot.tabs.conversations")}
        </button>
        <button
          id="bot-tab-assignments"
          role="tab"
          aria-controls="bot-panel-assignments"
          aria-selected={tab === "assignments"}
          tabIndex={tab === "assignments" ? 0 : -1}
          className={tab === "assignments" ? "active" : ""}
          onClick={() => selectTab("assignments")}
        >
          {t("bot.tabs.assignments")}
        </button>
      </div>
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
      {tab === "flows" || tab === "assignments" ? <NativeRoutingSync canWrite={canWrite} mutationHeaders={mutationHeaders} refreshKey={JSON.stringify([directFlows.map(row => [row.flow_version_id, row.revision, row.state]), assignments.map(row => [row.id, row.revision, row.state])])} /> : null}
      {tab === "flows" ? (
        <div
          id="bot-panel-flows"
          role="tabpanel"
          aria-labelledby="bot-tab-flows"
        >
          <Flows
            supportTeams={supportTeams}
            flows={directFlows}
            selected={selected}
            select={setSelectedId}
            canWrite={canWrite}
            actions={actions}
            assignments={assignments}
            connections={connections}
            start={openEditor}
            activate={(row: Row) => { setError(null); setActivationTarget(row); }}
            loadingDetail={Boolean(selected && selected.definition === undefined && !selectedDetailErrorMessage)}
            detailError={selectedDetailErrorMessage}
            retryDetail={() => { setFlows((current) => current.map((row) => String(row.flow_version_id) === selectedId ? { ...row, definition: undefined } : row)); setSelectedDetailError(null); }}
            nextCursor={flowCursor}
            loadingMore={loadingMoreFlows}
            paginationError={flowPaginationError}
            loadMore={loadMoreFlows}
          />
        </div>
      ) : null}
      <div
        id="bot-panel-ticket-events"
        role="tabpanel"
        aria-labelledby="bot-tab-ticket-events"
        hidden={tab !== "ticket-events"}
      >
        <TicketEventWorkflows
          key={workspaceId}
          active={tab === "ticket-events"}
          flows={flows}
          canWrite={canWrite}
          workspaceId={workspaceId}
          mutationHeaders={mutationHeaders}
          onFlow={rememberEventFlow}
          nextCursor={flowCursor}
          loadingMore={loadingMoreFlows}
          paginationError={flowPaginationError}
          loadMore={loadMoreFlows}
        />
      </div>
      {tab === "conversations" ? (
        <div
          id="bot-panel-conversations"
          role="tabpanel"
          aria-labelledby="bot-tab-conversations"
        >
          <Conversations
            openTicket={openTicket}
            workspaceId={workspaceId}
            mutationHeaders={mutationHeaders}
            rows={conversations}
            flows={directFlows}
            nextCursor={conversationCursor}
            loadingMore={loadingMoreConversations}
            paginationError={conversationPaginationError}
            paginationNotice={conversationPaginationNotice}
            loadMore={loadMoreConversations}
            canOperate={canOperate}
            saving={saving}
            mutate={mutate}
            confirm={(target: NonNullable<typeof commandTarget>) => { setError(null); setCommandTarget(target); }}
          />
        </div>
      ) : null}
      {tab === "assignments" ? (
        <div
          id="bot-panel-assignments"
          role="tabpanel"
          aria-labelledby="bot-tab-assignments"
        >
          <Assignments
            rows={assignments}
            flows={directFlows}
            connections={connections}
            canWrite={canWrite}
            saving={saving}
            mutate={mutate}
            supportTeams={supportTeams}
            confirmState={(row: Row) => { setError(null); setAssignmentTarget(row); }}
            error={error}
          />
        </div>
      ) : null}
      {editor ? (
        <FlowEditor
          value={editor.definition}
          setValue={(update) =>
            setEditor((current) =>
              current ? { ...current, definition: typeof update === "function" ? update(current.definition) : update } : null,
            )
          }
          presentation={editor.presentation}
          setPresentation={(update) =>
            setEditor((current) => current ? {
              ...current,
              presentation: typeof update === "function" ? update(current.presentation) : update,
            } : null)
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
          publish={editorSource?.state === "DRAFT" ? () => { setError(null); setActivationTarget(editorSource); } : undefined}
          saving={saving}
          storageKey={editor.storageKey}
          initialSnapshot={editor.initialSnapshot}
        />
      ) : null}
      {activationTarget ? (
        <ModalDialog
          close={() => setActivationTarget(null)}
          className="modal-backdrop"
          aria-labelledby="bot-activate-title"
        >
          <div className="modal bot-confirm">
            <div>
              <h2 id="bot-activate-title">
                {t("bot.activation.title", { version: formatNumber(Number(activationTarget.version), locale) })}
              </h2>
              <p>
                {t("bot.activation.description")}
              </p>
              {error ? <p className="bot-inline-error" role="alert">{error}</p> : null}
            </div>
            <span>
              <button
                data-modal-initial-focus
                className="button secondary"
                onClick={() => setActivationTarget(null)}
              >
                {t("automation.common.cancel")}
              </button>
              <button
                className="button primary"
                disabled={saving}
                onClick={() => void activate()}
              >
                {t(saving ? "bot.activation.activating" : "bot.activation.confirm")}
              </button>
            </span>
          </div>
        </ModalDialog>
      ) : null}
      {commandTarget ? (
        <ModalDialog
          close={() => setCommandTarget(null)}
          className="modal-backdrop"
          aria-labelledby="bot-command-title"
        >
          <div className="modal bot-confirm">
            <div>
              <h2 id="bot-command-title">
                {commandTarget.action === "RESUME_BOT"
                  ? t("bot.command.resumeTitle")
                  : commandTarget.action === "RETRY_ACTION"
                    ? t("bot.command.retryTitle")
                    : commandTarget.action === "HANDOFF_TO_HUMAN"
                      ? t("bot.command.handoffTitle")
                      : t("bot.command.closeTitle")}
              </h2>
              <p>
                {commandTarget.action === "RESUME_BOT"
                  ? t("bot.command.resumeHelp")
                  : commandTarget.action === "RETRY_ACTION"
                    ? t("bot.command.retryHelp")
                    : commandTarget.action === "HANDOFF_TO_HUMAN"
                      ? t("bot.command.handoffHelp")
                      : t("bot.command.closeHelp")}
              </p>
              {error ? <p className="bot-inline-error" role="alert">{error}</p> : null}
            </div>
            <span>
              <button
                data-modal-initial-focus
                className="button secondary"
                onClick={() => setCommandTarget(null)}
              >
                {t("automation.common.cancel")}
              </button>
              <button
                className="button primary"
                disabled={saving}
                onClick={() => void confirmCommand()}
              >
                {saving
                  ? t("bot.command.saving")
                  : commandTarget.action === "RESUME_BOT"
                    ? t("bot.command.resume")
                    : commandTarget.action === "RETRY_ACTION"
                      ? t("bot.command.retry")
                      : commandTarget.action === "HANDOFF_TO_HUMAN"
                        ? t("bot.command.handoff")
                        : t("bot.command.close")}
              </button>
            </span>
          </div>
        </ModalDialog>
      ) : null}
      {assignmentTarget ? (
        <ModalDialog
          close={() => setAssignmentTarget(null)}
          className="modal-backdrop"
          aria-labelledby="bot-assignment-state-title"
        >
          <div className="modal bot-confirm">
            <div>
              <h2 id="bot-assignment-state-title">
                {t(assignmentTarget.state === "ACTIVE" ? "bot.assignments.pause" : "bot.assignments.resume")} · {String(assignmentTarget.connection_name)}
              </h2>
              <p>
                {t(assignmentTarget.state === "ACTIVE" ? "bot.assignments.paused" : "bot.assignments.active")}
              </p>
              {error ? <p className="bot-inline-error" role="alert">{error}</p> : null}
            </div>
            <span>
              <button
                data-modal-initial-focus
                className="button secondary"
                onClick={() => setAssignmentTarget(null)}
              >
                {t("automation.common.cancel")}
              </button>
              <button
                className="button primary"
                disabled={saving}
                onClick={() => void confirmAssignmentState()}
              >
                {t(assignmentTarget.state === "ACTIVE" ? "bot.assignments.pause" : "bot.assignments.resume")}
              </button>
            </span>
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}

function Flows({
  flows,
  selected,
  select,
  canWrite,
  actions,
  supportTeams,
  assignments,
  connections,
  start,
  activate,
  loadingDetail,
  detailError,
  retryDetail,
  nextCursor,
  loadingMore,
  paginationError,
  loadMore,
}: {
  flows: Row[];
  selected: Row | null;
  select: (id: string) => void;
  canWrite: boolean;
  actions: Row[];
  supportTeams: SupportTeam[];
  assignments: Row[];
  connections: Row[];
  start: (flow: BotFlowDefinition, sourceId?: string, recoveryKey?: string) => void;
  activate: (row: Row) => void;
  loadingDetail: boolean;
  detailError: string | null;
  retryDetail: () => void;
  nextCursor: string | null;
  loadingMore: boolean;
  paginationError: string | null;
  loadMore: () => void;
}) {
  const { locale, t } = useI18n();
  const [starter, setStarter] = useState("support");
  return (
    <div className="bot-workspace">
      <aside className="panel bot-version-list">
        <div className="panel-heading">
          <div>
            <h2>{t("bot.flows.title")}</h2>
            <p>{t("bot.flows.help")}</p>
          </div>
          {canWrite ? (
            <button
              className="button primary small"
              onClick={() => start({ ...starters(t)[starter], keepOpenPolicy: defaultBotKeepOpenPolicy() }, undefined, `new:${starter}`)}
            >
              {t("bot.flows.new")}
            </button>
          ) : (
            <span className="tag">{t("automation.common.readOnly")}</span>
          )}
        </div>
        {canWrite ? (
          <label className="bot-starter">
            {t("bot.flows.starter")}
            <select
              value={starter}
              onChange={(event) => setStarter(event.target.value)}
            >
              <option value="support">{t("bot.flows.supportMenu")}</option>
              <option value="lookup">{t("bot.flows.externalLookup")}</option>
              <option value="handoff">{t("bot.flows.humanHandoff")}</option>
            </select>
          </label>
        ) : null}
        <div>
          {flows.length ? (
            flows.map((flow) => (
              <button
                key={String(flow.flow_version_id)}
                className={
                  String(flow.flow_version_id) ===
                  String(selected?.flow_version_id)
                    ? "selected"
                    : ""
                }
                type="button"
                aria-pressed={String(flow.flow_version_id) === String(selected?.flow_version_id)}
                onClick={() => select(String(flow.flow_version_id))}
              >
                <span>
                  <b>{String(flow.name)}</b>
                  <small>
                    {t("bot.flows.versionSummary", { version: formatNumber(Number(flow.version), locale), assignments: formatNumber(Number(flow.assignment_count), locale) })}
                  </small>
                </span>
                <State value={flow.state} />
              </button>
            ))
          ) : (
            <EmptyState
              title={t("bot.flows.emptyTitle")}
              body={t("bot.flows.emptyBody")}
            />
          )}
        </div>
        {paginationError ? <p className="bot-inline-error" role="alert">{paginationError}</p> : null}
        {nextCursor ? <button type="button" className="routing-version-toggle" disabled={loadingMore} onClick={loadMore}>{t(loadingMore ? "bot.flows.loadingMore" : "bot.flows.loadMore")}</button> : null}
      </aside>
      {loadingDetail ? (
        <section className="panel bot-loading" aria-busy="true"><p className="sr-only" role="status" aria-label={t("bot.flows.loadingDetail")}>{t("bot.flows.loadingDetail")}</p><span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" /></section>
      ) : detailError ? (
        <section className="panel settings-load-error" role="alert"><span>!</span><div><b>{t("bot.flows.detailUnavailable")}</b><p>{detailError}</p><button className="button small" onClick={retryDetail}>{t("automation.common.reload")}</button></div></section>
      ) : selected?.definition !== undefined ? (
          <FlowDetail
            supportTeams={supportTeams}
            row={selected}
            versions={flows.filter((flow) => String(flow.family_id) === String(selected.family_id))}
          canWrite={canWrite}
          actions={actions}
          assignments={assignments}
          connections={connections}
          clone={() =>
            start(
              parseBotFlow(selected.definition),
              String(selected.flow_version_id),
            )
          }
          activate={() => activate(selected)}
        />
      ) : (
        <section className="panel">
          <EmptyState
            title={t("bot.flows.chooseTitle")}
            body={t("bot.flows.chooseBody")}
          />
        </section>
      )}
    </div>
  );
}

function FlowDetail({
  row,
  versions,
  canWrite,
  actions,
  supportTeams,
  assignments,
  connections,
  clone,
  activate,
}: {
  row: Row;
  versions: Row[];
  canWrite: boolean;
  actions: Row[];
  supportTeams: SupportTeam[];
  assignments: Row[];
  connections: Row[];
  clone: () => void;
  activate: () => void;
}) {
  const { locale, t } = useI18n();
  const comparable = versions.filter((version) => String(version.flow_version_id) !== String(row.flow_version_id));
  const [comparisonId, setComparisonId] = useState("");
  const effectiveComparisonId = comparable.some((version) => String(version.flow_version_id) === comparisonId)
    ? comparisonId
    : String(comparable[0]?.flow_version_id ?? "");
  const [comparisonDetail, setComparisonDetail] = useState<{ id: string; row: Row } | null>(null);
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  const comparisonSummary = comparable.find((version) => String(version.flow_version_id) === effectiveComparisonId);
  useEffect(() => {
    if (!effectiveComparisonId || comparisonSummary?.definition !== undefined) return;
    const controller = new AbortController();
    void fetch(`/api/bot-flows/${encodeURIComponent(effectiveComparisonId)}`, { cache: "no-store", signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<Row> : Promise.reject(new Error()))
      .then((row) => { setComparisonDetail({ id: effectiveComparisonId, row }); setComparisonError(null); })
      .catch((problem) => { if (!isAbortError(problem)) setComparisonError(effectiveComparisonId); });
    return () => controller.abort();
  }, [comparisonSummary?.definition, effectiveComparisonId]);
  let definition: BotFlowDefinition | null = null;
  let parseError = "";
  try {
    definition = parseBotFlow(row.definition);
  } catch {
    parseError = t("bot.flow.invalid");
  }
  const comparisonRow = comparisonSummary?.definition !== undefined
    ? comparisonSummary
    : comparisonDetail?.id === effectiveComparisonId
      ? comparisonDetail.row
      : null;
  const comparisonLoading = Boolean(effectiveComparisonId && !comparisonRow && comparisonError !== effectiveComparisonId);
  let comparison: ReturnType<typeof compareWorkflowDefinitions> | null = null;
  let comparisonDefinition: BotFlowDefinition | null = null;
  if (definition && comparisonRow) try {
    comparisonDefinition = parseBotFlow(comparisonRow.definition);
    comparison = compareWorkflowDefinitions(comparisonRow.definition, definition);
  } catch {
    comparison = null;
  }
  const assignedConnectionIds = new Set(
    assignments
      .filter((assignment) =>
        assignment.state === "ACTIVE" &&
        String(assignment.flow_family_id) === String(row.family_id),
      )
      .map((assignment) => String(assignment.connection_id)),
  );
  const providers = [
    ...new Set(
      connections
        .filter((connection) =>
          connection.state === "WORKING" && assignedConnectionIds.has(String(connection.id)),
        )
        .map((connection) => String(connection.provider).toLowerCase())
        .filter((value) => value === "waha" || value === "meta"),
    ),
  ] as Array<"waha" | "meta">;
  return (
    <section className="panel bot-flow-detail">
      <div className="panel-heading">
        <div>
          <h2>
            {t("bot.flow.title", { name: String(row.name), version: formatNumber(Number(row.version), locale) })}
          </h2>
          <p>{statusLabel(row.state, t)}</p>
        </div>
        {canWrite ? (
          <div className="bot-heading-actions">
            <button className="button secondary small" disabled={!definition} onClick={clone}>
              {t(row.state === "RETIRED" ? "bot.flow.restore" : "bot.flow.clone")}
            </button>
            {row.state === "DRAFT" ? (
              <button className="button primary small" onClick={activate}>
                {t("bot.flow.review")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {parseError ? (
        <div className="settings-feedback error" role="alert">
          <span>!</span>
          <p>{parseError}</p>
        </div>
      ) : definition ? (
        <>
          <div className="bot-capabilities">
            <h3>{t("bot.flow.behavior")}</h3>
            <p><span>{t("bot.flow.engineNotice")}</span></p>
            <p><b>{t("bot.keepOpen.title")}</b><span>{keepOpenPolicySummary(definition, locale, t)}</span></p>
            {(["welcomeResendMinutes", "mainMenuNodeId", "entryCommands"] as const).map(field => <p key={field}>
              <b>{t(`bot.comparison.setting.${field}`)}</b><span>{comparisonSettingValue(field, "", definition, locale, t)}</span>
            </p>)}
            {providers.length ? (
              providers.map((provider) => {
                const capability = directMessageCapabilities(provider);
                return (
                  <p key={provider}>
                    <b>
                      {provider === "waha"
                        ? t("bot.flow.linked")
                        : t("bot.flow.official")}
                    </b>
                    <span>
                      {t("bot.flow.capability", { choices: t(capability.choices === "NUMBERED_TEXT" ? "bot.flow.numberedText" : "bot.flow.buttons"), forms: t(capability.metaFlows ? "bot.flow.formsAvailable" : "bot.flow.formsUnavailable"), templates: t(capability.templates ? "bot.flow.templatesAvailable" : "bot.flow.templatesUnavailable") })}
                    </span>
                  </p>
                );
              })
            ) : (
              <p>
                <span>
                  {t("bot.flow.assignHelp")}
                </span>
              </p>
            )}
          </div>
          <div className="bot-capabilities">
            <h3>{t("bot.comparison.title")}</h3>
            <p><span>{t("bot.comparison.help")}</span></p>
            {comparable.length ? (
              <label className="bot-starter">
                {t("bot.comparison.compareWith")}
                <select value={effectiveComparisonId} onChange={(event) => setComparisonId(event.target.value)}>
                  {comparable.map((version) => <option key={String(version.flow_version_id)} value={String(version.flow_version_id)}>
                    {t("bot.comparison.versionOption", { version: formatNumber(Number(version.version), locale), state: statusLabel(version.state, t) })}
                  </option>)}
                </select>
              </label>
            ) : <p><span>{t("bot.comparison.noOtherVersion")}</span></p>}
            {comparisonLoading ? <p role="status"><span>{t("bot.comparison.loading")}</span></p> : comparison ? <WorkflowComparison supportTeams={supportTeams} comparison={comparison} beforeDefinition={comparisonDefinition} afterDefinition={definition} locale={locale} t={t} /> : comparisonError === effectiveComparisonId || comparisonRow ? <p role="alert"><span>{t("bot.comparison.unavailable")}</span></p> : null}
          </div>
          <ol className="bot-node-list">
            {definition.nodes.map((node, index) => (
              <li key={node.id}>
                <span>{formatNumber(index + 1, locale)}</span>
                <div>
                  <b>{nodeTitle(node.type, t)}</b>
                  <p>{nodeDescription(node, locale, t, supportTeams, definition.nodes)}</p>
                </div>
              </li>
            ))}
          </ol>
          {canWrite ? (
            <details className="routing-raw">
              <summary>{t("bot.flow.schema.title")}</summary>
              <p>{t("bot.flow.schema.help")}</p>
              <pre dir="ltr" aria-label={t("bot.flow.schema.label")}><code>{JSON.stringify(definition, null, 2)}</code></pre>
            </details>
          ) : null}
          <FlowSimulator key={String(row.flow_version_id)} definition={definition} actions={actions} supportTeams={supportTeams} />
        </>
      ) : null}
    </section>
  );
}

function WorkflowComparison({
  comparison,
  supportTeams,
  beforeDefinition,
  afterDefinition,
  locale,
  t,
}: {
  comparison: ReturnType<typeof compareWorkflowDefinitions>;
  supportTeams: SupportTeam[];
  beforeDefinition: BotFlowDefinition | null;
  afterDefinition: BotFlowDefinition;
  locale: ReturnType<typeof useI18n>["locale"];
  t: ReturnType<typeof useI18n>["t"];
}) {
  const changedNodes = comparison.nodes.filter((node) => node.kind !== "unchanged");
  const totalChanges = comparison.summary.added + comparison.summary.removed + comparison.summary.changed;
  return <>
    <p><span>{totalChanges
      ? t("bot.comparison.summary", {
          added: formatNumber(comparison.summary.added, locale),
          removed: formatNumber(comparison.summary.removed, locale),
          changed: formatNumber(comparison.summary.changed, locale),
        })
      : t("bot.comparison.identical")}</span></p>
    {comparison.settings.length || changedNodes.length ? <ol className="bot-node-list">
      {comparison.settings.map((setting, index) => <li key={setting.field}>
        <span>{formatNumber(index + 1, locale)}</span>
        <div><b>{t(`bot.comparison.setting.${setting.field}`)}</b><p><bdi>{comparisonSettingValue(setting.field, setting.before, beforeDefinition, locale, t)}</bdi> <span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span> <bdi>{comparisonSettingValue(setting.field, setting.after, afterDefinition, locale, t)}</bdi></p></div>
      </li>)}
      {changedNodes.map((change, index) => {
        const node = change.after ?? change.before!;
        const before = change.before ? nodeDescription(change.before, locale, t, supportTeams, beforeDefinition?.nodes) : "";
        const after = change.after ? nodeDescription(change.after, locale, t, supportTeams, afterDefinition.nodes) : "";
        return <li key={change.id}>
          <span>{formatNumber(comparison.settings.length + index + 1, locale)}</span>
          <div>
            <b>{t(`bot.comparison.${change.kind}`)} · {nodeTitle(node.type, t)}</b>
            <p>{change.kind === "added" ? <bdi>{after}</bdi> : change.kind === "removed" ? <bdi>{before}</bdi> : <><bdi>{before}</bdi> <span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span> <bdi>{after}</bdi></>}</p>
          </div>
        </li>;
      })}
    </ol> : null}
  </>;
}

async function botData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const [flowsResponse, actions, assignmentsResponse, conversations] =
    await Promise.all([
      fetch("/api/bot-flows/catalog?limit=25", { cache: "no-store", signal }),
      workflowActions(requestError, signal),
      fetch("/api/bot-flows/assignments", { cache: "no-store", signal }),
      fetchBotConversationPage({ signal }),
    ]);
  const responses = [flowsResponse, assignmentsResponse];
  for (const response of responses) {
    if (!response.ok)
      throw operatorLocalFailure(await responseError(response, requestError(response.status)));
  }
  const [flows, assignments] = await Promise.all([
    flowsResponse.json() as Promise<CatalogPage>,
    assignmentsResponse.json() as Promise<Row[]>,
  ]);
  return [flows, actions, assignments, conversations] as const;
}

async function workflowActions(requestError: (status: number) => string, signal?: AbortSignal): Promise<CatalogPage> {
  const path = "/api/bot-flows/actions/catalog?limit=100";
  let page = await catalogData(path, requestError, signal);
  const items = new Map(page.items.map(row => [String(row.id), row]));
  const cursors = new Set<string>();
  while (page.next_cursor) {
    if (cursors.has(page.next_cursor)) throw new Error("The service repeated an action catalog cursor");
    cursors.add(page.next_cursor);
    page = await catalogData(path + "&cursor=" + encodeURIComponent(page.next_cursor), requestError, signal);
    for (const row of page.items) items.set(String(row.id), row);
  }
  return { items: [...items.values()], next_cursor: null };
}

async function catalogData(url: string, requestError: (status: number) => string, signal?: AbortSignal) {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw operatorLocalFailure(await responseError(response, requestError(response.status)));
  return await response.json() as CatalogPage;
}

function appendCatalogRows(current: Row[], incoming: Row[], key: string) {
  const rows = new Map(current.map((row) => [String(row[key]), row]));
  for (const row of incoming) rows.set(String(row[key]), row);
  return [...rows.values()];
}

function refreshCatalogRows(current: Row[], incoming: Row[], extended: boolean, key: string) {
  if (!extended) return incoming.map((row) => {
    const existing = current.find((item) => String(item[key]) === String(row[key]));
    return existing?.definition === undefined ? row : { ...row, definition: existing.definition };
  });
  const refreshed = new Map(incoming.map((row) => [String(row[key]), row]));
  return current.map((row) => {
    const replacement = refreshed.get(String(row[key]));
    if (!replacement) return row;
    refreshed.delete(String(row[key]));
    return row.definition === undefined ? replacement : { ...replacement, definition: row.definition };
  }).concat([...refreshed.values()]);
}

function mergeCatalogDetail(current: Row[], detail: Row, key: string) {
  return current.map((row) => String(row[key]) === String(detail[key]) ? { ...row, ...detail } : row);
}

async function supportTeamData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const response = await fetch("/api/zammad/routing-catalogs", {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw operatorLocalFailure(await responseError(response, requestError(response.status)));
  const catalog = await response.json() as { groups?: SupportTeam[]; owners?: SupportOwner[] };
  return { teams: (catalog.groups ?? []).filter((team) => team.active && team.serviceIdentityCanCreate), owners: catalog.owners ?? [] };
}

function Conversations({
  workspaceId,
  openTicket,
  mutationHeaders,
  rows,
  flows,
  nextCursor,
  loadingMore,
  paginationError,
  paginationNotice,
  loadMore,
  canOperate,
  saving,
  mutate,
  confirm,
}: {
  workspaceId: string;
  openTicket?: (ticket: string) => void;
  mutationHeaders: Record<string, string>;
  rows: Row[];
  flows: Row[];
  nextCursor: string | null;
  loadingMore: boolean;
  paginationError: string | null;
  paginationNotice: string | null;
  loadMore: () => Promise<void>;
  canOperate: boolean;
  saving: boolean;
  mutate: (
    url: string,
    body: unknown,
    success: string,
    idempotent?: boolean,
  ) => Promise<boolean>;
  confirm: (target: {
    row: Row;
    action: "RESUME_BOT" | "RETRY_ACTION" | "HANDOFF_TO_HUMAN" | "CLOSE";
  }) => void;
}) {
  const { locale, t } = useI18n();
  const [executionTarget, setExecutionTarget] = useState<Row | null>(null);
  const [eventPage, setEventPage] = useState<BotConversationEventPage>({ items: [], next_cursor: null, overlay_events: [] });
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsLoadingMore, setEventsLoadingMore] = useState(false);
  const [eventsError, setEventsError] = useState(false);
  const [eventsMoreError, setEventsMoreError] = useState(false);
  const eventPagesExtended = useRef(false);
  const eventController = useRef<AbortController | null>(null);
  const activeExecutionId = useRef("");
  const activeExecutionVersion = useRef("");
  const [executionFlow, setExecutionFlow] = useState<Row | null>(null);
  const executionId = String(executionTarget?.id ?? "");
  const currentExecutionTarget = rows.find((row) => String(row.id) === executionId) ?? executionTarget;
  const executionDefinition = currentExecutionTarget
    ? flowDefinition(executionFlow && executionFlow.flow_version_id === currentExecutionTarget.flow_version_id
      ? executionFlow.definition
      : flows.find((flow) => String(flow.flow_version_id) === String(currentExecutionTarget.flow_version_id))?.definition)
    : null;
  const loadEvents = useCallback(async (
    conversationId: string,
    cursor?: string,
    mode: "open" | "refresh" | "append" = "open",
    signal?: AbortSignal,
  ) => {
    if (!conversationId) return;
    const controller = signal ? null : new AbortController();
    if (controller) {
      eventController.current?.abort();
      eventController.current = controller;
    }
    if (mode === "append") setEventsLoadingMore(true);
    else if (mode === "open") setEventsLoading(true);
    if (mode === "open") setEventsError(false);
    if (mode === "append") setEventsMoreError(false);
    try {
      const requestSignal = signal ?? controller!.signal;
      const requestedVersion = activeExecutionVersion.current;
      const [page, detail] = await Promise.all([
        fetchBotConversationEventPage({ conversationId, cursor, signal: requestSignal }),
        mode === "open" ? fetch(`/api/bot-flows/${encodeURIComponent(requestedVersion)}`, { cache: "no-store", signal: requestSignal })
          .then(async response => {
            if (!response.ok) throw new Error("Execution workflow unavailable");
            const detail = await response.json() as Row;
            if (String(detail.flow_version_id) !== requestedVersion || !flowDefinition(detail.definition)) throw new Error("Execution workflow unavailable");
            return detail;
          }) : Promise.resolve(null),
      ]);
      if (requestSignal.aborted || activeExecutionId.current !== conversationId) return;
      if (detail) setExecutionFlow(detail);
      setEventPage((current) => mode === "append"
        ? appendBotConversationEventPage(current, page)
        : refreshBotConversationEventPage(current, page, mode === "refresh" && eventPagesExtended.current));
    } catch (problem) {
      if (!(signal ?? controller?.signal)?.aborted && activeExecutionId.current === conversationId && !isAbortError(problem)) {
        if (mode === "open") setEventsError(true);
        else if (mode === "append") setEventsMoreError(true);
      }
    } finally {
      if (!signal && eventController.current === controller) eventController.current = null;
      if (!(signal ?? controller?.signal)?.aborted && activeExecutionId.current === conversationId) {
        if (mode === "append") setEventsLoadingMore(false);
        else if (mode === "open") setEventsLoading(false);
      }
    }
  }, []);
  useEffect(() => () => {
    activeExecutionId.current = "";
    eventController.current?.abort();
  }, []);
  useVisibleRefresh(
    (signal) => executionId ? loadEvents(executionId, undefined, "refresh", signal) : undefined,
    Boolean(executionId) && !eventsLoading && !eventsLoadingMore,
  );
  const openExecution = (row: Row) => {
    eventController.current?.abort();
    activeExecutionId.current = String(row.id);
    activeExecutionVersion.current = String(row.flow_version_id);
    setExecutionFlow(null);
    eventPagesExtended.current = false;
    setEventPage({ items: [], next_cursor: null, overlay_events: [] });
    setExecutionTarget(row);
    setEventsMoreError(false);
    void loadEvents(String(row.id));
  };
  const closeExecution = () => {
    eventController.current?.abort();
    eventController.current = null;
    activeExecutionId.current = "";
    setExecutionTarget(null);
    setExecutionFlow(null);
    setEventsError(false);
    setEventsMoreError(false);
  };
  return (
    <section className="panel bot-conversations">
      <div className="panel-heading">
        <div>
          <h2>{t("bot.conversations.title")}</h2>
          <p>{t("bot.conversations.help")}</p>
        </div>
        {canOperate ? (
          <span className="tag">{t("bot.conversations.operator")}</span>
        ) : (
          <span className="tag">{t("automation.common.readOnly")}</span>
        )}
      </div>
      {rows.length ? (
        <>
          <div className="bot-conversation-list">
            {rows.map((row) => {
              const ticketNumber = openTicket ? botConversationTicketNumber(row.zammad_ticket_number) : null;
              const failed =
                row.state === "HANDOFF_PENDING" &&
                row.handoff_state === "FAILED_TERMINAL";
              const retryable = failed || (row.state === "HANDOFF_PENDING" && row.handoff_state === "FAILED_RETRYABLE");
              const unknown =
                row.state === "ACTION_PENDING" &&
                row.action_state === "OUTCOME_UNKNOWN";
              const operable = row.state === "HUMAN" || failed || unknown;
              const retry = () =>
                mutate(
                  `/api/bot-flows/conversations/${encodeURIComponent(String(row.id))}/command`,
                  {
                    action: "RETRY_HANDOFF",
                    expectedFencingToken: Number(row.fencing_token),
                  },
                  t("bot.conversations.retryNotice"),
                  true,
                );
              return (
              <article key={String(row.id)}>
                <header>
                  <div>
                    <b>
                      {t("bot.conversations.case", { ticket: isolate(`#${String(row.zammad_ticket_number ?? t("bot.conversations.pending"))}`) })}
                    </b>
                    <small>
                      {String(row.connection_name)} · {String(row.flow_name)} {t("bot.versionShort", { version: formatNumber(Number(row.version), locale) })}
                    </small>
                  </div>
                  <State value={row.state} />
                </header>
                <dl>
                  <div>
                    <dt>{t("bot.conversations.lastActivity")}</dt>
                    <dd>{formatTime(row.last_activity_at, locale, t)}</dd>
                  </div>
                  <div>
                    <dt>{t("bot.conversations.steps")}</dt>
                    <dd>{formatNumber(Number(row.step_count), locale)}</dd>
                  </div>
                  <div>
                    <dt>{t("bot.conversations.handoff")}</dt>
                    <dd>
                      {row.handoff_state ? statusLabel(row.handoff_state, t) : t("bot.conversations.notRequested")}
                    </dd>
                  </div>
                </dl>
                {row.handoff_safe_error ? (
                  <p className="bot-inline-error">
                    {t("bot.conversations.handoffFailed")}
                  </p>
                ) : null}
                {unknown ? (
                  <p className="bot-inline-error">
                    {t("bot.conversations.unknownAction")}
                  </p>
                ) : null}
                {canOperate && (operable || retryable) ? (
                  <div className="bot-conversation-actions">
                    {retryable ? (
                      <button
                        className="button primary small"
                        disabled={saving}
                        onClick={() => void retry()}
                      >
                        {t("bot.conversations.retryHandoff")}
                      </button>
                    ) : null}
                    {unknown ? (
                      <button
                        className="button primary small"
                        disabled={saving}
                        onClick={() => confirm({ row, action: "RETRY_ACTION" })}
                      >
                        {t("bot.command.retry")}
                      </button>
                    ) : null}
                    {unknown ? (
                      <button
                        className="button secondary small"
                        disabled={saving}
                        onClick={() =>
                          confirm({ row, action: "HANDOFF_TO_HUMAN" })
                        }
                      >
                        {t("bot.command.handoff")}
                      </button>
                    ) : null}
                    {operable && !unknown ? (
                      <button
                        className="button secondary small"
                        disabled={saving}
                        onClick={() => confirm({ row, action: "RESUME_BOT" })}
                      >
                        {t("bot.command.resume")}
                      </button>
                    ) : null}
                    {operable ? <button
                      className="button secondary small"
                      disabled={saving}
                      onClick={() => confirm({ row, action: "CLOSE" })}
                    >
                      {t("bot.command.close")}
                    </button> : null}
                  </div>
                ) : null}
                <div className="bot-conversation-actions">
                  {ticketNumber ? <a
                    className="button secondary small"
                    href={`/app?view=inbox&ticket=${encodeURIComponent(ticketNumber)}`}
                    onClick={event => {
                      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      openTicket?.(ticketNumber);
                    }}
                  >{t("cases.action.open", { ticket: isolate(`#${ticketNumber}`) })}</a> : null}
                  <button type="button" className="button secondary small" onClick={() => openExecution(row)}>
                    {t("bot.conversations.viewExecution")}
                  </button>
                  {row.connection_provider === "META" ? <MetaThreadControl conversationId={String(row.id)} connectionId={String(row.connection_id)} workspaceId={workspaceId} label={`${String(row.connection_name)} · ${t("bot.conversations.case", { ticket: isolate(`#${String(row.zammad_ticket_number ?? t("bot.conversations.pending"))}`) })}`} mutationHeaders={mutationHeaders} /> : null}
                </div>
              </article>
            );
            })}
          </div>
          {paginationError ? (
            <p className="bot-conversation-pagination-error" role="alert">
              {paginationError}
            </p>
          ) : null}
          {nextCursor ? (
            <div className="bot-conversation-pagination">
              <button
                type="button"
                className="button secondary"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {t(
                  loadingMore
                    ? "bot.conversations.loadingMore"
                    : "bot.conversations.loadMore",
                )}
              </button>
            </div>
          ) : null}
          <p className="sr-only" role="status" aria-live="polite">
            {paginationNotice}
          </p>
        </>
      ) : (
        <EmptyState
          title={t("bot.conversations.emptyTitle")}
          body={t("bot.conversations.emptyBody")}
        />
      )}
      {currentExecutionTarget ? <ModalDialog close={closeExecution} className="modal-backdrop" aria-labelledby="bot-execution-title">
        <div className="modal">
          <div className="modal-head">
            <div><h2 id="bot-execution-title">{t("bot.conversations.executionTitle", { ticket: isolate(`#${String(currentExecutionTarget.zammad_ticket_number ?? t("bot.conversations.pending"))}`) })}</h2><p>{t("bot.conversations.executionHelp")}</p></div>
            <button type="button" aria-label={t("bot.conversations.closeExecution")} onClick={closeExecution}>{t("bot.conversations.close")}</button>
          </div>
          {eventsLoading ? <section className="bot-loading" aria-busy="true"><p className="sr-only" role="status" aria-label={t("bot.conversations.loadingExecution")}>{t("bot.conversations.loadingExecution")}</p><span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" /></section>
          : eventsError ? <div className="settings-feedback error" role="alert"><span>!</span><p>{t("bot.conversations.executionFailed")}</p><button type="button" className="button small" onClick={() => void loadEvents(executionId)}>{t("automation.common.reload")}</button></div>
          : eventPage.items.length ? <ol className="bot-node-list">
              {[...eventPage.items].reverse().map((event, index) => <li key={event.id}>
                <span>{formatNumber(index + 1, locale)}</span>
                <div><b>{workflowEventLabel(event.kind, t)}</b><p>{workflowStepLabel(event.from, executionDefinition, "start", locale, t)} <span className="reading-arrow" aria-hidden="true"><MarketingIcon name="arrow" /></span> {workflowStepLabel(event.to, executionDefinition, "end", locale, t)} · {formatTime(event.at, locale, t)}</p></div>
              </li>)}
            </ol>
          : <EmptyState title={t("bot.conversations.noTimeline")} body={t("bot.conversations.noTimelineHelp")} />}
          <div className="modal-actions">
            {eventsMoreError ? <p className="settings-feedback error" role="alert">{t("bot.conversations.olderEventsFailed")}</p> : null}
            {eventPage.next_cursor ? <button type="button" className="button secondary" disabled={eventsLoadingMore} onClick={() => {
              eventPagesExtended.current = true;
              void loadEvents(executionId, eventPage.next_cursor!, "append");
            }}>{t(eventsLoadingMore ? "bot.conversations.loadingOlderEvents" : "bot.conversations.loadOlderEvents")}</button> : null}
            <button type="button" className="button secondary" onClick={closeExecution}>{t("bot.conversations.close")}</button>
          </div>
        </div>
      </ModalDialog> : null}
    </section>
  );
}

function Assignments({
  rows,
  flows,
  connections,
  canWrite,
  saving,
  mutate,
  supportTeams,
  confirmState,
  error,
}: {
  rows: Row[];
  flows: Row[];
  connections: Row[];
  canWrite: boolean;
  saving: boolean;
  error: string | null;
  mutate: (
    url: string,
    body: unknown,
    success: string,
    idempotent?: boolean,
  ) => Promise<boolean>;
  supportTeams: SupportTeam[];
  confirmState: (row: Row) => void;
}) {
  const { locale, t } = useI18n();
  const activeFamilies = flows.filter((flow) => flow.state === "ACTIVE");
  const assignedConnectionIds = new Set(
    rows.filter((row) => row.state === "ACTIVE").map((row) => String(row.connection_id)),
  );
  const availableConnections = connections.filter(
    (connection) => connection.state === "WORKING" && !assignedConnectionIds.has(String(connection.id)),
  );
  const [connectionId, setConnectionId] = useState(
    String(availableConnections[0]?.id ?? ""),
  );
  const [familyId, setFamilyId] = useState(
    String(activeFamilies[0]?.family_id ?? ""),
  );
  const [zammadGroupId, setZammadGroupId] = useState("");
  const [attributionTarget, setAttributionTarget] = useState<Row | null>(null);
  const [agentPrefix, setAgentPrefix] = useState("");
  // Save stays enabled; an empty label shows its catalogue error and takes focus (WCAG 3.3.1).
  const [showPrefixError, setShowPrefixError] = useState(false);
  const agentPrefixInput = useRef<HTMLInputElement>(null);
  // The control API's own rule (operator-field-rules) for the trimmed label it receives.
  const prefixProblem = boundedTextProblem(agentPrefix.trim(), 80);
  const prefixMessage = prefixProblem === "required" ? t("bot.assignments.attribution.prefixRequired")
    : prefixProblem === "long" ? t("common.forms.tooLong", { max: formatNumber(80, locale) })
      : prefixProblem === "control" ? t("common.forms.controlCharacters")
        : null;
  const prefixError = showPrefixError ? prefixMessage : null;
  const [agentIdentityPlacement, setAgentIdentityPlacement] = useState<"HEADER" | "FOOTER" | "OFF">("HEADER");
  const selectedSupportTeamId = zammadGroupId || supportTeams[0]?.id || "";
  const fallbackConnectionId = String(availableConnections[0]?.id ?? "");
  const selectedConnectionId = availableConnections.some((connection) => String(connection.id) === connectionId)
    ? connectionId
    : fallbackConnectionId;
  const fallbackFamilyId = String(activeFamilies[0]?.family_id ?? "");
  const selectedFamilyId = activeFamilies.some((flow) => String(flow.family_id) === familyId)
    ? familyId
    : fallbackFamilyId;
  const assignmentBlocker = !availableConnections.length
    ? t("bot.assignments.noConnection")
    : !activeFamilies.length
      ? t("bot.assignments.noActiveFlow")
      : !supportTeams.length
        ? t("bot.assignments.noSupportTeam")
        : null;
  return (
    <div className="bot-assignment-layout">
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>{t("bot.assignments.title")}</h2>
            <p>{t("bot.assignments.help")}</p>
          </div>
        </div>
        {rows.length ? (
          <div className="bot-assignment-list">
            {rows.map((row) => (
              <article key={String(row.id)}>
                <div>
                  <b>{String(row.connection_name)}</b>
                  <small>
                    {String(row.provider).toLowerCase() === "meta"
                      ? t("bot.assignments.official")
                      : t("bot.assignments.linked")}
                  </small>
                </div>
                <div>
                  <span>
                    {String(row.flow_name)} · {t("bot.versionShort", { version: formatNumber(Number(row.version), locale) })}
                  </span>
                  <small>{t("bot.assignments.teamNamed", { team: supportTeams.find((team) => team.id === String(row.zammad_group_id))?.name ?? t("bot.assignments.teamUnavailable") })}</small>
                  <small className="bot-assignment-health">{t("bot.assignments.connectionHealth")} <State value={row.connection_state} /></small>
                </div>
                <State value={row.state} />
                {canWrite ? <div className="bot-assignment-actions"><button className="button secondary small" disabled={saving} onClick={() => { setAttributionTarget(row); setShowPrefixError(false); setAgentPrefix(String(row.agent_prefix ?? "Agent:")); setAgentIdentityPlacement((row.agent_identity_placement === "FOOTER" || row.agent_identity_placement === "OFF") ? row.agent_identity_placement : "HEADER"); }}>{t("bot.assignments.attribution.configure")}</button><button className="button secondary small" disabled={saving} onClick={() => confirmState(row)}>{t(row.state === "ACTIVE" ? "bot.assignments.pause" : "bot.assignments.resume")}</button></div> : null}
              </article>
            ))}
          </div>
        ) : (
          <EmptyState
            title={t("bot.assignments.emptyTitle")}
            body={t("bot.assignments.emptyBody")}
          />
        )}
      </section>
      {canWrite ? (
        <form
          className="panel bot-assignment-form"
          onSubmit={(event) => {
            event.preventDefault();
            void mutate(
              "/api/bot-flows/assignments",
              { connectionId: selectedConnectionId, familyId: selectedFamilyId, zammadGroupId: selectedSupportTeamId },
              t("bot.assignments.notice"),
              true,
            );
          }}
        >
          <div className="panel-heading">
            <div>
              <h2>{t("bot.assignments.formTitle")}</h2>
              <p>{t("bot.assignments.formHelp")}</p>
            </div>
          </div>
          {assignmentBlocker ? <p id="bot-assignment-blocker" className="bot-inline-error" role="status">{assignmentBlocker}</p> : null}
          <label htmlFor="bot-assignment-connection">
            {t("bot.assignments.connection")}
            <select
              id="bot-assignment-connection"
              required
              value={selectedConnectionId}
              aria-describedby={assignmentBlocker ? "bot-assignment-blocker" : undefined}
              onChange={(event) => setConnectionId(event.target.value)}
            >
              <option value="" disabled>{t("bot.assignments.connection")}</option>
              {availableConnections.map((connection) => (
                <option
                  key={String(connection.id)}
                  value={String(connection.id)}
                >
                  {String(connection.name)}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="bot-assignment-flow">
            {t("bot.assignments.flow")}
            <select
              id="bot-assignment-flow"
              required
              value={selectedFamilyId}
              aria-describedby={assignmentBlocker ? "bot-assignment-blocker" : undefined}
              onChange={(event) => setFamilyId(event.target.value)}
            >
              {activeFamilies.map((flow) => (
                <option
                  key={String(flow.family_id)}
                  value={String(flow.family_id)}
                >
                  {String(flow.name)} · {t("bot.versionShort", { version: formatNumber(Number(flow.version), locale) })}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="bot-assignment-zammad">
            {t("bot.assignments.teamReference")}
            <select
              id="bot-assignment-zammad"
              required
              value={selectedSupportTeamId}
              aria-describedby={assignmentBlocker ? "bot-assignment-blocker bot-assignment-team-help" : "bot-assignment-team-help"}
              onChange={(event) => setZammadGroupId(event.target.value)}
            >
              <option value="" disabled>{t("bot.assignments.selectTeam")}</option>
              {supportTeams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
            </select>
            <small id="bot-assignment-team-help">
              {t("bot.assignments.teamHelp")}
            </small>
          </label>
          <button
            className="button primary"
            disabled={saving || Boolean(assignmentBlocker) || !selectedConnectionId || !selectedFamilyId || !selectedSupportTeamId}
          >
            {t(saving ? "bot.assignments.assigning" : "bot.assignments.confirm")}
          </button>
        </form>
      ) : null}
      {attributionTarget ? <ModalDialog close={() => setAttributionTarget(null)} className="modal-backdrop" aria-labelledby="bot-assignment-attribution-title"><form className="modal bot-confirm bot-attribution-form" noValidate onSubmit={(event) => { event.preventDefault(); if (prefixMessage) { flushSync(() => setShowPrefixError(true)); agentPrefixInput.current?.focus(); return; } void mutate(`/api/bot-flows/assignments/${encodeURIComponent(String(attributionTarget.id))}/attribution`, { agentPrefix: agentPrefix.trim(), agentIdentityPlacement, expectedRevision: Number(attributionTarget.revision) }, t("bot.assignments.attribution.notice"), true).then((saved) => { if (saved) setAttributionTarget(null); }); }}><div><span className="eyebrow">{t("bot.assignments.attribution.eyebrow")}</span><h2 id="bot-assignment-attribution-title">{t("bot.assignments.attribution.title", { name: String(attributionTarget.connection_name) })}</h2><p>{t("bot.assignments.attribution.help")}</p>{error ? <p className="bot-inline-error" role="alert">{error}</p> : null}</div><label htmlFor="bot-assignment-agent-prefix"><span id="bot-assignment-agent-prefix-label">{t("bot.assignments.attribution.prefix")} <small aria-hidden="true">{t("common.forms.required")}</small></span><input ref={agentPrefixInput} id="bot-assignment-agent-prefix" required maxLength={80} value={agentPrefix} onChange={(event) => setAgentPrefix(event.target.value)} aria-labelledby="bot-assignment-agent-prefix-label" aria-invalid={Boolean(prefixError) || undefined} aria-describedby={prefixError ? "bot-assignment-agent-prefix-error bot-assignment-agent-prefix-help" : "bot-assignment-agent-prefix-help"}/>{prefixError ? <small id="bot-assignment-agent-prefix-error" className="field-error">{prefixError}</small> : null}<small id="bot-assignment-agent-prefix-help">{t("bot.assignments.attribution.prefixHelp")}</small></label><label htmlFor="bot-assignment-agent-placement">{t("bot.assignments.attribution.placement")}<select id="bot-assignment-agent-placement" value={agentIdentityPlacement} onChange={(event) => setAgentIdentityPlacement(event.target.value as "HEADER" | "FOOTER" | "OFF")}><option value="HEADER">{t("bot.assignments.attribution.header")}</option><option value="FOOTER">{t("bot.assignments.attribution.footer")}</option><option value="OFF">{t("bot.assignments.attribution.off")}</option></select></label><p className="bot-attribution-preview"><small>{t("bot.assignments.attribution.preview")}</small><bdi>{agentIdentityPlacement === "OFF" ? t("bot.assignments.attribution.previewOff") : agentIdentityPlacement === "HEADER" ? `${agentPrefix.trim()} ${t("bot.assignments.attribution.agentExample")}\n${t("bot.assignments.attribution.messageExample")}` : `${t("bot.assignments.attribution.messageExample")}\n${agentPrefix.trim()} ${t("bot.assignments.attribution.agentExample")}`}</bdi></p><div className="modal-actions"><button type="button" className="button secondary" disabled={saving} onClick={() => setAttributionTarget(null)}>{t("automation.common.cancel")}</button><button className="button primary" disabled={saving}>{t(saving ? "bot.assignments.attribution.saving" : "bot.assignments.attribution.save")}</button></div></form></ModalDialog> : null}
    </div>
  );
}

export function PluginCatalog({
  canWrite,
  mutationHeaders,
}: {
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { t, locale } = useI18n();
  const requestError = useCallback((status: number) => t("automation.common.requestFailed", { status }), [t]);
  const [actions, setActions] = useState<Row[]>([]);
  const [actionCursor, setActionCursor] = useState<string | null>(null);
  const [loadingMoreActions, setLoadingMoreActions] = useState(false);
  const [paginationError, setPaginationError] = useState<string | null>(null);
  const actionPagesExtended = useRef(false);
  const [integrations, setIntegrations] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<OperatorFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const saveIntent = useRef<{ fingerprint: string; credentialKey: string; actionKey: string } | null>(null);
  const restoreKeys = useRef(new Map<string,string>());
  const loadFence = useRef(createLatestRequestFence());
  const load = useCallback(async (background = false, signal?: AbortSignal) => {
    const request=loadFence.current.begin();const isCurrent=()=>!signal?.aborted&&loadFence.current.isCurrent(request);
    if (!background) setLoading(true);
    setLoadError(null);
    try {
      const [actionsResponse, integrationsResponse] = await Promise.all([
        fetch("/api/bot-flows/actions/catalog?limit=50", { cache: "no-store", signal }),
        fetch("/api/client-routing/integrations", { cache: "no-store", signal }),
      ]);
      if (!actionsResponse.ok) throw operatorLocalFailure(await responseError(actionsResponse, requestError(actionsResponse.status)));
      if (!integrationsResponse.ok) throw operatorLocalFailure(await responseError(integrationsResponse, requestError(integrationsResponse.status)));
      const page = await actionsResponse.json() as CatalogPage;
      const nextIntegrations = await integrationsResponse.json() as Row[];
      if(!isCurrent())return;
      setActions((current) => refreshCatalogRows(current, page.items, actionPagesExtended.current, "id"));
      setActionCursor((current) => actionPagesExtended.current ? current : page.next_cursor);
      setPaginationError(null);
      setIntegrations(nextIntegrations);
    } catch (problem) {
      if(isCurrent()&&!isAbortError(problem))setLoadError(operatorFailureMessage(problem, t("bot.errors.unavailable")));
    } finally {
      if (!background&&isCurrent()) setLoading(false);
    }
  }, [requestError, t]);
  useEffect(() => {
    const fence=loadFence.current;const controller=new AbortController();const timer = window.setTimeout(() => void load(false,controller.signal), 0);
    return () => {controller.abort();window.clearTimeout(timer);fence.invalidate()};
  }, [load]);
  useVisibleRefresh((signal) => load(true, signal), !saving);
  const loadMoreActions = async () => {
    if (!actionCursor || loadingMoreActions) return;
    setLoadingMoreActions(true); setPaginationError(null);
    try {
      const page = await catalogData(`/api/bot-flows/actions/catalog?limit=50&cursor=${encodeURIComponent(actionCursor)}`, requestError);
      actionPagesExtended.current = true;
      setActions((current) => appendCatalogRows(current, page.items, "id"));
      setActionCursor(page.next_cursor);
    } catch {
      setPaginationError(t("plugins.catalog.loadMoreFailed"));
    } finally { setLoadingMoreActions(false); }
  };
  const saveAction = async (body: Record<string, unknown>, credential: string) => {
    const fingerprint = JSON.stringify({ body, credential });
    if (saveIntent.current?.fingerprint !== fingerprint) {
      saveIntent.current = { fingerprint, credentialKey: crypto.randomUUID(), actionKey: crypto.randomUUID() };
    }
    const intent = saveIntent.current;
    setSaving(true);
    setMutationError(null);
    setNotice(null);
    try {
      if (credential) {
        const credentialResponse = await fetch("/api/bot-flows/actions/credential", {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": intent.credentialKey },
          body: JSON.stringify({ actionKey: body.actionKey, credential }),
        });
        if (!credentialResponse.ok) throw await operatorResponseFailure(credentialResponse, requestError(credentialResponse.status));
        body.secretReference = String((await credentialResponse.json() as { secretReference: string }).secretReference);
      }
      const response = await fetch("/api/bot-flows/actions", {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": intent.actionKey },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw await operatorResponseFailure(response, requestError(response.status));
      saveIntent.current = null;
      setNotice(t("bot.actions.notice"));
      await load(true);
      return true;
    } catch (problem) {
      setMutationError(operatorFailure(problem, t("bot.errors.change"), locale));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const restoreAction = async (actionKey:string,revision:number,expectedRevision:number) => {
    const intent=`${actionKey}:${revision}:${expectedRevision}`;const key=restoreKeys.current.get(intent)??crypto.randomUUID();restoreKeys.current.set(intent,key);
    setSaving(true);setMutationError(null);setNotice(null);
    try{
      const response=await fetch(`/api/bot-flows/actions/${encodeURIComponent(actionKey)}/revisions/${revision}/restore`,{method:"POST",headers:{...mutationHeaders,"idempotency-key":key},body:JSON.stringify({expectedRevision})});
      if(!response.ok)throw await operatorResponseFailure(response,requestError(response.status));
      restoreKeys.current.delete(intent);setNotice(t("plugins.history.restored",{revision}));await load(true);return true;
    } catch (problem) {
      setMutationError(operatorFailure(problem, t("bot.errors.change"), locale));
      return false;
    } finally {
      setSaving(false);
    }
  };
  if (loadError && !loading && !actions.length) return <section className="panel settings-load-error" role="alert"><span>!</span><div><p>{loadError}</p><button className="button small" onClick={() => void load()}>{t("automation.common.reload")}</button></div></section>;
  if (loading && !actions.length) return <section className="panel bot-loading" aria-busy="true"><p className="sr-only" role="status" aria-label={t("plugins.loading")}>{t("plugins.loading")}</p><span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" /></section>;
  return <div className="plugin-catalog">
    {loadError ? <div className="settings-feedback error bot-feedback" role="alert"><span>!</span><p>{loadError}</p><button className="button small" onClick={() => void load()}>{t("automation.common.reload")}</button></div> : null}
    {notice ? <div className="settings-feedback success bot-feedback" role="status"><span>✓</span><p>{notice}</p></div> : null}
    <Actions rows={actions} integrations={integrations} canWrite={canWrite} saving={saving} mutationError={mutationError} clearMutationError={() => setMutationError(null)} mutationHeaders={mutationHeaders} saveAction={saveAction} restoreAction={restoreAction} nextCursor={actionCursor} loadingMore={loadingMoreActions} paginationError={paginationError} loadMore={loadMoreActions} />
  </div>;
}

function Actions({
  rows,
  integrations,
  canWrite,
  saving,
  mutationError,
  clearMutationError,
  mutationHeaders,
  saveAction,
  restoreAction,
  nextCursor,
  loadingMore,
  paginationError,
  loadMore,
}: {
  rows: Row[];
  integrations: Row[];
  canWrite: boolean;
  saving: boolean;
  mutationError: OperatorFailure | null;
  clearMutationError: () => void;
  mutationHeaders: Record<string, string>;
  saveAction: (body: Record<string, unknown>, credential: string) => Promise<boolean>;
  restoreAction: (actionKey:string,revision:number,expectedRevision:number) => Promise<boolean>;
  nextCursor: string | null;
  loadingMore: boolean;
  paginationError: string | null;
  loadMore: () => void;
}) {
  const { locale, t } = useI18n();
  const [editing, setEditing] = useState<Row | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const editAction = async (row: Row) => {
    setDetailLoading(true); setDetailError(null);
    try {
      const response = await fetch(`/api/bot-flows/actions/${encodeURIComponent(String(row.action_key))}`, { cache: "no-store" });
      if (!response.ok) throw operatorLocalFailure(t("plugins.catalog.detailUnavailable"));
      clearMutationError();
      setEditing(await response.json() as Row);
    } catch (problem) {
      setDetailError(operatorFailureMessage(problem, t("plugins.catalog.detailUnavailable")));
    } finally { setDetailLoading(false); }
  };
  const plugins = groupActions(rows);
  return (
    <div className="bot-action-layout">
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>{t("plugins.catalog.title")}</h2>
            <p>{t("plugins.catalog.help")}</p>
          </div>
          {canWrite ? (
            <button
              className="button primary small"
              onClick={() => { clearMutationError(); setEditing({}); }}
            >
              {t("plugins.actions.new")}
            </button>
          ) : (
            <span className="tag">{t("automation.common.readOnly")}</span>
          )}
        </div>
        {plugins.length ? (
          <div className="plugin-list">
            {plugins.map(({ key, actions: pluginActions }) => <section key={key} className="plugin-group" aria-labelledby={`plugin-${key}`}>
              <header><span className="plugin-mark" aria-hidden="true">{key.slice(0, 1).toUpperCase()}</span><div><h3 id={`plugin-${key}`}>{pluginLabel(key)}</h3><p>{t(pluginActions.length === 1 ? "plugins.catalog.actionCountOne" : "plugins.catalog.actionCount", { count: formatNumber(pluginActions.length, locale) })}</p></div></header>
              <div className="bot-action-list">
              {pluginActions.map((row) => (
              <article key={String(row.id)}>
                <div>
                  <b>{String(row.name)}</b>
                  <code>{actionPart(row.action_key)}</code>
                  <small>{String(row.http_method)} · {t(String(row.kind).toUpperCase().startsWith("NOTION") ? "plugins.catalog.kindNotion" : "plugins.catalog.kindHttps")}</small>
                </div>
                <span>
                  <State value={row.state} />
                  <small>{t("bot.actions.revision", { revision: formatNumber(Number(row.revision), locale) })}</small>
                </span>
                {canWrite ? (
                  <button
                    className="button secondary small"
                    aria-disabled={detailLoading}
                    aria-busy={detailLoading || undefined}
                    onClick={() => { if (!detailLoading) void editAction(row); }}
                  >
                      {t("plugins.actions.configure")}
                  </button>
                ) : null}
              </article>
              ))}
              </div>
            </section>)}
          </div>
        ) : (
          <EmptyState
            title={t("bot.actions.emptyTitle")}
            body={t("bot.actions.emptyBody")}
          />
        )}
        {detailError ? <p className="bot-inline-error" role="alert">{detailError}</p> : null}
        {paginationError ? <p className="bot-inline-error" role="alert">{paginationError}</p> : null}
        {nextCursor ? <button type="button" className="routing-version-toggle" disabled={loadingMore} onClick={loadMore}>{t(loadingMore ? "plugins.catalog.loadingMore" : "plugins.catalog.loadMore")}</button> : null}
      </section>
      {editing ? (
        <ActionForm
          row={editing}
          integrations={integrations}
          saving={saving}
          mutationError={mutationError}
          mutationHeaders={mutationHeaders}
          cancel={() => { clearMutationError(); setEditing(null); }}
          save={async (body, credential) => {
            if (await saveAction(body, credential)) setEditing(null);
          }}
          restore={async (actionKey,revision,expectedRevision)=>{if(await restoreAction(actionKey,revision,expectedRevision))setEditing(null)}}
        />
      ) : null}
    </div>
  );
}

function workflowEventLabel(value: unknown, t: ReturnType<typeof useI18n>["t"]) {
  const key = ({
    STARTED: "bot.events.started",
    MESSAGE: "bot.events.message",
    CHOICE: "bot.events.choice",
    LOCATION: "bot.events.location",
    FLOW_RESPONSE: "bot.events.flowResponse",
    ACTION_SUCCEEDED: "bot.events.actionSucceeded",
    ACTION_FAILED: "bot.events.actionFailed",
    ACTION_OUTCOME_UNKNOWN: "bot.events.actionOutcomeUnknown",
    ACTION_RETRY_REQUESTED: "bot.events.actionRetryRequested",
    HANDOFF_REQUESTED: "bot.events.handoffRequested",
    HANDOFF_COMPLETED: "bot.events.handoffCompleted",
    RESUMED: "bot.events.resumed",
    RESOLVED: "bot.events.resolved",
  } as Record<string, string>)[String(value).toUpperCase()];
  return t(key ?? "bot.events.unavailable");
}
function flowDefinition(value: unknown) {
  try { return parseBotFlow(value); } catch { return null; }
}
function keepOpenPolicySummary(definition: BotFlowDefinition | null, locale: "en" | "ar", t: ReturnType<typeof useI18n>["t"]) {
  const policy = definition?.keepOpenPolicy;
  if (!policy) return t("bot.keepOpen.existing");
  return t(policy.humanReplyPauseMinutes === null ? "bot.keepOpen.summaryNoReturn" : policy.humanReplyPauseMinutes === 1 ? "bot.keepOpen.summaryOne" : "bot.keepOpen.summary", {
    minutes: policy.humanReplyPauseMinutes === null ? "" : formatNumber(policy.humanReplyPauseMinutes, locale),
    menu: t(policy.mainMenu ? "bot.keepOpen.available" : "bot.keepOpen.unavailable"),
    resolution: t(policy.customerResolution ? "bot.keepOpen.available" : "bot.keepOpen.unavailable"),
  });
}
function comparisonSettingValue(
  field: "name" | "start" | "maxSteps" | "keepOpenPolicy" | "welcomeResendMinutes" | "mainMenuNodeId" | "entryCommands",
  value: string | number,
  definition: BotFlowDefinition | null,
  locale: "en" | "ar",
  t: ReturnType<typeof useI18n>["t"],
) {
  if (field === "keepOpenPolicy") return keepOpenPolicySummary(definition, locale, t);
  if (field === "welcomeResendMinutes") return definition?.welcomeResendMinutes == null ? t("bot.welcome.off") : t("bot.welcome.summary", { minutes: formatNumber(definition.welcomeResendMinutes, locale) });
  if (field === "entryCommands") return definition?.entryCommands?.length
    ? definition.entryCommands.map(entry => t("bot.entry.summary", { aliases: isolate(entry.aliases.join(" / ")), target: isolate(workflowStepLabel(entry.target, definition, "start", locale, t)), state: t(entry.enabled ? "bot.entry.enabled" : "bot.entry.disabled") })).join("; ")
    : t("bot.entry.none");
  if (field === "mainMenuNodeId") value = definition?.mainMenuNodeId ?? definition?.start ?? "";
  else if (field !== "start") return String(value);
  const node = definition?.nodes.find((candidate) => candidate.id === String(value));
  if (!node) return t("bot.conversations.stepUnavailable");
  const safeDescription = ["send_text", "send_media", "choice", "request_location", "send_location", "end"].includes(node.type)
    ? nodeDescription(node, locale, t)
    : "";
  const label = workflowStepLabel(value, definition, "start", locale, t);
  return safeDescription ? `${label} · ${safeDescription}` : label;
}
