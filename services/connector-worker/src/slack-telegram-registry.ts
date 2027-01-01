import { z } from "zod";
import { secretReference as referenceSchema } from "../../../packages/connectors/src/custom-http/schema.js";
import { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import {
  createSlackAdapter,
  type SlackConfig,
} from "../../../packages/connectors/src/slack/index.js";
import {
  SlackBotCredentialSchema,
  SlackBotTokenSchema,
  SlackIdentitySchema,
} from "../../../packages/connectors/src/slack/oauth.js";
import {
  createTelegramAdapter,
  TelegramProviderConfigSchema,
} from "../../../packages/connectors/src/telegram/index.js";
import { defaultResolveDns } from "../../../packages/core/src/custom-http-transport.js";
import {
  isOwnedSecretReference,
  messagingSecretOwner,
  type MessagingSecretBinding,
} from "../../../packages/core/src/secret-reference.js";
import { bindMessagingSecretResolver, type SecretResolver } from "./secrets.js";

// Only the locked fields of the canonical dispatch scope. Never pass its
// authorization callbacks or the dispatch client to a provider.
type Route = MessagingSecretBinding &
  Readonly<{
    connectionVersion: string;
    channelType: string;
    providerConnectionId: string | null;
    configuration: unknown;
    signal: AbortSignal;
  }>;

export type SlackTelegramRegistryDependencies = Pick<
  SlackConfig,
  "resolveDns" | "fetchImpl" | "timeoutMs" | "now"
> & {
  secrets: SecretResolver;
  /** Trusted app registrations keyed by Slack app ID. Separate from bot grants. */
  slackSigning?: {
    references: ReadonlyMap<string, z.infer<typeof appReferences>>;
    resolve(reference: string, signal: AbortSignal): Promise<string>;
  };
};

const appReference = referenceSchema.refine(
  (ref) => !ref.split("/").some((part) => part === "." || part === ".."),
);
const appReferences = z.strictObject({
  signingSecretReference: appReference,
  clientSecretReference: appReference,
});

// The locked revision includes shared routing settings. Only its verified
// installation may contribute fields to the provider adapter.
const revision = z.strictObject({
  zammadHandoff: z
    .strictObject({
      groupId: z.string().regex(/^[1-9]\d{0,9}$/u),
    })
    .optional(),
});
const slackRevision = revision.extend({ installation: SlackIdentitySchema });
const telegramRevision = revision.extend({
  installation: z.strictObject({
    botId: TelegramProviderConfigSchema.shape.botId,
  }),
});
const version = z.string().regex(/^[1-9]\d{0,18}$/u);

function unavailable(): never {
  throw new Error("Messaging installation unavailable");
}

// A read can outlive its caller (notably dns.lookup). Drop late results
// without detaching an HTTP mutation from the dispatch lock.
async function readWhileActive<T>(signal: AbortSignal, read: () => Promise<T>) {
  if (signal.aborted) unavailable();
  let abort!: () => void;
  const cancelled = new Promise<null>((resolve) => {
    abort = () => resolve(null);
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await Promise.race([cancelled, read()]);
    if (signal.aborted || result === null) unavailable();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function transport(
  signal: AbortSignal,
  {
    resolveDns = defaultResolveDns,
    fetchImpl = fetch,
    timeoutMs,
    now,
  }: SlackTelegramRegistryDependencies,
) {
  return {
    timeoutMs,
    now,
    resolveDns: (host) => readWhileActive(signal, () => resolveDns(host)),
    async fetchImpl(url, init) {
      // Keep the adapter's timeout, dispatcher and replay protection intact.
      const combined = init?.signal
        ? AbortSignal.any([signal, init.signal])
        : signal;
      if (combined.aborted) unavailable();
      return fetchImpl(url, { ...init, signal: combined });
    },
  } satisfies SlackConfig;
}

function bind(route: Route, deps: SlackTelegramRegistryDependencies) {
  const {
    tenantId,
    connectionId,
    provider,
    channelType,
    connectionVersion,
    providerConnectionId,
    secretReference,
    configuration,
    signal,
  } = route;
  if (
    !(signal instanceof AbortSignal) ||
    signal.aborted ||
    !version.safeParse(connectionVersion).success ||
    !isOwnedSecretReference(secretReference, messagingSecretOwner(route)) ||
    typeof deps.secrets?.resolve !== "function"
  )
    unavailable();

  // Pass cancellation into the sidecar read as well as checking it on return.
  const resolve = bindMessagingSecretResolver(
    {
      resolve: (ref, owner) =>
        readWhileActive(signal, () =>
          deps.secrets.resolve(ref, owner, { signal }),
        ),
    },
    route,
  );
  const runtime = transport(signal, deps);
  if (provider === "telegram" && channelType === "TELEGRAM") {
    const identity =
      telegramRevision.safeParse(configuration).data?.installation;
    if (!identity || identity.botId !== providerConnectionId) unavailable();
    return createTelegramAdapter(
      { tenantId, connectionId, ...identity, secretReference },
      { ...runtime, resolveRoutingCredential: resolve },
    );
  }
  if (provider !== "slack" || channelType !== "SLACK") unavailable();
  const identity = slackRevision.safeParse(configuration).data?.installation;
  const signing = deps.slackSigning;
  if (
    !identity ||
    identity.botUserId !== providerConnectionId ||
    typeof signing?.resolve !== "function"
  )
    unavailable();
  const app = appReferences.safeParse(
    signing.references.get(identity.appId),
  ).data;
  if (
    !app ||
    app.signingSecretReference === secretReference ||
    app.signingSecretReference === app.clientSecretReference
  )
    unavailable();
  const signingSecret = app.signingSecretReference;
  return createSlackAdapter({
    ...runtime,
    installation: { tenantId, connectionId, ...identity },
    credentialsFor: () => ({
      tenantId,
      connectionId,
      botToken: secretReference,
      signingSecret,
    }),
    async resolveSecret(ref, purpose) {
      if (purpose === "signing secret" && ref === signingSecret) {
        const key = await readWhileActive(signal, () =>
          signing.resolve(signingSecret, signal),
        );
        if (
          typeof key !== "string" ||
          SlackBotTokenSchema.safeParse(key).success
        )
          unavailable();
        return key;
      }
      if (purpose !== "bot token" || ref !== secretReference) unavailable();
      const value = await resolve(ref, {
        kind: "exact",
        expectedReference: secretReference,
      });
      return SlackBotCredentialSchema.parse(value).accessToken;
    },
  });
}

/** Invoke once inside the active revision lock. Do not cache the registry. */
export function createSlackTelegramRegistryFactory(
  deps: SlackTelegramRegistryDependencies,
) {
  return async (route: Route) => {
    const registry = new MessagingAdapterRegistry();
    registry.registerCanonicalAdapter(bind(route, deps));
    return registry;
  };
}
