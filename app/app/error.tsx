"use client";

import { useMemo } from "react";
import { textDirection } from "../../lib/i18n/locales.ts";
import { getBoundaryMessages } from "../../lib/i18n/messages/boundary.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import styles from "../EntryPage.module.css";
import { useBoundaryPreferences } from "../boundary-preferences.ts";
import { useBoundaryRetry } from "../boundary-router.ts";

export default function TenantError({
  reset,
}: {
  error: Error;
  reset: () => void;
}) {
  const { locale, theme } = useBoundaryPreferences("tenant");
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
        <h1>{t("tenant.boundary.error.heading")}</h1>
        <p>{t("tenant.boundary.error.description")}</p>
        <button className={styles.primary} onClick={retry}>
          {t("common.actions.retry")}
        </button>
        <a className={styles.quiet} href="/auth/login?return_to=/app">
          {t("tenant.session.signIn")}
        </a>
      </section>
    </main>
  );
}
