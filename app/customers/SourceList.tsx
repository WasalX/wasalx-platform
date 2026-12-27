"use client";

import { useState } from "react";
import { formatNumber } from "../../lib/i18n/format";
import type { ClientRoutingDefinition } from "../../packages/core/src/client-routing";
import { Card, IconTile } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import type { IconName } from "../MarketingIcon";
import {
  formatDateTime,
  isolate,
  sourceKindLabel,
  State,
  statusLabel,
  syncLabel,
  type RoutingIntegration,
  type Row,
} from "./shared";
import styles from "./customers.module.css";

const sourceIcon: Record<
  ClientRoutingDefinition["sources"][number]["kind"],
  IconName
> = { MANUAL: "list", NOTION: "file", ZOHO: "box", HTTP_JSON: "link" };

export function SourceList({
  canWrite,
  clients,
  sources,
  states,
  error,
  reload,
  syncingSource,
  syncSource,
  versionState,
  qualifications,
  integrations,
  qualifyingSource,
  qualifySource,
}: {
  canWrite: boolean;
  clients: ClientRoutingDefinition["clients"];
  sources: ClientRoutingDefinition["sources"];
  states: Row[];
  error: string | null;
  reload: () => Promise<void>;
  syncingSource: string | null;
  syncSource: (
    sourceId: string,
    expectedSnapshotRevision: number,
  ) => Promise<void>;
  versionState: string;
  qualifications: Row[];
  integrations: RoutingIntegration[];
  qualifyingSource: string | null;
  qualifySource: (sourceId: string) => Promise<void>;
}) {
  const { locale, t } = useI18n();
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const stateById = new Map(
    states.map((state) => [String(state.source_id), state]),
  );
  const qualificationById = new Map(
    qualifications.map((item) => [String(item.source_id), item]),
  );
  const copyWebhook = async (sourceName: string, path: string) => {
    try {
      await navigator.clipboard.writeText(
        new URL(path, window.location.origin).toString(),
      );
      setCopyStatus(
        t("routing.notice.copied", { source: isolate(sourceName) }),
      );
    } catch {
      setCopyStatus(t("routing.errors.copy"));
    }
  };
  return (
    <section aria-labelledby="routing-sources-title" className={styles.sources}>
      <div className={styles.head}>
        <h3 id="routing-sources-title">{t("routing.sources.title")}</h3>
        {canWrite ? (
          <a className="button secondary small" href="/app?view=connections">
            {t("customers.connectSystem")}
          </a>
        ) : null}
      </div>
      {error ? (
        <div
          className={`routing-source-error ${styles.sourceError}`}
          role="alert"
        >
          <span>{error}</span>
          <button
            type="button"
            className="button secondary small"
            onClick={() => void reload()}
          >
            {t("routing.sources.reload")}
          </button>
        </div>
      ) : null}
      <p className={styles.copied} role="status" aria-live="polite">
        {copyStatus}
      </p>
      <ul className={`routing-source-list ${styles.sourceList}`}>
        {sources.map((source) => {
          const state = stateById.get(source.id);
          const qualification = qualificationById.get(source.id);
          const integration =
            source.kind !== "MANUAL"
              ? integrations.find(
                  (item) =>
                    item.provider === source.kind &&
                    item.binding_reference === source.secretReference,
                )
              : undefined;
          const webhookPath =
            canWrite && typeof state?.webhook_path === "string"
              ? state.webhook_path
              : null;
          const listed = clients.filter(
            (client) => client.routeSourceId === source.id,
          ).length;
          const failed = Boolean(
            state &&
            (state.safe_error ||
              state.latest_job_safe_error ||
              String(state.state) === "CONFLICT" ||
              String(state.latest_job_state) === "FAILED_TERMINAL"),
          );
          return (
            <Card as="li" key={source.id}>
              <header>
                <IconTile
                  filled
                  hue={failed ? "coral" : state ? "teal" : "gray"}
                  icon={sourceIcon[source.kind]}
                />
                <span>
                  <b>{source.name}</b>
                  <small>
                    {sourceKindLabel(source.kind, t)}
                    {source.kind === "MANUAL"
                      ? null
                      : ` · ${syncLabel(source, locale, t)}`}
                  </small>
                </span>
                {state ? <State value={state.state} /> : null}
              </header>
              <dl>
                <div>
                  <dt>{t("routing.clients.title")}</dt>
                  <dd>{formatNumber(listed, locale)}</dd>
                </div>
                {source.kind === "MANUAL" ? null : (
                  <div>
                    <dt>{t("routing.sources.lastPull")}</dt>
                    <dd>{formatDateTime(state?.last_success_at, locale, t)}</dd>
                  </div>
                )}
              </dl>
              {failed ? (
                <p className="routing-source-safe-error">
                  {t("routing.sources.syncFailed")}
                </p>
              ) : null}
              {versionState === "DRAFT" && source.kind !== "MANUAL" ? (
                <div className="routing-source-qualification">
                  <span>
                    <b>{t("routing.sources.qualification")}</b>
                    <small>
                      {qualification
                        ? t("routing.sources.qualificationState", {
                            state: statusLabel(qualification.state, t),
                          })
                        : t("routing.sources.qualificationNotRun")}
                    </small>
                  </span>
                  {canWrite ? (
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={
                        !integration ||
                        qualifyingSource !== null ||
                        ["QUEUED", "RUNNING"].includes(
                          String(qualification?.state),
                        )
                      }
                      onClick={() => void qualifySource(source.id)}
                    >
                      {t(
                        qualifyingSource === source.id
                          ? "routing.sources.qualifying"
                          : "routing.sources.qualify",
                      )}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {webhookPath || (canWrite && state) ? (
                <div className="routing-source-actions wx-card-actions">
                  {webhookPath ? (
                    <button
                      type="button"
                      className="button secondary small"
                      onClick={() => void copyWebhook(source.name, webhookPath)}
                    >
                      {t("routing.sources.copy")}
                    </button>
                  ) : null}
                  {canWrite && state ? (
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={
                        syncingSource !== null ||
                        ["QUEUED", "RUNNING"].includes(
                          String(state.latest_job_state),
                        )
                      }
                      onClick={() =>
                        void syncSource(
                          source.id,
                          Number(state.snapshot_revision),
                        )
                      }
                    >
                      {syncingSource === source.id
                        ? t("routing.sources.requesting")
                        : String(state.state) === "CONFLICT" ||
                            String(state.latest_job_state) === "FAILED_TERMINAL"
                          ? t("routing.sources.retry")
                          : t("routing.sources.syncNow")}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {source.kind === "MANUAL" ? null : (
                <details className="routing-raw">
                  <summary>{t("customers.source.details")}</summary>
                  <dl>
                    <div>
                      <dt>{t("routing.sources.latestJob")}</dt>
                      <dd>
                        {state?.latest_job_state
                          ? t(
                              Number(state.latest_job_attempts) === 1
                                ? "routing.sources.job.one"
                                : "routing.sources.job",
                              {
                                state: statusLabel(state.latest_job_state, t),
                                attempts: formatNumber(
                                  Number(state.latest_job_attempts),
                                  locale,
                                ),
                              },
                            )
                          : t("automation.common.notStarted")}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("routing.sources.nextRepair")}</dt>
                      <dd>
                        {source.syncMode === "WEBHOOK"
                          ? t("routing.sources.webhookOnly")
                          : formatDateTime(state?.next_due_at, locale, t)}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("routing.sources.importedVersion")}</dt>
                      <dd>
                        {state
                          ? t("routing.sources.revision", {
                              revision: formatNumber(
                                Number(state.snapshot_revision),
                                locale,
                              ),
                            })
                          : t("automation.common.notAvailable")}
                      </dd>
                    </div>
                    {Object.entries(source.fieldMapping).map(([key, field]) => (
                      <div key={key}>
                        <dt>
                          <code dir="ltr">{key}</code>
                        </dt>
                        <dd>
                          <bdi>{field}</bdi>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </details>
              )}
            </Card>
          );
        })}
      </ul>
    </section>
  );
}
