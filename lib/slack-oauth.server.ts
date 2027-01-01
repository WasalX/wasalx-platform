import { createHash } from "node:crypto";
import { z } from "zod";
import { ReserveMessagingConnection } from "../packages/core/src/messaging-providers";
import { requestSlackOAuth } from "./control-plane-data";
import {
  OIDC_TRANSACTION_MAX_AGE_SECONDS,
  oidcTransactionCookieEvictions,
  oidcTransactionCookieName,
  validOidcState,
} from "./oidc-transaction-cookies";
import {
  assertOidcSessionBinding,
  cookieSecure,
  parseCookies,
  portalPublicOrigin,
  PortalSessionError,
  sealPortalValue,
  sessionCookieName,
  unsealPortalValue,
} from "./portal-session";
import { authenticatePortalSession } from "./request-auth";

export const slackHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};
const slackTarget = z.strictObject({
  connectionId: ReserveMessagingConnection.shape.connectionId,
  expectedVersion: ReserveMessagingConnection.shape.expectedVersion,
});

export function parseSlackTarget(raw: string) {
  // Neither the fixed keys nor a UUID or integer can contain a colon. Each
  // extra member adds one even when JSON.parse would merge escaped aliases.
  if (raw.match(/:/gu)?.length !== Object.keys(slackTarget.shape).length)
    throw new Error("Invalid Slack target");
  return slackTarget.parse(JSON.parse(raw));
}

const opaque = z.string().refine(validOidcState);
const callback = z.union([
  z.strictObject({ state: opaque, code: z.string().regex(/^[!-~]{1,2048}$/u) }),
  z.strictObject({ state: opaque, error: z.literal("access_denied") }),
]);
const pending = z.strictObject({ status: z.literal("pending") });
export type SlackOAuthCommand = z.infer<typeof slackTarget> & {
  callback?: z.infer<typeof callback>;
};

const path = "/api/messaging/connections/slack";
const family = "wasalx_slack_oauth";
const purpose = "slack-oauth-v1";
const attempt = z.strictObject({
  purpose: z.literal(purpose),
  state: opaque, // SHA-256 only, also used as the cookie suffix.
  loginDigest: opaque,
  createdAt: z.int().positive(),
  target: slackTarget,
});
const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");

function uniqueCookie(request: Request, name: string) {
  const header = request.headers.get("cookie") ?? "";
  const matches = header
    .split(";")
    .filter((pair) => pair.split("=", 1)[0].trim() === name);
  if (matches.length !== 1) return;
  return parseCookies(matches[0]).get(name);
}

export async function authorizeSlack(request: Request, url: URL) {
  const origin = portalPublicOrigin();
  const operation = request.method === "POST" ? "start" : "callback";
  if (
    !cookieSecure() ||
    url.protocol !== "https:" ||
    url.origin !== origin ||
    url.pathname !== `${path}/${operation}` ||
    url.hash
  )
    throw new PortalSessionError("Invalid request", 403);
  const login = uniqueCookie(request, sessionCookieName());
  if (!validOidcState(login)) throw new PortalSessionError("Invalid session");
  const session = await authenticatePortalSession(request, "connection:write");
  assertOidcSessionBinding(session.oidcBinding);
  const { issuer, clientId, sid } = session.oidcBinding;
  const callbackUri = origin + path + "/callback";
  const loginDigest = digest(
    JSON.stringify([
      purpose,
      callbackUri,
      login,
      issuer,
      clientId,
      sid,
      session.subject,
      session.userId,
      session.tenantId,
    ]),
  );
  return { session, loginDigest, callbackUri };
}

const authorization = z.strictObject({
  authorizationUrl: z.string().max(4096),
});
const parameters = z.strictObject({
  client_id: z.string().regex(/^[0-9]{1,32}\.[0-9]{1,32}$/u),
  redirect_uri: z.string(),
  scope: z
    .string()
    .max(512)
    .regex(/^[a-z]+:[a-z]+(?:,[a-z]+:[a-z]+)*$/u),
  state: opaque,
  team: z
    .string()
    .regex(/^T[A-Z0-9]{1,63}$/u)
    .optional(),
});

function destination(result: unknown, callbackUri: string) {
  const { authorizationUrl } = authorization.parse(result);
  const endpoint = "https://slack.com/oauth/v2/authorize";
  const url = new URL(authorizationUrl);
  const query = parameters.parse(Object.fromEntries(url.searchParams));
  if (
    !authorizationUrl.startsWith(endpoint + "?") ||
    url.href !== authorizationUrl ||
    authorizationUrl.includes("#") ||
    url.searchParams.size !== Object.keys(query).length ||
    query.redirect_uri !== callbackUri
  )
    throw new Error("Invalid Slack authorization");
  return { authorizationUrl, state: digest(query.state) };
}

function setCookie(response: Response, name: string, value = "") {
  const age = value ? OIDC_TRANSACTION_MAX_AGE_SECONDS : 0;
  response.headers.append(
    "Set-Cookie",
    `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`,
  );
}

async function recover(value: string) {
  if (
    value.length > 1024 ||
    !value
      .split(".")
      .every(
        (part) =>
          part && Buffer.from(part, "base64url").toString("base64url") === part,
      )
  )
    throw new Error("Invalid Slack transaction");
  const data = attempt.parse(await unsealPortalValue<unknown>(value));
  const age = Date.now() - data.createdAt;
  if (age < 0 || age >= OIDC_TRANSACTION_MAX_AGE_SECONDS * 1000)
    throw new Error("Expired Slack transaction");
  return data;
}

export async function slackNavigation(
  request: Request,
  result: unknown,
  callbackUri: string,
  issued: Pick<z.infer<typeof attempt>, "loginDigest" | "createdAt" | "target">,
) {
  const { authorizationUrl, state } = destination(result, callbackUri);
  const name = oidcTransactionCookieName(family, state, true);
  const cookies = parseCookies(request.headers.get("cookie") ?? "");
  if (cookies.has(name)) throw new Error("Repeated Slack state");
  const evictions = await oidcTransactionCookieEvictions(
    cookies,
    family,
    true,
    recover,
  );
  const sealed = await sealPortalValue({ purpose, state, ...issued });
  const response = new Response(null, {
    status: 303,
    headers: { ...slackHeaders, Location: authorizationUrl },
  });
  for (const old of evictions) setCookie(response, old);
  setCookie(response, name, sealed);
  return response;
}

export async function slackReturn(request: Request, response: Response) {
  if (request.method !== "GET" || request.url.length > 8192) return;
  const url = new URL(request.url);
  const query = url.searchParams;
  const states = query.getAll("state");
  if (states.length !== 1 || !validOidcState(states[0])) return;
  const state = digest(states[0]);
  const name = oidcTransactionCookieName(family, state, true);
  const value = uniqueCookie(request, name);
  if (!value) return;
  // Clear only the identified attempt, including on denial or expired login.
  // The control API consumes the state atomically even if a cookie is replayed.
  setCookie(response, name);
  if (query.size !== 2) return;
  const fields = callback.parse(Object.fromEntries(query));
  const saved = await recover(value);
  if (saved.state !== state) return;
  const { session, loginDigest } = await authorizeSlack(request, url);
  if (saved.loginDigest !== loginDigest) return;
  return pending.parse(
    await requestSlackOAuth(session, { ...saved.target, callback: fields }),
  );
}
