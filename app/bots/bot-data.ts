import { fetchBotConversationPage } from "../../lib/bot-conversations";
import { operatorLocalFailure } from "../../lib/operator-ui";
import {
  responseError,
  type Row,
  type SupportOwner,
  type SupportTeam,
} from "./shared";

export type CatalogPage = { items: Row[]; next_cursor: string | null };

export async function botData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const [flowsResponse, actions, assignmentsResponse, conversations] =
    await Promise.all([
      fetch("/api/bot-flows/catalog?limit=25", { cache: "no-store", signal }),
      workflowActions(requestError, signal),
      fetch("/api/bot-flows/assignments", { cache: "no-store", signal }),
      fetchBotConversationPage({ signal }),
    ]);
  const responses = [flowsResponse, assignmentsResponse];
  for (const response of responses) {
    if (!response.ok)
      throw operatorLocalFailure(
        await responseError(response, requestError(response.status)),
      );
  }
  const [flows, assignments] = await Promise.all([
    flowsResponse.json() as Promise<CatalogPage>,
    assignmentsResponse.json() as Promise<Row[]>,
  ]);
  return [flows, actions, assignments, conversations] as const;
}

export async function workflowActions(
  requestError: (status: number) => string,
  signal?: AbortSignal,
): Promise<CatalogPage> {
  const path = "/api/bot-flows/actions/catalog?limit=100";
  let page = await catalogData(path, requestError, signal);
  const items = new Map(page.items.map((row) => [String(row.id), row]));
  const cursors = new Set<string>();
  while (page.next_cursor) {
    if (cursors.has(page.next_cursor))
      throw new Error("The service repeated an action catalog cursor");
    cursors.add(page.next_cursor);
    page = await catalogData(
      path + "&cursor=" + encodeURIComponent(page.next_cursor),
      requestError,
      signal,
    );
    for (const row of page.items) items.set(String(row.id), row);
  }
  return { items: [...items.values()], next_cursor: null };
}

export async function catalogData(
  url: string,
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok)
    throw operatorLocalFailure(
      await responseError(response, requestError(response.status)),
    );
  return (await response.json()) as CatalogPage;
}

export function appendCatalogRows(
  current: Row[],
  incoming: Row[],
  key: string,
) {
  const rows = new Map(current.map((row) => [String(row[key]), row]));
  for (const row of incoming) rows.set(String(row[key]), row);
  return [...rows.values()];
}

export function refreshCatalogRows(
  current: Row[],
  incoming: Row[],
  extended: boolean,
  key: string,
) {
  if (!extended)
    return incoming.map((row) => {
      const existing = current.find(
        (item) => String(item[key]) === String(row[key]),
      );
      return existing?.definition === undefined
        ? row
        : { ...row, definition: existing.definition };
    });
  const refreshed = new Map(incoming.map((row) => [String(row[key]), row]));
  return current
    .map((row) => {
      const replacement = refreshed.get(String(row[key]));
      if (!replacement) return row;
      refreshed.delete(String(row[key]));
      return row.definition === undefined
        ? replacement
        : { ...replacement, definition: row.definition };
    })
    .concat([...refreshed.values()]);
}

export function mergeCatalogDetail(current: Row[], detail: Row, key: string) {
  return current.map((row) =>
    String(row[key]) === String(detail[key]) ? { ...row, ...detail } : row,
  );
}

export async function supportTeamData(
  requestError: (status: number) => string,
  signal?: AbortSignal,
) {
  const response = await fetch("/api/zammad/routing-catalogs", {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw operatorLocalFailure(
      await responseError(response, requestError(response.status)),
    );
  const catalog = (await response.json()) as {
    groups?: SupportTeam[];
    owners?: SupportOwner[];
  };
  return {
    teams: (catalog.groups ?? []).filter(
      (team) => team.active && team.serviceIdentityCanCreate,
    ),
    owners: catalog.owners ?? [],
  };
}
