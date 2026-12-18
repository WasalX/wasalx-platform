"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TargetList } from "../../lib/hours-contract";
import type { MailboxRow } from "../../lib/mailbox-contract";
import type { WaitingSummary } from "../../lib/reports-contract";
import type { Execute, Team, TeamDetail } from "./access";

type People = { names: string[]; more: boolean };
/** Extra facts beside the team list. A fact the workspace cannot answer stays null and is not shown. */
export type TeamFacts = {
  people: Record<string, People>;
  open: Record<string, number> | null;
  emails: Record<string, string[]> | null;
  hours: Record<string, string> | null;
};
const NONE: TeamFacts = { people: {}, open: null, emails: null, hours: null };

const peopleOf = (detail: TeamDetail): People => ({
  names: detail.members
    .filter((member) => member.effective_access.length)
    .map((member) => member.name),
  more: detail.members_next_cursor !== null,
});

function hoursOf(targets: TargetList["items"], teams: readonly Team[]) {
  const fallback = targets.find(
    (row) => row.editable && row.team_ids.length === 0,
  );
  const result: Record<string, string> = {};
  for (const team of teams) {
    const row =
      targets.find((target) => target.team_ids.includes(team.id)) ?? fallback;
    if (row) result[team.id] = row.hours_name;
  }
  return result;
}

export function useTeamFacts({
  execute,
  owner,
  teams,
}: {
  execute: Execute;
  /** Only the owner may read the email addresses. */
  owner: boolean;
  /** Null while the list is not available, which also forgets every fact. */
  teams: Team[] | null;
}): { facts: TeamFacts; remember: (detail: TeamDetail) => void } {
  const [facts, setFacts] = useState<TeamFacts>(NONE);
  const read = useRef(new Set<string>());
  const available = teams !== null && teams.length > 0;

  useEffect(() => {
    if (!available || !teams) return;
    const known = read.current;
    const controller = new AbortController();
    const { signal } = controller;
    const quiet = async <T>(
      operation: string,
      input: Record<string, unknown>,
      apply: (value: T) => Partial<TeamFacts>,
    ) => {
      try {
        const value = await execute<T>(operation, input, signal);
        if (signal.aborted) return false;
        const next = apply(value);
        setFacts((current) => ({ ...current, ...next }));
        return true;
      } catch {
        return false;
      }
    };
    void (async () => {
      await quiet<WaitingSummary>("WAITING_SUMMARY", {}, (value) => ({
        open: Object.fromEntries(value.teams.map((row) => [row.id, row.open])),
      }));
      if (owner)
        await quiet<{ items: MailboxRow[] }>("MAILBOX_LIST", {}, (value) => {
          const emails: Record<string, string[]> = {};
          for (const row of value.items)
            (emails[row.config.team_id] ??= []).push(row.config.email);
          return { emails };
        });
      await quiet<TargetList>("TARGET_LIST", {}, (value) => ({
        hours: hoursOf(value.items, teams),
      }));
      // One team at a time: the list is useful without this and must not flood the server.
      for (const team of teams) {
        if (known.has(team.id)) continue;
        try {
          const value = await execute<TeamDetail>(
            "TEAM_SHOW",
            { team_id: team.id },
            signal,
          );
          if (signal.aborted) return;
          known.add(team.id);
          setFacts((current) => ({
            ...current,
            people: { ...current.people, [team.id]: peopleOf(value) },
          }));
        } catch {
          return;
        }
      }
    })();
    return () => controller.abort();
  }, [available, execute, owner, teams]);

  /** Keeps the list right after the people of an open team changed. */
  const remember = useCallback((detail: TeamDetail) => {
    read.current.add(detail.id);
    setFacts((current) => ({
      ...current,
      people: { ...current.people, [detail.id]: peopleOf(detail) },
    }));
  }, []);
  return { facts: teams === null ? NONE : facts, remember };
}
