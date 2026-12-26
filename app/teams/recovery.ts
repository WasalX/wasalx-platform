/** The last support team change whose result is not known yet. Teams and People share it, so either can settle it. */
export type TeamIntent = {
  operation_id: string;
  kind: "TEAM_CREATE" | "TEAM_SAVE" | "TEAM_GRANT_SAVE";
  team_id?: string;
  member_id?: string;
};

export const teamRecoveryKey = (scope: string) =>
  `wasalx:team-operation:${scope}`;

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const KEYS: Record<string, string> = {
  TEAM_CREATE: "kind,operation_id",
  TEAM_SAVE: "kind,operation_id,team_id",
  TEAM_GRANT_SAVE: "kind,member_id,operation_id,team_id",
};

export function parseTeamRecovery(raw: string | null): TeamIntent | null {
  if (raw === null) return null;
  if (raw.length > 1024) throw new Error("Oversized recovery identifiers");
  const value: unknown = JSON.parse(raw);
  const row =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const text = (key: string, pattern: RegExp) =>
    typeof row[key] === "string" && pattern.test(row[key]);
  if (
    !text("operation_id", UUID) ||
    typeof row.kind !== "string" ||
    !Object.hasOwn(KEYS, row.kind) ||
    Object.keys(row).sort().join(",") !== KEYS[row.kind] ||
    (row.kind !== "TEAM_CREATE" && !text("team_id", /^[1-9][0-9]{0,15}$/u)) ||
    (row.kind === "TEAM_GRANT_SAVE" && !text("member_id", UUID))
  )
    throw new Error("Invalid recovery identifiers");
  return row as TeamIntent;
}
