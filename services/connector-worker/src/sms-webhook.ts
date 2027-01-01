import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { MessagingAdapterRegistry } from "../../../packages/connectors/src/messaging-adapter-registry.js";
import { customHttpPresets } from "../../../packages/connectors/src/custom-http/presets.js";
import {
  createTwilioSmsAdapter,
  twilioSmsBinding,
} from "../../../packages/connectors/src/sms/twilio.js";
import {
  createUnifonicSmsAdapter,
  unifonicSmsBinding,
  type UnifonicSmsDependencies,
} from "../../../packages/connectors/src/sms/unifonic-adapter.js";
import { unifonicProvider } from "../../../packages/connectors/src/sms/unifonic.js";
import {
  createVonageSmsAdapter,
  vonageSmsBinding,
} from "../../../packages/connectors/src/sms/vonage-adapter.js";
import { vonageProvider } from "../../../packages/connectors/src/sms/vonage.js";
import type { MessagingWebhookContext } from "../../../packages/core/src/messaging-contract.js";
import { createCanonicalAutomationEnqueuer } from "./canonical-automation.js";
import { admitVerifiedWebhookMessage } from "./canonical-inbound.js";
import { bindMessagingSecretResolver, type SecretResolver } from "./secrets.js";
import { createSmsWebhookStore } from "./sms-delivery.js";

type Route = MessagingWebhookContext & { requestId: string };
type Transaction = Parameters<typeof createSmsWebhookStore>[0];
type Request = {
  method: string;
  requestTarget: string;
  rawBody: Uint8Array;
  headers: Headers;
};
type Dependencies = {
  transaction: Transaction;
  secrets: SecretResolver;
  publicOrigin: string;
  now(): Date;
};

const { twilioSms, vonageSms, unifonicSms } = customHttpPresets;
const twilioProvider = twilioSms.identity.id;
const limits = new Map(
  [twilioSms, vonageSms, unifonicSms].map((preset) => [
    preset.identity.id,
    preset.inbound.maxBodyBytes,
  ]),
);

// Only the revision's native settings are configurable. The adapter validates
// the complete binding (including cross-field references) after assembly.
const managed = { tenantId: true, connectionId: true } as const;
const twilio = twilioSmsBinding.omit({
  ...managed,
  inboundUrl: true,
  statusCallbackUrl: true,
});
const vonage = z
  .strictObject(vonageSmsBinding.shape)
  .omit({ ...managed, webhookPath: true });
const unifonic = z.strictObject(unifonicSmsBinding.shape).omit(managed);

function denied(): never {
  throw new Error("SMS webhook unavailable");
}

async function lockRoute(client: PoolClient, route: Route, token: string) {
  if (client.getTransactionStatus() !== "T") denied();
  const { tenantId, connectionId, revisionId, connectionVersion, provider } =
    route;
  const { rows } = await client.query<{
    configuration: unknown;
    secret_reference: string;
  }>(
    `SELECT r.configuration,c.secret_reference FROM messaging_webhook_routes w
       JOIN messaging_connections c ON c.tenant_id=w.tenant_id AND c.id=w.connection_id
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
         AND r.connection_id=c.id AND r.id=c.active_revision_id
      WHERE w.tenant_id=$1 AND app.current_tenant_id()=$1 AND c.id=$2
        AND r.id=$3 AND c.version=$4 AND w.provider_key=$5 AND w.channel_key='SMS'
        AND w.revision_id=r.id AND w.connection_version=c.version
        AND w.id=$6 AND w.version=$7 AND w.route_token_hash=$8 AND w.state='ACTIVE'
        AND app.lock_sms_binding($2,$3,$4,$5)
      FOR SHARE OF c,r,w`,
    [
      tenantId,
      connectionId,
      revisionId,
      connectionVersion,
      provider,
      route.routeId,
      route.routeVersion,
      createHash("sha256").update(token).digest("hex"),
    ],
  );
  if (rows.length !== 1) denied();
  return rows[0];
}

async function loadBinding(
  client: PoolClient,
  route: Route,
  token: string,
  secrets: SecretResolver,
) {
  const { tenantId, connectionId, provider, revisionId } = route;
  const { configuration, secret_reference: secretReference } = await lockRoute(
    client,
    route,
    token,
  );
  // Only the reserved connection record goes to the sidecar. The native
  // adapters' per-field references must never select another credential.
  const resolve = bindMessagingSecretResolver(secrets, {
    tenantId,
    connectionId,
    revisionId,
    provider,
    secretReference,
  });
  const twilioSettings =
    provider === twilioProvider
      ? twilio.safeParse(configuration).data
      : undefined;
  if (provider === twilioProvider && !twilioSettings) denied();
  const credential = await resolve(secretReference, {
    kind: "exact",
    expectedReference: secretReference,
  });
  // Classic Twilio signs with the account Auth Token. A configured signing
  // key must never fall back to it, even when the key is unavailable.
  const callbackKey =
    twilioSettings && !twilioSettings.signing
      ? credential.token
      : credential.hmacKey;
  if (!callbackKey?.trim() || /^secret:\/\//iu.test(callbackKey)) denied();
  return {
    configuration,
    twilioSettings,
    callbackKey,
    apiKey: credential.apiKey,
  };
}

// Lock the same outbox row as the receipt store. Recheck source ownership,
// recipient, privacy and the actual transition in persistReceipt before commit.
function unifonicPersistence(
  transaction: Transaction,
  route: Route,
  accountId: string,
  token: string,
): UnifonicSmsDependencies["persistWebhook"] {
  return (lookup, normalize) =>
    transaction(async (client) => {
      const { tenantId, connectionId, revisionId, provider } = route;
      const { recipient, externalMessageId, dedupeKey } = lookup;
      if (
        lookup.tenantId !== tenantId ||
        lookup.connectionId !== connectionId ||
        lookup.accountId !== accountId ||
        lookup.provider !== provider
      )
        denied();
      // Terminal replays can return before the store's write fence.
      await lockRoute(client, route, token);
      const { rows } = await client.query<{ id: string; state: string }>(
        `SELECT d.id,d.state FROM sms_delivery_parts p
         JOIN sms_submissions s ON s.tenant_id=p.tenant_id AND s.connection_id=p.connection_id AND s.id=p.delivery_id
         JOIN delivery_outbox d ON d.tenant_id=s.tenant_id AND d.messaging_connection_id=s.connection_id AND d.id=s.id
        WHERE p.tenant_id=$1 AND p.connection_id=$2 AND p.external_id=$3
          AND s.revision_id=$4 AND s.provider=$5 AND s.recipient_binding=app.sms_recipient_binding(s.id,$6)
          AND s.outcome='ACCEPTED' AND d.external_message_id=p.external_id
        FOR UPDATE OF d`,
        [
          tenantId,
          connectionId,
          externalMessageId,
          revisionId,
          provider,
          recipient,
        ],
      );
      if (rows.length !== 1) denied();
      const { id: messageId, state } = rows[0];
      const status = state === "FAILED_TERMINAL" ? "FAILED" : state;
      if (status !== "SENT" && status !== "DELIVERED" && status !== "FAILED")
        denied();
      const [event] = normalize({
        tenantId,
        connectionId,
        accountId,
        provider,
        recipient,
        externalMessageId,
        messageId,
        status,
      });
      if (!event) return false;
      if (event.type !== "RECEIPT") denied();
      const store = createSmsWebhookStore((run) => run(client), route, denied);
      return store.persistReceipt({
        receipt: event.receipt,
        recipient,
        dedupeKey,
      });
    });
}

/** Pass the server-resolved active route plus request ID, and a READ COMMITTED
 * tenant transaction that commits before resolving. Adapter events stay
 * private because normalization itself can perform admission. */
export async function admitSmsWebhook(
  context: Readonly<Route>,
  request: Request,
  { transaction, secrets, now, publicOrigin }: Dependencies,
): Promise<void> {
  const route = { ...context };
  const { tenantId, connectionId, provider } = route;
  const { method, requestTarget } = request;
  const limit = limits.get(provider);
  if (typeof requestTarget !== "string") denied();
  const path = `/webhooks/channels/${provider}/`;
  const suffix = "?event=status";
  const status = provider === twilioProvider && requestTarget.endsWith(suffix);
  const target = status
    ? requestTarget.slice(0, -suffix.length)
    : requestTarget;
  const token = target.slice(path.length);
  if (
    route.channelType !== "SMS" ||
    !limit ||
    !z.uuid().safeParse(route.requestId).success ||
    method !== "POST" ||
    !target.startsWith(path) ||
    !/^[\w-]{43}$/u.test(token) ||
    !(request.rawBody instanceof Uint8Array) ||
    request.rawBody.byteLength > limit ||
    !(request.headers instanceof Headers) ||
    request.headers.has("content-encoding")
  )
    denied();
  const rawBody = new Uint8Array(request.rawBody);
  const headers = new Headers(request.headers);
  const { configuration, twilioSettings, callbackKey, apiKey } =
    await transaction((client) => loadBinding(client, route, token, secrets));
  const scope = { tenantId, connectionId };
  const hooks = { enqueueAutomation: createCanonicalAutomationEnqueuer(route) };
  const admit: Parameters<typeof createSmsWebhookStore>[2] = (
    client,
    message,
  ) =>
    admitVerifiedWebhookMessage(
      client,
      route,
      message,
      message.metadata?.smsProviderHandled === true
        ? { enqueueAutomation: async () => {} }
        : hooks,
    );
  const store = createSmsWebhookStore(transaction, route, admit);
  const registry = new MessagingAdapterRegistry();
  const inboundOnly = { now, authorizeSend: denied, send: denied };
  let payload: unknown = { method, requestTarget, rawBody };
  if (provider === twilioProvider) {
    const settings = twilioSettings;
    if (
      !settings ||
      !URL.canParse(publicOrigin) ||
      new URL(publicOrigin).origin !== publicOrigin
    )
      denied();
    const inboundUrl = publicOrigin + target;
    registry.registerCanonicalAdapter(
      createTwilioSmsAdapter(
        {
          ...scope,
          ...settings,
          inboundUrl,
          statusCallbackUrl: inboundUrl + suffix,
        },
        {
          ...inboundOnly,
          resolveSigningKey: async (input) => ({
            ...input,
            secret: callbackKey,
          }),
          resolveDelivery: store.resolveDelivery,
        },
      ),
    );
  } else if (provider === vonageProvider) {
    const settings = vonage.safeParse(configuration).data;
    if (!settings || !apiKey) denied();
    registry.registerCanonicalAdapter(
      createVonageSmsAdapter(
        { ...scope, ...settings, webhookPath: target },
        {
          ...inboundOnly,
          recordSubmission: denied,
          persistWebhook: store.persistWebhook,
          resolveSigningKey: async (input) => ({
            ...input,
            apiKey,
            signatureSecret: callbackKey,
          }),
        },
      ),
    );
  } else if (provider === unifonicProvider) {
    const settings = unifonic.safeParse(configuration).data;
    if (
      !settings ||
      !/^application\/json(?:\s*;\s*charset=(?:"utf-8"|utf-8))?$/iu.test(
        headers.get("content-type") ?? "",
      )
    )
      denied();
    payload = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      rawBody,
    );
    registry.registerCanonicalAdapter(
      createUnifonicSmsAdapter(
        { ...scope, ...settings },
        {
          ...inboundOnly,
          resolveWebhookSecret: async (input) => ({
            ...input,
            webhookSecret: callbackKey,
          }),
          persistWebhook: unifonicPersistence(
            transaction,
            route,
            settings.accountId,
            token,
          ),
        },
      ),
    );
  } else denied();
  // Every native normalizer verifies the original request before any writes.
  // Vonage and Unifonic commit through their callbacks, including nonce claims.
  const events = await registry
    .require(provider, "SMS")
    .normalizeWebhookEvents(payload, headers);
  if (provider !== twilioProvider) return;
  for (const event of events) {
    if (event.type === "MESSAGE")
      await transaction((client) => admit(client, event.message));
    else if (event.type === "RECEIPT")
      await store.persistReceipt(event.receipt);
    else denied();
  }
}
