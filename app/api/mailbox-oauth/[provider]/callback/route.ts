import { isControlPlaneBackend } from "../../../../../lib/backend";
import { mailboxOAuthRequest } from "../../../../../lib/control-plane-data";
import {
  oidcTransactionCookieName,
  validOidcState,
} from "../../../../../lib/oidc-transaction-cookies";
import {
  parseCookies,
  portalPublicOrigin,
} from "../../../../../lib/portal-session";
import { authenticatePortalRequest } from "../../../../../lib/request-auth";
import {
  mailboxCallbackUrl,
  mailboxOAuthComplete,
  mailboxProvider,
} from "../../../../../packages/core/src/mailbox-oauth-contract";
import { family, headers, transactionCookie } from "../../transaction";

// Collapse ambiguous or malformed responses to a consuming failure. In
// particular, never pick one code from a duplicate or forward provider errors.
function responseFields(query: URLSearchParams) {
  const issuers = query.getAll("iss");
  if (issuers.length > 1 || (issuers[0]?.length ?? 0) > 256) return {};
  const iss = issuers[0];
  const errors = query.getAll("error");
  const codes = query.getAll("code");
  if (errors.length)
    return !codes.length && errors.length === 1 && errors[0] === "access_denied"
      ? { iss, denied: true }
      : {};
  return codes.length === 1 && codes[0]!.length <= 8192
    ? { iss, code: codes[0] }
    : {};
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ provider: string }> },
) {
  const destination = new URL(
    "/app?view=settings&tab=mailboxes",
    portalPublicOrigin(),
  );
  let clear: string | undefined;
  function finish(status: "authorized" | "denied" | "failed" = "failed") {
    destination.searchParams.set("mailboxOAuth", status);
    const response = new Headers(headers);
    response.set("location", destination.href);
    if (clear) response.set("set-cookie", clear);
    return new Response(null, { status: 303, headers: response });
  }

  try {
    const provider = mailboxProvider.safeParse((await params).provider);
    const { pathname, searchParams: query } = new URL(request.url);
    const state = query.get("state");
    if (
      request.method !== "GET" ||
      !provider.success ||
      mailboxCallbackUrl(portalPublicOrigin(), provider.data) !==
        destination.origin + pathname ||
      !isControlPlaneBackend() ||
      !validOidcState(state) ||
      query.getAll("state").length !== 1
    )
      return finish();
    const name = oidcTransactionCookieName(family, state, true);
    const context = parseCookies(request.headers.get("cookie") ?? "").get(name);
    if (!context) return finish();
    clear = transactionCookie(state);
    const principal = await authenticatePortalRequest(
      request,
      "settings:write",
    );
    const input = mailboxOAuthComplete.parse({
      provider: provider.data,
      state,
      context,
      ...responseFields(query),
    });
    const result = await mailboxOAuthRequest(principal, "complete", input);
    if (
      result &&
      typeof result === "object" &&
      "status" in result &&
      (result.status === "authorized" || result.status === "denied")
    )
      return finish(result.status);
  } catch {
    // No callback URL, response details or reauthentication return path.
  }
  return finish();
}
