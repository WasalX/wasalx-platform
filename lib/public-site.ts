import {
  legalSections,
  type CompanyDetails,
  type LegalKind,
  type LegalText,
  type PublicSiteLocale,
} from "../packages/core/src/public-site.ts";
import { isControlPlaneBackend } from "./backend.ts";
import { readBoundedJson } from "./bounded-json.ts";
import {
  DEFAULT_LEGAL_EFFECTIVE_FROM,
  DEFAULT_LEGAL_TEXT,
} from "./public-content/legal.ts";

export type SavedVersion<T> = {
  version: number;
  content: T;
  effectiveFrom: string | null;
};
export type PublicSite = {
  company?: SavedVersion<CompanyDetails>;
} & Partial<Record<LegalKind, SavedVersion<LegalText>>>;

const CACHE_MS = 30_000;
const RETRY_MS = 5_000;
let cached: { expires: number; result: Promise<PublicSite | null> } | undefined;
let lastKnown: PublicSite | null = null;

/**
 * The saved public text, shared between visitors for 30 seconds. After a failed read the last answer stays in use.
 * Null means that nothing is known, so a legal page must say so instead of showing a default that may be out of date.
 */
export function readPublicSite(): Promise<PublicSite | null> {
  if (!isControlPlaneBackend()) return Promise.resolve({});
  const now = Date.now();
  if (!cached || cached.expires <= now)
    cached = {
      expires: now + CACHE_MS,
      result: load().then(
        (site) => (lastKnown = site),
        () => {
          // Try again soon, but not for every visitor while the service is down.
          if (cached) cached.expires = Date.now() + RETRY_MS;
          return lastKnown;
        },
      ),
    };
  return cached.result;
}

async function load() {
  const response = await fetch(
    new URL("/public/v1/site", process.env.CONTROL_API_URL),
    {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    },
  );
  if (!response.ok) throw new Error("public_site_unavailable");
  return readBoundedJson<PublicSite>(response, 524_288);
}

export function legalDocument(
  site: PublicSite,
  kind: LegalKind,
  locale: PublicSiteLocale,
) {
  const saved = site[kind];
  return {
    effectiveFrom: saved?.effectiveFrom ?? DEFAULT_LEGAL_EFFECTIVE_FROM,
    sections: legalSections(
      (saved?.content ?? DEFAULT_LEGAL_TEXT[kind])[locale],
      locale,
      site.company?.content ?? {},
    ),
  };
}

/** The address operators saved, or the server's setting until they save one. */
export async function publicContactEmail() {
  return (
    (await readPublicSite())?.company?.content.contactEmail ??
    (process.env.PUBLIC_CONTACT_EMAIL?.trim() || "contact@example.invalid")
  );
}
