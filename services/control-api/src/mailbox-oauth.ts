import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createLocalJWKSet, jwtVerify } from "jose";
import {
  cancelResponseBody,
  fetchOnceWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "@wasalx/core/http-pool";

export const mailboxOAuthProviders = Object.freeze([
  "google_workspace",
  "microsoft_365",
] as const);

/** Reconstruct from authorized server records on both legs, never callback input. */
export type MailboxOAuthScope = Readonly<{
  tenantId: string;
  actorId: string;
  mailboxId: string;
  provider: (typeof mailboxOAuthProviders)[number];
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

type MailboxOAuthGrant = Readonly<{
  accessToken: string;
  refreshToken: string;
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
    grant: MailboxOAuthGrant,
  ) => Promise<void>;
  fetch?: typeof fetch;
};

export type MailboxOAuthVersion = Readonly<{
  grantId: string;
  generation: number;
}>;

type VerifiedMailboxGrant = MailboxOAuthVersion &
  Readonly<{ scope: MailboxOAuthScope; refreshToken: string }>;

type RefreshChange =
  | { status: "refreshed"; grant: MailboxOAuthGrant }
  | { status: "reauthorization_required" };

export type MailboxOAuthRefreshDependencies = Pick<
  MailboxOAuthDependencies,
  "now" | "clientSecret" | "fetch"
> & {
  /** Under the broker's exclusive mailbox lock, read only an active, previously
   * verified grant. Return its original persisted scope, never the lookup input. */
  loadGrant: (
    scope: MailboxOAuthScope,
    expected: MailboxOAuthVersion,
  ) => Promise<VerifiedMailboxGrant | null>;
  /** Atomically recheck ownership, scope, active grant ID and generation.
   * Return false on conflict. Advance generation on both replacement and disable. */
  commitRefresh: (
    scope: MailboxOAuthScope,
    expected: MailboxOAuthVersion,
    change: RefreshChange,
  ) => Promise<boolean>;
};

const stateLifetimeMs = 5 * 60_000;
const exchangeTimeoutMs = 10_000;
const maxTokenLength = 32_768;
const randomValue = () => randomBytes(32).toString("base64url");
const sha256 = (value: string) => createHash("sha256").update(value).digest();
const digest = (value: string) => sha256(value).toString("base64url");
const generated = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const googleMail = Object.freeze(["https://mail.google.com/"]);
const offlineAccess = "offline_access";
const exchangeMail = Object.freeze([
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "https://outlook.office.com/SMTP.Send",
]);

function opaque(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    /^[!-~]+$/u.test(value)
  );
}

export function isMailboxOAuthAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    opaque(value, 255) &&
    /^[^@]+@[^@]+$/u.test(value) &&
    domain.test(value.split("@")[1]!.toLowerCase())
  );
}

export function isMailboxOAuthClientId(
  provider: MailboxOAuthScope["provider"],
  value: unknown,
): value is string {
  return (
    opaque(value, 255) &&
    (provider === "google_workspace"
      ? /^[a-zA-Z0-9-]+\.apps\.googleusercontent\.com$/u.test(value)
      : provider === "microsoft_365" && guid.test(value))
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
    ![tenantId, actorId, mailboxId, clientId, accountId, directoryId].every(
      (value) => opaque(value, 255),
    ) ||
    !opaque(redirectUri, 2048) ||
    redirect.protocol !== "https:" ||
    redirect.href !== redirectUri ||
    redirect.username ||
    redirect.password ||
    /[?#]/u.test(redirectUri) ||
    !isMailboxOAuthAddress(mailboxAddress)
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
      scopes: ["openid", "profile", "email", offlineAccess, ...exchangeMail],
    };
  }
  throw new Error();
}

export {
  configuration as mailboxOAuthConfiguration,
  opaque as mailboxOAuthOpaque,
};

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
): Promise<Record<string, unknown>> {
  const init: RequestInit = {
    method: body ? "POST" : "GET",
    body,
    signal,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    headers: { accept: "application/json" },
  };
  signal.throwIfAborted();
  // Native fetch can replay form POSTs on HTTP 421. Only key reads are safe to repeat.
  const response = await (body
    ? fetchOnceWithPool(
        url,
        init,
        getSharedOutboundHttpPool("mailbox-oauth"),
        fetchImpl,
      )
    : fetchImpl(url, init));
  const refreshError =
    response.status === 400 && body?.get("grant_type") === "refresh_token";
  if (
    signal.aborted ||
    (response.status !== 200 && !refreshError) ||
    response.redirected ||
    !/^application\/json(?:\s*;|$)/iu.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    cancelResponseBody(response);
    throw new Error();
  }
  const bytes = await readBoundedBytes(response, 128 * 1024, () => new Error());
  signal.throwIfAborted();
  const data: unknown = JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error();
  if (refreshError) {
    if (
      !("error" in data) ||
      typeof data.error !== "string" ||
      "access_token" in data ||
      "refresh_token" in data ||
      "id_token" in data
    )
      throw new Error();
    return { error: data.error };
  }
  if ("error" in data) throw new Error();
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

function parseGrant(
  provider: Provider,
  token: Record<string, unknown>,
  now: number,
  previousRefreshToken?: string,
): MailboxOAuthGrant {
  // RFC 6749 §§5.1, 6 allow unchanged scope and refresh token to be omitted
  // on refresh. An explicit null, empty or invalid value never inherits trust.
  const {
    access_token,
    refresh_token = previousRefreshToken,
    expires_in,
  } = token;
  if (
    !opaque(access_token, maxTokenLength) ||
    !opaque(refresh_token, maxTokenLength) ||
    typeof expires_in !== "number" ||
    !Number.isSafeInteger(expires_in) ||
    expires_in <= 0 ||
    expires_in > 86_400 ||
    typeof token.token_type !== "string" ||
    token.token_type.toLowerCase() !== "bearer" ||
    ((!previousRefreshToken || "scope" in token) &&
      !validScopes(provider, token.scope))
  )
    throw new Error();
  const expiresAt = now + expires_in * 1000;
  if (!Number.isSafeInteger(expiresAt)) throw new Error();
  return { accessToken: access_token, refreshToken: refresh_token, expiresAt };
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
    const signal = AbortSignal.timeout(exchangeTimeoutMs);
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
    const grant = parseGrant(provider, token, now);
    if (!opaque(token.id_token, maxTokenLength)) return failure;

    failure = "identity_rejected";
    const { keys } = await requestJson(fetchImpl, provider.keys, signal);
    if (
      !(await verifyIdentity(
        provider,
        attempt,
        token.id_token,
        grant.accessToken,
        keys,
        deps.now(),
      ))
    )
      return failure;

    failure = "storage_failed";
    if (grant.expiresAt <= deps.now()) return "exchange_failed";
    await deps.saveGrant(scope, grant);
    return "authorized";
  } catch {
    return failure;
  }
}

type RefreshOutcome =
  | RefreshChange["status"]
  | "stale_grant"
  | "exchange_failed"
  | "storage_failed";

/** The broker holds a cross-replica lock throughout. Never replay a request
 * after an ambiguous failure: the provider may have rotated the token. */
export async function refreshMailboxOAuth(
  binding: MailboxOAuthScope,
  expected: MailboxOAuthVersion,
  deps: MailboxOAuthRefreshDependencies,
): Promise<RefreshOutcome> {
  let failure: RefreshOutcome = "stale_grant";
  try {
    const provider = configuration(binding);
    const { scope } = provider;
    const { grantId, generation } = expected;
    if (
      !opaque(grantId, 255) ||
      !Number.isSafeInteger(generation) ||
      generation < 0
    )
      return failure;
    const version = Object.freeze({ grantId, generation });
    failure = "storage_failed";
    const stored = await deps.loadGrant(scope, version);
    if (
      !stored ||
      stored.grantId !== grantId ||
      stored.generation !== generation ||
      !isDeepStrictEqual(stored.scope, scope)
    )
      return "stale_grant";
    const { refreshToken } = stored;
    if (!opaque(refreshToken, maxTokenLength)) return "stale_grant";
    const secret = await deps.clientSecret(scope);
    if (!opaque(secret, 4096)) return failure;

    failure = "exchange_failed";
    const now = deps.now();
    if (!Number.isSafeInteger(now)) return failure;
    const microsoft = scope.provider === "microsoft_365";
    const token = await requestJson(
      deps.fetch ?? globalThis.fetch,
      provider.token,
      AbortSignal.timeout(exchangeTimeoutMs),
      new URLSearchParams({
        client_id: scope.clientId,
        client_secret: secret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        // Entra grants can span resources. Explicitly target Exchange.
        ...(microsoft
          ? { scope: [offlineAccess, ...provider.mail].join(" ") }
          : {}),
      }),
    );

    let change: RefreshChange;
    if ("error" in token) {
      if (
        token.error !== "invalid_grant" &&
        !(microsoft && token.error === "interaction_required")
      )
        return failure;
      change = { status: "reauthorization_required" };
    } else {
      const grant = parseGrant(provider, token, now, refreshToken);
      const checkedAt = deps.now();
      if (
        !Number.isSafeInteger(checkedAt) ||
        checkedAt < now ||
        grant.expiresAt <= checkedAt
      )
        return failure;
      change = { status: "refreshed", grant };
    }

    failure = "storage_failed";
    const { status } = change;
    const committed = await deps.commitRefresh(scope, version, change);
    return committed === true ? status : "stale_grant";
  } catch {
    return failure;
  }
}
