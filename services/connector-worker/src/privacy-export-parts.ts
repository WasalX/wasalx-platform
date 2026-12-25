import type { PoolClient } from "pg";

/**
 * One part of an export that continues in further parts. A cursor is the last
 * key already exported from a list; null means that list is finished.
 */
export type ExportPart = {
  number: number;
  cursors: Record<string, string | null>;
};
export type ExportCursors = ExportPart["cursors"];

export const EXPORT_LIST_LIMIT = 5_000;
export const EXPORT_PART_ROWS = 2_000;
export const EXPORT_PART_TICKETS = 100;

type Row = Record<string, unknown>;
export type ExportRows = (
  list: string,
  keys: readonly string[],
  sql: string,
  values: unknown[],
  tooLarge: () => Error,
) => Promise<Row[]>;

/**
 * Reads a list for an export. A single-file export refuses a list over the
 * limit. A part reads the next rows in key order, so rows removed between two
 * parts never make it skip others, and records where the next part continues.
 */
export function exportRows(
  client: PoolClient,
  part: ExportPart | undefined,
  next: ExportCursors,
): ExportRows {
  return async (list, keys, sql, values, tooLarge) => {
    if (!part) {
      const rows = (
        await client.query<Row>(`${sql} LIMIT ${EXPORT_LIST_LIMIT + 1}`, values)
      ).rows;
      if (rows.length > EXPORT_LIST_LIMIT) throw tooLarge();
      return rows;
    }
    const cursor = part.cursors[list];
    next[list] = null;
    if (cursor === null) return [];
    const key = `concat_ws('|',${keys.map((column) => `COALESCE(page.${column}::text,'')`).join(",")}) COLLATE "C"`;
    const rows = (
      await client.query<Row & { export_key: string }>(
        `SELECT page.*,${key} AS export_key FROM (${sql}) page
        WHERE $${values.length + 1}::text IS NULL OR ${key}>$${values.length + 1}::text
        ORDER BY ${key} LIMIT ${EXPORT_PART_ROWS}`,
        [...values, cursor ?? null],
      )
    ).rows;
    if (rows.length === EXPORT_PART_ROWS) next[list] = rows.at(-1)!.export_key;
    for (const row of rows as (Row & { export_key?: string })[])
      delete row.export_key;
    return rows as Row[];
  };
}

/** The next case ids of a part, in the same fixed order for every part. */
export function exportPartTickets(ticketIds: string[], part: ExportPart) {
  const cursor = part.cursors.tickets;
  if (cursor === null) return [];
  return [...new Set(ticketIds)]
    .sort(compareTicketIds)
    .filter((id) => cursor === undefined || compareTicketIds(id, cursor) > 0)
    .slice(0, EXPORT_PART_TICKETS);
}

export function compareTicketIds(left: string, right: string) {
  return (
    left.length - right.length || (left < right ? -1 : left > right ? 1 : 0)
  );
}
