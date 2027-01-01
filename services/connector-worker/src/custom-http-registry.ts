import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  CustomHttpMessagingAdapter,
  type CustomHttpAdapterConfig,
} from "../../../packages/connectors/src/custom-http/adapter.js";
import { CUSTOM_HTTP_PROVIDER } from "../../../packages/connectors/src/custom-http/canonical.js";
import {
  customProviderDefinitionSchema,
  secretReference as referenceSchema,
} from "../../../packages/connectors/src/custom-http/schema.js";
import { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import { ProviderError } from "../../../packages/connectors/src/types.js";
import { hasCredentialQueryParameter } from "../../../packages/core/src/client-routing.js";
import {
  validateUrl,
  type ResolveDns,
} from "../../../packages/core/src/custom-http-transport.js";
import {
  cancelResponseBody,
  fetchOnceWithPool,
  type PooledRequestInit,
} from "../../../packages/core/src/http-pool.js";
import {
  ParticipantAddressSchema,
  type ChannelCapabilities,
  type ParticipantAddress,
} from "../../../packages/core/src/messaging-contract.js";
import {
  isOwnedSecretReference,
  messagingSecretOwner,
} from "../../../packages/core/src/secret-reference.js";
import { bindMessagingSecretResolver, type SecretResolver } from "./secrets.js";

const customHttpConfigurationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  definition: customProviderDefinitionSchema,
  webhookSecretRef: referenceSchema,
});
type CustomHttpConfiguration = z.infer<typeof customHttpConfigurationSchema>;

// First field is the connection's primary credential. The optional second
// field has its own reservation in the same grant.
const customHttpCredentialFields = {
  BEARER: ["token"],
  API_KEY_HEADER: ["key"],
  BASIC: ["password", "username"],
  HMAC: ["secret"],
  OAUTH2_CLIENT_CREDENTIALS: ["clientSecret", "clientId"],
} as const;

const revision = z.object({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  revisionId: z.uuid(),
  connectionVersion: z.string().regex(/^[1-9]\d*$/u),
});
type Revision = Readonly<z.infer<typeof revision>>;

// The shared dispatch route also carries an SMS callback. It cannot grant
// access to custom credentials or select a custom destination.
type Route = Revision &
  Readonly<{
    provider: string;
    channelType: string;
    providerConnectionId: string | null;
    configuration: unknown;
    secretReference: string;
    signal: AbortSignal;
  }>;

type Definition = CustomHttpConfiguration["definition"];
export type CustomHttpActiveRevision = Omit<
  Route,
  "signal" | "providerConnectionId"
> & {
  state: "ACTIVE";
  localAddress: ParticipantAddress;
  capabilitySnapshot: ChannelCapabilities;
};

export type CustomHttpGrant = Revision & {
  provider: typeof CUSTOM_HTTP_PROVIDER;
  channelType: Definition["channelKind"];
  localAddress: ParticipantAddress;
  scheme: Definition["auth"]["scheme"];
  method: Definition["outbound"]["method"];
  url: string;
  tokenUrl: string | null;
  refs: {
    primary: string;
    webhook: string;
    username?: string;
    clientId?: string;
  };
};

export type CustomHttpRegistryDependencies = {
  /** Lock the active connection and revision through the entire operation. */
  loadActive(
    key: Revision,
    signal: AbortSignal,
  ): Promise<CustomHttpActiveRevision | null>;
  /** Independently reserved fields and approved destinations in that same
   * transaction. Return null as soon as the lock or grant is no longer live. */
  loadActiveGrant(
    key: Revision,
    signal: AbortSignal,
  ): Promise<CustomHttpGrant | null>;
  secrets: SecretResolver;
  transport: {
    resolve(host: string, signal: AbortSignal): ReturnType<ResolveDns>;
    fetch: typeof fetch;
  };
  /** This is the shared atomic admission and persistence step. Returned
   * normalized events must never be inserted a second time. */
  acceptOnce(
    ...args: [...Parameters<CustomHttpAdapterConfig["acceptOnce"]>, AbortSignal]
  ): ReturnType<CustomHttpAdapterConfig["acceptOnce"]>;
  quarantine(
    ...args: [...Parameters<CustomHttpAdapterConfig["quarantine"]>, AbortSignal]
  ): Promise<void>;
  now?: () => number;
};

function deny(): never {
  throw new ProviderError(
    "Custom HTTP connection is unavailable",
    false,
    "CUSTOM_HTTP_UNAVAILABLE",
  );
}

function destination(raw: string) {
  const url = validateUrl(raw);
  // An origin grant cannot authorize a path or query selected by a message.
  if (/[{}]/u.test(raw) || hasCredentialQueryParameter(url)) deny();
  return url.href;
}

function expectedGrant(
  key: Revision,
  localAddress: ParticipantAddress,
  { definition, webhookSecretRef }: CustomHttpConfiguration,
  primary: string,
): CustomHttpGrant {
  const { auth, outbound, channelKind } = definition;
  const [first, secondary] = customHttpCredentialFields[auth.scheme];
  const refs: CustomHttpGrant["refs"] = { primary, webhook: webhookSecretRef };
  if (auth[first] !== primary) deny();
  if (secondary) refs[secondary] = auth[secondary]!;
  for (const field of Object.values(customHttpCredentialFields).flat()) {
    if (field !== first && field !== secondary && auth[field] !== undefined)
      deny();
  }
  const provider = CUSTOM_HTTP_PROVIDER;
  const references = Object.values(refs);
  if (new Set(references).size !== references.length) deny();
  for (const secretReference of references) {
    const owner = messagingSecretOwner({ ...key, provider, secretReference });
    if (!isOwnedSecretReference(secretReference, owner)) deny();
  }
  const headers = Object.keys(outbound.headers);
  const configuredNames = [
    ...headers,
    outbound.idempotencyHeader,
    auth.header,
    auth.timestampHeader,
    auth.signatureHeader,
  ];
  if (
    configuredNames.some(
      (name) => name && /^(?:host|cookie|proxy-authorization)$/iu.test(name),
    ) ||
    headers.some((name) => /^(?:authorization|x-api-key)$/iu.test(name)) ||
    (auth.scheme !== "OAUTH2_CLIENT_CREDENTIALS" && auth.tokenUrl !== undefined)
  )
    deny();
  return {
    ...key,
    provider,
    channelType: channelKind,
    localAddress,
    scheme: auth.scheme,
    method: outbound.method,
    url: destination(outbound.url),
    tokenUrl: auth.tokenUrl ? destination(auth.tokenUrl) : null,
    refs,
  };
}

async function bind(route: Route, deps: CustomHttpRegistryDependencies) {
  const {
    signal,
    provider,
    channelType,
    providerConnectionId,
    secretReference,
  } = route;
  if (
    !(signal instanceof AbortSignal) ||
    signal.aborted ||
    provider !== CUSTOM_HTTP_PROVIDER ||
    typeof deps.secrets?.resolve !== "function" ||
    typeof deps.acceptOnce !== "function" ||
    typeof deps.quarantine !== "function" ||
    typeof deps.transport?.resolve !== "function" ||
    typeof deps.transport.fetch !== "function"
  )
    deny();
  const key = Object.freeze(revision.parse(route));
  const configuration = structuredClone(route.configuration);
  const active = await deps.loadActive(key, signal);
  if (
    signal.aborted ||
    !active ||
    active.state !== "ACTIVE" ||
    !isDeepStrictEqual(revision.parse(active), key) ||
    active.provider !== provider ||
    active.channelType !== channelType ||
    active.secretReference !== secretReference ||
    !isDeepStrictEqual(active.configuration, configuration)
  )
    deny();
  const localAddress = ParticipantAddressSchema.parse(active.localAddress);
  const config = customHttpConfigurationSchema.parse(configuration);
  const snapshot = structuredClone(active.capabilitySnapshot);
  if (
    !isDeepStrictEqual(localAddress, active.localAddress) ||
    localAddress.value !== providerConnectionId ||
    config.definition.channelKind !== channelType
  )
    deny();
  const grant = expectedGrant(key, localAddress, config, secretReference);
  async function checkActive() {
    signal.throwIfAborted();
    const current = await deps.loadActiveGrant(key, signal);
    if (signal.aborted || !isDeepStrictEqual(current, grant)) deny();
  }

  const registry = new MessagingAdapterRegistry();
  const adapter = await CustomHttpMessagingAdapter.register(registry, key, {
    resolveActive: async () => ({ ...key, ...config, localAddress }),
    async resolveSecret(scope, reference) {
      if (!Object.values(grant.refs).includes(reference)) deny();
      await checkActive();
      const resolve = bindMessagingSecretResolver(
        {
          resolve: (ref, owner) =>
            deps.secrets.resolve(ref, owner, { signal, bypassCache: true }),
        },
        { ...key, provider, secretReference: reference, signal },
      );
      const record = await resolve(reference, {
        kind: "exact",
        expectedReference: reference,
      });
      const { value } = record;
      if (
        typeof value !== "string" ||
        /[\p{Cc}\p{Cf}\p{Cs}]|secret:\/\//iu.test(value) ||
        !isDeepStrictEqual(record, { value })
      )
        deny();
      await checkActive();
      return { ...scope, reference, value };
    },
    async acceptOnce(scope, id, event) {
      await checkActive();
      const result = await deps.acceptOnce(scope, id, event, signal);
      signal.throwIfAborted();
      return result;
    },
    async quarantine(scope, reason) {
      await checkActive();
      await deps.quarantine(scope, reason, signal);
      signal.throwIfAborted();
    },
    now: () => {
      try {
        signal.throwIfAborted();
        return (deps.now ?? Date.now)();
      } catch {
        return deny();
      }
    },
    transport: {
      async resolve(host) {
        await checkActive();
        const addresses = await deps.transport.resolve(host, signal);
        signal.throwIfAborted();
        return addresses;
      },
      async fetch(url, init?: PooledRequestInit) {
        const token = init?.body instanceof URLSearchParams;
        if (
          !(url instanceof URL) ||
          !init?.dispatcher ||
          !init.signal ||
          url.href !== (token ? grant.tokenUrl : grant.url) ||
          init.method !== (token ? "POST" : grant.method)
        )
          deny();
        await checkActive();
        const combined = AbortSignal.any([signal, init.signal]);
        combined.throwIfAborted();
        const response = await fetchOnceWithPool(
          url,
          { ...init, signal: combined },
          init.dispatcher,
          deps.transport.fetch,
        );
        if (combined.aborted || response.status === 421) {
          cancelResponseBody(response);
          deny();
        }
        return response;
      },
    },
  });
  // Compare against the raw persisted snapshot. Parsing it fills missing
  // capability defaults and would silently accept incomplete revisions.
  if (!isDeepStrictEqual(adapter.capabilities, snapshot)) deny();
  await checkActive();
  return registry;
}

export function createCustomHttpRegistryFactory(
  deps: CustomHttpRegistryDependencies,
) {
  return async (route: Route) => {
    try {
      return await bind(route, deps);
    } catch {
      return deny();
    }
  };
}
