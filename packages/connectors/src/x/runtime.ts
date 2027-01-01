import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MessagingAdapterRegistry } from "../messaging-adapter-registry.js";
import { ProviderError } from "../types.js";
import { signing, subscribedEventTypes, xId } from "./activity.js";
import { createXAdapter, xCrcResponse } from "./index.js";
import { sameXGrant, xOAuthBoundGrant } from "./oauth.js";

const version = z.string().regex(/^[1-9]\d{0,18}$/u);
const binding = z.strictObject({
  provider: z.literal("x"),
  channelType: z.literal("X"),
  grant: xOAuthBoundGrant,
  appId: xId,
  revisionId: z.uuid(),
  connectionVersion: version,
  routeId: z.uuid(),
  routeVersion: version,
  signingKind: signing.shape.kind,
  subscription: z.discriminatedUnion("model", [
    z.strictObject({ model: z.literal("AAA") }),
    z.strictObject({
      model: z.literal("XAA"),
      events: subscribedEventTypes
        .unwrap()
        .transform((events) => events.sort()),
    }),
  ]),
});

const evidence = z.strictObject({
  binding,
  mode: z.literal("approved"),
  appEntitled: z.literal(true),
  meteredApproved: z.literal(true),
  consentVerified: z.literal(true),
  subscriptionVerified: z.literal(true),
  routeVerified: z.literal(true),
  expiresAt: z.int().positive(),
  signing: signing.refine(
    ({ secret }) => /^[!-~]+$/u.test(secret) && !/^secret:/iu.test(secret),
  ),
});

type Binding = z.infer<typeof binding>;
export interface XInboundOptions {
  /** Trusted active route and pinned account grant, independent of the webhook. */
  binding: Binding;
  /** Atomically read the current owner, approvals and resolved app key. No user tokens. */
  resolveEvidence(
    expected: Binding,
    signal: AbortSignal,
  ): Promise<z.infer<typeof evidence> | null>;
  signal: AbortSignal;
  now?: () => number;
}

const denied = () =>
  new ProviderError("X access denied", false, "X_ACCESS_DENIED");

function matches({ grant, ...route }: Binding, current: Binding) {
  const { grant: approved, ...owner } = current;
  return sameXGrant(grant, approved) && isDeepStrictEqual(route, owner);
}

function blocked(
  reason:
    | "INVALID_BINDING"
    | "UNAVAILABLE"
    | "UNVERIFIED"
    | "MISMATCH"
    | "EXPIRED"
    | "CANCELLED",
) {
  return { status: "BLOCKED", reason } as const;
}

function reader(
  expected: Binding,
  { resolveEvidence, signal, now = Date.now }: XInboundOptions,
) {
  return async function read() {
    let cancel!: () => void;
    const cancelled = new Promise<null>((resolve) => {
      cancel = () => resolve(null);
    });
    try {
      if (signal.aborted) return blocked("CANCELLED");
      signal.addEventListener("abort", cancel, { once: true });
      const raw = await Promise.race([
        cancelled,
        resolveEvidence(structuredClone(expected), signal),
      ]);
      if (signal.aborted) return blocked("CANCELLED");
      if (!raw) return blocked("UNAVAILABLE");
      const { data: proof } = evidence.safeParse(raw);
      if (!proof) return blocked("UNVERIFIED");
      const { grant, subscription, signingKind } = expected;
      if (
        !matches(expected, proof.binding) ||
        proof.signing.kind !== signingKind ||
        (signingKind === "oauth2" && grant.mode !== "confidential") ||
        proof.signing.secret === grant.clientId
      )
        return blocked("MISMATCH");

      const adapter = createXAdapter({
        tenantId: grant.tenantId,
        connectionId: grant.connectionId,
        accountId: grant.accountId,
        signing: proof.signing,
        access: {
          mode: proof.mode,
          meteredApproved: proof.meteredApproved,
          subscriptionVerified: proof.subscriptionVerified,
          scopes: grant.scopes,
          subscribedEventTypes:
            subscription.model === "XAA" ? subscription.events : undefined,
        },
      });
      const { expiresAt } = proof;
      function invalid() {
        try {
          const time = now();
          if (signal.aborted) return blocked("CANCELLED");
          if (!Number.isSafeInteger(time) || time < 0 || time >= expiresAt)
            return blocked("EXPIRED");
          return null;
        } catch {
          return blocked("UNAVAILABLE");
        }
      }
      return { status: "READY", adapter, key: proof.signing, invalid } as const;
    } catch {
      return blocked(signal.aborted ? "CANCELLED" : "UNAVAILABLE");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
}

/** Create one request-scoped registry. A successful health snapshot never grants access. */
export async function createXInboundRuntime(options: XInboundOptions) {
  const { data: expected } = binding.safeParse(options.binding);
  if (!expected || !(options.signal instanceof AbortSignal))
    return blocked("INVALID_BINDING");
  const read = reader(expected, options);
  const initial = await read();
  if (initial.status === "BLOCKED") return initial;
  const failure = initial.invalid();
  if (failure) return failure;

  const { provider, channelType, capabilities } = initial.adapter;
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter({
    provider,
    channelType,
    capabilities,
    async verifyWebhook(payload, headers) {
      const access = await read();
      return (
        access.status === "READY" &&
        !access.invalid() &&
        (await access.adapter.verifyWebhook(payload, headers)) &&
        !access.invalid()
      );
    },
    async normalizeWebhookEvents(payload, headers) {
      const access = await read();
      if (access.status !== "READY" || access.invalid()) throw denied();
      const events = await access.adapter.normalizeWebhookEvents(
        payload,
        headers,
      );
      if (access.invalid()) throw denied();
      return events;
    },
    async sendCanonicalMessage() {
      throw denied();
    },
  });

  return {
    status: "READY",
    registry,
    async crcResponse(query: URLSearchParams, headers: Headers) {
      const access = await read();
      if (access.status !== "READY" || access.invalid()) return null;
      const result = xCrcResponse(query, headers, access.key);
      return access.invalid() ? null : result;
    },
    async health() {
      const access = await read();
      if (access.status === "BLOCKED") return access;
      const failure = access.invalid();
      if (failure) return failure;
      return {
        status: "READY",
        model: expected.subscription.model,
        capabilities: access.adapter.capabilities,
      } as const;
    },
  } as const;
}
