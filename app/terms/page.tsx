import { LegalPage, legalMetadata } from "../public-pages/LegalPage";

export const dynamic = "force-dynamic";
export const generateMetadata = () => legalMetadata("terms");

export default function TermsPage() {
  return <LegalPage kind="terms" />;
}
