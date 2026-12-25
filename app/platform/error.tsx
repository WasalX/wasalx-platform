"use client";

import { useMemo } from "react";
import { textDirection } from "../../lib/i18n/locales.ts";
import { getBoundaryMessages } from "../../lib/i18n/messages/boundary.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import styles from "../EntryPage.module.css";
import { useBoundaryPreferences } from "../boundary-preferences.ts";
import { useBoundaryRetry } from "../boundary-router.ts";

export default function PlatformError({
  reset,
}: {
  error: Error;
  reset: () => void;
}) {
  const { locale, theme } = useBoundaryPreferences("platform");
  const retry = useBoundaryRetry(reset);
  const t = useMemo(
    () => createTranslator(getBoundaryMessages(locale)),
    [locale],
  );
  return (
    <main
      className={`theme-${theme} wx-design-system ${styles.page}`}
      data-boundary-recovery
      dir={textDirection(locale)}
      lang={locale}
    >
      <span aria-hidden="true" className={styles.mark}>
        W
      </span>
      <section className={styles.panel} role="alert">
        <h1>{t("platform.error.heading")}</h1>
        <p>{t("platform.error.description")}</p>
        <button type="button" className={styles.primary} onClick={retry}>
          {t("platform.error.retry")}
        </button>
        <a
          className={styles.quiet}
          href="/platform/auth/login?return_to=/platform"
        >
          {t("platform.error.signInAgain")}
        </a>
      </section>
    </main>
  );
}
