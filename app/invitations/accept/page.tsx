import type { Metadata } from "next";
import { getMessages } from "../../../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../../lib/i18n/translate.ts";
import { InvitationAcceptance, type InvitationAcceptanceCopy } from "./InvitationAcceptance";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  const translate = createTranslator(getMessages(locale));
  return {
    title: translate("invitation.accept.title"),
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

export default async function InvitationAcceptancePage() {
  const locale = await getRequestLocale();
  const translate = createTranslator(getMessages(locale));
  const copy: InvitationAcceptanceCopy = {
    shell: { home: translate("marketing.navigation.homeAria"), language: translate("common.locale.label"), languageError: translate("common.errors.generic") },
    account: {
      title: translate("invitation.account.title"),
      detail: translate("invitation.account.detail"),
      email: translate("invitation.account.email"),
      firstName: translate("invitation.account.firstName"),
      lastName: translate("invitation.account.lastName"),
      nameError: translate("invitation.account.nameError"),
      password: translate("invitation.account.password"),
      passwordHelp: translate("invitation.account.passwordHelp"),
      passwordError: translate("invitation.account.passwordError"),
      showPassword: translate("invitation.account.showPassword"),
      next: translate("invitation.account.next"),
      submit: translate("invitation.account.submit"),
      submitting: translate("invitation.account.submitting"),
      failed: translate("invitation.account.failed"),
    },
    preparingTitle: translate("invitation.accept.preparing"),
    preparingDetail: translate("invitation.accept.preparingDetail"),
    invalidTitle: translate("invitation.accept.invalid"),
    invalidDetail: translate("invitation.accept.invalidDetail"),
    unavailableTitle: translate("invitation.accept.unavailable"),
    unavailableDetail: translate("invitation.accept.unavailableDetail"),
    retry: translate("invitation.accept.retry"),
    signInInstead: translate("invitation.accept.signInInstead"),
  };
  return <InvitationAcceptance locale={locale} copy={copy} />;
}
