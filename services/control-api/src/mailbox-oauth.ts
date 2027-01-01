import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createLocalJWKSet, jwtVerify } from "jose";
import {
  cancelResponseBody,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "@wasalx/core/http-pool";

/** Reconstruct from authorized server records on both legs, never callback input. */
export type MailboxOAuthScope = Readonly<{
  tenantId: string;
  actorId: string;
  mailboxId: string;
  provider: "google_workspace" | "microsoft_365";
  redirectUri: string;
  clientId: string;
  mailboxAddress: string;
  /** Workspace hosted domain or Entra tenant GUID. */
  directoryId: string;
  /** Pre-bound Google subject or Entra object GUID, never a username. */
  accountId: string;
}>;

export type MailboxOAuthState = Readonly<{
  scope: MailboxOAuthScope;
  stateDigest: string;
  nonce: string;
  verifier: string;
  issuedAt: number;
  expiresAt: number;
}>;

export type MailboxOAuthDependencies = {
  /** UTC Unix milliseconds for all timestamps. */
  now: () => number;
  /** Insert once, protecting the verifier as a secret. */
  issue: (state: MailboxOAuthState) => Promise<void>;
  /** Atomically match scope + digest and consume once across all replicas. */
  consume: (
    scope: MailboxOAuthScope,
    stateDigest: string,
  ) => Promise<MailboxOAuthState | null>;
  clientSecret: (scope: MailboxOAuthScope) => Promise<string>;
  /** Recheck ownership and binding before committing the grant to secret storage. */
  saveGrant: (
    scope: MailboxOAuthScope,
    grant: {
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
    },
  ) => Promise<void>;
  fetch?: typeof fetch;
};

const stateLifetimeMs = 5 * 60_000;
const randomValue = () => randomBytes(32).toString("base64url");
const sha256 = (value: string) => createHash("sha256").update(value).digest();
const digest = (value: string) => sha256(value).toString("base64url");
const generated = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const googleMail = ["https://mail.google.com/"];
const exchangeMail = [
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "https://outlook.office.com/SMTP.Send",
];

function opaque(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    /^[!-~]+$/u.test(value)
  );
}

function configuration(binding: MailboxOAuthScope) {
  const {
    tenantId,
    actorId,
    mailboxId,
    clientId,
    accountId,
    directoryId,
    redirectUri,
    mailboxAddress,
    provider,
  } = binding;
  // Project only binding fields. A server config row can also carry secrets.
  const scope = Object.freeze({
    tenantId,
    actorId,
    mailboxId,
    clientId,
    accountId,
    directoryId,
    redirectUri,
    mailboxAddress,
    provider,
  });
  const redirect = new URL(redirectUri);
  if (
    ![
      tenantId,
      actorId,
      mailboxId,
      clientId,
      accountId,
      directoryId,
      mailboxAddress,
    ].every((value) => opaque(value, 255)) ||
    !opaque(redirectUri, 2048) ||
    redirect.protocol !== "https:" ||
    redirect.href !== redirectUri ||
    redirect.username ||
    redirect.password ||
    /[?#]/u.test(redirectUri) ||
    !/^[^@]+@[^@]+$/u.test(mailboxAddress) ||
    !domain.test(mailboxAddress.split("@")[1]!.toLowerCase())
  )
    throw new Error();
  if (
    provider === "google_workspace" &&
    domain.test(directoryId) &&
    !accountId.includes("@")
  ) {
    return {
      scope,
      issuer: "https://accounts.google.com",
      maxTokenAgeSeconds: 5 * 60,
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
      keys: "https://www.googleapis.com/oauth2/v3/certs",
      mail: googleMail,
      scopes: ["openid", "email", ...googleMail],
    };
  }
  if (
    provider === "microsoft_365" &&
    [directoryId, accountId, clientId].every((value) => guid.test(value)) &&
    directoryId !== "9188040d-6c67-4c5b-b112-36a304b66dad"
  ) {
    const authority = `https://login.microsoftonline.com/${directoryId}`;
    return {
      scope,
      issuer: `${authority}/v2.0`,
      // Entra can backdate iat by five minutes. Keep exp, nbf and future iat strict.
      maxTokenAgeSeconds: 10 * 60,
      authorize: `${authority}/oauth2/v2.0/authorize`,
      token: `${authority}/oauth2/v2.0/token`,
      keys: `${authority}/discovery/v2.0/keys`,
      mail: exchangeMail,
      scopes: ["openid", "profile", "email", "offline_access", ...exchangeMail],
    };
  }
  throw new Error();
}

export async function beginMailboxOAuth(
  binding: MailboxOAuthScope,
  deps: Pick<MailboxOAuthDependencies, "now" | "issue">,
) {
  try {
    const provider = configuration(binding);
    const { scope } = provider;
    const issuedAt = deps.now();
    if (!Number.isSafeInteger(issuedAt)) throw new Error();
    const state = randomValue();
    const verifier = randomValue();
    const nonce = randomValue();
    const url = new URL(provider.authorize);
    url.search = new URLSearchParams({
      client_id: scope.clientId,
      redirect_uri: scope.redirectUri,
      response_type: "code",
      scope: provider.scopes.join(" "),
      state,
      nonce,
      code_challenge: digest(verifier),
      code_challenge_method: "S256",
      ...(scope.provider === "google_workspace"
        ? { access_type: "offline", prompt: "consent" }
        : {}),
    }).toString();
    await deps.issue({
      scope,
      stateDigest: digest(state),
      nonce,
      verifier,
      issuedAt,
      expiresAt: issuedAt + stateLifetimeMs,
    });
    return { status: "redirect", url: url.href } as const;
  } catch {
    return { status: "unavailable" } as const;
  }
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  signal: AbortSignal,
  body?: URLSearchParams,
) {
  const response = await fetchImpl(url, {
    method: body ? "POST" : "GET",
    body,
    signal,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    !/^application\/json(?:\s*;|$)/iu.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    cancelResponseBody(response);
    throw new Error();
  }
  const bytes = await readBoundedBytes(response, 128 * 1024, () => new Error());
  const data: unknown = JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    "error" in data
  )
    throw new Error();
  return data as Record<string, unknown>;
}

type Provider = ReturnType<typeof configuration>;

function validScopes(provider: Provider, scope: unknown) {
  if (typeof scope !== "string") return false;
  const granted = scope.split(" ");
  const allowed = new Set(provider.scopes);
  if (provider.scope.provider === "google_workspace")
    allowed.add("https://www.googleapis.com/auth/userinfo.email");
  return (
    provider.mail.every((permission) => granted.includes(permission)) &&
    granted.every((permission) => allowed.has(permission))
  );
}

async function verifyIdentity(
  provider: Provider,
  state: MailboxOAuthState,
  idToken: string,
  accessToken: string,
  keys: unknown,
  now: number,
) {
  const { scope } = provider;
  if (!Array.isArray(keys)) throw new Error();
  // Entra can include keys restricted to a different issuer in the same set.
  const trusted = keys.filter(
    (key) =>
      key &&
      (!("issuer" in key) ||
        key.issuer === provider.issuer ||
        (scope.provider === "microsoft_365" &&
          key.issuer === "https://login.microsoftonline.com/{tenantid}/v2.0")),
  );
  const { payload, protectedHeader } = await jwtVerify(
    idToken,
    createLocalJWKSet({ keys: trusted }),
    {
      algorithms: ["RS256"],
      issuer:
        scope.provider === "google_workspace"
          ? [provider.issuer, "accounts.google.com"]
          : provider.issuer,
      audience: scope.clientId,
      requiredClaims: ["sub", "nonce", "exp", "iat"],
      maxTokenAge: provider.maxTokenAgeSeconds,
      currentDate: new Date(now),
    },
  );
  if (
    !opaque(protectedHeader.kid, 255) ||
    !opaque(payload.sub, 255) ||
    payload.aud !== scope.clientId ||
    (payload.azp !== undefined && payload.azp !== scope.clientId) ||
    !Number.isSafeInteger(payload.exp) ||
    !Number.isSafeInteger(payload.iat) ||
    payload.nonce !== state.nonce ||
    !opaque(payload.email, 255) ||
    payload.email.toLowerCase() !== scope.mailboxAddress.toLowerCase() ||
    (payload.at_hash !== undefined &&
      payload.at_hash !==
        sha256(accessToken).subarray(0, 16).toString("base64url"))
  )
    return false;
  if (scope.provider === "google_workspace") {
    return (
      payload.sub === scope.accountId &&
      payload.hd === scope.directoryId &&
      payload.email_verified === true
    );
  }
  return (
    payload.ver === "2.0" &&
    payload.tid === scope.directoryId &&
    payload.oid === scope.accountId
  );
}

type Outcome =
  | "invalid_state"
  | "denied"
  | "invalid_callback"
  | "exchange_failed"
  | "identity_rejected"
  | "storage_failed"
  | "authorized";

export async function completeMailboxOAuth(
  binding: MailboxOAuthScope,
  callback: URLSearchParams,
  deps: MailboxOAuthDependencies,
): Promise<Outcome> {
  // Never forward provider bodies, JOSE errors (which may carry claims), or secret-store errors.
  let failure: Outcome = "invalid_state";
  try {
    const provider = configuration(binding);
    const { scope } = provider;
    const query = new URLSearchParams(callback);
    const state = query.get("state");
    if (!generated(state) || query.getAll("state").length !== 1) return failure;
    const stateDigest = digest(state);
    const attempt = await deps.consume(scope, stateDigest);
    const now = deps.now();
    if (
      !attempt ||
      attempt.stateDigest !== stateDigest ||
      !isDeepStrictEqual(attempt.scope, scope) ||
      !generated(attempt.nonce) ||
      !generated(attempt.verifier) ||
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(attempt.issuedAt) ||
      attempt.issuedAt > now ||
      attempt.expiresAt !== attempt.issuedAt + stateLifetimeMs ||
      attempt.expiresAt <= now
    )
      return failure;
    if (
      query.getAll("iss").length > 1 ||
      (query.has("iss") && query.get("iss") !== provider.issuer)
    )
      return "invalid_callback";
    if (query.has("error")) {
      return !query.has("code") &&
        query.getAll("error").length === 1 &&
        query.get("error") === "access_denied"
        ? "denied"
        : "invalid_callback";
    }
    const code = query.get("code");
    if (!opaque(code, 8192) || query.getAll("code").length !== 1)
      return "invalid_callback";

    failure = "exchange_failed";
    const secret = await deps.clientSecret(scope);
    if (!opaque(secret, 4096)) return failure;
    const signal = AbortSignal.timeout(10_000);
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    // Codes are single use. A lost response requires a fresh authorization.
    const token = await requestJson(
      fetchImpl,
      provider.token,
      signal,
      new URLSearchParams({
        client_id: scope.clientId,
        client_secret: secret,
        redirect_uri: scope.redirectUri,
        grant_type: "authorization_code",
        code,
        code_verifier: attempt.verifier,
      }),
    );
    const { access_token, refresh_token, expires_in, id_token } = token;
    if (
      !opaque(access_token, 32_768) ||
      !opaque(refresh_token, 32_768) ||
      !opaque(id_token, 32_768) ||
      typeof expires_in !== "number" ||
      !Number.isSafeInteger(expires_in) ||
      expires_in <= 0 ||
      expires_in > 86_400 ||
      typeof token.token_type !== "string" ||
      token.token_type.toLowerCase() !== "bearer" ||
      !validScopes(provider, token.scope)
    )
      return failure;

    failure = "identity_rejected";
    const { keys } = await requestJson(fetchImpl, provider.keys, signal);
    if (
      !(await verifyIdentity(
        provider,
        attempt,
        id_token,
        access_token,
        keys,
        deps.now(),
      ))
    )
      return failure;

    failure = "storage_failed";
    const expiresAt = now + expires_in * 1000;
    if (expiresAt <= deps.now()) return "exchange_failed";
    await deps.saveGrant(scope, {
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresAt,
    });
    return "authorized";
  } catch {
    return failure;
  }
}
