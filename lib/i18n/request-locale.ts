import { cookies, headers } from "next/headers";
import { resolveLocale, type Locale } from "./locales.ts";

export function localeCookieSecure() {
  return process.env.PORTAL_COOKIE_SECURE !== "false";
}

export function localeCookieName() {
  return localeCookieSecure() ? "__Host-wasalx_locale" : "wasalx_locale";
}

/** Set at sign-in from the workspace's own language; the person's choice above always wins. */
export function workspaceLocaleCookieName() {
  return localeCookieSecure()
    ? "__Host-wasalx_workspace_locale"
    : "wasalx_workspace_locale";
}

export async function getRequestLocale(): Promise<Locale> {
  const [cookieStore, requestHeaders] = await Promise.all([
    cookies(),
    headers(),
  ]);
  return resolveLocale({
    cookie: cookieStore.get(localeCookieName())?.value,
    workspace: cookieStore.get(workspaceLocaleCookieName())?.value,
    acceptLanguage: requestHeaders.get("accept-language"),
  });
}
