"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatDateTime } from "../lib/i18n/format.ts";
import { parseConversationPage } from "../lib/conversations-contract.ts";
import type { ReportSummary, WaitingSummary } from "../lib/reports-contract";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { useVisibleRefresh } from "./use-visible-refresh";
import type { WorkspaceHealthState } from "./shell-waiting";

/** Reports read many messages, so they refresh less often than the waiting list. */
const REPORT_MILLISECONDS = 5 * 60_000;

export type HomeNumbers = {
  /** `none`: this person or installation has no live numbers. */
  state: "none" | "loading" | "ready" | "failed";
  waiting: WaitingSummary | null;
  today: ReportSummary["totals"] | null;
  week: ReportSummary["totals"] | null;
  /** How many open conversations the person holds, for people who do not oversee others. */
  mine: number | null;
};

/** The calendar day (YYYY-MM-DD) in a time zone, some days ago. */
export function calendarDay(now: number, timeZone?: string, daysAgo = 0) {
  const local = new Date(now);
  const part = (name: "year" | "month" | "day") =>
    Number(formatDateTime(now, "en", { timeZone, [name]: "numeric" }));
  const [year, month, day] = timeZone
    ? [part("year"), part("month"), part("day")]
    : [local.getFullYear(), local.getMonth() + 1, local.getDate()];
  return new Date(Date.UTC(year, month - 1, day - daysAgo))
    .toISOString()
    .slice(0, 10);
}

/** The report's days follow the workspace time zone, which only its answer names. */
async function readReports(execute: WorkspaceExecutor, signal?: AbortSignal) {
  const read = (timeZone?: string) => {
    const now = Date.now();
    const to = calendarDay(now, timeZone);
    return Promise.all([
      execute<ReportSummary>("REPORT_SUMMARY", { from: to, to }, signal),
      execute<ReportSummary>(
        "REPORT_SUMMARY",
        { from: calendarDay(now, timeZone, 6), to },
        signal,
      ),
    ]);
  };
  const reports = await read();
  const zone = reports[0].timezone;
  const now = Date.now();
  return calendarDay(now, zone) === calendarDay(now) ? reports : read(zone);
}

const refused = (problem: unknown) =>
  [400, 403, 404].includes(Number((problem as { status?: number })?.status));

export function useHomeNumbers(
  execute: WorkspaceExecutor | undefined,
  canReadReports: boolean,
  workspaceHealth: WorkspaceHealthState = "working",
): HomeNumbers & { reload: () => void } {
  const [numbers, setNumbers] = useState<HomeNumbers>({
    state: "loading",
    waiting: null,
    today: null,
    week: null,
    mine: null,
  });
  const reportedAt = useRef(0);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!execute || workspaceHealth !== "working") return;
      const reports = async () => {
        if (!canReadReports) return;
        if (Date.now() - reportedAt.current < REPORT_MILLISECONDS) return;
        try {
          const [today, week] = await readReports(execute, signal);
          if (signal?.aborted) return;
          reportedAt.current = Date.now();
          setNumbers((current) => ({
            ...current,
            today: today.totals,
            week: week.totals,
          }));
        } catch (problem) {
          if (signal?.aborted) return;
          // A server without reports answers the same way every time, so ask it less often too.
          if (refused(problem)) reportedAt.current = Date.now();
          // Without a report Home leaves these numbers out.
          setNumbers((current) => ({ ...current, today: null, week: null }));
        }
      };
      const mine = canReadReports
        ? null
        : execute<unknown>(
            "CONVERSATION_LIST",
            { view: "mine", limit: 1 },
            signal,
          )
            .then((page) => parseConversationPage(page).counts.mine)
            // Without this count Home leaves it out.
            .catch(() => null);
      // Both numbers appear together, so neither moves the other.
      const waiting = async () => {
        try {
          const summary = await execute<WaitingSummary>(
            "WAITING_SUMMARY",
            {},
            signal,
          );
          const held = await mine;
          if (!Array.isArray(summary?.teams) || !Array.isArray(summary.longest))
            throw new Error("Invalid waiting summary");
          if (!signal?.aborted)
            setNumbers((current) => ({
              ...current,
              state: "ready",
              waiting: summary,
              mine: held,
            }));
        } catch (problem) {
          const held = await mine;
          if (!signal?.aborted)
            setNumbers((current) => ({
              ...current,
              state: refused(problem) ? "none" : "failed",
              waiting: null,
              mine: held,
            }));
        }
      };
      await Promise.all([waiting(), reports()]);
    },
    [canReadReports, execute, workspaceHealth],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  useVisibleRefresh(load, Boolean(execute) && workspaceHealth === "working");
  return {
    ...numbers,
    state: execute && workspaceHealth === "working" ? numbers.state : "none",
    reload: () => {
      if (!execute || workspaceHealth !== "working") return;
      setNumbers((current) => ({ ...current, state: "loading" }));
      void load();
    },
  };
}
