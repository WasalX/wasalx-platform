import type { Metadata } from "next";
import { getPublicMessages } from "../../lib/i18n/messages/public.ts";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { publicContactEmail } from "../../lib/public-site.ts";
import { PublicPage } from "../public-pages/PublicPage";
import { RequestAccessForm } from "./RequestAccessForm";

export async function generateMetadata(): Promise<Metadata> {
  const copy = getPublicMessages(await getRequestLocale());
  return {
    title: copy["public.request.title"],
    description: copy["public.request.description"],
  };
}

export default async function RequestAccessPage() {
  const locale = await getRequestLocale();
  const copy = getPublicMessages(locale);
  return (
    <PublicPage
      locale={locale}
      title={copy["public.request.title"]}
      description={copy["public.request.description"]}
    >
      <RequestAccessForm
        locale={locale}
        copy={copy}
        contactEmail={await publicContactEmail()}
      />
    </PublicPage>
  );
}
