import type { ReactNode } from "react";
import type { Locale } from "../../lib/i18n/locales.ts";
import { BoundaryThemeScope } from "../boundary-preferences.ts";
import { PublicHeader, type PublicHeaderCopy } from "../PublicHeader";

export function InvitationShell({
  children,
  className,
  locale,
  header,
  followTenantTheme = false,
}: {
  children: ReactNode;
  className: string;
  locale: Locale;
  header: PublicHeaderCopy;
  /** Follow the tenant's stored or system theme; public invitation pages stay light. */
  followTenantTheme?: boolean;
}) {
  const content = (
    <>
      <PublicHeader locale={locale} copy={header} />
      <main className={className}>{children}</main>
    </>
  );
  return followTenantTheme ? (
    <BoundaryThemeScope
      as="div"
      surface="tenant"
      className="wx-design-system public-access-shell"
    >
      {content}
    </BoundaryThemeScope>
  ) : (
    <div className="theme-light wx-design-system public-access-shell">
      {content}
    </div>
  );
}
