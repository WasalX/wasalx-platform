import type { Metadata } from "next";
import Link from "next/link";
import { getPublicMessages } from "../../lib/i18n/messages/public.ts";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { helpTopics } from "../../lib/public-content/help.ts";
import { ContentSections } from "../public-pages/ContentSections";
import { publicContactEmail } from "../../lib/public-site.ts";
import { PublicPage } from "../public-pages/PublicPage";
import styles from "../public-pages/public-pages.module.css";

export async function generateMetadata(): Promise<Metadata> {
  const copy = getPublicMessages(await getRequestLocale());
  return {
    title: copy["public.help.title"],
    description: copy["public.help.description"],
  };
}

export default async function HelpPage() {
  const locale = await getRequestLocale();
  const t = createTranslator(getPublicMessages(locale));
  const email = await publicContactEmail();
  return (
    <PublicPage
      locale={locale}
      title={t("public.help.title")}
      description={t("public.help.description")}
    >
      <ContentSections
        sections={helpTopics[locale]}
        contents={t("public.legal.contents")}
      />
      <section className={styles.section} aria-labelledby="help-more">
        <h2 id="help-more">{t("public.help.more")}</h2>
        <p>{t("public.help.moreDetail")}</p>
        <p className={styles.links}>
          <a href={`mailto:${email}`}>
            {t("public.help.contact")}
          </a>
          <Link href="/status">{t("public.navigation.status")}</Link>
          <Link href="/request-access">
            {t("public.navigation.requestAccess")}
          </Link>
        </p>
      </section>
    </PublicPage>
  );
}
