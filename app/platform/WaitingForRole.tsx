"use client";

import { useI18n } from "../I18nProvider";
import styles from "../EntryPage.module.css";
import { useBoundaryPreferences } from "../boundary-preferences.ts";

/** A signed-in operator who has no role yet: nothing of the platform is shown. */
export function WaitingForRole({ email }: { email: string }) {
  const { direction, locale, t } = useI18n();
  const { theme } = useBoundaryPreferences("platform");
  return (
    <main
      className={`theme-${theme} wx-design-system ${styles.page}`}
      dir={direction}
      lang={locale}
    >
      <span aria-hidden="true" className={styles.mark}>
        W
      </span>
      <section className={styles.panel}>
        <h1>{t("operator.waiting.title")}</h1>
        <p>{t("operator.waiting.description")}</p>
        <p>
          <bdi dir="ltr">{email}</bdi>
        </p>
        <a className={styles.primary} href="/platform">
          {t("operator.waiting.check")}
        </a>
        <a
          className={styles.quiet}
          href="/platform/auth/login?return_to=/platform"
        >
          {t("operator.waiting.otherAccount")}
        </a>
      </section>
    </main>
  );
}
