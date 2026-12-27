import type { ReactNode } from "react";
import Link from "next/link";
import type { Locale } from "../../lib/i18n/locales.ts";
import { BoundaryThemeScope } from "../boundary-router.ts";
import styles from "../EntryPage.module.css";
import { LocaleSwitcher } from "../LocaleSwitcher";

export type EntryShellCopy = {
  home: string;
  language: string;
  languageError: string;
};

/** The logo, one card and the other language, for the sign-in error and invitation pages. */
export function InvitationShell({
  children,
  locale,
  copy,
  followTenantTheme = false,
}: {
  children: ReactNode;
  locale: Locale;
  copy: EntryShellCopy;
  /** Follow the tenant's stored or system theme; public invitation pages stay light. */
  followTenantTheme?: boolean;
}) {
  const content = (
    <>
      <header>
        <Link
          className={styles.mark}
          href="/"
          aria-label={copy.home}
          title={copy.home}
        >
          W
        </Link>
      </header>
      <main className={styles.main}>{children}</main>
      <footer>
        <LocaleSwitcher
          className={styles.language}
          locale={locale}
          label={copy.language}
          errorMessage={copy.languageError}
        />
      </footer>
    </>
  );
  return followTenantTheme ? (
    <BoundaryThemeScope
      as="div"
      className={`wx-design-system public-access-shell ${styles.page}`}
    >
      {content}
    </BoundaryThemeScope>
  ) : (
    <div
      className={`theme-light wx-design-system public-access-shell ${styles.page}`}
    >
      {content}
    </div>
  );
}
