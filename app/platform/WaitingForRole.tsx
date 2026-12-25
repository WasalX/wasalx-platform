import type { Locale } from "../../lib/i18n/locales.ts";
import { textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import styles from "../EntryPage.module.css";

/** A signed-in operator who has no role yet: nothing of the platform is shown. */
export function WaitingForRole({ email, locale }: { email: string; locale: Locale }) {
  const t = createTranslator(getMessages(locale));
  return (
    <main className={`theme-dark wx-design-system ${styles.page}`} dir={textDirection(locale)} lang={locale}>
      <span aria-hidden="true" className={styles.mark}>W</span>
      <section className={styles.panel}>
        <h1>{t("operator.waiting.title")}</h1>
        <p>{t("operator.waiting.description")}</p>
        <p><bdi dir="ltr">{email}</bdi></p>
        <a className={styles.primary} href="/platform">{t("operator.waiting.check")}</a>
        <a className={styles.quiet} href="/platform/auth/login?return_to=/platform">{t("operator.waiting.otherAccount")}</a>
      </section>
    </main>
  );
}
