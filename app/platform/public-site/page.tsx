import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { isControlPlaneBackend } from "../../../lib/backend";
import { getMessages } from "../../../lib/i18n/messages/index.ts";
import { getPublicMessages } from "../../../lib/i18n/messages/public.ts";
import { getRequestLocale } from "../../../lib/i18n/request-locale.ts";
import {
  platformSessionCookieName,
  PlatformPortalSessionError,
} from "../../../lib/platform-portal-session";
import { loadStoredPlatformSession } from "../../../lib/platform-portal-session-store";
import { DEFAULT_LEGAL_TEXT } from "../../../lib/public-content/legal.ts";
import { BoundaryThemeScope } from "../../boundary-router.ts";
import { I18nProvider } from "../../I18nProvider";
import { PublicSiteEditor } from "./PublicSiteEditor";
import styles from "./public-site.module.css";

export const dynamic = "force-dynamic";
const loginPath = `/platform/auth/login?return_to=${encodeURIComponent("/platform/public-site")}`;

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: getPublicMessages(await getRequestLocale())["public.site.title"],
    robots: { index: false, follow: false },
  };
}

export default async function PublicSitePage() {
  if (!isControlPlaneBackend()) notFound();
  const [locale, cookieStore] = await Promise.all([
    getRequestLocale(),
    cookies(),
  ]);
  const sessionId = cookieStore.get(platformSessionCookieName())?.value;
  if (!sessionId) redirect(loginPath);
  const session = await loadStoredPlatformSession(sessionId).catch(
    (error: unknown) => {
      if (error instanceof PlatformPortalSessionError) return null;
      throw error;
    },
  );
  if (!session) redirect(loginPath);
  const messages = { ...getMessages(locale), ...getPublicMessages(locale) };
  return (
    <I18nProvider
      locale={locale}
      messages={messages}
      renderedAt={new Date().getTime()}
    >
      <BoundaryThemeScope className={`wx-design-system ${styles.page}`}>
        <PublicSiteEditor
          csrfToken={session.csrfToken}
          defaults={DEFAULT_LEGAL_TEXT}
        />
      </BoundaryThemeScope>
    </I18nProvider>
  );
}
