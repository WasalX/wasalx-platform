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
  timeZone: string | null;
  t: (key: string, values?: TranslationValues) => string;
};

const I18nContext = createContext<I18nContextValue | null>(null);
const RelativeClockContext = createContext<number | null>(null);
const subscribeToTimeZone = () => () => {};
// The browser's zone. A stored user preference can replace this source later.
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const unknownTimeZone = () => null;

export function I18nProvider({
  locale,
  messages,
  renderedAt,
  children,
}: {
  locale: Locale;
  messages: MessageDictionary;
  renderedAt: number;
  children: ReactNode;
}) {
  const [relativeClock, setRelativeClock] = useState(renderedAt);
  // null on the server and during hydration, so SSR HTML never carries the server's zone.
  const timeZone = useSyncExternalStore(
    subscribeToTimeZone,
    browserTimeZone,
    unknownTimeZone,
  );
  setDisplayTimeZone(timeZone);

  useEffect(() => {
    const update = () => setRelativeClock(Date.now());
    update();
    const timer = window.setInterval(update, 60_000);
    return () => window.clearInterval(timer);
  }, [renderedAt]);

  // Requests depend on `t`, so it must not change when the zone becomes known: each screen would load twice.
  const t = useCallback<I18nContextValue["t"]>(
    (key, values) => translateMessage(messages, key, values),
    [messages],
  );
  const value = useMemo<I18nContextValue>(
    () => ({ locale, direction: textDirection(locale), timeZone, t }),
    [locale, t, timeZone],
  );
  return (
    <I18nContext.Provider value={value}>
      <RelativeClockContext.Provider value={relativeClock}>
        {children}
      </RelativeClockContext.Provider>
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
