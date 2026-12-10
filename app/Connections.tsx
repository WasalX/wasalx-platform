"use client";
import { lazy, Suspense, useState } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  connectionDisplayState,
  connectionIsReady,
} from "../lib/connection-readiness.ts";
import {
  type RecordRow,
  connectionNotReadyReasonKey,
  isDuplicateIdentityRejection,
  RelativeTime,
  connectionMethod,
  statusPresentation,
  Status,
  Empty,
  SectionLoading,
  WideTable,
  Toolbar,
} from "./tenant-ui";

const ConnectedDataServices = lazy(async () => ({
  default: (await import("./ClientRouting")).ConnectedDataServices,
}));

export function Connections({
  rows,
  query,
  setQuery,
  open,
  onConnect,
  canConfigure,
  mutationHeaders,
}: {
  rows: RecordRow[];
  query: string;
  setQuery: (q: string) => void;
  open: (id: string) => void;
  onConnect?: () => void;
  canConfigure: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { t, locale } = useI18n();
  const [provider, setProvider] = useState("ALL");
  const [state, setState] = useState("ALL");
  const providers = [
    ...new Set(rows.map((row) => String(row.provider))),
  ].sort();
  const states = [...new Set(rows.map(connectionDisplayState))].sort();
  // A filter whose option disappeared after a state change falls back to "All" instead of hiding every row.
  const activeProvider = providers.includes(provider) ? provider : "ALL";
  const activeState = states.includes(state) ? state : "ALL";
  const filtered = rows.filter((row) => {
    if (activeProvider !== "ALL" && String(row.provider) !== activeProvider)
      return false;
    if (activeState !== "ALL" && connectionDisplayState(row) !== activeState)
      return false;
    return `${row.name} ${row.phone ?? ""} ${row.provider} ${connectionMethod(row.provider, t)}`
      .toLowerCase()
      .includes(query.toLowerCase());
  });
  return (
    <div className="connections-workspace">
      <section
        className="panel table-panel connections-panel"
        aria-labelledby="messaging-connections-title"
      >
        <div className="panel-heading">
          <div>
            <h2 id="messaging-connections-title">
              {t("tenant.connections.messagingTitle")}
            </h2>
            <p>{t("tenant.connections.messagingHelp")}</p>
          </div>
          {canConfigure && onConnect ? (
            <button
              className="button primary icon-action connect-number-action"
              type="button"
              aria-label={t("tenant.connections.connect")}
              title={t("tenant.connections.connect")}
              onClick={onConnect}
            >
              <MarketingIcon name="plus" />
              <span className="connect-number-action-label">
                {t("tenant.connections.connect")}
              </span>
            </button>
          ) : null}
        </div>
        <Toolbar
          query={query}
          setQuery={setQuery}
          placeholder={t("tenant.connections.search")}
        >
          <label className="filter-control">
            <span className="sr-only">
              {t("tenant.connections.filterMethod")}
            </span>
            <select
              className="filter-button"
              value={activeProvider}
              onChange={(event) => setProvider(event.target.value)}
            >
              <option value="ALL">{t("tenant.connections.allMethods")}</option>
              {providers.map((value) => (
                <option key={value} value={value}>
                  {String(value).toLowerCase() === "meta"
                    ? t("tenant.connections.officialWhatsApp")
                    : t("tenant.connections.linkedDevice")}
                </option>
              ))}
            </select>
          </label>
          <label className="filter-control">
            <span className="sr-only">
              {t("tenant.connections.filterState")}
            </span>
            <select
              className="filter-button"
              value={activeState}
              onChange={(event) => setState(event.target.value)}
            >
              <option value="ALL">{t("tenant.connections.allStates")}</option>
              {states.map((value) => (
                <option key={value} value={value}>
                  {t(statusPresentation(value)[0])}
                </option>
              ))}
            </select>
          </label>
        </Toolbar>
        {filtered.length ? (
          <WideTable>
            <table className="stacked-table connection-table">
              <thead>
                <tr>
                  <th>{t("tenant.connections.connection")}</th>
                  <th>{t("tenant.connections.method")}</th>
                  <th>{t("tenant.connections.state")}</th>
                  <th>{t("tenant.connections.groups")}</th>
                  <th>{t("tenant.connections.lastEvent")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => (
                  <tr key={String(row.id)}>
                    <td>
                      <div className="cell-main">
                        <span className="provider-logo" aria-hidden="true">
                          {Array.from(String(row.name))[0]?.toLocaleUpperCase(
                            locale,
                          )}
                        </span>
                        <span>
                          <b>
                            <bdi>{String(row.name)}</bdi>
                          </b>
                          <small
                            className={row.phone ? "mono" : undefined}
                            dir={row.phone ? "ltr" : undefined}
                          >
                            <bdi>
                              {row.phone
                                ? String(row.phone)
                                : t("tenant.connection.numberPending")}
                            </bdi>
                          </small>
                        </span>
                      </div>
                    </td>
                    <td>
                      <b>
                        {String(row.provider).toLowerCase() === "meta"
                          ? t("tenant.connections.officialWhatsApp")
                          : t("tenant.connections.linkedDevice")}
                      </b>
                      <small>
                        {String(row.provider).toLowerCase() === "meta"
                          ? t("tenant.connections.officialConnection")
                          : t("tenant.connections.linkedAccount")}
                      </small>
                    </td>
                    <td>
                      {/* A working number that is not ready yet shows its badge and reason in one warning tone. */}
                      <Status
                        value={connectionDisplayState(row)}
                        tone={
                          connectionDisplayState(row) === "WORKING" &&
                          !connectionIsReady(row)
                            ? "warning"
                            : undefined
                        }
                      />
                      {connectionDisplayState(row) === "WORKING" &&
                      !connectionIsReady(row) ? (
                        <small className="warning-text">
                          {t(connectionNotReadyReasonKey(row))}
                        </small>
                      ) : null}
                      {row.action_reason &&
                      (row.state !== "PAUSED" ||
                        isDuplicateIdentityRejection(row.action_reason)) ? (
                        <small className="danger-text">
                          {t(
                            isDuplicateIdentityRejection(row.action_reason)
                              ? "tenant.connection.guidance.duplicateRemoved.body"
                              : "tenant.connections.actionRequiredBody",
                          )}
                        </small>
                      ) : null}
                    </td>
                    <td data-label={t("tenant.connections.groups")}>
                      {formatNumber(Number(row.group_count ?? 0), locale)}
                    </td>
                    <td data-label={t("tenant.connections.lastEvent")}>
                      <RelativeTime value={row.last_event_at} pastOnly />
                    </td>
                    <td>
                      <button
                        className="button small"
                        data-connection-action={String(row.id)}
                        onClick={() => open(String(row.id))}
                        aria-label={t("tenant.connections.viewNamed", {
                          name: String(row.name),
                        })}
                      >
                        {t("tenant.actions.viewDetails")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </WideTable>
        ) : (
          <Empty
            title={t("tenant.connections.emptyTitle")}
            body={t("tenant.connections.emptyBody")}
          />
        )}
      </section>
      <Suspense fallback={<SectionLoading />}>
        <ConnectedDataServices
          canWrite={canConfigure}
          mutationHeaders={mutationHeaders}
        />
      </Suspense>
    </div>
  );
}
