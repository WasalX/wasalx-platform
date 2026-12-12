export const VIEW_STATE_PARAM_KEYS = ["tab", "filter", "q"] as const;
export const MAX_URL_QUERY_LENGTH = 200;

function stripControlCharacters(value: string): string {
  let result = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint > 31 && (codePoint < 127 || codePoint > 159)) {
      result += character;
    }
  }
  return result;
}

function toSearchParams(search: string | URLSearchParams): URLSearchParams {
  return typeof search === "string" ? new URLSearchParams(search) : search;
}

export function isCurrentUrlView(
  search: string | URLSearchParams,
  expectedView: string,
): boolean {
  const params = toSearchParams(search);
  return (params.get("view") ?? "overview") === expectedView;
}

export function normalizeUrlQueryValue(
  value: string | null | undefined,
  maxLength = MAX_URL_QUERY_LENGTH,
): string {
  if (typeof value !== "string") return "";
  const cleaned = stripControlCharacters(value).trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, maxLength).join("").trim();
}

export function readUrlEnumParam<T extends string>(
  search: string | URLSearchParams,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const params = toSearchParams(search);
  const value = params.get(key);
  if (value === null) return fallback;
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export function readUrlQueryParam(
  search: string | URLSearchParams,
  key = "q",
  maxLength = MAX_URL_QUERY_LENGTH,
): string {
  const params = toSearchParams(search);
  return normalizeUrlQueryValue(params.get(key), maxLength);
}

export function buildUpdatedViewUrl(
  currentHref: string,
  updates: Record<string, string | null | undefined>,
): URL {
  const url = new URL(currentHref);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === undefined || value === "") {
      url.searchParams.delete(key);
    } else {
      url.searchParams.set(key, value);
    }
  }
  return url;
}

export function readWindowSearch(): string {
  return typeof window === "undefined" ? "" : window.location.search;
}

// Typing replaces the current history entry; a deliberate filter change can push one so Back restores it.
export function syncUrlViewParams(
  updates: Record<string, string | null | undefined>,
  expectedView?: string,
  history: "replace" | "push" = "replace",
): boolean {
  if (typeof window === "undefined") return false;
  const { pathname, search, hash } = window.location;
  if (expectedView !== undefined && !isCurrentUrlView(search, expectedView)) {
    return false;
  }
  const nextUrl = buildUpdatedViewUrl(window.location.href, updates);
  const currentRelative = `${pathname}${search}${hash}`;
  const nextRelative = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
  if (nextRelative === currentRelative) return false;
  if (history === "push") window.history.pushState(window.history.state, "", nextRelative);
  else window.history.replaceState(window.history.state, "", nextRelative);
  return true;
}

export function safeNavigationTarget(
  value: string | null,
  kind: "connection" | "delivery" | "review" | "ticket" | "group" | "message",
) {
  const normalized = value?.trim().replace(/^#/u, "") ?? "";
  const hasControlCharacter = [...normalized].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 31 || codePoint === 127;
  });
  if (!normalized || normalized.length > 128 || hasControlCharacter)
    return null;
  if (kind === "ticket")
    return /^[1-9][0-9]{0,15}$/u.test(normalized) ? normalized : null;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      normalized,
    )
  )
    return null;
  return normalized.toLowerCase();
}
