import { isControlPlaneBackend } from "../../../../lib/backend";
import { readBoundedJson } from "../../../../lib/bounded-json";
import { mailboxOAuthRequest } from "../../../../lib/control-plane-data";
import {
  OIDC_TRANSACTION_MAX_COOKIES,
  oidcTransactionFamilyNames,
  validOidcState,
} from "../../../../lib/oidc-transaction-cookies";
import {
  parseCookies,
  portalPublicOrigin,
} from "../../../../lib/portal-session";
import { authenticatePortalRequest } from "../../../../lib/request-auth";
import {
  mailboxAuthorizationEndpoint,
  mailboxCallbackUrl,
  mailboxOAuthRedirect,
  mailboxOAuthStart,
} from "../../../../packages/core/src/mailbox-oauth-contract";
import { family, headers, transactionCookie } from "../transaction";

function failure(status: number, code = "MAILBOX_OAUTH_UNAVAILABLE") {
  return Response.json({ code }, { status, headers });
}

export async function POST(request: Request) {
  try {
    if (!isControlPlaneBackend()) return failure(503);
    const principal = await authenticatePortalRequest(
      request,
      "settings:write",
    );
    const body = await readBoundedJson(
      new Response(request.body, { headers: request.headers }),
      1024,
    ).catch(() => null);
    const input = mailboxOAuthStart.safeParse(body);
    if (!input.success) return failure(400);
    const jar = parseCookies(request.headers.get("cookie") ?? "");
    if (
      oidcTransactionFamilyNames(jar, family, true).length >=
      OIDC_TRANSACTION_MAX_COOKIES
    )
      return failure(429);

    const result = mailboxOAuthRedirect.safeParse(
      await mailboxOAuthRequest(principal, "start", input.data),
    );
    if (!result.success) return failure(502);
    const { url, context } = result.data;
    const { provider } = input.data;
    const destination = new URL(url);
    const directory = destination.pathname.split("/")[1]!;
    const query = destination.searchParams;
    const state = query.get("state");
    const redirect = mailboxCallbackUrl(portalPublicOrigin(), provider);
    if (
      (provider === "microsoft_365" &&
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(directory)) ||
      !url.startsWith(
        mailboxAuthorizationEndpoint(provider, directory) + "?",
      ) ||
      !redirect ||
      destination.hash ||
      !validOidcState(state) ||
      query.getAll("state").length !== 1 ||
      query.getAll("redirect_uri").length !== 1 ||
      query.get("redirect_uri") !== redirect
    )
      return failure(502);
    return Response.json(
      { url },
      {
        headers: {
          ...headers,
          "set-cookie": transactionCookie(state, context),
        },
      },
    );
  } catch (error) {
    const { status, code } = (error ?? {}) as {
      status?: number;
      code?: string;
    };
    if (status === 403 && code === "REAUTHENTICATION_REQUIRED")
      return failure(status, code);
    return failure(
      status && [400, 401, 403, 429, 502].includes(status) ? status : 503,
    );
  }
}
