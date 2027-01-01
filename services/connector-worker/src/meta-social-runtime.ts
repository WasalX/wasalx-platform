import type { PoolClient } from "pg";
import { z } from "zod";
import { fail } from "../../../packages/connectors/src/meta-social/protocol.js";
import type { CanonicalMessagingEvent } from "../../../packages/core/src/messaging-contract.js";
import { createMetaSocialGrantLoader } from "./meta-social-grants.js";
import {
  createMetaSocialAuthorizeAndSend,
  MetaSocialOutboxSchema,
} from "./meta-social-policy.js";
import {
  lockMetaSocialWebhookRoute,
  MetaSocialWebhookScope,
  reconcileMetaSocialReceipts,
} from "./meta-social-receipts.js";
import {
  createMetaSocialRegistryFactory,
  createMetaSocialVerifier,
  type MetaSocialRegistryDependencies,
} from "./meta-social-registry.js";

type Scope = Parameters<typeof createMetaSocialVerifier>[0];
type Verification = Pick<
  MetaSocialRegistryDependencies,
  "resolveWebhookSecret" | "now"
>;
type Dispatch = Verification &
  Pick<MetaSocialRegistryDependencies, "secrets" | "fetchImpl"> & {
    /** Resolve only after COMMIT, on a different worker connection. */
    withTenant<T>(
      tenantId: string,
      work: (tx: PoolClient) => Promise<T>,
    ): Promise<T>;
  };

const jobSchema = z.strictObject({
  id: z.uuid(),
  attempts: z.int().positive(),
  lease: z.uuid(),
});
const source = MetaSocialOutboxSchema.omit({
  lease: true,
  attempt: true,
  replyIntent: true,
  humanAgentApproved: true,
})
  .extend({
    channelType: z.string(),
    sourceRecordId: z.uuid(),
    threadExternalId: z.null(),
    commentId: z.null(),
    messageType: MetaSocialOutboxSchema.shape.messageType.exclude(["COMMENT"]),
  })
  .strict();

/** One registry per locked canonical job. The dispatcher owns the outer
 * transaction until send settles. Its SMS permission never authorizes Meta. */
export function createMetaSocialDispatchFactory(deps: Dispatch) {
  return async (
    scope: Scope,
    locked: Readonly<{
      client: Parameters<typeof createMetaSocialGrantLoader>[0];
      job: Readonly<z.infer<typeof jobSchema>>;
      route: unknown;
    }>,
  ) => {
    const job = jobSchema.safeParse(locked?.job).data;
    const route = source.safeParse(locked?.route).data;
    if (
      !job ||
      !route ||
      route.tenantId !== scope.tenantId ||
      route.connectionId !== scope.connectionId ||
      route.connectionVersion !== scope.connectionVersion ||
      route.revisionId !== scope.revisionId ||
      route.provider !== scope.provider ||
      route.channelType !== scope.channelType ||
      route.providerConnectionId !== scope.providerConnectionId ||
      route.messageId !== job.id
    )
      return fail("CONFIG");
    const { client } = locked;
    const authorizeAndSend = createMetaSocialAuthorizeAndSend(
      (work) =>
        deps.withTenant(route.tenantId, (tx) => {
          if (
            scope.signal.aborted ||
            tx === client ||
            tx.getTransactionStatus() !== "T" ||
            client.getTransactionStatus() !== "T"
          )
            return fail("POLICY");
          return work(tx);
        }),
      { ...route, lease: job.lease, attempt: job.attempts },
      deps.now,
    );
    const loadActive = createMetaSocialGrantLoader(client);
    const registry = createMetaSocialRegistryFactory(
      { ...deps, loadActive, authorizeAndSend },
      "send",
    );
    return registry(scope);
  };
}

type Webhook = Scope & Readonly<{ routeId: string; routeVersion: string }>;
type Admission = (
  client: PoolClient,
  scope: Readonly<z.infer<typeof MetaSocialWebhookScope>>,
  events: readonly CanonicalMessagingEvent[],
) => Promise<void>;

/** The shared ingress owns this transaction and rolls it back on any error.
 * Only the verifier sees application credentials. No send dependencies. */
export async function processMetaSocialWebhook(
  client: PoolClient,
  route: Webhook,
  body: string | Uint8Array,
  headers: Headers,
  deps: Verification,
  admit: Admission,
) {
  const scope = MetaSocialWebhookScope.safeParse({
    ...route,
    accountId: route.providerConnectionId,
  }).data;
  if (!scope) return fail("CONFIG");
  const verifier = await createMetaSocialVerifier(route, {
    loadActive: createMetaSocialGrantLoader(client),
    resolveWebhookSecret: deps.resolveWebhookSecret,
    now: deps.now,
  });
  // Normalization verifies the signature over these exact bytes.
  const events = await verifier.normalizeWebhookEvents(body, headers);
  const receipts: CanonicalMessagingEvent[] = [];
  const siblings: CanonicalMessagingEvent[] = [];
  for (const event of events) {
    if (
      event.type === "RECEIPT" ||
      (event.type === "EVENT" && event.eventType === "MESSAGE_WATERMARK")
    )
      receipts.push(event);
    else siblings.push(event);
  }
  route.signal.throwIfAborted();
  if (receipts.length)
    await reconcileMetaSocialReceipts(client, scope, receipts);
  else await lockMetaSocialWebhookRoute(client, scope, null);
  route.signal.throwIfAborted();
  if (siblings.length) await admit(client, Object.freeze(scope), siblings);
}
