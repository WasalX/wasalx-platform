"use client";

import { useCallback, useEffect, useState } from "react";
import {
  hasAccess,
  type Access,
  type Execute,
  type Team,
  type TeamDetail,
} from "../teams/access.ts";

export type MemberTeam = { id: string; name: string; access: Access[] };
export type MemberTeams = {
  /** How many active teams the workspace has. */
  total: number;
  /** The active teams by ID. */
  names: ReadonlyMap<string, string>;
  /** The teams of each person the help desk knows, by the person's workspace user ID. */
  people: ReadonlyMap<string, readonly MemberTeam[]>;
};

const TEAM_LIMIT = 50;
const READ_LIMIT = 60;

/**
 * Reads who can open which team, one team at a time and never one request per person.
 * Returns null when a list was cut off or would take too many reads: a partial list would look complete.
 */
export async function readMemberTeams(
  execute: Execute,
  signal?: AbortSignal,
): Promise<MemberTeams | null> {
  const list = await execute<{ items: Team[]; next_cursor: string | null }>(
    "TEAM_LIST",
    { limit: TEAM_LIMIT },
    signal,
  );
  if (list.next_cursor !== null) return null;
  const teams = list.items.filter((team) => team.active);
  const people = new Map<string, MemberTeam[]>();
  let reads = 0;
  for (const [index, team] of teams.entries()) {
    let after: string | null = null;
    do {
      if (signal?.aborted || reads >= READ_LIMIT) return null;
      reads += 1;
      const detail: TeamDetail = await execute<TeamDetail>(
        "TEAM_SHOW",
        { team_id: team.id, ...(after ? { members_after: after } : {}) },
        signal,
      );
      for (const member of detail.members) {
        // The help desk returns the workspace user ID it was given for this person.
        const own = people.get(member.id) ?? [];
        if (member.effective_access.length)
          own.push({
            id: team.id,
            name: team.name,
            access: member.effective_access,
          });
        people.set(member.id, own);
      }
      after = detail.members_next_cursor;
    } while (after);
    // Every team lists the same people, so the first one tells how many reads the rest take.
    if (index === 0 && reads * teams.length > READ_LIMIT) return null;
  }
  return {
    total: teams.length,
    names: new Map(teams.map((team) => [team.id, team.name])),
    people,
  };
}

/** Undefined while reading, null when the teams cannot be shown. */
export function useMemberTeams(
  execute: Execute | undefined,
  /** Changes when a person's role or state changes; null while the people are not loaded. */
  roster: string | null,
): [
  MemberTeams | null | undefined,
  /** Shows a confirmed change without reading every team again. */
  (personId: string, team: MemberTeam) => void,
] {
  const [read, setRead] = useState<{
    roster: string;
    teams: MemberTeams | null;
  }>();
  useEffect(() => {
    if (!execute || roster === null) return;
    const controller = new AbortController();
    void readMemberTeams(execute, controller.signal)
      .catch(() => null)
      .then((teams) => {
        if (!controller.signal.aborted) setRead({ roster, teams });
      });
    return () => controller.abort();
  }, [execute, roster]);
  const remember = useCallback((personId: string, team: MemberTeam) => {
    setRead((current) => {
      if (!current?.teams) return current;
      const people = new Map(current.teams.people);
      const others = (people.get(personId) ?? []).filter(
        (own) => own.id !== team.id,
      );
      people.set(personId, [...others, team]);
      return { ...current, teams: { ...current.teams, people } };
    });
  }, []);
  if (!execute) return [null, remember];
  return [read && read.roster === roster ? read.teams : undefined, remember];
}

export function accessLabel(access: readonly Access[]) {
  if (hasAccess(access, "read"))
    return hasAccess(access, "change")
      ? "people.access.readAndReply"
      : "teams.readShort";
  if (hasAccess(access, "change")) return "teams.replyShort";
  return hasAccess(access, "create")
    ? "teamsAdmin.create"
    : "teamsAdmin.overview";
}
