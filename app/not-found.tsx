import type { Metadata } from "next";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../lib/i18n/request-locale.ts";
import { createTranslator } from "../lib/i18n/translate.ts";
import { BoundaryHomeLink, BoundaryThemeScope } from "./boundary-router.ts";
import { MarketingIcon } from "./MarketingIcon";
import styles from "./EntryPage.module.css";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  const t = createTranslator(getMessages(locale));
  return {
    title: t("common.notFound.title"),
    robots: { index: false, follow: false },
  };
}

export default async function NotFoundPage() {
  const locale = await getRequestLocale();
  const t = createTranslator(getMessages(locale));
  return (
    // The scope takes the theme of the surface the missing path belongs to: tenant, platform or public.
    <BoundaryThemeScope className={`wx-design-system ${styles.page}`}>
      <span
        aria-label={t("common.brand.name")}
        className={styles.mark}
        role="img"
      >
        W
      </span>
      <section className={styles.panel}>
        <div aria-hidden="true" className={styles.icon}>
          <MarketingIcon name="search" />
        </div>
        <h1>{t("common.notFound.title")}</h1>
        <BoundaryHomeLink className="wx-button wx-button-primary">
          {t("common.actions.goHome")}
        </BoundaryHomeLink>
      </section>
    </BoundaryThemeScope>
  );
}
