import { englishMailboxOAuth } from "../../lib/i18n/messages/en/mailbox-oauth.ts";
import { arabicMailboxOAuth } from "../../lib/i18n/messages/ar/mailbox-oauth.ts";
import { settingsDestination } from "../places.ts";
import { hasCredentialQueryParameter } from "../../packages/core/src/client-routing.ts";
import { readBoundedJson } from "../../lib/bounded-json.ts";
import { validOidcState } from "../../lib/oidc-transaction-cookies.ts";
import {
  mailboxProvider,
  type MailboxProvider,
  type MailboxRow,
} from "../../lib/mailbox-contract.ts";

export const mailboxOAuthMessages = {
  en: englishMailboxOAuth,
  ar: arabicMailboxOAuth,
};

const { view, tab } = settingsDestination("email");
const mailboxPath = `/app?view=${view}&tab=${tab}`;
export const mailboxStepUp = `/auth/login?step_up=privileged&return_to=${encodeURIComponent(mailboxPath)}`;

/** A return parameter can explain the redirect, never change mailbox state. */
export function mailboxReturn(url: URL) {
  const values = url.searchParams.getAll("mailboxOAuth");
  if (
    values.length !== 1 ||
    url.pathname !== "/app" ||
    url.searchParams.getAll("view").length !== 1 ||
    url.searchParams.get("view") !== view ||
    url.searchParams.getAll("tab").length !== 1 ||
    url.searchParams.get("tab") !== tab
  )
    return null;
  const [status] = values;
  return status === "authorized" || status === "denied" || status === "failed"
    ? status
    : null;
}

const destinations = {
  google_workspace: /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/u,
  microsoft_365:
    /^https:\/\/login\.microsoftonline\.com\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/oauth2\/v2\.0\/authorize\?/u,
};

export function authorizationUrl(
  result: unknown,
  provider: MailboxProvider,
  origin: string,
) {
  if (
    !result ||
    typeof result !== "object" ||
    !("url" in result) ||
    Object.keys(result).length !== 1
  )
    return null;
  const { url } = result;
  if (
    typeof url !== "string" ||
    url.length > 4096 ||
    !destinations[provider].test(url) ||
    url.includes("#") ||
    !origin.startsWith("https://")
  )
    return null;
  const destination = new URL(url);
  const query = destination.searchParams;
  if (
    destination.href !== url ||
    hasCredentialQueryParameter(destination) ||
    query.has("code") ||
    query.has("code_verifier") ||
    query.getAll("redirect_uri").length !== 1 ||
    query.get("redirect_uri") !==
      `${origin}/api/mailbox-oauth/${provider}/callback` ||
    query.getAll("state").length !== 1 ||
    !validOidcState(query.get("state"))
  )
    return null;
  return url;
}

export async function startMailboxOAuth(
  row: MailboxRow,
  providers: readonly MailboxProvider[],
  headers: Record<string, string>,
  origin: string,
  signal: AbortSignal,
) {
  const provider = mailboxProvider(row);
  if (!provider || !providers.includes(provider) || !headers["x-wasalx-csrf"])
    return null;
  const response = await fetch("/api/mailbox-oauth/start", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers,
    body: JSON.stringify({ provider, mailboxId: row.id }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const result = await readBoundedJson<unknown>(response, 8192).catch(
    () => null,
  );
  if (!response.ok) {
    const stepUp =
      response.status === 403 &&
      result &&
      typeof result === "object" &&
      "code" in result &&
      result.code === "REAUTHENTICATION_REQUIRED";
    throw Object.assign(new Error("Mailbox authorization unavailable"), {
      status: response.status,
      code: stepUp ? "REAUTHENTICATION_REQUIRED" : undefined,
    });
  }
  return authorizationUrl(result, provider, origin);
}
