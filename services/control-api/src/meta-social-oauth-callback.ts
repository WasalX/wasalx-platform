import { createHash, randomBytes } from "node:crypto";
import { isUUID } from "class-validator";
import { metaId } from "@wasalx/core/meta-signup";
import { protocol } from "./meta-social-oauth.config.js";
import {
  MetaSocialOAuthClient,
  type MetaSocialBinding,
  type MetaSocialOAuthConfig,
  type MetaSocialSecrets,
} from "./meta-social-oauth.client.js";

const lifetimeMs = 10 * 60_000;

// Rebuilt from the authorized principal, registration and connection on both
// calls. The callback query never supplies identity, selection or redirect.
export type MetaSocialOAuthContext = Readonly<
  MetaSocialOAuthConfig & {
    actorId: string;
    expectedVersion: number;
    accountId: string;
    pageId?: string;
  }
>;
export type Attempt = MetaSocialOAuthContext & { readonly stateHash: string };
export type Settings = Pick<
  MetaSocialOAuthContext,
  | "tenantId"
  | "connectionId"
  | "accountId"
  | "authMode"
  | "graphVersion"
  | "pageId"
> & { readonly secretRef: string };

export type Reservation = {
  // Fence and durably track each staged reference before the secret write.
  secrets: MetaSocialSecrets;
  // Hold account ownership and serialize by (app, Page or direct account)
  // across providers until activation or abort.
  claim(binding: MetaSocialBinding): Promise<boolean>;
  // Recheck authorization, ownership and expectedVersion before adoption.
  activate(binding: MetaSocialBinding, settings: Settings): Promise<boolean>;
  // Release claims and reconcile only unadopted staging, even after a lost
  // acknowledgement. Never unsubscribe a shared Page or delete an active grant.
  abort(): Promise<void>;
};

export type MetaSocialOAuthDependencies = {
  // The shared lifecycle authorizes both operations. Persist only the digest
  // and trusted metadata. Consume atomically once and return UTC epoch ms.
  issue(attempt: Attempt & { readonly expiresAt: number }): Promise<void>;
  consume(attempt: Attempt): Promise<number | null>;
  reserve(attempt: Attempt): Promise<Reservation | null>;
};

function validId(value: unknown) {
  return metaId(value) && value[0] !== "0";
}

function attemptFor(context: MetaSocialOAuthContext, state: string): Attempt {
  const { actorId, expectedVersion, accountId, pageId } = context;
  const mode = protocol(context);
  const linked =
    context.provider === "instagram" && context.authMode === "PAGE_OAUTH";
  if (
    !mode ||
    !isUUID(actorId) ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    !validId(accountId) ||
    (linked ? !validId(pageId) : pageId !== undefined)
  ) {
    throw new Error("META_SOCIAL_CONTEXT");
  }
  // Fixed field order also makes a digest-only lookup reject a changed binding.
  const registration = {
    ...mode.identity,
    tenantId: context.tenantId,
    connectionId: context.connectionId,
    appId: context.appId,
    graphVersion: context.graphVersion,
    portalOrigin: context.portalOrigin,
    callbackPath: context.callbackPath,
  };
  if (Object.values(registration).some((value) => typeof value !== "string"))
    throw new Error("META_SOCIAL_CONTEXT");
  const binding = {
    ...registration,
    actorId,
    expectedVersion,
    accountId,
    ...(linked ? { pageId } : {}),
  };
  const stateHash = createHash("sha256")
    .update(JSON.stringify(["meta-social-oauth", binding, state]))
    .digest("hex");
  return Object.freeze({ ...binding, stateHash });
}

// Construct the transport for URL validation without granting secret access.
async function unavailable(): Promise<never> {
  throw new Error("META_SOCIAL_CREDENTIAL");
}

export async function startMetaSocialOAuth(
  context: MetaSocialOAuthContext,
  deps: Pick<MetaSocialOAuthDependencies, "issue">,
) {
  const state = randomBytes(32).toString("base64url");
  const attempt = attemptFor(context, state);
  const client = new MetaSocialOAuthClient(attempt, {
    appSecret: unavailable,
    storeMetaCredential: unavailable,
    resolveToken: unavailable,
  });
  const authorizationUrl = client.authorizationUrl(state);
  try {
    await deps.issue(
      Object.freeze({ ...attempt, expiresAt: Date.now() + lifetimeMs }),
    );
  } catch {
    throw new Error("META_SOCIAL_STATE");
  }
  return authorizationUrl;
}

export async function completeMetaSocialOAuth(
  context: MetaSocialOAuthContext,
  callback: URLSearchParams,
  deps: Pick<MetaSocialOAuthDependencies, "consume" | "reserve">,
): Promise<void> {
  if (!(callback instanceof URLSearchParams))
    throw new Error("META_SOCIAL_CALLBACK");
  const states = callback.getAll("state");
  const state = states[0];
  if (states.length !== 1 || !/^[A-Za-z0-9_-]{43}$/u.test(state))
    throw new Error("META_SOCIAL_STATE");
  const attempt = attemptFor(context, state);
  // Snapshot before yielding. Denials, ambiguous codes and mixed error/success
  // responses burn an unambiguous state just like successful callbacks.
  const code = callback.size === 2 && callback.get("code");
  let expiry;
  try {
    expiry = await deps.consume(attempt);
  } catch {
    throw new Error("META_SOCIAL_STATE");
  }
  const now = Date.now();
  if (
    expiry === null ||
    !Number.isSafeInteger(expiry) ||
    expiry <= now ||
    expiry > now + lifetimeMs
  )
    throw new Error("META_SOCIAL_STATE");
  if (!code) throw new Error("META_SOCIAL_CALLBACK");

  let reservation: Reservation | null = null;
  let stage = "RESERVATION";
  try {
    reservation = await deps.reserve(attempt);
    if (!reservation) throw new Error();
    stage = "EXCHANGE";
    const {
      tenantId,
      connectionId,
      graphVersion,
      provider,
      accountId,
      pageId,
    } = attempt;
    const client = new MetaSocialOAuthClient(attempt, reservation.secrets);
    const binding = await client.exchange(code, {
      accountId,
      pageId: provider === "messenger" ? accountId : pageId,
    });
    Object.freeze(binding.scopes);
    Object.freeze(binding);
    stage = "CLAIM";
    if ((await reservation.claim(binding)) !== true) throw new Error();
    stage = "SUBSCRIPTION";
    const result = await client.subscribe(binding);
    // A Page grant may now have an earlier data-access deadline. Subscription
    // must never extend the original grant or adopt an already expired token.
    const expiresAt =
      binding.expiresAt === null
        ? result.expiresAt
        : Math.min(binding.expiresAt, result.expiresAt ?? binding.expiresAt);
    if (
      !result.subscribed ||
      (expiresAt !== null && expiresAt * 1000 <= Date.now())
    )
      throw new Error();
    stage = "ACTIVATION";
    const settings = Object.freeze({
      tenantId,
      connectionId,
      graphVersion,
      authMode: binding.authMode,
      accountId: binding.accountId,
      ...(provider === "instagram" && binding.pageId
        ? { pageId: binding.pageId }
        : {}),
      secretRef: binding.secretReference,
    });
    const verified = Object.freeze({ ...binding, expiresAt });
    if ((await reservation.activate(verified, settings)) !== true)
      throw new Error();
  } catch {
    try {
      await reservation?.abort();
    } catch {
      throw new Error("META_SOCIAL_CLEANUP");
    }
    throw new Error(`META_SOCIAL_${stage}`);
  }
}
