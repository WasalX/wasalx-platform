import type { Metadata } from "next";
import { formatDateTime } from "../../lib/i18n/format.ts";
import { getPublicMessages } from "../../lib/i18n/messages/public.ts";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import {
  readServiceStatus,
  SERVICE_NAMES,
  type ServiceState,
} from "../../lib/service-status.ts";
import { StatusBadge } from "../design-system/primitives";
import { PublicPage } from "../public-pages/PublicPage";
import styles from "../public-pages/public-pages.module.css";

export const dynamic = "force-dynamic";
const tones = {
  operational: "success",
  degraded: "warning",
  outage: "danger",
  unknown: "neutral",
} as const satisfies Record<ServiceState, string>;

export async function generateMetadata(): Promise<Metadata> {
  const copy = getPublicMessages(await getRequestLocale());
  return {
    title: copy["public.status.title"],
    description: copy["public.status.description"],
  };
}

export default async function StatusPage() {
  const [locale, status] = await Promise.all([
    getRequestLocale(),
    readServiceStatus(),
  ]);
  const t = createTranslator(getPublicMessages(locale));
  return (
    <PublicPage
      locale={locale}
      title={t("public.status.title")}
      description={t("public.status.description")}
    >
      <section className={styles.status} aria-labelledby="status-overall">
        <h2 id="status-overall" data-state={status.overall}>
          {t(`public.status.overall.${status.overall}`)}
        </h2>
        <ul>
          {SERVICE_NAMES.map((name) => {
            const state = status.services[name];
            return state ? (
              <li key={name}>
                <span>
                  <strong>{t(`public.status.${name}`)}</strong>
                  <small>{t(`public.status.${name}Detail`)}</small>
                </span>
                <StatusBadge tone={tones[state]}>
                  {t(`public.status.state.${state}`)}
                </StatusBadge>
              </li>
            ) : null;
          })}
        </ul>
      </section>
      <p className={styles.links}>
        <time dateTime={status.checkedAt}>
          {t("public.status.checked", {
            time: `${formatDateTime(status.checkedAt, locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC`,
          })}
        </time>
        <a href="/status">{t("public.status.refresh")}</a>
      </p>
      <p className={styles.meta}>{t("public.status.note")}</p>
    </PublicPage>
  );
}
