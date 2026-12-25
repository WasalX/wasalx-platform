import Link from "next/link";
import type { Locale } from "../../lib/i18n/locales.ts";
import { getPublicMessages } from "../../lib/i18n/messages/public.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import styles from "./public-pages.module.css";

const links = [
  ["/help", "public.navigation.help"],
  ["/status", "public.navigation.status"],
  ["/request-access", "public.navigation.requestAccess"],
  ["/terms", "public.navigation.terms"],
  ["/privacy", "public.navigation.privacy"],
] as const;

export function PublicFooterLinks({ locale }: { locale: Locale }) {
  const t = createTranslator(getPublicMessages(locale));
  return (
    <nav
      className={styles["footer-links"]}
      aria-label={t("public.navigation.footer")}
    >
      {links.map(([href, label]) => (
        <Link key={href} href={href}>
          {t(label)}
        </Link>
      ))}
    </nav>
  );
}
