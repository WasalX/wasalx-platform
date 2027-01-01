import {
  LIST_CURSOR_HEADER,
  parseListLimit,
  takeListPage,
  type ListPage,
} from "../packages/core/src/list-page.ts";

export type ListQuery = { cursor?: string; limit?: string; state?: string };

export function listQuery(params: URLSearchParams): ListQuery {
  return {
    cursor: params.get("cursor") ?? undefined,
    limit: params.get("limit") ?? undefined,
  };
}

export function listPagePath(path: string, query: ListQuery) {
  const params = new URLSearchParams();
  if (query.cursor !== undefined) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", query.limit);
  if (query.state !== undefined) params.set("state", query.state);
  return params.size ? path + (path.includes("?") ? "&" : "?") + params : path;
}

export function listPageResponse<T>(page: ListPage<T>) {
  const headers = new Headers({ "cache-control": "private, no-store" });
  if (page.next_cursor) headers.set(LIST_CURSOR_HEADER, page.next_cursor);
  return Response.json(page.items, { headers });
}

export function listAccessDenied(error: unknown) {
  return (
    error instanceof Error &&
    "status" in error &&
    (error.status === 401 || error.status === 403)
  );
}

export function fixtureListPage<T extends Record<string, unknown>>(
  items: T[],
  query: ListQuery,
  priority?: (row: T) => number,
) {
  const limit = parseListLimit(query.limit);
  if (limit === null)
    throw Object.assign(new Error("Page limit is invalid"), { status: 400 });
  if (
    query.cursor !== undefined &&
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(query.cursor)
  ) {
    throw Object.assign(new Error("Page cursor is invalid"), { status: 400 });
  }
  const rows = [...items].sort(
    (a, b) =>
      (priority ? priority(b) - priority(a) : 0) ||
      String(b.created_at ?? b.requested_at).localeCompare(
        String(a.created_at ?? a.requested_at),
      ) ||
      String(b.id).localeCompare(String(a.id)),
  );
  const index =
    query.cursor === undefined
      ? -1
      : rows.findIndex(
          (row) => String(row.id).toLowerCase() === query.cursor?.toLowerCase(),
        );
  return takeListPage(
    query.cursor !== undefined && index === -1
      ? []
      : rows.slice(index + 1, index + 2 + limit),
    limit,
    (row) => String(row.id),
  );
}
