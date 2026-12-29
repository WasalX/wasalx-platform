"use client";
import { busyButton } from "./design-system/primitives";

import {
  draftSupportQueues,
  type SupportQueueOrigin,
} from "../lib/client-routing-draft";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { customerChanges } from "../lib/customers";
import { formatNumber } from "../lib/i18n/format";
import {
  createLatestRequestFence,
  operatorResponseFailure,
} from "../lib/operator-ui";
import {
  ClientRoutingRowError,
  parseClientRouting,
  type ClientRoutingDefinition,
} from "../packages/core/src/client-routing";
import {
  appendCatalogRows,
  formatTime,
  isAbortError,
  isolate,
  mergeCatalogDetail,
  message,
  refreshCatalogRows,
  routingCapabilitiesData,
  routingCatalogData,
  routingData,
  routingIntegrationData,
  routingSourceData,
  VersionState,
  type CatalogPage,
  type RoutingCatalog,
  type RoutingIntegration,
  type Row,
} from "./customers/shared";
import { CustomerList, RoutingQueueWarnings } from "./customers/CustomerList";
import { RoutingSimulator } from "./customers/CustomerTest";
import { changeLabel, PublishBar } from "./customers/PublishBar";
import { SourceList } from "./customers/SourceList";
import styles from "./customers/customers.module.css";
import { Card, EmptyNote } from "./design-system/kit";
import { ModalDialog, useEditorReturnFocus } from "./ModalDialog";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { PageActions } from "./PageActions";
import { SectionLoading } from "./tenant-ui";
import { useVisibleRefresh } from "./use-visible-refresh";
import { WhenShown } from "./WhenShown";
import type { WorkspaceHealthState } from "./shell-waiting";

const RoutingDraftEditor = lazy(async () => ({
  default: (await import("./customers/CustomerEditor")).RoutingDraftEditor,
}));
const NativeRoutingSync = lazy(async () => ({
  default: (await import("./NativeRoutingSync")).NativeRoutingSync,
}));

export { ConnectedDataServices } from "./customers/ConnectedDataServices";

type Props = {
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
  connections: Row[];
  workspaceHealth?: WorkspaceHealthState;
};
/** What the editor opened with, so an untouched draft can close without a warning. */
type EditorStart = {
  initial: ClientRoutingDefinition;
  openCustomer: number | null;
};
const emptyCatalog: RoutingCatalog = { groups: [], owners: [] };
const starter = (
  t: ReturnType<typeof useI18n>["t"],
  catalog: RoutingCatalog,
): ClientRoutingDefinition => ({
  schemaVersion: 1,
  name: t("routing.starter.name"),
  supportGroupIds: [],
  fallback: {
    zammadGroupId:
      catalog.groups.find(
        (group) => group.active && group.serviceIdentityCanCreate,
      )?.id ?? "2",
  },
  sources: [
    {
      id: "manual",
      name: t("routing.starter.source"),
      kind: "MANUAL",
      syncMode: "MANUAL",
      fieldMapping: {},
    },
  ],
  clients: [],
});

function focusEditorTitle() {
  const frame = window.requestAnimationFrame(() => {
    const heading = document.getElementById("routing-editor-title");
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "start" });
  });
  return () => window.cancelAnimationFrame(frame);
}

export function ClientRouting({
  canWrite,
  mutationHeaders,
  connections,
  workspaceHealth = "working",
}: Props) {
  const { direction, locale, t } = useI18n();
  const requestError = useCallback(
    (status: number) => t("automation.common.requestFailed", { status }),
    [t],
  );
  const [versions, setVersions] = useState<Row[]>([]);
  const [sourceStates, setSourceStates] = useState<Row[]>([]);
  const [qualificationStates, setQualificationStates] = useState<Row[]>([]);
  const [catalog, setCatalog] = useState<RoutingCatalog>(emptyCatalog);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogAvailable, setCatalogAvailable] = useState(false);
  const [integrations, setIntegrations] = useState<RoutingIntegration[]>([]);
  const [externalConnectorsEnabled, setExternalConnectorsEnabled] =
    useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailRetry, setDetailRetry] = useState(0);
  const [versionCursor, setVersionCursor] = useState<string | null>(null);
  const [loadingMoreVersions, setLoadingMoreVersions] = useState(false);
  const [versionPaginationError, setVersionPaginationError] = useState<
    string | null
  >(null);
  const versionPagesExtended = useRef(false);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncingSource, setSyncingSource] = useState<string | null>(null);
  const [qualifyingSource, setQualifyingSource] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editor, setEditor] = useState<ClientRoutingDefinition | null>(null);
  const [editorStart, setEditorStart] = useState<EditorStart | null>(null);
  const rememberEditorFocus = useEditorReturnFocus(editor !== null);
  const [activationTarget, setActivationTarget] = useState<{
    row: Row;
    definition: ClientRoutingDefinition;
  } | null>(null);
  const previousActiveId = useRef<string | null>(null);
  const refreshFence = useRef(createLatestRequestFence());
  const sourceFence = useRef(createLatestRequestFence());
  const qualificationFence = useRef(createLatestRequestFence());
  const qualificationVersion = useRef<string | null>(null);
  const qualificationController = useRef<AbortController | null>(null);
  const mutationKeys = useRef(new Map<string, string>());
  const intentKey = (intent: string) => {
    const key = mutationKeys.current.get(intent) ?? crypto.randomUUID();
    mutationKeys.current.set(intent, key);
    return key;
  };
  const [supportOrigin, setSupportOrigin] = useState<SupportQueueOrigin>(null);
  const openEditor = useCallback(
    (
      definition: ClientRoutingDefinition,
      origin: SupportQueueOrigin = null,
      start: EditorStart = { initial: definition, openCustomer: null },
    ) => {
      setError(null);
      setSupportOrigin(origin);
      setEditorStart(start);
      setEditor(definition);
    },
    [],
  );
  const closeEditor = useCallback(() => {
    setEditor(null);
  }, []);
  const editorOpen = editor !== null;
  const applyRows = useCallback((page: CatalogPage) => {
    setVersions((current) =>
      refreshCatalogRows(
        current,
        page.items,
        versionPagesExtended.current,
        "id",
      ),
    );
    setVersionCursor((current) =>
      versionPagesExtended.current ? current : page.next_cursor,
    );
    setVersionPaginationError(null);
    setSelectedId((current) =>
      current && page.items.some((row) => String(row.id) === current)
        ? current
        : String(
            page.items.find((row) => row.state === "ACTIVE")?.id ??
              page.items[0]?.id ??
              "",
          ),
    );
  }, []);
  const loadSources = useCallback(
    async (signal?: AbortSignal) => {
      const request = sourceFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && sourceFence.current.isCurrent(request);
      try {
        const next = await routingSourceData(requestError, signal);
        if (!isCurrent()) return;
        setSourceStates(next);
        setSourceError(null);
      } catch (problem) {
        if (!isAbortError(problem) && isCurrent())
          setSourceError(
            message(problem, t("routing.errors.connectorStatus"), locale),
          );
      }
    },
    [locale, requestError, t],
  );
  const loadQualifications = useCallback(
    async (versionId: string, signal?: AbortSignal) => {
      // A completed mutation for a previous selection must not replace the current
      // version's qualification status or cancel its request.
      if (qualificationVersion.current !== versionId || signal?.aborted) return;
      const request = qualificationFence.current.begin();
      qualificationController.current?.abort();
      const controller = new AbortController();
      qualificationController.current = controller;
      const requestSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const isCurrent = () =>
        !requestSignal.aborted &&
        qualificationVersion.current === versionId &&
        qualificationFence.current.isCurrent(request);
      try {
        const response = await fetch(
          `/api/client-routing/${encodeURIComponent(versionId)}/qualifications`,
          { cache: "no-store", signal: requestSignal },
        );
        if (!response.ok) throw new Error();
        const next = (await response.json()) as Row[];
        if (isCurrent()) setQualificationStates(next);
      } catch (problem) {
        if (isCurrent() && !isAbortError(problem)) setQualificationStates([]);
      } finally {
        if (qualificationController.current === controller)
          qualificationController.current = null;
      }
    },
    [],
  );
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      const request = refreshFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && refreshFence.current.isCurrent(request);
      if (!background) {
        setLoading(true);
        setError(null);
      }
      try {
        const page = await routingData(requestError, undefined, signal);
        if (!isCurrent()) return;
        applyRows(page);
        setHasLoaded(true);
        const [capabilitiesResult, sources, nextCatalog, nextIntegrations] =
          await Promise.allSettled([
            routingCapabilitiesData(requestError, signal),
            routingSourceData(requestError, signal),
            workspaceHealth === "working"
              ? routingCatalogData(requestError, signal)
              : Promise.resolve(null),
            routingIntegrationData(requestError, signal),
          ]);
        if (!isCurrent()) return;
        if (capabilitiesResult.status === "rejected")
          throw capabilitiesResult.reason;
        setExternalConnectorsEnabled(
          capabilitiesResult.value.externalConnectorsEnabled,
        );
        if (sources.status === "fulfilled") {
          setSourceStates(sources.value);
          setSourceError(null);
        } else
          setSourceError(
            message(
              sources.reason,
              t("routing.errors.connectorStatus"),
              locale,
            ),
          );
        // Keep the last known catalog when a background refresh fails, so names do not flip to "unavailable".
        if (nextCatalog.status === "fulfilled" && nextCatalog.value)
          setCatalog(nextCatalog.value);
        setCatalogLoading(false);
        setCatalogAvailable(
          nextCatalog.status === "fulfilled" && nextCatalog.value !== null,
        );
        if (nextIntegrations.status === "fulfilled")
          setIntegrations(nextIntegrations.value);
      } catch (problem) {
        if (isCurrent() && !isAbortError(problem))
          setError(message(problem, t("routing.errors.unavailable"), locale));
      } finally {
        if (!background && isCurrent()) setLoading(false);
      }
    },
    [applyRows, locale, requestError, t, workspaceHealth],
  );
  useEffect(() => {
    const fence = refreshFence.current;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => void load(false, controller.signal),
      0,
    );
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      fence.invalidate();
    };
  }, [load]);
  useEffect(() => {
    const activeId = String(
      versions.find((row) => row.state === "ACTIVE")?.id ?? "",
    );
    const previous = previousActiveId.current;
    if (previous && activeId && activeId !== previous)
      setSelectedId((current) => (current === previous ? activeId : current));
    previousActiveId.current = activeId || null;
  }, [versions]);
  useEffect(() => {
    const fence = sourceFence.current;
    return () => fence.invalidate();
  }, [loadSources]);
  const sourceJobsPending = sourceStates.some((state) =>
    ["QUEUED", "RUNNING", "FAILED_RETRYABLE"].includes(
      String(state.latest_job_state),
    ),
  );
  useVisibleRefresh(
    (signal) => loadSources(signal),
    sourceStates.length > 0,
    sourceJobsPending ? 3_000 : 30_000,
  );
  const selected =
    versions.find((row) => String(row.id) === selectedId) ?? null;
  const visibleQualificationStates =
    selected?.state === "DRAFT"
      ? qualificationStates.filter(
          (item) => String(item.routing_version_id) === String(selected.id),
        )
      : [];
  useEffect(() => {
    const fence = qualificationFence.current;
    const controllerRef = qualificationController;
    const versionRef = qualificationVersion;
    const versionId = selected?.state === "DRAFT" ? String(selected.id) : null;
    versionRef.current = versionId;
    const timer = versionId
      ? window.setTimeout(() => void loadQualifications(versionId), 0)
      : null;
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      versionRef.current = null;
      fence.invalidate();
      controllerRef.current?.abort();
    };
  }, [loadQualifications, selected?.id, selected?.state]);
  const qualificationJobsPending = visibleQualificationStates.some((item) =>
    ["QUEUED", "RUNNING", "FAILED_RETRYABLE"].includes(String(item.state)),
  );
  useVisibleRefresh(
    (signal) =>
      selected ? loadQualifications(String(selected.id), signal) : undefined,
    selected?.state === "DRAFT",
    qualificationJobsPending ? 3_000 : 30_000,
  );
  useVisibleRefresh(
    (signal) => load(true, signal),
    !loading && !busy && editor === null && activationTarget === null,
  );
  const loadMoreVersions = async () => {
    if (!versionCursor || loadingMoreVersions) return;
    setLoadingMoreVersions(true);
    setVersionPaginationError(null);
    try {
      const page = await routingData(requestError, versionCursor);
      versionPagesExtended.current = true;
      setVersions((current) => appendCatalogRows(current, page.items, "id"));
      setVersionCursor(page.next_cursor);
    } catch {
      setVersionPaginationError(t("routing.versions.loadMoreFailed"));
    } finally {
      setLoadingMoreVersions(false);
    }
  };
  const [selectedDetailError, setSelectedDetailError] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const selectedDetailErrorMessage =
    selectedDetailError?.id === selectedId ? selectedDetailError.message : null;
  useEffect(() => {
    if (!selectedId || selected?.definition !== undefined) return;
    const controller = new AbortController();
    void fetch(`/api/client-routing/${encodeURIComponent(selectedId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok)
          throw await operatorResponseFailure(
            response,
            requestError(response.status),
          );
        return response.json() as Promise<Row>;
      })
      .then((detail) =>
        setVersions((current) => mergeCatalogDetail(current, detail, "id")),
      )
      .catch((problem) => {
        if (problem instanceof DOMException && problem.name === "AbortError")
          return;
        setSelectedDetailError({
          id: selectedId,
          message: message(problem, t("routing.errors.unavailable"), locale),
        });
      });
    return () => controller.abort();
  }, [detailRetry, locale, requestError, selected?.definition, selectedId, t]);
  const definition = useMemo(() => {
    try {
      return selected ? parseClientRouting(selected.definition) : null;
    } catch {
      return null;
    }
  }, [selected]);
  const active = versions.find((row) => row.state === "ACTIVE") ?? null;
  // The newest saved list that is newer than the live one waits for someone to publish it.
  const waiting =
    versions
      .filter(
        (row) =>
          row.state === "DRAFT" &&
          (active
            ? Number(row.version) > Number(active.version)
            : !versionCursor),
      )
      .sort((left, right) => Number(right.version) - Number(left.version))[0] ??
    null;
  const comparedIds = [active, waiting]
    .filter((row) => row && row.definition === undefined)
    .map((row) => String(row!.id))
    .filter((id) => id !== selectedId)
    .join(" ");
  useEffect(() => {
    if (!hasLoaded || !comparedIds) return;
    const controller = new AbortController();
    for (const id of comparedIds.split(" "))
      void fetch(`/api/client-routing/${encodeURIComponent(id)}`, {
        cache: "no-store",
        signal: controller.signal,
      })
        .then(async (response) => {
          if (!response.ok) return;
          const detail = (await response.json()) as Row;
          setVersions((current) => mergeCatalogDetail(current, detail, "id"));
        })
        // Without this detail the bar still says that changes wait, only not how many.
        .catch(() => undefined);
    return () => controller.abort();
  }, [comparedIds, hasLoaded]);
  const compared =
    selected?.state === "DRAFT"
      ? selected
      : selected?.state === "ACTIVE"
        ? waiting
        : null;
  const changes = useMemo(() => {
    try {
      return compared?.definition === undefined ||
        (active ? active.definition === undefined : versionCursor)
        ? null
        : customerChanges(
            active ? parseClientRouting(active.definition) : null,
            parseClientRouting(compared.definition),
          );
    } catch {
      return null;
    }
  }, [active, compared, versionCursor]);
  const newDraft = async (customer?: { id: string } | "new") => {
    // Capture before loading the active version can disable the trigger.
    rememberEditorFocus(
      selected ? `routing-version-${String(selected.id)}` : undefined,
    );
    setBusy(true);
    setError(null);
    try {
      if (selected && !definition)
        throw new Error(t("routing.errors.unavailable"));
      let activeDefinition: ClientRoutingDefinition | undefined;
      if (active) {
        let detail = active;
        if (detail.definition === undefined) {
          const response = await fetch(
            `/api/client-routing/${encodeURIComponent(String(active.id))}`,
            { cache: "no-store" },
          );
          if (!response.ok)
            throw await operatorResponseFailure(
              response,
              requestError(response.status),
            );
          detail = (await response.json()) as Row;
          if (
            String(detail.id) !== String(active.id) ||
            detail.state !== "ACTIVE" ||
            String(detail.revision) !== String(active.revision)
          )
            throw new Error(t("routing.errors.unavailable"));
        }
        activeDefinition = parseClientRouting(detail.definition);
      }
      const base = definition ?? starter(t, catalog);
      const queues = draftSupportQueues({
        baseIds: base.supportGroupIds,
        baseIsActive: Boolean(
          selected && active && String(selected.id) === String(active.id),
        ),
        activeIds: activeDefinition?.supportGroupIds,
        hasActiveVersion: Boolean(active),
        eligibleIds: catalog.groups
          .filter((group) => group.active && group.serviceIdentityCanCreate)
          .map((group) => group.id),
      });
      const initial = { ...base, supportGroupIds: queues.ids };
      // Loaded before the editor opens, so a failed download is reported here and not as a broken page.
      const { withNewCustomer } = await import("./customers/CustomerEditor");
      if (customer === "new") {
        const next = withNewCustomer(initial, t("routing.editor.newClient"));
        openEditor(next, queues.origin, {
          initial,
          openCustomer: next.clients.length - 1,
        });
      } else {
        const openCustomer = customer
          ? initial.clients.findIndex((client) => client.id === customer.id)
          : -1;
        openEditor(initial, queues.origin, {
          initial,
          openCustomer: openCustomer < 0 ? null : openCustomer,
        });
      }
    } catch (problem) {
      setError(message(problem, t("routing.errors.unavailable"), locale));
    } finally {
      setBusy(false);
    }
  };
  const qualifySource = async (sourceId: string) => {
    if (!selected || !definition) return;
    const source = definition.sources.find((item) => item.id === sourceId);
    const integration =
      source && "secretReference" in source
        ? integrations.find(
            (item) =>
              item.binding_reference === source.secretReference &&
              item.provider === source.kind,
          )
        : undefined;
    if (!source || source.kind === "MANUAL" || !integration) return;
    const intent = JSON.stringify([
      "qualify",
      selected.id,
      selected.revision,
      sourceId,
      integration.id,
      integration.revision,
    ]);
    setQualifyingSource(sourceId);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/client-routing/${encodeURIComponent(String(selected.id))}/sources/${encodeURIComponent(sourceId)}/qualify`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": intentKey(intent) },
          body: JSON.stringify({
            integrationId: integration.id,
            expectedIntegrationRevision: integration.revision,
            expectedRoutingRevision: selected.revision,
          }),
        },
      );
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      mutationKeys.current.delete(intent);
      setNotice(
        t("routing.notice.qualificationRequested", { source: source.name }),
      );
      await loadQualifications(String(selected.id));
    } catch (problem) {
      setError(message(problem, t("routing.errors.qualification"), locale));
    } finally {
      setQualifyingSource(null);
    }
  };
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (editor === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const definition = parseClientRouting(editor);
      const intent = JSON.stringify(["create", definition]);
      if (
        !externalConnectorsEnabled &&
        definition.sources.some((source) => source.kind !== "MANUAL")
      ) {
        setError(t("routing.errors.externalDisabled"));
        return;
      }
      const response = await fetch("/api/client-routing", {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": intentKey(intent) },
        body: JSON.stringify(definition),
      });
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      const created = (await response.json().catch(() => ({}))) as {
        id?: unknown;
      };
      mutationKeys.current.delete(intent);
      closeEditor();
      setNotice(t("routing.notice.created"));
      await load();
      // Show the draft that was just created so it can be reviewed and activated.
      if (typeof created.id === "string") setSelectedId(created.id);
    } catch (problem) {
      setError(
        problem instanceof ClientRoutingRowError
          ? t("routing.errors.rejectedClient", {
              client: isolate(problem.clientId),
            })
          : message(problem, t("routing.errors.create"), locale),
      );
    } finally {
      setBusy(false);
    }
  };
  const syncSource = async (
    sourceId: string,
    expectedSnapshotRevision: number,
  ) => {
    const intent = JSON.stringify(["sync", sourceId, expectedSnapshotRevision]);
    setSyncingSource(sourceId);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/client-routing/sources/${encodeURIComponent(sourceId)}/sync`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": intentKey(intent) },
          body: JSON.stringify({ expectedSnapshotRevision }),
        },
      );
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      mutationKeys.current.delete(intent);
      setNotice(t("routing.notice.syncRequested"));
      await loadSources();
    } catch (problem) {
      setError(message(problem, t("routing.errors.sync"), locale));
    } finally {
      setSyncingSource(null);
    }
  };
  const activate = async () => {
    if (!activationTarget) return;
    const selected = activationTarget.row;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const body = {
        expectedRevision: Number(selected.revision),
        expectedActiveRoutingVersionId: active?.id ?? null,
      };
      const intent = JSON.stringify(["activate", selected.id, body]);
      const response = await fetch(
        `/api/client-routing/${encodeURIComponent(String(selected.id))}/activate`,
        {
          method: "POST",
          headers: {
            ...mutationHeaders,
            "idempotency-key": intentKey(intent),
          },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      mutationKeys.current.delete(intent);
      setNotice(t("routing.notice.activated"));
      setActivationTarget(null);
      await load();
    } catch (problem) {
      setError(message(problem, t("routing.errors.activate"), locale));
    } finally {
      setBusy(false);
    }
  };
  // An unfinished refresh or an unreadable list must not become the start of a new one.
  const editBlocked =
    editor !== null || busy || loading || Boolean(selected && !definition);
  if (loading && !versions.length)
    return (
      <section className="panel bot-loading" aria-busy="true">
        <p className="sr-only" role="status" aria-label={t("routing.loading")}>
          {t("routing.loading")}
        </p>
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
      </section>
    );
  if (error && !hasLoaded)
    return (
      <section className="panel settings-load-error" role="alert">
        <span>!</span>
        <div>
          <b>{t("routing.errors.unavailable")}</b>
          <p>{error}</p>
          <button className="button small" onClick={() => void load()}>
            {t("automation.common.reload")}
          </button>
        </div>
      </section>
    );
  return (
    <div className="routing-workspace" dir={direction}>
      {error ? (
        <div className="settings-feedback error bot-feedback" role="alert">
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
      {hasLoaded && !error && !versionCursor && !active ? (
        <div className="settings-feedback bot-feedback" role="status">
          <span>!</span>
          <p>
            <b>{t("routing.versions.noActiveTitle")}</b>{" "}
            {t(
              canWrite
                ? "routing.versions.noActiveWriterBody"
                : "routing.versions.noActiveBody",
            )}
          </p>
        </div>
      ) : null}
      {canWrite ? (
        <PageActions>
          <button
            className="button secondary"
            disabled={editBlocked}
            onClick={() => void newDraft()}
            type="button"
          >
            {t("routing.versions.new")}
          </button>
          <button
            className="button primary icon-action"
            disabled={editBlocked}
            onClick={() => void newDraft("new")}
            type="button"
          >
            <MarketingIcon name="plus" />
            {t("customers.add")}
          </button>
        </PageActions>
      ) : null}
      {/* The list keeps its place while someone edits, so closing returns to the same spot. */}
      <div className={styles.view} hidden={editorOpen}>
        {selected ? (
          <PublishBar
            canPublish={canWrite}
            changes={changes}
            gated={
              !externalConnectorsEnabled &&
              Boolean(
                definition?.sources.some((source) => source.kind !== "MANUAL"),
              )
            }
            liveVersion={active ? Number(active.version) : null}
            onOpen={(which) => {
              const next = which === "live" ? active : waiting;
              if (next) setSelectedId(String(next.id));
            }}
            onPublish={() => {
              if (!definition) return;
              setError(null);
              setActivationTarget({ row: selected, definition });
            }}
            publishing={busy}
            state={String(selected.state)}
            version={Number(selected.version)}
            waiting={waiting !== null}
          />
        ) : null}
        {selected &&
        selected.definition === undefined &&
        !selectedDetailErrorMessage ? (
          <section className="panel bot-loading" aria-busy="true">
            <p
              className="sr-only"
              role="status"
              aria-label={t("routing.detail.loading")}
            >
              {t("routing.detail.loading")}
            </p>
            <span aria-hidden="true" />
            <span aria-hidden="true" />
            <span aria-hidden="true" />
          </section>
        ) : selectedDetailErrorMessage ? (
          <section className="panel settings-load-error" role="alert">
            <span>!</span>
            <div>
              <b>{t("routing.detail.unavailable")}</b>
              <p>{selectedDetailErrorMessage}</p>
              <button
                className="button small"
                onClick={() => {
                  setSelectedDetailError(null);
                  setDetailRetry((value) => value + 1);
                }}
              >
                {t("automation.common.reload")}
              </button>
            </div>
          </section>
        ) : selected && definition ? (
          <div className={`routing-detail ${styles.detail}`}>
            {!editor && catalogAvailable ? (
              <RoutingQueueWarnings definition={definition} catalog={catalog} />
            ) : null}
            <Card className={styles.list}>
              <div className={styles.head}>
                <h2>
                  {t("routing.detail.title", {
                    name: definition.name,
                    version: formatNumber(Number(selected.version), locale),
                  })}
                </h2>
                <VersionState value={selected.state} />
                {canWrite ? null : (
                  <span className="tag">{t("automation.common.readOnly")}</span>
                )}
              </div>
              <CustomerList
                catalog={catalog}
                catalogLoading={catalogLoading}
                connections={connections}
                definition={definition}
                edit={
                  canWrite && !editBlocked
                    ? (id) => void newDraft({ id })
                    : null
                }
              />
            </Card>
            <SourceList
              canWrite={canWrite}
              clients={definition.clients}
              sources={definition.sources}
              states={selected.state === "ACTIVE" ? sourceStates : []}
              error={selected.state === "ACTIVE" ? sourceError : null}
              reload={loadSources}
              syncingSource={syncingSource}
              syncSource={syncSource}
              versionState={String(selected.state)}
              qualifications={visibleQualificationStates}
              integrations={integrations}
              qualifyingSource={qualifyingSource}
              qualifySource={qualifySource}
            />
            <RoutingSimulator
              key={`${String(selected.id)}:${String(selected.revision)}:${String(selected.snapshot_sha256)}`}
              versionId={String(selected.id)}
              connections={connections}
              clients={definition.clients}
              catalog={catalog}
              mutationHeaders={mutationHeaders}
            />
            {canWrite ? (
              <details className="routing-raw">
                <summary>{t("routing.detail.raw")}</summary>
                <pre>{JSON.stringify(definition, null, 2)}</pre>
              </details>
            ) : null}
          </div>
        ) : selected ? (
          <section className="panel settings-load-error" role="alert">
            <span>!</span>
            <div>
              <b>{t("routing.detail.unavailable")}</b>
            </div>
          </section>
        ) : versions.length || error ? null : (
          <Card>
            <EmptyNote
              action={
                canWrite ? (
                  <button
                    className="button primary"
                    disabled={editBlocked}
                    onClick={() => void newDraft("new")}
                    type="button"
                  >
                    {t("customers.addFirst")}
                  </button>
                ) : null
              }
              icon="people"
              title={t("customers.empty")}
            />
          </Card>
        )}
        <div className={styles.pair}>
          <section
            aria-labelledby="routing-history-title"
            className={`panel bot-version-list ${styles.history}`}
          >
            <h2 id="routing-history-title">{t("routing.versions.title")}</h2>
            <div>
              {versions.length ? (
                versions.map((row) => (
                  <button
                    key={String(row.id)}
                    id={`routing-version-${String(row.id)}`}
                    className={String(row.id) === selectedId ? "selected" : ""}
                    aria-pressed={String(row.id) === selectedId}
                    onClick={() => setSelectedId(String(row.id))}
                    type="button"
                  >
                    <span>
                      <b>
                        {t("routing.versions.version", {
                          version: formatNumber(Number(row.version), locale),
                        })}
                      </b>
                      <small>
                        <span className="sr-only">
                          {t("routing.versions.createdAt")}{" "}
                        </span>
                        <bdi>{formatTime(row.created_at, locale, t)}</bdi>
                      </small>
                    </span>
                    <VersionState value={row.state} />
                  </button>
                ))
              ) : error ? null : (
                <p className={styles.note}>
                  {t("routing.versions.emptyTitle")}
                </p>
              )}
              {versionPaginationError ? (
                <p className="bot-inline-error" role="alert">
                  {versionPaginationError}
                </p>
              ) : null}
              {versionCursor ? (
                <button
                  type="button"
                  className="routing-version-toggle"
                  disabled={loadingMoreVersions}
                  onClick={() => void loadMoreVersions()}
                >
                  {t(
                    loadingMoreVersions
                      ? "routing.versions.loadingMore"
                      : "routing.versions.loadMore",
                  )}
                </button>
              ) : null}
            </div>
          </section>
          <Suspense fallback={<SectionLoading />}>
            <NativeRoutingSync
              canWrite={canWrite}
              mutationHeaders={mutationHeaders}
              catalog={catalog}
              refreshKey={JSON.stringify(
                versions.map((row) => [row.id, row.revision, row.state]),
              )}
            />
          </Suspense>
        </div>
      </div>
      {editor !== null ? (
        <Suspense fallback={<SectionLoading />}>
          <RoutingDraftEditor
            value={editor}
            initial={editorStart?.initial ?? editor}
            openCustomer={editorStart?.openCustomer ?? null}
            separateDraft={
              waiting && selected?.state !== "DRAFT"
                ? Number(waiting.version)
                : null
            }
            error={error}
            supportOrigin={supportOrigin}
            connections={connections}
            busy={busy}
            externalConnectorsEnabled={externalConnectorsEnabled}
            setValue={setEditor}
            cancel={closeEditor}
            save={create}
            catalog={catalog}
            catalogAvailable={catalogAvailable}
            integrations={integrations}
          />
          <WhenShown run={focusEditorTitle} />
        </Suspense>
      ) : null}
      {activationTarget ? (
        <ModalDialog
          close={() => setActivationTarget(null)}
          className="modal-backdrop"
          aria-labelledby="routing-activate-title"
        >
          <div className="modal bot-confirm">
            <div>
              <h2 id="routing-activate-title">
                {t("routing.activation.title", {
                  version: formatNumber(
                    Number(activationTarget.row.version),
                    locale,
                  ),
                })}
              </h2>
              <p>
                {changes ? `${changeLabel(changes, locale, t)} ` : null}
                {t("routing.activation.description", {
                  activeVersion: active
                    ? t("routing.versions.version", {
                        version: formatNumber(Number(active.version), locale),
                      })
                    : t("routing.activation.none"),
                })}
              </p>
              {!activationTarget.definition.supportGroupIds?.length ? (
                <p className="routing-editor-help" role="note">
                  {t("routing.activation.noSupportEntries")}
                </p>
              ) : null}
              {error ? (
                <p className="bot-inline-error" role="alert">
                  {error}
                </p>
              ) : null}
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
                disabled={busy}
                {...busyButton(busy)}
                onClick={() => void activate()}
              >
                {t(
                  busy
                    ? "routing.detail.activating"
                    : "routing.activation.confirm",
                )}
              </button>
            </span>
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}
