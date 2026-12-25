import type { Metadata } from "next";
import { getRequestLocale } from "../../lib/i18n/request-locale.ts";
import { termsOfService } from "../../lib/public-content/legal.ts";
import { LegalPage, legalMetadata } from "../public-pages/LegalPage";

export async function generateMetadata(): Promise<Metadata> {
  return legalMetadata(
    await getRequestLocale(),
    "public.navigation.terms",
    termsOfService,
  );
}

export default async function TermsPage() {
  return (
    <LegalPage
      locale={await getRequestLocale()}
      title="public.navigation.terms"
      document={termsOfService}
    />
  );
}
