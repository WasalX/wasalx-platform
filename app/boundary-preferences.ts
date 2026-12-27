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
  recoverySurface,
  resolveBoundaryLocale,
  resolveBoundaryTheme,
  savedThemeMode,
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
type BoundaryPreferenceSeedValue = {
  locale: Locale;
  tenantTheme?: ThemeMode;
  platformTheme?: ThemeMode;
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

type ShellSurface = Exclude<BoundarySurface, "public">;
const themeKeys = {
  tenant: "wasalx.theme",
  platform: "wasalx-platform-theme",
} as const satisfies Record<ShellSurface, string>;

export function rememberBoundaryTheme(
  surface: ShellSurface,
  theme: ThemeMode,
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
    const name = `${secure ? "__Host-" : ""}wasalx_${surface === "platform" ? "platform_" : ""}theme`;
    document.cookie = `${name}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
  } catch {
    /* Cookies can be unavailable in recovery contexts. */
  }
}

// The theme of a signed-in shell: the saved choice, then the workspace default, then the system.
// `mode` is what was chosen; `theme` is what to paint, and stays "system" until the browser can resolve it.
export function useShellTheme(surface: ShellSurface, fallback?: BoundaryTheme) {
  const seed = seedTheme(useContext(BoundaryPreferenceContext), surface);
  const [picked, setPicked] = useState<ThemeMode>();
  const saved = useSyncExternalStore<ThemeMode>(
    subscribe,
    () => readShellMode(surface, seed) ?? fallback ?? "system",
    () => seed ?? fallback ?? "system",
  );
  const system = useSyncExternalStore<ThemeMode>(
    subscribe,
    systemTheme,
    () => "system",
  );
  const mode = picked ?? saved;
  useEffect(() => {
    // The next server render reads only the cookie, so keep it on the mode in use.
    if (mode !== (seed ?? "system"))
      rememberBoundaryTheme(surface, mode, false);
  }, [mode, seed, surface]);
  return {
    mode,
    theme: mode === "system" ? system : mode,
    chooseTheme(next: ThemeMode) {
      setPicked(next);
      rememberBoundaryTheme(surface, next);
    },
  };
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
  const theme = useSyncExternalStore<ThemeMode>(
    subscribe,
    () => readTheme(surface),
    () => seedTheme(seed, surface) ?? "system",
  );
  return { surface, locale, theme };
}

function seedTheme(
  seed: BoundaryPreferenceSeedValue | null,
  surface: BoundarySurface,
) {
  if (surface === "public") return undefined;
  return surface === "platform" ? seed?.platformTheme : seed?.tenantTheme;
}
// Every choice is in browser storage. A cookie alone may hold a theme an earlier release resolved without a choice,
// so it counts only when storage is blocked.
function readShellMode(surface: ShellSurface, seed?: ThemeMode) {
  try {
    return savedThemeMode(localStorage.getItem(themeKeys[surface]));
  } catch {
    return seed;
  }
}
function systemTheme(): BoundaryTheme {
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}
function subscribe(listener: () => void) {
  addEventListener("storage", listener);
  const media = matchMedia("(prefers-color-scheme: light)");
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
function readTheme(surface: BoundarySurface) {
  const key = surface === "public" ? null : themeKeys[surface];
  let stored: string | null = null;
  try {
    stored = key ? localStorage.getItem(key) : null;
  } catch {
    /* Browser storage can be unavailable. */
  }
  if (!stored && surface !== "public") {
    const names = [
      `__Host-wasalx_${surface === "platform" ? "platform_" : ""}theme`,
      `wasalx_${surface === "platform" ? "platform_" : ""}theme`,
    ];
    stored =
      document.cookie
        .split(/;\s*/u)
        .map((value) => value.split("=", 2))
        .find(([name]) => names.includes(name))?.[1] ?? null;
  }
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
