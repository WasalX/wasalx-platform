import { BoundaryThemeScope } from "../boundary-router.ts";
import { textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import styles from "../platform/PlatformBoundary.module.css";

export default async function TenantLoading() {
  const locale = await getRequestLocale();
  const t = createTranslator(getMessages(locale));
  return (
    <BoundaryThemeScope
      aria-busy="true"
      aria-label={t("tenant.loading.workspace")}
      className={`wx-design-system ${styles.loadingPage}`}
      dir={textDirection(locale)}
      lang={locale}
    >
      <section>
        <span aria-hidden="true" className={styles.operatorMark}>
          WX
        </span>
        <h1>{t("tenant.loading.workspace")}</h1>
        <div aria-hidden="true" className={styles.loadingGrid}>
          <i />
          <i />
          <i />
          <i />
        </div>
      </section>
    </BoundaryThemeScope>
  );
}
