"use client";

import { useEffect, useRef } from "react";
import { useI18n } from "./I18nProvider";
import { LocaleSwitcher } from "./LocaleSwitcher";
import styles from "./Shell.module.css";

const LOCALE_FOCUS_KEY = "wasalx.locale.restore-focus";

/** Changing the language reloads the page; focus then returns to this control. */
export function LanguageControl({ ready }: { ready: boolean }) {
  const { t, locale } = useI18n();
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ready) return;
    try {
      if (window.sessionStorage.getItem(LOCALE_FOCUS_KEY) !== "true") return;
      window.sessionStorage.removeItem(LOCALE_FOCUS_KEY);
      window.requestAnimationFrame(() => {
        container.current
          ?.querySelector<HTMLElement>(
            ".top-locale-switcher button:not([aria-pressed='true'])",
          )
          ?.focus({ preventScroll: true });
      });
    } catch {
      /* A blocked session preference leaves normal document focus unchanged. */
    }
  }, [ready]);
  return (
    <div
      ref={container}
      onClickCapture={() => {
        try {
          window.sessionStorage.setItem(LOCALE_FOCUS_KEY, "true");
        } catch {
          /* The language change still works when session storage is blocked. */
        }
      }}
    >
      <LocaleSwitcher
        className={`top-locale-switcher ${styles.language}`}
        locale={locale}
        label={t("common.locale.label")}
        errorMessage={t("common.errors.generic")}
      />
    </div>
  );
}
