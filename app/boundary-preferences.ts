"use client";

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { Locale } from "../lib/i18n/locales.ts";
import {
  boundaryTheme,
  recoverySurface,
  resolveBoundaryLocale,
  resolveBoundaryTheme,
  type BoundarySurface,
  type BoundaryTheme,
  type ThemeMode,
} from "./boundary-resolution.ts";

export {
  recoverySurface,
  resolveBoundaryLocale,
  resolveBoundaryTheme,
  type BoundarySurface,
  type BoundaryTheme,
  type ThemeMode,
};

export const boundaryLocaleStorageKey = "wasalx:locale";
const themeKeys = {
  tenant: "wasalx.theme",
  platform: "wasalx-platform-theme",
};
type ShellSurface = keyof typeof themeKeys;
type BoundaryPreferenceSeedValue = {
  locale: Locale;
  tenantTheme?: BoundaryTheme;
  platformTheme?: BoundaryTheme;
};
const BoundaryPreferenceContext =
  createContext<BoundaryPreferenceSeedValue | null>(null);

export function BoundaryPreferenceSeed({
  value,
  children,
}: {
  value: BoundaryPreferenceSeedValue;
  children: ReactNode;
}) {
  return createElement(BoundaryPreferenceContext.Provider, { value }, children);
}

export function rememberBoundaryLocale(locale: Locale) {
  try {
    localStorage.setItem(boundaryLocaleStorageKey, locale);
  } catch {
    /* Browser storage can be unavailable. */
  }
}

function themeCookie(surface: ShellSurface) {
  return surface === "platform" ? "wasalx_platform_theme" : "wasalx_theme";
}

export function rememberBoundaryTheme(
  surface: ShellSurface,
  theme: BoundaryTheme,
  persist = true,
) {
  if (persist) {
    try {
      localStorage.setItem(themeKeys[surface], theme);
    } catch {
      /* Browser storage can be unavailable. */
    }
  }
  try {
    const secure = location.protocol === "https:";
    const name = `${secure ? "__Host-" : ""}${themeCookie(surface)}`;
    document.cookie = `${name}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
  } catch {
    /* Cookies can be unavailable in recovery contexts. */
  }
}

function seedTheme(seed: BoundaryPreferenceSeedValue | null, surface: BoundarySurface) {
  if (surface === "platform") return seed?.platformTheme;
  if (surface === "tenant") return seed?.tenantTheme;
}

// The shell must not read its own class as a preference when the system changes.
export function useShellTheme(surface: ShellSurface, fallback?: BoundaryTheme) {
  const seed = seedTheme(useContext(BoundaryPreferenceContext), surface);
  const [choice, setChoice] = useState<BoundaryTheme>();
  const current = useSyncExternalStore<ThemeMode>(
    subscribe,
    () => readStoredTheme(surface, seed) ?? fallback ?? systemTheme(),
    () => seed ?? fallback ?? "system",
  );
  const theme = choice ?? current;
  useEffect(() => {
    // Mirror a legacy local-only choice for the next server render. Never save a system default.
    if (
      !choice &&
      theme !== "system" &&
      theme !== seed &&
      readLocalTheme(surface) === theme
    ) {
      rememberBoundaryTheme(surface, theme, false);
    }
  }, [choice, surface, seed, theme]);
  function toggleTheme() {
    const active = theme === "system" ? systemTheme() : theme;
    const next = active === "dark" ? "light" : "dark";
    setChoice(next);
    rememberBoundaryTheme(surface, next);
  }
  return { theme, toggleTheme };
}

export function useBoundaryPreferences(fallbackSurface?: BoundarySurface): {
  surface: BoundarySurface;
  locale: Locale;
  theme: ThemeMode;
};
export function useBoundaryPreferences(
  fallbackSurface: BoundarySurface | undefined,
  neutralServer: true,
): { surface: BoundarySurface; locale: Locale | null; theme: ThemeMode };
export function useBoundaryPreferences(
  fallbackSurface?: BoundarySurface,
  neutralServer = false,
) {
  const seed = useContext(BoundaryPreferenceContext);
  const serverSurface = fallbackSurface ?? "public";
  const surface = useSyncExternalStore(
    subscribe,
    readSurface,
    () => serverSurface,
  );
  const locale = useSyncExternalStore<Locale | null>(
    subscribe,
    readLocale,
    () => (neutralServer ? null : (seed?.locale ?? "en")),
  );
  const serverTheme = seedTheme(seed, surface);
  const theme = useSyncExternalStore<ThemeMode>(
    subscribe,
    () => readTheme(surface, serverTheme),
    () => serverTheme ?? "system",
  );
  return { surface, locale, theme };
}

const systemQuery = "(prefers-color-scheme: dark)";
function systemTheme() {
  return matchMedia(systemQuery).matches ? "dark" : "light";
}

function subscribe(listener: () => void) {
  addEventListener("storage", listener);
  const media = matchMedia(systemQuery);
  media.addEventListener("change", listener);
  return () => {
    removeEventListener("storage", listener);
    media.removeEventListener("change", listener);
  };
}
function readSurface() {
  return recoverySurface(location.pathname);
}
function readLocale() {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(boundaryLocaleStorageKey);
  } catch {
    /* Browser storage can be unavailable. */
  }
  return resolveBoundaryLocale({
    stored,
    documentLanguage: document.documentElement.lang,
    navigatorLanguage: navigator.language,
    documentIsFallback: document.body.dataset.globalRecovery === "true",
  });
}
function readLocalTheme(surface: ShellSurface) {
  try {
    return boundaryTheme(localStorage.getItem(themeKeys[surface]));
  } catch {
    /* Browser storage can be unavailable. */
  }
}
function readStoredTheme(surface: ShellSurface, seed?: BoundaryTheme) {
  const local = readLocalTheme(surface);
  if (local) return local;
  try {
    const name = themeCookie(surface);
    const cookies = document.cookie.split(/;\s*/u);
    const value = (key: string) =>
      cookies.find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1);
    return boundaryTheme(value(`__Host-${name}`), value(name));
  } catch {
    // Keep the server's choice if the browser blocks document.cookie.
    return seed;
  }
}
function readTheme(surface: BoundarySurface, seed?: BoundaryTheme) {
  const stored = surface === "public" ? undefined : readStoredTheme(surface, seed);
  const active = document.querySelector<HTMLElement>(
    ".theme-dark:not([data-boundary-recovery]), .theme-light:not([data-boundary-recovery])",
  );
  const domTheme = active
    ? active.classList.contains("theme-light")
      ? "light"
      : "dark"
    : null;
  return resolveBoundaryTheme({
    stored,
    domTheme,
    prefersLight: systemTheme() === "light",
    documentIsFallback: document.body.dataset.globalRecovery === "true",
  });
}
