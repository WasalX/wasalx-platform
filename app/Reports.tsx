"use client";

import { useEffect, useState } from "react";
import { formatNumber } from "../lib/i18n/format";
import {
  REPORT_MAXIMUM_DAYS,
  type ReportSummary,
  type WaitingSummary,
} from "../lib/reports-contract";
import { Card, EmptyNote } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n, useRelativeClock } from "./I18nProvider";
import { PageActions } from "./PageActions";
import { ReportBody } from "./ReportBody";
import {
  addDays,
  EMPTY_URL_PARAMS,
  isEmptyReport,
  readReportFilter,
  reportCsv,
  reportInput,
  reportRange,
  reportUrlParams,
  todayIn,
  type ReportFilter,
  type ReportPeriod,
} from "./reports-model";
import styles from "./Reports.module.css";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { NativeDateField, SectionLoading } from "./tenant-ui";
import type { WorkspaceHealthState } from "./shell-waiting";
import {
  isCurrentUrlView,
  readWindowSearch,
  syncUrlViewParams,
} from "./url-view-state";

type Team = { id: string; name: string };
type Answer = {
  key: string;
  report?: ReportSummary;
  range?: { from: string; to: string };
  failure?: "unavailable" | "failed";
};

const UNAVAILABLE = new Set([400, 403, 404, 501]);

export function Reports({
  execute,
  workspaceHealth = "working",
}: {
  execute: WorkspaceExecutor;
  workspaceHealth?: WorkspaceHealthState;
}) {
  const { locale, t, timeZone } = useI18n();
  const now = useRelativeClock();
  const [filter, setFilter] = useState(() =>
    readReportFilter(readWindowSearch()),
  );
  const [workspaceZone, setWorkspaceZone] = useState<string | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [attempt, setAttempt] = useState(0);

  // The first answer names the workspace time zone. If its day differs from the
  // browser's, the range changes and the report is read again for the right days.
  const today = todayIn(workspaceZone ?? timeZone ?? "UTC", now);
  const range = reportRange(filter, today);
  const problem = "problem" in range ? range.problem : null;
  const { from, to } = "problem" in range ? { from: "", to: "" } : range;
  const team = filter.team;
  const key = [from, to, team, attempt].join("|");
  const ready = !problem && timeZone !== null;

  useEffect(() => {
    if (!ready || workspaceHealth !== "working") return;
    const controller = new AbortController();
    const { signal } = controller;
    execute<ReportSummary>(
      "REPORT_SUMMARY",
      reportInput({ from, to }, team),
      signal,
    ).then(
      (report) => {
        if (signal.aborted) return;
        setWorkspaceZone(report.timezone);
        // Only the answer for every team lists them all.
        if (!team)
          setTeams(report.by_team.map(({ id, name }) => ({ id, name })));
        setAnswer({ key, report, range: { from, to } });
      },
      (reason: { status?: number } | null) => {
        if (signal.aborted) return;
        setAnswer({
          key,
          failure: UNAVAILABLE.has(reason?.status ?? 0)
            ? "unavailable"
            : "failed",
        });
      },
    );
    return () => controller.abort();
  }, [execute, from, key, ready, team, to, workspaceHealth]);

  // A link that opens one team still offers the others.
  const needsTeams = Boolean(team) && teams.length === 0;
  useEffect(() => {
    if (!needsTeams || workspaceHealth !== "working") return;
    const controller = new AbortController();
    execute<WaitingSummary>("WAITING_SUMMARY", {}, controller.signal).then(
      (summary) => {
        if (!controller.signal.aborted)
          setTeams(summary.teams.map(({ id, name }) => ({ id, name })));
      },
      () => {},
    );
    return () => controller.abort();
  }, [execute, needsTeams, workspaceHealth]);

  useEffect(() => {
    const restore = () => {
      if (isCurrentUrlView(readWindowSearch(), "reports"))
        setFilter(readReportFilter(readWindowSearch()));
    };
    window.addEventListener("popstate", restore);
    return () => {
      window.removeEventListener("popstate", restore);
      // Another screen must not inherit the choices of this one.
      if (!isCurrentUrlView(readWindowSearch(), "reports"))
        syncUrlViewParams(EMPTY_URL_PARAMS);
    };
  }, []);

  const change = (next: ReportFilter, history: "push" | "replace" = "push") => {
    setFilter(next);
    syncUrlViewParams(reportUrlParams(next), "reports", history);
  };
  const choosePeriod = (period: ReportPeriod) =>
    change({
      ...filter,
      period,
      // A custom period starts from the days that are already shown.
      from: period === "custom" ? from || addDays(today, -6) : "",
      to: period === "custom" ? to || today : "",
    });

  const report = answer?.report;
  const loading = ready && answer?.key !== key;
  const current = !problem && !loading;
  const empty = report ? isEmptyReport(report) : true;
  const teamOptions =
    team && !teams.some(({ id }) => id === team)
      ? [
          {
            id: team,
            name:
              report?.by_team.find(({ id }) => id === team)?.name ??
              t("reports.selectedTeam"),
          },
          ...teams,
        ]
      : teams;

  const download = () => {
    if (!report || !answer?.range) return;
    const seconds = (label: string) => t("reports.csv.seconds", { label });
    const csv = reportCsv(report, answer.range, {
      totals: t("reports.totals"),
      byDay: t("reports.byDay"),
      byTeam: t("reports.byTeam"),
      byPerson: t("reports.byPerson"),
      from: t("reports.from"),
      to: t("reports.to"),
      timezone: t("reports.csv.timezone"),
      day: t("reports.day"),
      team: t("reports.team"),
      person: t("reports.person"),
      conversations: t("reports.conversations"),
      received: t("reports.received"),
      answered: t("reports.answered"),
      replies: t("reports.replies"),
      closed: t("reports.closed"),
      firstReply: seconds(t("reports.firstReply")),
      withinTarget: t("reports.csv.withinTarget"),
      withTarget: t("reports.csv.withTarget"),
      topTags: t("reports.topTags"),
      tag: t("reports.tag"),
      closeTime: seconds(t("reports.closeTime")),
      rating: t("reports.rating"),
      ratings: t("reports.csv.ratings"),
    });
    const url = URL.createObjectURL(
      new Blob([csv], { type: "text/csv;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `reports-${answer.range.from}-${answer.range.to}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  return (
    <div className={styles.reports}>
      <PageActions>
        <Button
          disabled={!current || Boolean(answer?.failure) || empty}
          onClick={download}
        >
          {t("reports.export")}
        </Button>
      </PageActions>

      <div className={styles.filters}>
        <label>
          {t("reports.period")}
          <select
            onChange={(event) =>
              choosePeriod(event.currentTarget.value as ReportPeriod)
            }
            value={filter.period}
          >
            <option value="7">
              {t("reports.period.week", { count: formatNumber(7, locale) })}
            </option>
            <option value="30">
              {t("reports.period.month", { count: formatNumber(30, locale) })}
            </option>
            <option value="90">
              {t("reports.period.quarter", { count: formatNumber(90, locale) })}
            </option>
            <option value="custom">{t("reports.period.custom")}</option>
          </select>
        </label>
        <label>
          {t("reports.team")}
          <select
            onChange={(event) =>
              change({ ...filter, team: event.currentTarget.value })
            }
            value={team}
          >
            <option value="">{t("reports.allTeams")}</option>
            {teamOptions.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {filter.period === "custom"
          ? (["from", "to"] as const).map((field) => (
              <NativeDateField
                aria-invalid={problem ? true : undefined}
                key={field}
                label={t(`reports.${field}`)}
                max={today}
                onChange={(event) =>
                  change(
                    { ...filter, [field]: event.currentTarget.value },
                    "replace",
                  )
                }
                type="date"
                value={filter[field]}
              />
            ))
          : null}
      </div>

      {problem ? (
        <p className={styles.problem} role="alert">
          {t(`reports.problem.${problem}`, {
            count: formatNumber(REPORT_MAXIMUM_DAYS, locale),
          })}
        </p>
      ) : answer?.failure && current ? (
        <Card>
          <div role="alert">
            <EmptyNote
              action={
                answer.failure === "failed" ? (
                  <Button onClick={() => setAttempt((value) => value + 1)}>
                    {t("common.actions.retry")}
                  </Button>
                ) : team ? (
                  <Button onClick={() => change({ ...filter, team: "" })}>
                    {t("reports.showAllTeams")}
                  </Button>
                ) : undefined
              }
              icon={answer.failure === "failed" ? "alert" : "chart"}
              title={t(`reports.${answer.failure}`)}
            />
          </div>
        </Card>
      ) : workspaceHealth !== "working" ? (
        <Card>
          <EmptyNote icon="chart" title={t("reports.unavailable")} />
        </Card>
      ) : !report ? (
        <Card>
          <SectionLoading />
        </Card>
      ) : (
        <>
          <span className="sr-only" role="status">
            {loading ? t("reports.loading") : ""}
          </span>
          <div aria-busy={loading} className={styles.body}>
            {empty ? (
              <Card>
                <EmptyNote icon="chart" title={t("reports.empty")} />
              </Card>
            ) : (
              <ReportBody report={report} />
            )}
          </div>
        </>
      )}
    </div>
  );
}
