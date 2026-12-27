import { NextResponse } from "next/server";
import { isControlPlaneBackend } from "../../../../lib/backend";
import { readBoundedBody, readBoundedJson } from "../../../../lib/bounded-json";
import { getRequestLocale } from "../../../../lib/i18n/request-locale";
import {
  authorizationUrl,
  createOidcTransaction,
  oidcConfiguration,
} from "../../../../lib/oidc";
import {
  OIDC_TRANSACTION_MAX_AGE_SECONDS,
  oidcTransactionCookieEvictions,
} from "../../../../lib/oidc-transaction-cookies";
import {
  cookieSecure,
  parseCookies,
  portalPublicOrigin,
  sealPortalValue,
  transactionCookieName,
  unsealPortalValue,
} from "../../../../lib/portal-session";

/** Starts company sign-in for a work address, before anyone is signed in. */
export async function POST(request: Request) {
  if (!isControlPlaneBackend()) return json({ code: "NOT_FOUND" }, 404);
  if (request.headers.get("origin") !== portalPublicOrigin())
    return json({ code: "FORBIDDEN" }, 403);
  let email: unknown;
  try {
    email = (
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await readBoundedBody(request, 1_024, 5_000),
        ),
      ) as { email?: unknown }
    ).email;
  } catch {
    return json({ code: "VALIDATION_ERROR" }, 400);
  }
  let provider: string | null;
  try {
    const response = await fetch(
      `${oidcConfiguration().controlApiUrl}/v1/sign-in/company`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ email }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    const result = await readBoundedJson<{ provider?: string | null }>(
      response,
    );
    if (response.status === 400) return json({ code: "VALIDATION_ERROR" }, 400);
    if (response.status === 429) return json({ code: "RATE_LIMITED" }, 429);
    if (!response.ok) return json({ code: "SERVICE_UNAVAILABLE" }, 503);
    provider = result.provider ?? null;
  } catch {
    return json({ code: "SERVICE_UNAVAILABLE" }, 503);
  }
  if (!provider) return json({ code: "NOT_FOUND" }, 404);

  const { transaction, challenge } = await createOidcTransaction({
    returnTo: "/app",
    provider,
  });
  const response = json({
    authorizeUrl: authorizationUrl(
      transaction,
      challenge,
      await getRequestLocale(),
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
    "wasalx_oidc",
    cookieSecure(),
    unsealPortalValue,
  ))
    response.cookies.set(name, "", { ...options, maxAge: 0 });
  response.cookies.set(
    transactionCookieName(transaction.state),
    await sealPortalValue(transaction),
    { ...options, maxAge: OIDC_TRANSACTION_MAX_AGE_SECONDS },
  );
  return response;
}

function json(body: unknown, status = 200) {
  const response = NextResponse.json(body, { status });
  response.headers.set("cache-control", "no-store");
  return response;
}
