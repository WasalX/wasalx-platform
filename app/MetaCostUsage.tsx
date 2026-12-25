"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { MetaCostUsageSnapshot } from "../packages/core/src/meta-cost";
import { formatDateTime, formatNumber } from "../lib/i18n/format";
import { useI18n } from "./I18nProvider";
import { NativeDateField, ScrollRegion } from "./tenant-ui";
import { useVisibleRefresh } from "./use-visible-refresh";
import { Card, Tag } from "./design-system/kit";
import styles from "./MetaCostUsage.module.css";
import { MetaCostStatements } from "./MetaCostStatements";

export type CostAccount = { id: string; names: string[] };
export type CostUsage = MetaCostUsageSnapshot & {
  accounts?: CostAccount[];
  tariffs?: Array<Record<string, unknown>>;
};
type PlatformScope = { tenantId: string; csrfToken: string };

/** The UTC month that starts `back` months before `now`, in the period fields' own format. */
export function utcMonth(now: Date, back: number) {
  const start = (offset: number) =>
    new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back + offset, 1),
    )
      .toISOString()
      .slice(0, 16);
  return { from: start(0), to: start(1) };
}
/** One summary per purpose and traffic source. Amounts of different kinds are never added together. */
export function costSummaries(
  snapshot: Pick<CostUsage, "coverage" | "totals">,
) {
  const groups = snapshot.coverage.map((item) => ({
    purpose: item.purpose,
    mode: item.evidence_mode,
    counts: item as typeof item | null,
    totals: [] as CostUsage["totals"],
  }));
  for (const total of snapshot.totals) {
    let group = groups.find(
      (item) =>
        item.purpose === total.purpose && item.mode === total.evidenceMode,
    );
    if (!group) {
      group = {
        purpose: total.purpose,
        mode: total.evidenceMode,
        counts: null,
        totals: [],
      };
      groups.push(group);
    }
    group.totals.push(total);
  }
  return groups;
}

export function MetaCostUsage({
  open,
  canExport,
  platform,
  management,
  refreshKey = 0,
  connectionName,
}: {
  open: boolean;
  canExport: boolean;
  platform?: PlatformScope;
  refreshKey?: number;
  /** Starts on the one account that serves this connection. */
  connectionName?: string;
  management?: (
    snapshot: CostUsage,
    accountId: string,
    window: { from: string; to: string },
  ) => ReactNode;
}) {
  const { locale, t } = useI18n();
  const [accounts, setAccounts] = useState<CostAccount[]>([]),
    [account, setAccount] = useState("unattributed");
  const [months] = useState(() => {
    const now = new Date();
    return Array.from({ length: 12 }, (_, back) => utcMonth(now, back));
  });
  const [window, setWindow] = useState(months[0]!),
    [customPeriod, setCustomPeriod] = useState(false),
    accountChosen = useRef(!connectionName && !platform);
  const [loaded, setLoaded] = useState<{
      scope: string;
      value: CostUsage;
    } | null>(null),
    [loading, setLoading] = useState(false),
    [failed, setFailed] = useState(false),
    [downloading, setDownloading] = useState(false),
    [page, setPage] = useState(0);
  const sequence = useRef(0),
    alive = useRef(true);
  const invalidate = useCallback(() => {
    sequence.current++;
  }, []);
  const query = new URLSearchParams({
    accountId: account,
    from: `${window.from}:00.000Z`,
    to: `${window.to}:00.000Z`,
  }).toString();
  const endpoint = platform
    ? `/api/platform-console/meta-costs/tenants/${platform.tenantId}`
    : "/api/meta-costs/usage";
  const scope = `${endpoint}?${query}`;
  const snapshot = loaded?.scope === scope ? loaded.value : null;
  const invalid =
    !window.from ||
    !window.to ||
    window.from >= window.to ||
    Date.parse(`${window.to}Z`) - Date.parse(`${window.from}Z`) >
      366 * 86400000;
  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!open || invalid) return;
      const current = ++sequence.current;
      setLoading(true);
      setFailed(false);
      try {
        const [response, accountResponse] = await Promise.all([
          fetch(`${endpoint}?${query}`, { cache: "no-store", signal }),
          platform
            ? null
            : fetch("/api/meta-costs/accounts", { cache: "no-store", signal }),
        ]);
        if (!response.ok || (accountResponse && !accountResponse.ok))
          throw new Error("unavailable");
        const value = (await response.json()) as CostUsage;
        const choices = accountResponse
          ? ((await accountResponse.json()) as CostAccount[])
          : (value.accounts ?? []);
        if (!value.complete) throw new Error("incomplete");
        if (alive.current && current === sequence.current) {
          setLoaded({ scope, value });
          setAccounts(choices);
          if (!accountChosen.current) {
            accountChosen.current = true;
            // An operator starts on the first account; a connection on its own one.
            const own = platform
              ? choices.slice(0, 1)
              : choices.filter((item) => item.names.includes(connectionName!));
            if (own.length === 1) setAccount(own[0]!.id);
          }
        }
      } catch (error) {
        if (
          !(error instanceof DOMException && error.name === "AbortError") &&
          alive.current &&
          current === sequence.current
        ) {
          setFailed(true);
          setLoaded(null);
        }
      } finally {
        if (alive.current && current === sequence.current) setLoading(false);
      }
    },
    [open, invalid, endpoint, query, scope, platform, connectionName],
  );
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      invalidate();
    };
  }, [invalidate]);
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load(controller.signal);
    });
    return () => {
      invalidate();
      controller.abort();
    };
  }, [load, refreshKey, invalidate]);
  useVisibleRefresh(load, open && !invalid, 60_000);
  const download = async () => {
    if (downloading || !snapshot || loading || invalid) return;
    const current = sequence.current;
    setDownloading(true);
    setFailed(false);
    try {
      const path = platform ? `${endpoint}/export` : "/api/meta-costs/export";
      const response = await fetch(`${path}?${query}`, { cache: "no-store" });
      if (
        !response.ok ||
        !(response.headers.get("content-type") ?? "").startsWith("text/csv")
      )
        throw new Error("export");
      const blob = await response.blob();
      if (blob.size > 10 * 1024 * 1024) throw new Error("export limit");
      if (!alive.current || current !== sequence.current) return;
      const url = URL.createObjectURL(blob),
        link = document.createElement("a");
      link.href = url;
      link.download = "wasalx-meta-costs.csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      if (alive.current && current === sequence.current) setFailed(true);
    } finally {
      if (alive.current) setDownloading(false);
    }
  };
  const currentPage = Math.min(
    page,
    Math.max(0, Math.ceil((snapshot?.rows.length ?? 0) / 100) - 1),
  );
  const rows =
    snapshot?.rows.slice(currentPage * 100, (currentPage + 1) * 100) ?? [];
  const month = months.findIndex(
      (item) => item.from === window.from && item.to === window.to,
    ),
    custom = customPeriod || month < 0;
  return open ? (
    <div className={styles.content}>
      <div className={`${styles.filters} ${styles.period}`}>
        <label>
          {t("officialAdmin.costs.month")}
          <select
            value={custom ? "custom" : month}
            onChange={(event) => {
              const next = event.target.value;
              setCustomPeriod(next === "custom");
              if (next !== "custom") {
                setWindow(months[Number(next)]!);
                setPage(0);
              }
            }}
          >
            {months.map((item, index) => (
              <option key={item.from} value={index}>
                {formatDateTime(`${item.from}Z`, locale, {
                  month: "long",
                  year: "numeric",
                  timeZone: "UTC",
                })}
              </option>
            ))}
            <option value="custom">{t("officialAdmin.costs.custom")}</option>
          </select>
        </label>
        <label>
          {t("cost.account")}
          <select
            value={account}
            onChange={(event) => {
              accountChosen.current = true;
              setAccount(event.target.value);
              setPage(0);
            }}
          >
            <option value="unattributed">{t("cost.unattributed")}</option>
            {accounts.map((item, index) => (
              <option key={item.id} value={item.id}>
                {item.names.join(" / ") ||
                  t("cost.accountFallback", {
                    count: formatNumber(index + 1, locale),
                  })}
              </option>
            ))}
          </select>
        </label>
        {canExport ? (
          <button
            type="button"
            disabled={loading || downloading || !snapshot || invalid}
            onClick={() => void download()}
          >
            {t(downloading ? "cost.exporting" : "cost.export")}
          </button>
        ) : null}
      </div>
      <div className={`${styles.filters} ${styles.period}`} hidden={!custom}>
        <NativeDateField
          label={t("cost.from")}
          type="datetime-local"
          value={window.from}
          onChange={(event) => {
            const from = event.currentTarget.value;
            setCustomPeriod(true);
            setWindow((period) => ({ ...period, from }));
            setPage(0);
          }}
        />
        <NativeDateField
          label={t("cost.to")}
          type="datetime-local"
          value={window.to}
          onChange={(event) => {
            const to = event.currentTarget.value;
            setCustomPeriod(true);
            setWindow((period) => ({ ...period, to }));
            setPage(0);
          }}
        />
      </div>
      {invalid ? <p role="alert">{t("cost.invalidPeriod")}</p> : null}
      {failed ? (
        <p role="alert">
          {t("cost.failed")}{" "}
          <button type="button" onClick={() => void load()}>
            {t("cost.retry")}
          </button>
        </p>
      ) : null}
      {loading ? <p role="status">{t("cost.loading")}</p> : null}
      {snapshot ? (
        <>
          {management?.(snapshot, account, {
            from: `${window.from}:00.000Z`,
            to: `${window.to}:00.000Z`,
          })}
          {costSummaries(snapshot).map((group) => (
            <Card
              as="div"
              key={`${group.purpose}-${group.mode}`}
              className={styles.summary}
            >
              <div className={styles.summaryHead}>
                <b>{t(`cost.purpose.${group.purpose}`)}</b>
                <Tag hue={group.mode === "LIVE" ? "teal" : "gray"}>
                  {t(`cost.mode.${group.mode}`)}
                </Tag>
              </div>
              <dl className={styles.figures}>
                <div>
                  <dt>{t("officialAdmin.costs.estimate")}</dt>
                  {group.totals.length ? (
                    group.totals.map((item) => (
                      <dd key={`${item.currency}-${item.tariffVersionId}`}>
                        <strong>
                          {item.amount === null ? (
                            t("cost.partialPeriod")
                          ) : (
                            <bdi dir="ltr">{`${item.currency} ${item.amount}`}</bdi>
                          )}
                        </strong>
                        <small>{t(`cost.rounding.${item.rounding}`)}</small>
                        {item.partialPeriod ? (
                          <button
                            type="button"
                            onClick={() => {
                              setWindow({
                                from: new Date(item.periodFrom)
                                  .toISOString()
                                  .slice(0, 16),
                                to: new Date(item.periodTo)
                                  .toISOString()
                                  .slice(0, 16),
                              });
                              setPage(0);
                            }}
                          >
                            {t("cost.wholePeriod")}
                          </button>
                        ) : null}
                      </dd>
                    ))
                  ) : (
                    <dd>
                      <strong>{t("cost.pending")}</strong>
                    </dd>
                  )}
                </div>
                {group.counts
                  ? (
                      [
                        ["delivered", group.counts.delivered],
                        ["priced", group.counts.estimated],
                        ["free", group.counts.reported_free],
                        ["unresolved", group.counts.unresolved],
                      ] as const
                    ).map(([name, count]) => (
                      <div key={name}>
                        <dt>{t(`officialAdmin.costs.${name}`)}</dt>
                        <dd>
                          <strong>{formatNumber(count, locale)}</strong>
                        </dd>
                      </div>
                    ))
                  : null}
              </dl>
            </Card>
          ))}
          {snapshot.rows.length ? (
            <Card as="div" flush className={styles.tableCard}>
              <ScrollRegion
                className={`${styles.tableWrap} ${styles.usageScroll}`}
                aria-label={t("cost.tableCaption")}
              >
                <table className={`stacked-table ${styles.usageTable}`}>
                  <caption>{t("cost.tableCaption")}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t("cost.when")}</th>
                      <th scope="col">{t("cost.basis")}</th>
                      <th scope="col">{t("cost.state")}</th>
                      <th scope="col">{t("cost.amount")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={`${row.deliveryId}-${row.purpose}`}>
                        <td>
                          {formatDateTime(
                            row.deliveredAt ?? row.observedAt,
                            locale,
                            {
                              dateStyle: "medium",
                              timeStyle: "short",
                              timeZone: "UTC",
                            },
                          )}
                        </td>
                        <td data-label={t("cost.basis")}>
                          {t(`cost.purpose.${row.purpose}`)}
                          <small>
                            {t(`cost.mode.${row.evidenceMode}`)} ·{" "}
                            {t(`cost.payer.${row.payerState}`)}
                          </small>
                        </td>
                        <td data-label={t("cost.state")}>
                          {t(`cost.state.${row.state}`)}
                          <small>{t(`cost.reason.${row.reason}`)}</small>
                        </td>
                        <td data-label={t("cost.amount")}>
                          {row.amount === null ? (
                            t("cost.pending")
                          ) : (
                            <bdi dir="ltr">{`${row.currency} ${row.amount}`}</bdi>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
              {snapshot.rows.length > 100 ? (
                <nav className={styles.pagination} aria-label={t("cost.pages")}>
                  <button
                    type="button"
                    disabled={currentPage === 0}
                    onClick={() => setPage(currentPage - 1)}
                  >
                    {t("cost.previous")}
                  </button>
                  <span>
                    {t("cost.page", {
                      page: formatNumber(currentPage + 1, locale),
                      count: formatNumber(
                        Math.ceil(snapshot.rows.length / 100),
                        locale,
                      ),
                    })}
                  </span>
                  <button
                    type="button"
                    disabled={(currentPage + 1) * 100 >= snapshot.rows.length}
                    onClick={() => setPage(currentPage + 1)}
                  >
                    {t("cost.next")}
                  </button>
                </nav>
              ) : null}
            </Card>
          ) : (
            <p>{t("cost.empty")}</p>
          )}
          <p className={styles.help}>{t("cost.description")}</p>
          {!platform && account !== "unattributed" ? (
            <MetaCostStatements
              key={account}
              query={query}
              canExport={canExport}
            />
          ) : null}
        </>
      ) : null}
    </div>
  ) : null;
}
