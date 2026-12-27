"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { setDisplayTimeZone } from "../lib/i18n/format.ts";
import { textDirection, type Locale } from "../lib/i18n/locales.ts";
import {
  translateMessage,
  type MessageDictionary,
  type TranslationValues,
} from "../lib/i18n/translate.ts";

type I18nContextValue = {
  locale: Locale;
  direction: "ltr" | "rtl";
  /** The workspace's zone, or the browser's when it names none. */
  timeZone: string | null;
  setWorkspaceTimeZone: (timeZone: string | null) => void;
  t: (key: string, values?: TranslationValues) => string;
};

const I18nContext = createContext<I18nContextValue | null>(null);
const RelativeClockContext = createContext<number | null>(null);
// The browser's zone can change while the page is open. Consumers render again only when it did.
const subscribeToTimeZone = (notify: () => void) => {
  const timer = window.setInterval(notify, 60_000);
  return () => window.clearInterval(timer);
};
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const unknownTimeZone = () => null;

/** Holds the minute tick, so a tick renders only the components that read the clock. */
function RelativeClockProvider({
  renderedAt,
  children,
}: {
  renderedAt: number;
  children: ReactNode;
}) {
  const [relativeClock, setRelativeClock] = useState(renderedAt);
  useEffect(() => {
    const update = () => setRelativeClock(Date.now());
    update();
    const timer = window.setInterval(update, 60_000);
    return () => window.clearInterval(timer);
  }, [renderedAt]);
  return (
    <RelativeClockContext.Provider value={relativeClock}>
      {children}
    </RelativeClockContext.Provider>
  );
}

export function I18nProvider({
  locale,
  messages,
  renderedAt,
  workspaceTimeZone: initialWorkspaceTimeZone = null,
  children,
}: {
  locale: Locale;
  messages: MessageDictionary;
  renderedAt: number;
  workspaceTimeZone?: string | null;
  children: ReactNode;
}) {
  // null on the server and during hydration, so SSR HTML never carries the server's zone.
  const [workspaceTimeZone, setWorkspaceTimeZone] = useState(
    initialWorkspaceTimeZone,
  );
  const currentTimeZone = useCallback(
    () => workspaceTimeZone ?? browserTimeZone(),
    [workspaceTimeZone],
  );
  const timeZone = useSyncExternalStore(
    subscribeToTimeZone,
    currentTimeZone,
    unknownTimeZone,
  );
  setDisplayTimeZone(timeZone);

  // Requests depend on `t`, so it must not change when the zone becomes known: each screen would load twice.
  const t = useCallback<I18nContextValue["t"]>(
    (key, values) => translateMessage(messages, key, values),
    [messages],
  );
  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      direction: textDirection(locale),
      timeZone,
      setWorkspaceTimeZone,
      t,
    }),
    [locale, t, timeZone],
  );
  return (
    <I18nContext.Provider value={value}>
      <RelativeClockProvider renderedAt={renderedAt}>
        {children}
      </RelativeClockProvider>
    </I18nContext.Provider>
  );
}

export function useI18n() {
  const value = useContext(I18nContext);
  if (!value) throw new Error("useI18n must be used inside I18nProvider");
  return value;
}

export function useRelativeClock() {
  const value = useContext(RelativeClockContext);
  if (value === null)
    throw new Error("useRelativeClock must be used inside I18nProvider");
  return value;
}
