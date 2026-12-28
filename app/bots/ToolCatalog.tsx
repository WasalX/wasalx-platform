"use client";
import { busyButton } from "../design-system/primitives";

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isAbortError } from "../../lib/bot-conversations";
import { formatNumber } from "../../lib/i18n/format";
import {
  createLatestRequestFence,
  operatorFailure,
  operatorFailureMessage,
  operatorLocalFailure,
  operatorResponseFailure,
  type OperatorFailure,
} from "../../lib/operator-ui";
import { Card, EmptyNote, IconTile, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { useVisibleRefresh } from "../use-visible-refresh";
import {
  appendCatalogRows,
  catalogData,
  refreshCatalogRows,
  type CatalogPage,
} from "./bot-data";
import {
  actionPart,
  groupActions,
  pluginLabel,
  responseError,
  type Row,
} from "./shared";
import { SectionLoading } from "../tenant-ui";
import styles from "./bots.module.css";

const ToolForm = lazy(async () => ({
  default: (await import("./ToolForm")).ToolForm,
}));

export function PluginCatalog({
  canWrite,
  mutationHeaders,
}: {
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { t, locale } = useI18n();
  const requestError = useCallback(
    (status: number) => t("automation.common.requestFailed", { status }),
    [t],
  );
  const [actions, setActions] = useState<Row[]>([]);
  const [actionCursor, setActionCursor] = useState<string | null>(null);
  const [loadingMoreActions, setLoadingMoreActions] = useState(false);
  const [paginationError, setPaginationError] = useState<string | null>(null);
  const actionPagesExtended = useRef(false);
  const [integrations, setIntegrations] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<OperatorFailure | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const saveIntent = useRef<{
    fingerprint: string;
    credentialKey: string;
    actionKey: string;
  } | null>(null);
  const restoreKeys = useRef(new Map<string, string>());
  const loadFence = useRef(createLatestRequestFence());
  const load = useCallback(
    async (background = false, signal?: AbortSignal) => {
      const request = loadFence.current.begin();
      const isCurrent = () =>
        !signal?.aborted && loadFence.current.isCurrent(request);
      if (!background) setLoading(true);
      setLoadError(null);
      try {
        const [actionsResponse, integrationsResponse] = await Promise.all([
          fetch("/api/bot-flows/actions/catalog?limit=50", {
            cache: "no-store",
            signal,
          }),
          fetch("/api/client-routing/integrations", {
            cache: "no-store",
            signal,
          }),
        ]);
        if (!actionsResponse.ok)
          throw operatorLocalFailure(
            await responseError(
              actionsResponse,
              requestError(actionsResponse.status),
            ),
          );
        if (!integrationsResponse.ok)
          throw operatorLocalFailure(
            await responseError(
              integrationsResponse,
              requestError(integrationsResponse.status),
            ),
          );
        const page = (await actionsResponse.json()) as CatalogPage;
        const nextIntegrations = (await integrationsResponse.json()) as Row[];
        if (!isCurrent()) return;
        setActions((current) =>
          refreshCatalogRows(
            current,
            page.items,
            actionPagesExtended.current,
            "id",
          ),
        );
        setActionCursor((current) =>
          actionPagesExtended.current ? current : page.next_cursor,
        );
        setPaginationError(null);
        setIntegrations(nextIntegrations);
      } catch (problem) {
        if (isCurrent() && !isAbortError(problem))
          setLoadError(
            operatorFailureMessage(problem, t("bot.errors.unavailable")),
          );
      } finally {
        if (!background && isCurrent()) setLoading(false);
      }
    },
    [requestError, t],
  );
  useEffect(() => {
    const fence = loadFence.current;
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
  useVisibleRefresh((signal) => load(true, signal), !saving);
  const loadMoreActions = async () => {
    if (!actionCursor || loadingMoreActions) return;
    setLoadingMoreActions(true);
    setPaginationError(null);
    try {
      const page = await catalogData(
        `/api/bot-flows/actions/catalog?limit=50&cursor=${encodeURIComponent(actionCursor)}`,
        requestError,
      );
      actionPagesExtended.current = true;
      setActions((current) => appendCatalogRows(current, page.items, "id"));
      setActionCursor(page.next_cursor);
    } catch {
      setPaginationError(t("plugins.catalog.loadMoreFailed"));
    } finally {
      setLoadingMoreActions(false);
    }
  };
  const saveAction = async (
    body: Record<string, unknown>,
    credential: string,
  ) => {
    const fingerprint = JSON.stringify({ body, credential });
    if (saveIntent.current?.fingerprint !== fingerprint) {
      saveIntent.current = {
        fingerprint,
        credentialKey: crypto.randomUUID(),
        actionKey: crypto.randomUUID(),
      };
    }
    const intent = saveIntent.current;
    setSaving(true);
    setMutationError(null);
    setNotice(null);
    try {
      if (credential) {
        const credentialResponse = await fetch(
          "/api/bot-flows/actions/credential",
          {
            method: "POST",
            headers: {
              ...mutationHeaders,
              "idempotency-key": intent.credentialKey,
            },
            body: JSON.stringify({ actionKey: body.actionKey, credential }),
          },
        );
        if (!credentialResponse.ok)
          throw await operatorResponseFailure(
            credentialResponse,
            requestError(credentialResponse.status),
          );
        body.secretReference = String(
          ((await credentialResponse.json()) as { secretReference: string })
            .secretReference,
        );
      }
      const response = await fetch("/api/bot-flows/actions", {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": intent.actionKey },
        body: JSON.stringify(body),
      });
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      saveIntent.current = null;
      setNotice(t("bot.actions.notice"));
      await load(true);
      return true;
    } catch (problem) {
      setMutationError(
        operatorFailure(problem, t("bot.errors.change"), locale),
      );
      return false;
    } finally {
      setSaving(false);
    }
  };
  const restoreAction = async (
    actionKey: string,
    revision: number,
    expectedRevision: number,
  ) => {
    const intent = `${actionKey}:${revision}:${expectedRevision}`;
    const key = restoreKeys.current.get(intent) ?? crypto.randomUUID();
    restoreKeys.current.set(intent, key);
    setSaving(true);
    setMutationError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/bot-flows/actions/${encodeURIComponent(actionKey)}/revisions/${revision}/restore`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": key },
          body: JSON.stringify({ expectedRevision }),
        },
      );
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      restoreKeys.current.delete(intent);
      setNotice(t("plugins.history.restored", { revision }));
      await load(true);
      return true;
    } catch (problem) {
      setMutationError(
        operatorFailure(problem, t("bot.errors.change"), locale),
      );
      return false;
    } finally {
      setSaving(false);
    }
  };
  if (loadError && !loading && !actions.length)
    return (
      <section className="panel settings-load-error" role="alert">
        <span>!</span>
        <div>
          <p>{loadError}</p>
          <button className="button small" onClick={() => void load()}>
            {t("automation.common.reload")}
          </button>
        </div>
      </section>
    );
  if (loading && !actions.length)
    return (
      <section className="panel bot-loading" aria-busy="true">
        <p className="sr-only" role="status" aria-label={t("plugins.loading")}>
          {t("plugins.loading")}
        </p>
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
      </section>
    );
  return (
    <div className="plugin-catalog">
      {loadError ? (
        <div className="settings-feedback error bot-feedback" role="alert">
          <span>!</span>
          <p>{loadError}</p>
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
      <Actions
        rows={actions}
        integrations={integrations}
        canWrite={canWrite}
        saving={saving}
        mutationError={mutationError}
        clearMutationError={() => setMutationError(null)}
        mutationHeaders={mutationHeaders}
        saveAction={saveAction}
        restoreAction={restoreAction}
        nextCursor={actionCursor}
        loadingMore={loadingMoreActions}
        paginationError={paginationError}
        loadMore={loadMoreActions}
      />
    </div>
  );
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
  saveAction: (
    body: Record<string, unknown>,
    credential: string,
  ) => Promise<boolean>;
  restoreAction: (
    actionKey: string,
    revision: number,
    expectedRevision: number,
  ) => Promise<boolean>;
  nextCursor: string | null;
  loadingMore: boolean;
  paginationError: string | null;
  loadMore: () => void;
}) {
  const { locale, t } = useI18n();
  const [editing, setEditing] = useState<Row | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const groupedActions = useMemo(() => groupActions(rows), [rows]);
  const editAction = async (row: Row) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const response = await fetch(
        `/api/bot-flows/actions/${encodeURIComponent(String(row.action_key))}`,
        { cache: "no-store" },
      );
      if (!response.ok)
        throw operatorLocalFailure(t("plugins.catalog.detailUnavailable"));
      clearMutationError();
      setEditing((await response.json()) as Row);
    } catch (problem) {
      setDetailError(
        operatorFailureMessage(problem, t("plugins.catalog.detailUnavailable")),
      );
    } finally {
      setDetailLoading(false);
    }
  };
  return (
    <div className={styles.stack}>
      {canWrite ? (
        <div className={styles.toolbar}>
          <button
            className="button primary small"
            onClick={() => {
              clearMutationError();
              setEditing({});
            }}
            type="button"
          >
            <MarketingIcon name="plus" />
            {t("plugins.actions.new")}
          </button>
        </div>
      ) : (
        <div className={styles.toolbar}>
          <Tag>{t("automation.common.readOnly")}</Tag>
        </div>
      )}
      <Card
        aria-label={t("plugins.catalog.title")}
        className={`plugin-list ${styles.list}`}
        flush
      >
        {rows.length ? (
          <>
            <div aria-hidden="true" className={styles.listHead}>
              <span>{t("botList.column.name")}</span>
              <span>{t("botList.tool.group")}</span>
              <span>{t("botList.tool.kind")}</span>
              <span>{t("botList.column.status")}</span>
            </div>
            {groupedActions.flatMap(({ key, actions: grouped }) =>
              grouped.map((row) => (
                <article className={styles.item} key={String(row.id)}>
                  <div className={styles.name}>
                    <IconTile hue="lime" icon="plugin" />
                    <span>
                      <b>{String(row.name)}</b>
                      <small>
                        <code dir="ltr">{actionPart(row.action_key)}</code>
                      </small>
                    </span>
                  </div>
                  <span className={styles.quiet}>
                    <bdi>{pluginLabel(key)}</bdi>
                  </span>
                  <span className={styles.quiet}>
                    {t(
                      String(row.kind).toUpperCase().startsWith("NOTION")
                        ? "plugins.catalog.kindNotion"
                        : "plugins.catalog.kindHttps",
                    )}{" "}
                    ·{" "}
                    {t("bot.actions.revision", {
                      revision: formatNumber(Number(row.revision), locale),
                    })}
                  </span>
                  {row.state === "ACTIVE" ? (
                    <Tag filled hue="teal" icon="check">
                      {t("botList.state.on")}
                    </Tag>
                  ) : (
                    <Tag>{t("botList.state.off")}</Tag>
                  )}
                  {canWrite ? (
                    <button
                      aria-label={t("plugins.actions.configure")}
                      title={t("plugins.actions.configure")}
                      className={styles.open}
                      aria-disabled={detailLoading}
                      aria-busy={detailLoading || undefined}
                      onClick={() => {
                        if (!detailLoading) void editAction(row);
                      }}
                      type="button"
                    >
                      <MarketingIcon name="chevronend" />
                    </button>
                  ) : null}
                </article>
              )),
            )}
          </>
        ) : (
          <EmptyNote icon="plugin" title={t("bot.actions.emptyTitle")} />
        )}
      </Card>
      {detailError ? (
        <p className="bot-inline-error" role="alert">
          {detailError}
        </p>
      ) : null}
      {paginationError ? (
        <p className="bot-inline-error" role="alert">
          {paginationError}
        </p>
      ) : null}
      {nextCursor ? (
        <div className={styles.more}>
          <button
            type="button"
            className="button secondary"
            disabled={loadingMore}
            {...busyButton(loadingMore)}
            onClick={loadMore}
          >
            {t(
              loadingMore
                ? "plugins.catalog.loadingMore"
                : "plugins.catalog.loadMore",
            )}
          </button>
        </div>
      ) : null}
      {editing ? (
        <Suspense fallback={<SectionLoading />}>
          <ToolForm
            row={editing}
            integrations={integrations}
            saving={saving}
            mutationError={mutationError}
            mutationHeaders={mutationHeaders}
            cancel={() => {
              clearMutationError();
              setEditing(null);
            }}
            save={async (body, credential) => {
              if (await saveAction(body, credential)) setEditing(null);
            }}
            restore={async (actionKey, revision, expectedRevision) => {
              if (await restoreAction(actionKey, revision, expectedRevision))
                setEditing(null);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
