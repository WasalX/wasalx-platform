"use client";
import { useEffect, useMemo, useState } from "react";
import type { ZammadRoutingCatalog } from "../groups/model";
import type { RecordRow } from "../tenant-ui";
import type { WorkspaceHealthState } from "../shell-waiting";

/** What Channels opens on the groups screen: one group, "Add a group", or the groups of one number. */
export type GroupsTarget = {
  connection: string;
  group?: string;
  focusTeam?: boolean;
  add?: boolean;
};

/** The names on a number are extra: without them its rows still open the right screen. */
function useOptional<T>(path: string, enabled: boolean): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void fetch(path, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const next = (await response.json()) as T;
        if (!controller.signal.aborted) setValue(next);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled, path]);
  return enabled ? value : null;
}

/** The bots that answer private chats, one active row per number; null until they are known. */
export const useBotAssignments = (enabled: boolean) =>
  useOptional<RecordRow[]>("/api/bot-flows/assignments", enabled);

export function activeBots(
  rows: RecordRow[] | null,
  connectionId: string,
): RecordRow[] | null {
  return (
    rows?.filter(
      (row) => row.connection_id === connectionId && row.state === "ACTIVE",
    ) ?? null
  );
}

/** Team names by id. */
export function useTeamNames(
  enabled: boolean,
  workspaceHealth: WorkspaceHealthState = "working",
): ReadonlyMap<string, string> {
  const catalog = useOptional<ZammadRoutingCatalog>(
    "/api/zammad/routing-catalogs",
    enabled && workspaceHealth === "working",
  );
  return useMemo(
    () => new Map(catalog?.groups?.map((team) => [team.id, team.name]) ?? []),
    [catalog],
  );
}

/** `+1 202 555 0100` for a full North American number; any other number keeps its digits after the plus. */
export function phoneNumberText(value: unknown): string {
  const text = String(value ?? "").trim();
  const digits = text.replace(/^\+/u, "");
  if (!/^\d{6,20}$/u.test(digits)) return text;
  const parts = /^1(\d{3})(\d{3})(\d{4})$/u.exec(digits);
  return parts ? `+1 ${parts.slice(1).join(" ")}` : `+${digits}`;
}
