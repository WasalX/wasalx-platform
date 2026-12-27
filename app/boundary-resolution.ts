// The boundary preference rules that need no browser or router, so the server, the client and plain Node tests share them.
import { localeFromLanguageTag, type Locale } from "../lib/i18n/locales.ts";

export type BoundarySurface = "public" | "tenant" | "platform";
export type BoundaryTheme = "dark" | "light";
export type ThemeMode = BoundaryTheme | "system";

// The first valid saved mode, or undefined when nothing was saved.
export function savedThemeMode(...values: Array<string | null | undefined>) {
  return values.find(
    (value): value is ThemeMode =>
      value === "dark" || value === "light" || value === "system",
  );
}

// A surface is a whole first path segment (exact, or followed by "/", "?" or "#"), so a look-alike such as /apps is public.
// Invitation pages are public too: an invitee opens them before signing in, and they stay light like the public site.
export function recoverySurface(pathname: string): BoundarySurface {
  const section = (root: string) =>
    pathname.startsWith(root) &&
    /^(?:$|[/?#])/u.test(pathname.slice(root.length));
  if (section("/platform")) return "platform";
  if (section("/app") || section("/auth")) return "tenant";
  return "public";
}

export function resolveBoundaryLocale(input: {
  stored?: string | null;
  documentLanguage?: string | null;
  navigatorLanguage?: string | null;
  documentIsFallback?: boolean;
}): Locale {
  return (
    localeFromLanguageTag(input.stored) ??
    (input.documentIsFallback
      ? null
      : localeFromLanguageTag(input.documentLanguage)) ??
    localeFromLanguageTag(input.navigatorLanguage) ??
    localeFromLanguageTag(input.documentLanguage) ??
    "en"
  );
}

export function resolveBoundaryTheme(input: {
  stored?: string | null;
  domTheme?: string | null;
  prefersLight?: boolean;
  documentIsFallback?: boolean;
}): BoundaryTheme {
  if (input.stored === "dark" || input.stored === "light") return input.stored;
  if (
    !input.documentIsFallback &&
    (input.domTheme === "dark" || input.domTheme === "light")
  )
    return input.domTheme;
  return input.prefersLight ? "light" : "dark";
}
