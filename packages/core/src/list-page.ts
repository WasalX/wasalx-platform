export const MAX_LIST_PAGE_SIZE = 200;
export const LIST_CURSOR_HEADER = "x-next-cursor";

export type ListPage<T> = { items: T[]; next_cursor: string | null };

export function parseListLimit(value: unknown) {
  if (value === undefined) return MAX_LIST_PAGE_SIZE;
  if (typeof value !== "string" || !/^[1-9][0-9]{0,2}$/u.test(value))
    return null;
  const limit = Number(value);
  return limit <= MAX_LIST_PAGE_SIZE ? limit : null;
}

export function takeListPage<T>(
  rows: T[],
  limit: number,
  key: (row: T) => string,
): ListPage<T> {
  const items = rows.slice(0, limit);
  return {
    items,
    next_cursor: rows.length > limit ? key(items[limit - 1]!) : null,
  };
}
