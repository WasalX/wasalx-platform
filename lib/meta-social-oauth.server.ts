import { createHash } from "node:crypto";
import { z } from "zod";
import { ReserveMessagingConnection } from "../packages/core/src/messaging-providers.ts";
import {
  isMetaSocialId,
  MetaSocialCallbackPath,
  metaSocialLoginEndpoint,
  metaSocialModes,
  metaSocialScopes,
  MetaSocialSetupSelection,
} from "../packages/core/src/meta-social-setup.ts";
import { isControlPlaneBackend } from "./backend.ts";
import { BoundedBodyError, readOptionalJsonObject } from "./bounded-json.ts";
import {
  OIDC_TRANSACTION_MAX_AGE_SECONDS,
  oidcTransactionCookieEvictions,
  oidcTransactionCookieName,
  validOidcState,
} from "./oidc-transaction-cookies.ts";
import {
  cookieSecure,
  parseCookies,
  portalPublicOrigin,
  sealPortalValue,
  sessionCookieName,
  unsealPortalValue,
} from "./portal-session.ts";
import {
  authenticatePortalRequest,
  type RequestPrincipal,
} from "./request-auth.ts";

const setup = z
  .strictObject({
    connectionId: ReserveMessagingConnection.shape.connectionId,
    expectedVersion: ReserveMessagingConnection.shape.expectedVersion,
    selection: MetaSocialSetupSelection.readonly(),
  })
  .readonly();
type Setup = z.infer<typeof setup>;
type Actor = Pick<RequestPrincipal, "tenantId" | "userId">;

// The control API reconstructs the authorized registration on both calls.
// Only it can issue or consume an attempt. A recovered cookie is replayable.
export type MetaSocialPortalControl = {
  start(actor: Actor, setup: Setup): Promise<string>;
  complete(
    actor: Actor,
    setup: Setup,
    callback: URLSearchParams,
  ): Promise<void>;
};

const family = "wasalx_meta_social";
const purpose = "meta-social-portal-v1";
const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
const transaction = z.strictObject({
  purpose: z.literal(purpose),
  stateDigest: z.string().refine(validOidcState),
  loginDigest: z.string().refine(validOidcState),
  createdAt: z.int().positive(),
  callbackDigest: z.string().refine(validOidcState),
  setup,
});
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

function setCookie(
  response: Response,
  name: string,
  value: string,
  maxAge = 0,
) {
  response.headers.append(
    "Set-Cookie",
    `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`,
  );
}

// Shared session parsing deliberately takes the first value. Reject ambiguity
// here before relying on either a login identifier or a transaction.
function uniqueCookie(request: Request, name: string) {
  const header = request.headers.get("cookie") ?? "";
  const matches = header
    .split(";")
    .filter((pair) => pair.split("=", 1)[0].trim() === name);
  if (matches.length !== 1) throw new Error("META_SOCIAL_COOKIE");
  return parseCookies(matches[0]).get(name);
}

async function authorize(request: Request, url: URL) {
  if (
    !isControlPlaneBackend() ||
    !cookieSecure() ||
    url.protocol !== "https:" ||
    url.origin !== portalPublicOrigin()
  )
    throw new Error("META_SOCIAL_ORIGIN");
  const login = uniqueCookie(request, sessionCookieName());
  if (!validOidcState(login)) throw new Error("META_SOCIAL_SESSION");
  const { tenantId, userId } = await authenticatePortalRequest(
    request,
    "connection:write",
  );
  return {
    actor: { tenantId, userId },
    loginDigest: digest(
      JSON.stringify([purpose, url.origin, login, tenantId, userId]),
    ),
  };
}

function validateRedirect(
  value: string,
  selection: MetaSocialSetupSelection,
  origin: string,
) {
  const url = new URL(value);
  const params = url.searchParams;
  const state = params.get("state");
  const redirect = params.get("redirect_uri");
  const mode =
    selection.provider === metaSocialModes.messenger.provider
      ? "messenger"
      : selection.authMode === metaSocialModes.direct.authMode
        ? "direct"
        : "linked";
  const endpoint = metaSocialLoginEndpoint(
    selection,
    url.pathname.split("/")[1],
  );
  if (
    !value.startsWith(endpoint + "?") ||
    value !== url.href ||
    value.includes("#") ||
    params.size !== 5 ||
    params.get("response_type") !== "code" ||
    params.get("scope") !== metaSocialScopes[mode] ||
    !isMetaSocialId(params.get("client_id")) ||
    !validOidcState(state) ||
    !redirect?.startsWith(origin + "/")
  )
    throw new Error("META_SOCIAL_REDIRECT");
  const callbackPath = MetaSocialCallbackPath.parse(
    redirect.slice(origin.length),
  );
  return { stateDigest: digest(state), callbackDigest: digest(callbackPath) };
}

async function recover(value: string) {
  // The shared decoder also accepts padding and noncanonical base64 aliases.
  // Accept only the exact wire encoding emitted by sealPortalValue.
  if (
    !value
      .split(".")
      .every(
        (part) =>
          part && Buffer.from(part, "base64url").toString("base64url") === part,
      )
  )
    throw new Error("META_SOCIAL_COOKIE");
  const data = transaction.parse(await unsealPortalValue<unknown>(value));
  const age = Date.now() - data.createdAt;
  if (age < 0 || age >= OIDC_TRANSACTION_MAX_AGE_SECONDS * 1000)
    throw new Error("META_SOCIAL_EXPIRED");
  return data;
}

export async function startMetaSocialPortalOAuth(
  request: Request,
  start: MetaSocialPortalControl["start"],
) {
  const failure = (status: number) =>
    Response.json({ code: "META_SOCIAL_UNAVAILABLE" }, { status, headers });
  let status = 403;
  try {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.search) return failure(400);
    const { actor, loginDigest } = await authorize(request, url);
    const input = setup.safeParse(await readOptionalJsonObject(request));
    if (!input.success) return failure(400);
    status = 502;
    const createdAt = Date.now();
    const authorizeUrl = await start(actor, input.data);
    const { stateDigest, callbackDigest } = validateRedirect(
      authorizeUrl,
      input.data.selection,
      url.origin,
    );
    const name = oidcTransactionCookieName(family, stateDigest, true);
    const cookies = parseCookies(request.headers.get("cookie") ?? "");
    if (cookies.has(name)) return failure(502);
    const evicted = await oidcTransactionCookieEvictions(
      cookies,
      family,
      true,
      async (value) => {
        const data = await recover(value);
        return { state: data.stateDigest, createdAt: data.createdAt };
      },
    );
    const sealed = await sealPortalValue({
      purpose,
      stateDigest,
      loginDigest,
      callbackDigest,
      createdAt,
      setup: input.data,
    });
    const response = Response.json({ authorizeUrl }, { headers });
    for (const old of evicted) setCookie(response, old, "");
    setCookie(response, name, sealed, OIDC_TRANSACTION_MAX_AGE_SECONDS);
    return response;
  } catch (error) {
    return failure(error instanceof BoundedBodyError ? error.status : status);
  }
}

export async function completeMetaSocialPortalOAuth(
  request: Request,
  complete: MetaSocialPortalControl["complete"],
) {
  const response = new Response(null, {
    status: 303,
    headers: {
      ...headers,
      Location: "/app?view=connections&social=failed",
    },
  });
  try {
    const url = new URL(request.url);
    const states = url.searchParams.getAll("state");
    if (
      request.method !== "GET" ||
      states.length !== 1 ||
      !validOidcState(states[0])
    )
      return response;
    const stateDigest = digest(states[0]);
    const name = oidcTransactionCookieName(family, stateDigest, true);
    const value = uniqueCookie(request, name);
    if (!value) return response;
    setCookie(response, name, "");
    const { actor, loginDigest } = await authorize(request, url);
    const data = await recover(value);
    if (
      data.stateDigest !== stateDigest ||
      data.loginDigest !== loginDigest ||
      data.callbackDigest !== digest(url.pathname)
    )
      return response;
    // Keep every field, including repeated codes and denial details, so the
    // control API burns an unambiguous state before rejecting the response.
    await complete(actor, data.setup, url.searchParams);
    response.headers.set("Location", "/app?view=connections&social=connected");
  } catch {
    // Provider errors, queries and upstream diagnostics must never escape.
  }
  return response;
}
