import type { Metadata } from "next";
import Link from "next/link";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { privacyPolicy } from "../../lib/public-content/legal.ts";
import { LegalPage, legalMetadata } from "../public-pages/LegalPage";
import { publicContactEmail } from "../public-pages/PublicPage";
import styles from "../public-pages/public-pages.module.css";

export async function generateMetadata(): Promise<Metadata> {
  return legalMetadata(
    await getRequestLocale(),
    "public.navigation.privacy",
    privacyPolicy,
  );
}

export default async function PrivacyPage() {
  const locale = await getRequestLocale();
  const email = publicContactEmail();
  return (
    <LegalPage
      locale={locale}
      title="public.navigation.privacy"
      document={privacyPolicy}
    >
      <p className={styles.links}>
        <a href={`mailto:${email}`}>
          <bdi dir="ltr">{email}</bdi>
        </a>
        <Link href="/privacy/meta-deletion">
          {getMessages(locale)["platform.deletion.title"]}
        </Link>
      </p>
    </LegalPage>
  );
}
