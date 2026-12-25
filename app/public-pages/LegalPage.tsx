import type { ReactNode } from "react";
import { formatDateTime } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";
import {
  getPublicMessages,
  type PublicMessageKey,
} from "../../lib/i18n/messages/public.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import type { LegalDocument } from "../../lib/public-content/legal.ts";
import { ContentSections } from "./ContentSections";
import { PublicPage } from "./PublicPage";
import styles from "./public-pages.module.css";

/** A draft stays out of search results until it has an effective date. */
export function legalMetadata(
  locale: Locale,
  title: PublicMessageKey,
  document: LegalDocument,
) {
  return {
    title: getPublicMessages(locale)[title],
    ...(document.effectiveFrom
      ? {}
      : { robots: { index: false, follow: true } }),
  };
}

export function LegalPage({
  locale,
  title,
  document,
  children,
}: {
  locale: Locale;
  title: PublicMessageKey;
  document: LegalDocument;
  children?: ReactNode;
}) {
  const t = createTranslator(getPublicMessages(locale));
  const date = (value: string) =>
    formatDateTime(value, locale, { dateStyle: "long", timeZone: "UTC" });
  return (
    <PublicPage locale={locale} title={t(title)}>
      {document.effectiveFrom ? (
        <p className={styles.meta}>
          {t("public.legal.effective", { date: date(document.effectiveFrom) })}
        </p>
      ) : (
        <div className={styles.draft} role="note">
          <strong>{t("public.legal.draft")}</strong>
          <p>{t("public.legal.draftDetail")}</p>
        </div>
      )}
      <p className={styles.meta}>
        {t("public.legal.updated", { date: date(document.updated) })}
      </p>
      <ContentSections
        sections={document.sections[locale]}
        contents={t("public.legal.contents")}
      />
      {children}
    </PublicPage>
  );
}
