import type { Metadata } from "next";
import { textDirection } from "../../../../lib/i18n/locales.ts";
import { getMessages } from "../../../../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../../../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../../../lib/i18n/translate.ts";
import { BoundaryThemeScope } from "../../../boundary-router.ts";
import styles from "../../../EntryPage.module.css";
import { MarketingIcon } from "../../../MarketingIcon";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return { title: createTranslator(getMessages(locale))("platform.auth.title") };
}

export default async function PlatformAuthenticationErrorPage({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const [{ reason }, locale] = await Promise.all([searchParams, getRequestLocale()]);
  const t = createTranslator(getMessages(locale));
  const detail =
    reason === "invalid_state"
      ? t("platform.auth.invalidState")
      : t("platform.auth.verificationFailed");
  return (
    <BoundaryThemeScope className={`wx-design-system ${styles.page}`} dir={textDirection(locale)} lang={locale}>
      <span aria-hidden="true" className={styles.mark}>W</span>
      <section className={styles.panel}>
        <div aria-hidden="true" className={styles.icon}><MarketingIcon name="alert" /></div>
        <h1>{t("platform.auth.failed")}</h1>
        <p>{detail}</p>
        {/* A plain link: a prefetching Link would start a sign-in on every view (#1498). */}
        <a className="wx-button wx-button-primary" href="/platform/auth/login">
          {t("platform.auth.authenticateAgain")}
        </a>
      </section>
    </BoundaryThemeScope>
  );
}
