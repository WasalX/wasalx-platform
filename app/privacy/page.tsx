import Link from "next/link";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { publicContactEmail } from "../../lib/public-site.ts";
import { LegalPage, legalMetadata } from "../public-pages/LegalPage";
import styles from "../public-pages/public-pages.module.css";

export const dynamic = "force-dynamic";
export const generateMetadata = () => legalMetadata("privacy");

export default async function PrivacyPage() {
  const [locale, email] = await Promise.all([
    getRequestLocale(),
    publicContactEmail(),
  ]);
  return (
    <LegalPage kind="privacy">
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
