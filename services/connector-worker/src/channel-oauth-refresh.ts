import { isDeepStrictEqual } from "node:util";
import {
  createXOAuth,
  sameXGrant,
  type XOAuthStore,
} from "../../../packages/connectors/src/x/oauth.js";
import {
  createTikTokBusinessOAuth,
  tikTokOAuthApiBaseUrl,
  type TikTokOAuthLifecycle,
} from "../../../packages/connectors/src/tiktok/oauth.js";
import { ChannelRefresh } from "../../../packages/core/src/channel-oauth-refresh.js";
import type { SecretResolver } from "./secrets.js";

type Evidence = ReturnType<typeof ChannelRefresh.evidence.parse>;
type Scope = Readonly<Evidence["scope"]>;
type Store = Pick<XOAuthStore, "claimRefresh" | "commit"> &
  Pick<TikTokOAuthLifecycle, "credentials" | "acceptGrant">;
type Binding = {
  scope: Scope;
  evidence(): Evidence;
  clientSecret(scope: Scope): Promise<string>;
};

export type RefreshDependencies = {
  scope: Scope;
  /** Independently authorize the actor and read the locked active revision. */
  authorize(): Promise<Pick<Evidence, "scope" | "oauth"> | null>;
  /** Supply bindChannelOAuthRefresh with its server-only database and staging ports. */
  bind(binding: Binding): Store;
  secrets: SecretResolver;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

async function disabled(): Promise<never> {
  throw new Error("Channel OAuth operation unavailable");
}

/** Private to the registration resolver. No setup state or exchange port. */
export async function refreshProtocol({
  scope,
  oauth,
  registration,
  store,
  check,
  clientSecret,
  redirectUri,
  fetchImpl = globalThis.fetch,
  now,
}: Evidence &
  Pick<Binding, "clientSecret"> & {
    store: Store;
    check(): Promise<void>;
    redirectUri: string;
    fetchImpl?: typeof fetch;
    now: () => number;
  }) {
  const { tenantId, connectionId, actorId } = scope;
  const target = { tenantId, connectionId };
  const transport: typeof fetch = async (url, init) => {
    // Every outbound step follows a wait (claim, token or identity response).
    await check();
    return fetchImpl(url, init);
  };
  if (oauth.provider === "x") {
    const { clientId, mode, scopes, accountId, primaryId: revision } = oauth;
    const grant = { ...target, clientId, mode, scopes, accountId, revision };
    // X loads a confidential app before asking for a claim. Fence the grant
    // first and hand that one claim to the protocol without a second read.
    const claim = await store.claimRefresh(structuredClone(grant));
    if (
      !claim ||
      !sameXGrant(grant, claim) ||
      !ChannelRefresh.proof.safeParse({ claimId: claim.claimId }).success ||
      !ChannelRefresh.secret.safeParse(claim.refreshToken).success
    )
      return disabled();
    const client = createXOAuth({
      redirectUri,
      fetchImpl: transport,
      now,
      store: {
        create: disabled,
        consume: disabled,
        async loadApp() {
          return mode === "public"
            ? grant
            : { ...grant, clientSecret: await clientSecret(scope) };
        },
        async claimRefresh(expected) {
          return isDeepStrictEqual(expected, grant) ? claim : null;
        },
        async commit(proof, credentials) {
          if (!("claimId" in proof)) return false;
          await check();
          return store.commit(proof, credentials);
        },
      },
    });
    return client.refresh(target);
  }

  if (registration.provider !== "tiktok") return disabled();
  const context = { ...target, actorId };
  const { appId, businessId, primaryId: revisionId } = oauth;
  const { authorizationUrl } = registration;
  const app = { ...context, appId, businessId, revisionId, authorizationUrl };
  const expected = { ...app, provider: "tiktok", redirectUri };
  const client = createTikTokBusinessOAuth({
    redirectUri,
    apiBaseUrl: tikTokOAuthApiBaseUrl,
    fetchImpl: transport,
    now,
    lifecycle: {
      issueState: disabled,
      consumeState: disabled,
      async loadApp() {
        return { ...app, approved: true };
      },
      async allowsBusiness(account) {
        return isDeepStrictEqual(account, expected);
      },
      async credentials(binding, purpose) {
        if (purpose !== "refresh" || !isDeepStrictEqual(binding, expected))
          return disabled();
        await check();
        return store.credentials(binding, purpose);
      },
      async acceptGrant(account, grant, claimId) {
        if (!isDeepStrictEqual(account, expected)) return false;
        await check();
        return store.acceptGrant(account, grant, claimId);
      },
    },
  });
  return client.refresh(context);
}
