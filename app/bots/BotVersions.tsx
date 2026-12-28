"use client";
import { busyButton } from "../design-system/primitives";

import { useEffect, useMemo, useState } from "react";
import { isAbortError } from "../../lib/bot-conversations";
import { formatDateTime, formatNumber } from "../../lib/i18n/format";
import { compareWorkflowDefinitions } from "../../lib/workflow-graph";
import { Card, SectionHead, Tag, type Hue } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { nodeDescription, nodeTitle } from "./editor/flow-model";
import { comparisonSettingValue, flowDefinition } from "./bot-text";
import { statusLabel, type Row, type SupportTeam } from "./shared";
import styles from "./bots.module.css";

const changeHues: Record<string, Hue> = {
  added: "teal",
  changed: "amber",
  removed: "coral",
};

const versionHue = (state: unknown): Hue =>
  state === "ACTIVE" ? "teal" : state === "DRAFT" ? "violet" : "gray";

/** The published version is the natural base; without one, the next older version is. */
export function comparisonBase(row: Row, versions: Row[]) {
  const others = versions.filter(
    (version) =>
      String(version.flow_version_id) !== String(row.flow_version_id),
  );
  return (
    others.find((version) => version.state === "ACTIVE") ??
    others.find((version) => Number(version.version) < Number(row.version)) ??
    others[0]
  );
}

export function BotVersions({
  canWrite,
  loadMore,
  loadingMore,
  nextCursor,
  restore,
  restoring,
  row,
  select,
  supportTeams,
  versions,
}: {
  canWrite: boolean;
  loadMore: () => void;
  loadingMore: boolean;
  nextCursor: string | null;
  restore: (row: Row) => void;
  restoring: boolean;
  row: Row;
  select: (id: string) => void;
  supportTeams: SupportTeam[];
  versions: Row[];
}) {
  const { locale, t } = useI18n();
  return (
    <div className={styles.columns}>
      <VersionChanges
        key={String(row.flow_version_id)}
        row={row}
        supportTeams={supportTeams}
        versions={versions}
      />
      <Card aria-labelledby="bot-versions-title">
        <SectionHead
          id="bot-versions-title"
          title={t("botList.tabs.versions")}
        />
        <ul className={`bot-versions ${styles.rows}`}>
          {versions.map((version) => {
            const id = String(version.flow_version_id);
            const number = formatNumber(Number(version.version), locale);
            const at = version.activated_at ?? version.created_at;
            return (
              <li key={id}>
                <button
                  id={`bot-flow-version-${id}`}
                  aria-pressed={id === String(row.flow_version_id)}
                  className={styles.version}
                  onClick={() => select(id)}
                  type="button"
                >
                  <Tag hue={versionHue(version.state)}>
                    <span className="sr-only">
                      {t("botList.version.number", { version: number })}
                    </span>
                    <span aria-hidden="true">{number}</span>
                  </Tag>
                  <span className={styles.rowText}>
                    <b>
                      {version.state === "ACTIVE"
                        ? t("botList.version.inUse")
                        : statusLabel(version.state, t)}
                    </b>
                    {at ? (
                      <small>
                        {formatDateTime(String(at), locale, {
                          dateStyle: "medium",
                        })}
                      </small>
                    ) : null}
                  </span>
                </button>
                {canWrite && version.state === "RETIRED" ? (
                  <button
                    aria-label={t("botList.version.restoreNamed", {
                      version: number,
                    })}
                    className="button secondary small"
                    disabled={restoring}
                    onClick={() => restore(version)}
                    type="button"
                  >
                    {t("bot.flow.restore")}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
        {nextCursor ? (
          <div className={styles.more}>
            <button
              className="button secondary small"
              disabled={loadingMore}
              {...busyButton(loadingMore)}
              onClick={loadMore}
              type="button"
            >
              {t(loadingMore ? "bot.flows.loadingMore" : "bot.flows.loadMore")}
            </button>
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function VersionChanges({
  row,
  supportTeams,
  versions,
}: {
  row: Row;
  supportTeams: SupportTeam[];
  versions: Row[];
}) {
  const { locale, t } = useI18n();
  const comparable = useMemo(
    () =>
      versions.filter(
        (version) =>
          String(version.flow_version_id) !== String(row.flow_version_id),
      ),
    [row.flow_version_id, versions],
  );
  const [comparisonId, setComparisonId] = useState("");
  const summary =
    comparable.find(
      (version) => String(version.flow_version_id) === comparisonId,
    ) ?? comparisonBase(row, versions);
  const baseId = String(summary?.flow_version_id ?? "");
  const [detail, setDetail] = useState<{ id: string; row: Row } | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const summaryDefinition = summary?.definition;
  useEffect(() => {
    if (!baseId || summaryDefinition !== undefined) return;
    const controller = new AbortController();
    void fetch(`/api/bot-flows/${encodeURIComponent(baseId)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) =>
        response.ok
          ? (response.json() as Promise<Row>)
          : Promise.reject(new Error()),
      )
      .then((loaded) => {
        setDetail({ id: baseId, row: loaded });
        setFailedId(null);
      })
      .catch((problem) => {
        if (!isAbortError(problem)) setFailedId(baseId);
      });
    return () => controller.abort();
  }, [baseId, summaryDefinition]);

  const definition = useMemo(
    () => flowDefinition(row.definition),
    [row.definition],
  );
  const baseRow =
    summaryDefinition !== undefined
      ? summary
      : detail?.id === baseId
        ? detail.row
        : undefined;
  const baseDefinition = useMemo(
    () => (baseRow ? flowDefinition(baseRow.definition) : null),
    [baseRow],
  );
  const comparison = useMemo(
    () =>
      definition && baseDefinition
        ? compareWorkflowDefinitions(baseDefinition, definition)
        : null,
    [baseDefinition, definition],
  );
  const changes = useMemo(
    () => comparison?.nodes.filter((node) => node.kind !== "unchanged"),
    [comparison],
  );
  return (
    <Card className="bot-changes">
      <SectionHead
        action={
          comparable.length ? (
            <label className={styles.compare}>
              {t("bot.comparison.compareWith")}
              <select
                onChange={(event) => setComparisonId(event.target.value)}
                value={baseId}
              >
                {comparable.map((version) => (
                  <option
                    key={String(version.flow_version_id)}
                    value={String(version.flow_version_id)}
                  >
                    {t("bot.comparison.versionOption", {
                      version: formatNumber(Number(version.version), locale),
                      state: statusLabel(version.state, t),
                    })}
                  </option>
                ))}
              </select>
            </label>
          ) : null
        }
        title={
          !summary
            ? t("bot.comparison.title")
            : t(
                Number(summary.version) < Number(row.version)
                  ? "botList.changes.since"
                  : "botList.changes.compared",
                { version: formatNumber(Number(summary.version), locale) },
              )
        }
      />
      {!summary ? (
        <p className={styles.blocker}>{t("bot.comparison.noOtherVersion")}</p>
      ) : failedId === baseId || (baseRow && !baseDefinition) || !definition ? (
        <p className="bot-inline-error" role="alert">
          {t("bot.comparison.unavailable")}
        </p>
      ) : !comparison ? (
        <p className={styles.blocker} role="status">
          {t("bot.comparison.loading")}
        </p>
      ) : !comparison.settings.length && !changes?.length ? (
        <p className={styles.blocker}>{t("bot.comparison.identical")}</p>
      ) : (
        <ul className={styles.rows}>
          {comparison.settings.map((setting) => (
            <li data-change="changed" key={setting.field}>
              <Tag hue="amber">{t("bot.comparison.changed")}</Tag>
              <span className={styles.rowText}>
                <b>{t(`bot.comparison.setting.${setting.field}`)}</b>
                <small>
                  <bdi>
                    {comparisonSettingValue(
                      setting.field,
                      setting.before,
                      baseDefinition,
                      locale,
                      t,
                    )}
                  </bdi>{" "}
                  <span className="reading-arrow" aria-hidden="true">
                    <MarketingIcon name="arrow" />
                  </span>{" "}
                  <bdi>
                    {comparisonSettingValue(
                      setting.field,
                      setting.after,
                      definition,
                      locale,
                      t,
                    )}
                  </bdi>
                </small>
              </span>
            </li>
          ))}
          {changes?.map((change) => {
            const node = change.after ?? change.before!;
            const before = change.before
              ? nodeDescription(
                  change.before,
                  locale,
                  t,
                  supportTeams,
                  baseDefinition?.nodes,
                )
              : "";
            const after = change.after
              ? nodeDescription(
                  change.after,
                  locale,
                  t,
                  supportTeams,
                  definition.nodes,
                )
              : "";
            return (
              <li data-change={change.kind} key={change.id}>
                <Tag hue={changeHues[change.kind]}>
                  {t(`bot.comparison.${change.kind}`)}
                </Tag>
                <span className={styles.rowText}>
                  <b>{nodeTitle(node.type, t)}</b>
                  <small>
                    {change.kind === "added" ? (
                      <bdi>{after}</bdi>
                    ) : change.kind === "removed" ? (
                      <bdi>{before}</bdi>
                    ) : before === after ? (
                      <>
                        <bdi>{after}</bdi> · {t("botList.changes.other")}
                      </>
                    ) : (
                      <>
                        <bdi>{before}</bdi>{" "}
                        <span className="reading-arrow" aria-hidden="true">
                          <MarketingIcon name="arrow" />
                        </span>{" "}
                        <bdi>{after}</bdi>
                      </>
                    )}
                  </small>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
