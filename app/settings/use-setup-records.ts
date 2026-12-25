"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useVisibleRefresh } from "../use-visible-refresh";
import {
  createSetupRecords,
  type SetupArea,
  type SetupPage,
} from "./setup-records";
import type { SetupScreenProps } from "./workspace-executor";

/**
 * The records of one setup screen: `state` plus create, save, remove, check and reload.
 * `area` must be a constant outside the component. Show `SetupNotice` above the list for failures and recovery.
 */
export function useSetupRecords<
  Row extends { id: string; version: string },
  Page extends SetupPage<Row> = SetupPage<Row>,
>(area: SetupArea, { execute, recoveryScope }: SetupScreenProps) {
  const records = useMemo(
    () => createSetupRecords<Row, Page>(area, recoveryScope, { execute }),
    // A new execute (another language or session token) keeps the records; the effect below hands it over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [area, recoveryScope],
  );
  const state = useSyncExternalStore(
    records.subscribe,
    records.getState,
    records.getState,
  );
  useEffect(() => records.setExecute(execute), [execute, records]);
  useEffect(() => {
    records.start();
    return () => records.stop();
  }, [records]);
  useVisibleRefresh(() => records.reload(), state.load === "ready");
  useEffect(() => {
    if (!state.pending) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state.pending]);
  return { records, state };
}

export type SetupRecordsHandle = Pick<
  ReturnType<typeof createSetupRecords>,
  "check" | "clearRecovery" | "reload"
>;
