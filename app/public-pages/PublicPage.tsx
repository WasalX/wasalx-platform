import Link from "next/link";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import type { Locale } from "../../lib/i18n/locales.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { LocaleSwitcher } from "../LocaleSwitcher";
import { MarketingMotion, MarketingThemeToggle } from "../MarketingMotion";
import { PublicFooterLinks } from "./PublicFooter";
import "../marketing.css";
import styles from "./public-pages.module.css";

export function publicContactEmail() {
  return process.env.PUBLIC_CONTACT_EMAIL?.trim() || "contact@example.invalid";
}

/** The public site's header, theme and footer around one text page. */
export async function PublicPage({
  locale,
  title,
  description,
  children,
}: {
  locale: Locale;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const t = createTranslator(getMessages(locale));
  const cookieStore = await cookies();
  const theme =
    [
      cookieStore.get("__Host-wasalx_theme")?.value,
      cookieStore.get("wasalx_theme")?.value,
    ].find((value) => value === "dark" || value === "light") ?? "light";
  return (
    <MarketingMotion initialTheme={theme}>
      <a className="marketing-skip" href="#main">
        {t("marketing.navigation.skip")}
      </a>
      <header className="marketing-header">
        <Link
          className="marketing-brand"
          href="/"
          aria-label={t("marketing.navigation.homeAria")}
          dir="ltr"
        >
          Wasal<span>X</span>
        </Link>
        <div className={`marketing-header-actions ${styles["header-actions"]}`}>
          <a href="/auth/login?return_to=/app">{t("common.actions.signIn")}</a>
          <LocaleSwitcher
            locale={locale}
            label={t("common.locale.label")}
            errorMessage={t("common.errors.generic")}
          />
          <MarketingThemeToggle
            light={t("tenant.theme.switchLight")}
            dark={t("tenant.theme.switchDark")}
          />
        </div>
      </header>
      <main id="main" className={styles.main} tabIndex={-1}>
        <h1>{title}</h1>
        {description ? <p className={styles.lead}>{description}</p> : null}
        {children}
      </main>
      <PublicFooterLinks locale={locale} />
    </MarketingMotion>
  );
}
