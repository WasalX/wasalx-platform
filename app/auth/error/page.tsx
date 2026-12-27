import type { Metadata } from "next";
import { getMessages, type MessageKey } from "../../../lib/i18n/messages/index.ts";
import { getRequestLocale } from "../../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../../lib/i18n/translate.ts";
import { isControlPlaneBackend } from "../../../lib/backend.ts";
import { oidcLogoutUrl } from "../../../lib/oidc.ts";
import styles from "../../EntryPage.module.css";
import { MarketingIcon } from "../../MarketingIcon";
import { InvitationShell } from "../../invitations/InvitationShell";

const authenticationErrorDetails={invalid_callback:"auth.error.expired",invalid_state:"auth.error.invalidState",authentication_failed:"auth.error.default",expired:"auth.error.expired",identity:"auth.error.identity",membership:"auth.error.membership",own_account:"auth.error.ownAccount",unavailable:"auth.error.unavailable"} as const satisfies Record<string,MessageKey>;

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  const translate = createTranslator(getMessages(locale));
  return {
    title: translate("auth.error.metadataTitle"),
    robots: { index: false, follow: false },
  };
}

export default async function AuthenticationErrorPage({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const [{ reason }, locale] = await Promise.all([searchParams, getRequestLocale()]);
  const translate = createTranslator(getMessages(locale));
  const detail=translate(reason&&Object.hasOwn(authenticationErrorDetails,reason)?authenticationErrorDetails[reason as keyof typeof authenticationErrorDetails]:"auth.error.default");
  const refused = reason === "membership" || reason === "identity" || reason === "own_account";
  // The identity provider remembers the company sign-in until that session ends.
  const signOut = reason === "own_account" && isControlPlaneBackend();
  const action = signOut ? oidcLogoutUrl("/auth/login?return_to=/app").toString()
    : refused ? "/auth/login?prompt=login&return_to=/app" : "/auth/login?return_to=/app";
  return (
    <InvitationShell followTenantTheme locale={locale} copy={{ home: translate("marketing.navigation.homeAria"), language: translate("common.locale.label"), languageError: translate("common.errors.generic") }}>
      <section className={styles.panel}>
        <div aria-hidden="true" className={styles.icon}><MarketingIcon name={refused ? "lock" : "alert"}/></div>
        <h1>{translate(reason === "expired" || reason === "invalid_callback" ? "auth.error.expiredTitle" : "auth.error.title")}</h1>
        <p>{detail}</p>
        <a className="wx-button wx-button-primary" href={action}>
          {translate(signOut ? "auth.error.signOut" : "auth.error.action")}
        </a>
      </section>
    </InvitationShell>
  );
}
