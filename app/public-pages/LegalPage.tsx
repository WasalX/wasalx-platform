import type { ReactNode } from "react";
import { formatDateTime } from "../../lib/i18n/format.ts";
import {
  getPublicMessages,
  type PublicMessageKey,
} from "../../lib/i18n/messages/public.ts";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { legalDocument, readPublicSite } from "../../lib/public-site.ts";
import type { LegalKind } from "../../packages/core/src/public-site.ts";
import { ContentSections } from "./ContentSections";
import { PublicPage } from "./PublicPage";
import styles from "./public-pages.module.css";

const titles = {
  terms: "public.navigation.terms",
  privacy: "public.navigation.privacy",
} as const satisfies Record<LegalKind, PublicMessageKey>;

/** Text that can't be read right now stays out of search results. */
export async function legalMetadata(kind: LegalKind) {
  const [locale, site] = await Promise.all([
    getRequestLocale(),
    readPublicSite(),
  ]);
  return {
    title: getPublicMessages(locale)[titles[kind]],
    ...(site ? {} : { robots: { index: false, follow: true } }),
  };
}

export async function LegalPage({
  kind,
  children,
}: {
  kind: LegalKind;
  children?: ReactNode;
}) {
  const [locale, site] = await Promise.all([
    getRequestLocale(),
    readPublicSite(),
  ]);
  const t = createTranslator(getPublicMessages(locale));
  const document = site && legalDocument(site, kind, locale);
  return (
    <PublicPage locale={locale} title={t(titles[kind])}>
      {document ? (
        <>
          <p className={styles.meta}>
            {t("public.legal.effective", {
              date: formatDateTime(document.effectiveFrom, locale, {
                dateStyle: "long",
                timeZone: "UTC",
              }),
            })}
          </p>
          <ContentSections
            sections={document.sections}
            contents={t("public.legal.contents")}
          />
        </>
      ) : (
        <p role="alert">{t("public.legal.unavailable")}</p>
      )}
      {children}
    </PublicPage>
  );
}
