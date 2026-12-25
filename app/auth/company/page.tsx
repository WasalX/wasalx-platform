import type { Metadata } from "next";
import { getMessages } from "../../../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../../lib/i18n/translate.ts";
import { InvitationShell } from "../../invitations/InvitationShell";
import { CompanySignInForm } from "./CompanySignInForm";

export async function generateMetadata(): Promise<Metadata> {
  const translate = createTranslator(getMessages(await getRequestLocale()));
  return {
    title: translate("auth.company.title"),
    robots: { index: false, follow: false },
  };
}

export default async function CompanySignInPage() {
  const locale = await getRequestLocale();
  const translate = createTranslator(getMessages(locale));
  return (
    <InvitationShell
      followTenantTheme
      locale={locale}
      copy={{
        home: translate("marketing.navigation.homeAria"),
        language: translate("common.locale.label"),
        languageError: translate("common.errors.generic"),
      }}
    >
      <CompanySignInForm
        copy={{
          title: translate("auth.company.title"),
          detail: translate("auth.company.detail"),
          email: translate("auth.company.email"),
          emailError: translate("auth.company.emailError"),
          notFound: translate("auth.company.notFound"),
          rateLimited: translate("common.errors.rateLimited"),
          failed: translate("common.errors.generic"),
          submit: translate("auth.company.submit"),
          submitting: translate("auth.company.submitting"),
          own: translate("auth.company.own"),
        }}
      />
    </InvitationShell>
  );
}
