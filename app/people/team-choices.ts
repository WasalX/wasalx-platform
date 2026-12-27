"use client";

import { useEffect, useState } from "react";
import {
  setSimpleAccess,
  type Access,
  type Execute,
  type SimpleAccess,
  type Team,
  type TeamDetail,
  type TeamMember,
} from "../teams/access.ts";

export type TeamChoices = {
  /** Every active team. */
  teams: Team[];
  /** The help desk can give an invited person their teams. An older one does not say so. */
  invited: boolean;
};

const PAGE_LIMIT = 20;

export async function readTeamChoices(
  execute: Execute,
  signal?: AbortSignal,
): Promise<TeamChoices> {
  const teams: Team[] = [];
  let invited = false;
  let before: string | null = null;
  for (let page = 0; page < PAGE_LIMIT; page += 1) {
    const list: {
      items: Team[];
      next_cursor: string | null;
      invited_teams?: boolean;
    } = await execute(
      "TEAM_LIST",
      { limit: 100, ...(before ? { before } : {}) },
      signal,
    );
    teams.push(...list.items.filter((team) => team.active));
    invited = list.invited_teams === true;
    before = list.next_cursor;
    if (!before) break;
  }
  return { teams, invited };
}

/** Undefined while reading, null when the teams cannot be read or nothing asks for them. */
export function useTeamChoices(
  execute: Execute | undefined,
): TeamChoices | null | undefined {
  const [choices, setChoices] = useState<TeamChoices | null>();
  useEffect(() => {
    if (!execute) return;
    const controller = new AbortController();
    void readTeamChoices(execute, controller.signal)
      .catch(() => null)
      .then((value) => {
        if (!controller.signal.aborted) setChoices(value);
      });
    return () => controller.abort();
  }, [execute]);
  return execute ? choices : null;
}

/** The person as this team knows them, with the version a change needs; null without a case account. */
export async function findTeamMember(
  execute: Execute,
  teamId: string,
  personId: string,
): Promise<{ team: TeamDetail; member: TeamMember } | null> {
  let after: string | null = null;
  do {
    const team: TeamDetail = await execute<TeamDetail>("TEAM_SHOW", {
      team_id: teamId,
      ...(after ? { members_after: after } : {}),
    });
    const member = team.members.find((item) => item.id === personId);
    if (member) return { team, member };
    after = team.members_next_cursor;
  } while (after);
  return null;
}

/** One chosen team in a form; an empty team is not chosen yet. */
export type TeamPick = { teamId: string; access: SimpleAccess };
export const NO_PICK: TeamPick = { teamId: "", access: "reply" };

export const pickedAccess = (pick: TeamPick): Access[] =>
  setSimpleAccess([], pick.access, true);

export const ACCESS_OPTIONS: { value: SimpleAccess; label: string }[] = [
  { value: "reply", label: "people.access.readAndReply" },
  { value: "read", label: "teams.readShort" },
  { value: "full", label: "teamsAdmin.full" },
];
