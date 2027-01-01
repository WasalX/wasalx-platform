import { z } from "zod";
import {
  createInstagramAdapter,
  validateInstagramConfig,
} from "../../../packages/connectors/src/instagram/index.js";
import {
  createMessengerAdapter,
  validateMessengerConfig,
} from "../../../packages/connectors/src/messenger/index.js";
import { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import type {
  Runtime as MetaSocialRuntime,
  MetaSocialSendScope,
} from "../../../packages/connectors/src/meta-social/index.js";
import { fail } from "../../../packages/connectors/src/meta-social/protocol.js";
import { metaId } from "../../../packages/core/src/meta-signup.js";
import type { SecretResolver } from "./secrets.js";

const revision = z.strictObject({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  revisionId: z.uuid(),
  connectionVersion: z.string().regex(/^[1-9]\d*$/u),
});
type Revision = Readonly<z.infer<typeof revision>>;

// Structural subset of the canonical outbox route. SMS authorization is never
// an authority for a social send.
type Route = Revision &
  Readonly<{
    provider: string;
    channelType: string;
    providerConnectionId: string | null;
    configuration: unknown;
    secretReference: string;
    signal: AbortSignal;
  }>;

const id = z.string().refine((value) => metaId(value) && value[0] !== "0");
const activeGrant = revision.extend({
  state: z.literal("ACTIVE"),
  provider: z.enum(["instagram", "messenger"]),
  accountId: id,
  appId: id,
  pageId: id.optional(),
  authMode: z.enum(["INSTAGRAM_LOGIN", "PAGE_OAUTH"]),
  graphVersion: z.string().regex(/^v[1-9]\d{0,2}\.\d{1,3}$/u),
  secretReference: z.string().includes("/rotations/"),
  expiresAt: z.int().positive().nullable(),
});
export type MetaSocialGrant = Readonly<z.infer<typeof activeGrant>>;
type Verification = {
  /** Read the independently authorized activation, never echo route settings. */
  loadActive(
    key: Revision,
    signal: AbortSignal,
  ): Promise<MetaSocialGrant | null>;
  resolveWebhookSecret(
    grant: MetaSocialGrant,
    field: "appSecret" | "verifyToken",
    signal: AbortSignal,
  ): Promise<string>;
  now?: () => number;
};

export type MetaSocialRegistryDependencies = Verification & {
  secrets: SecretResolver;
  /** Recheck active ownership of the conversation, peer and any comment
   * under the grant lock. Atomically reserve the scoped message ID and
   * request hash, return saved IDs on replay, and hold uncertain sends for
   * reconciliation. Call dispatch only with persisted policy facts. */
  authorizeAndSend(
    grant: MetaSocialGrant,
    scope: Readonly<MetaSocialSendScope>,
    dispatch: Parameters<MetaSocialRuntime["authorizeAndSend"]>[1],
    signal: AbortSignal,
  ): Promise<string>;
  fetchImpl?: typeof fetch;
};

function checkGrant(grant: MetaSocialGrant, now: number) {
  if (
    !Number.isSafeInteger(now) ||
    (grant.expiresAt === null
      ? grant.authMode !== "PAGE_OAUTH"
      : now / 1000 >= grant.expiresAt)
  )
    fail("CREDENTIAL");
  return now;
}

function validatedTarget({ provider, channelType, configuration }: Route) {
  // Validate persisted data before adding even the optional runtime fields.
  if (provider === "instagram" && channelType === "INSTAGRAM")
    return {
      provider,
      settings: validateInstagramConfig(configuration),
    } as const;
  if (provider === "messenger" && channelType === "MESSENGER")
    return {
      provider,
      settings: validateMessengerConfig(configuration),
    } as const;
  return fail("CONFIG");
}

async function activeBinding(
  route: Route,
  deps: Verification,
  target: ReturnType<typeof validatedTarget>,
) {
  const {
    tenantId,
    connectionId,
    revisionId,
    connectionVersion,
    providerConnectionId,
    secretReference,
    signal,
  } = route;
  if (
    !(signal instanceof AbortSignal) ||
    signal.aborted ||
    typeof deps.resolveWebhookSecret !== "function"
  )
    return fail("CONFIG");
  const key = revision.safeParse({
    tenantId,
    connectionId,
    revisionId,
    connectionVersion,
  }).data;
  if (!key) return fail("CONFIG");
  const { settings, provider } = target;
  const { accountId, authMode, graphVersion, secretRef } = settings;
  if (
    settings.tenantId !== tenantId ||
    settings.connectionId !== connectionId ||
    accountId !== providerConnectionId ||
    secretRef !== secretReference
  )
    return fail("CONFIG");
  const pageId =
    provider === "messenger"
      ? accountId
      : "pageId" in settings
        ? settings.pageId
        : undefined;
  let active;
  try {
    active = activeGrant.safeParse(
      await deps.loadActive(Object.freeze(key), signal),
    ).data;
  } catch {
    return fail("CREDENTIAL");
  }
  if (
    signal.aborted ||
    !active ||
    active.tenantId !== tenantId ||
    active.connectionId !== connectionId ||
    active.revisionId !== revisionId ||
    active.connectionVersion !== connectionVersion ||
    active.provider !== provider ||
    active.accountId !== accountId ||
    active.pageId !== pageId ||
    active.authMode !== authMode ||
    active.graphVersion !== graphVersion ||
    active.secretReference !== secretReference
  )
    return fail("CREDENTIAL");
  return Object.freeze(active);
}

async function bind(
  route: Route,
  deps: Verification,
  send?: Pick<
    MetaSocialRegistryDependencies,
    "secrets" | "authorizeAndSend" | "fetchImpl"
  >,
  loadAt: "setup" | "send" = "setup",
) {
  const target = validatedTarget(route);
  const { signal } = route;
  const now = deps.now ?? Date.now;
  // Canonical dispatch permits queries only inside its send callback.
  const load = () => activeBinding(route, deps, target);
  let grant = loadAt === "setup" ? await load() : undefined;
  if (signal?.aborted) return fail("CANCELLED");
  if (grant) checkGrant(grant, now());
  const runtime: MetaSocialRuntime = {
    signal,
    // The policy decision and the last grant check must use the same instant.
    now: () => checkGrant(grant ?? fail("CREDENTIAL"), now()),
    fetchImpl: send?.fetchImpl,
    async resolveSecret(reference, binding, field) {
      if (!grant) return fail("CREDENTIAL");
      const { tenantId, connectionId, accountId, provider, secretReference } =
        grant;
      checkGrant(grant, now());
      if (
        reference !== secretReference ||
        binding.tenantId !== tenantId ||
        binding.connectionId !== connectionId ||
        binding.provider !== provider ||
        binding.accountId !== accountId
      )
        return fail("CREDENTIAL");
      if (field !== "accessToken") {
        if (loadAt === "send") return fail("CREDENTIAL");
        const value = await deps.resolveWebhookSecret(grant, field, signal);
        checkGrant(grant, now());
        return { [field]: value };
      }
      if (!send) return fail("CREDENTIAL");
      const { accessToken } = await send.secrets.resolve(
        secretReference,
        { kind: "meta-connection", tenantId, connectionId },
        { bypassCache: true, signal },
      );
      checkGrant(grant, now());
      if (
        typeof accessToken !== "string" ||
        !/^[!-~]{16,4096}$/u.test(accessToken)
      )
        return fail("CREDENTIAL");
      return { accessToken };
    },
    async authorizeAndSend(scope, dispatch) {
      if (!send) return fail("POLICY");
      if (loadAt === "send") grant = await load();
      if (!grant) return fail("CREDENTIAL");
      checkGrant(grant, now());
      try {
        return await send.authorizeAndSend(
          grant,
          Object.freeze(scope),
          dispatch,
          signal,
        );
      } finally {
        if (loadAt === "send") grant = undefined;
      }
    },
  };
  return target.provider === "instagram"
    ? createInstagramAdapter({ ...target.settings, ...runtime })
    : createMessengerAdapter({ ...target.settings, ...runtime });
}

export function createMetaSocialRegistryFactory(
  deps: MetaSocialRegistryDependencies,
  loadAt: "setup" | "send" = "setup",
) {
  return async (route: Route) => {
    if (
      typeof deps.authorizeAndSend !== "function" ||
      typeof deps.secrets?.resolve !== "function"
    )
      return fail("CONFIG");
    const adapter = await bind({ ...route }, deps, deps, loadAt);
    const registry = new MessagingAdapterRegistry();
    registry.registerCanonicalAdapter(adapter);
    return registry;
  };
}

/** A webhook handler never receives the registry, a send hook or the OAuth token. */
export async function createMetaSocialVerifier(
  route: Route,
  deps: Verification,
) {
  const { verifyChallenge, verifyWebhook, normalizeWebhookEvents } = await bind(
    route,
    deps,
  );
  return Object.freeze({
    verifyChallenge,
    verifyWebhook,
    normalizeWebhookEvents,
  });
}
