import { NextResponse } from "next/server";
import { isControlPlaneBackend } from "./backend.ts";
import { readBoundedJson } from "./bounded-json.ts";
import {
  createInvitationOidcTransaction,
  invitationAuthorizationUrl,
  InvitationRequestTooLargeError,
  invitationTransactionCookieName,
  readBoundedInvitationRequest,
  validInvitationToken,
} from "./invitation-oidc.ts";
import {
  OIDC_TRANSACTION_MAX_AGE_SECONDS,
  oidcTransactionCookieEvictions,
} from "./oidc-transaction-cookies.ts";
import { oidcConfiguration } from "./oidc.ts";
import {
  cookieSecure,
  parseCookies,
  portalPublicOrigin,
  sealPortalValue,
  unsealPortalValue,
} from "./portal-session.ts";

/** Checks the browser request and returns its body, or the response that refuses it. */
export async function readInvitationStart(
  request: Request,
  maximumBytes?: number,
): Promise<
  | { body: Record<string, unknown> & { token: string } }
  | { refusal: NextResponse }
> {
  const refuse = (error: string, status: number) => ({
    refusal: invitationJson({ error }, status),
  });
  if (!isControlPlaneBackend()) {
    return refuse(
      "Invitation acceptance is unavailable for this portal target",
      404,
    );
  }
  if (request.headers.get("origin") !== portalPublicOrigin()) {
    return refuse("The invitation request origin is invalid", 403);
  }
  if (
    request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  ) {
    return refuse("JSON is required", 415);
  }
  let body: unknown;
  try {
    body = JSON.parse(
      await readBoundedInvitationRequest(request, undefined, maximumBytes),
    );
  } catch (error) {
    return error instanceof InvitationRequestTooLargeError
      ? refuse("The invitation request is too large", 413)
      : refuse("The invitation token is invalid", 400);
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !("token" in body) ||
    !validInvitationToken(body.token)
  ) {
    return refuse("The invitation token is invalid", 400);
  }
  return { body: { ...body, token: body.token } };
}

/** Seals the token into a short-lived cookie and answers with the provider's sign-in address. */
export async function invitationSignIn(
  request: Request,
  token: string,
  email?: string,
  provider?: string,
) {
  const { transaction, challenge } =
    await createInvitationOidcTransaction(token);
  const response = invitationJson({
    authorizeUrl: invitationAuthorizationUrl(
      transaction,
      challenge,
      undefined,
      email,
      provider,
    ).toString(),
  });
  const cookies = parseCookies(request.headers.get("cookie") ?? "");
  const options = {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: "lax",
    path: "/",
  } as const;
  for (const name of await oidcTransactionCookieEvictions(
    cookies,
    "wasalx_invitation_oidc",
    cookieSecure(),
    unsealPortalValue,
  )) {
    response.cookies.set(name, "", { ...options, maxAge: 0 });
  }
  response.cookies.set(
    invitationTransactionCookieName(transaction.state),
    await sealPortalValue(transaction),
    {
      ...options,
      maxAge: OIDC_TRANSACTION_MAX_AGE_SECONDS,
    },
  );
  return response;
}

/** The answer for an expired, revoked or used link: the browser opens the page that explains it. */
export function invitationExpired() {
  return invitationJson({
    resultUrl: "/invitations/result?state=expired_or_used",
  });
}

export function invitationJson(body: unknown, status = 200) {
  const response = NextResponse.json(body, { status });
  response.headers.set("cache-control", "no-store");
  response.headers.set("referrer-policy", "no-referrer");
  return response;
}

/** Calls one of the control API's token-authenticated invitation routes. Null means unreachable. */
export async function callInvitationApi<T>(
  path: "preview" | "account",
  body: unknown,
) {
  try {
    const response = await fetch(
      `${oidcConfiguration().controlApiUrl}/v1/invitations/${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      },
    );
    return {
      status: response.status,
      body: await readBoundedJson<T>(response),
    };
  } catch {
    return null;
  }
}
