import { registeredWebChat, type WebChatSession } from "#web-chat";
import type { DatabaseService } from "./database.service.js";
import { admitVisitorMessage } from "./messaging-intake.js";
import { lockWebChatBinding, type WebChatBinding } from "./web-chat-binding.js";
import { createWebChatSessionStore } from "./web-chat-session-store.js";

function denied(): never {
  throw new Error("Web chat message denied");
}

export async function acceptWebChatMessage(
  db: Pick<DatabaseService, "withTenant">,
  binding: WebChatBinding,
  requestId: string,
  headers: Headers,
  payload: unknown,
) {
  if (
    !payload ||
    typeof payload !== "object" ||
    !Object.hasOwn(payload, "messageId") ||
    !("messageId" in payload) ||
    typeof payload.messageId !== "string"
  )
    denied();
  const { messageId } = payload;
  const { tenantId, connectionId, revisionId, configuration } = binding;
  await db.withTenant(tenantId, async (client) => {
    // The store locks the current widget route, revision and session. Keep
    // those locks through canonical admission and the outer commit.
    const transaction: Pick<DatabaseService, "withTenant"> = {
      withTenant: (tenant, run) => {
        if (tenant !== tenantId) denied();
        return run(client);
      },
    };
    const store = createWebChatSessionStore(transaction, {
      ...binding,
      requestId,
      traceId: requestId,
    });
    let session: WebChatSession | undefined;
    const { messages, authenticateSession } = await registeredWebChat({
      tenantId,
      connectionId,
      configuration,
      // Verification, identity and normalization authenticate independently.
      // Reuse only this request's locked row. The adapter rechecks expiry.
      async findSession(key) {
        session ??= (await store.findSession(key)) ?? denied();
        return session;
      },
      signingKeyFor: async () => denied(),
      createSession: async () => denied(),
      resolveMedia: async () => denied(),
      publish: async () => denied(),
    });
    if (!(await messages.verifyWebhook(payload, headers))) denied();
    const visitor = await authenticateSession(headers);
    if (!visitor || !session) denied();
    const events = await messages.normalizeWebhookEvents(payload, headers);
    if (events.length !== 1 || events[0].type !== "MESSAGE") denied();
    const result = await admitVisitorMessage(
      transaction,
      {
        ...visitor,
        tokenHash: session.tokenHash,
        revisionId,
        route: binding.route,
      },
      events[0].message,
      lockWebChatBinding,
    );
    // Canonical deduplication also suppresses delivery of redacted messages.
    // Never confirm a replay when the original content is no longer available.
    if (!result.inserted) {
      const original = await client.query(
        `SELECT 1 FROM messaging_messages
          WHERE tenant_id=$1 AND id=$2 AND conversation_id=$3
            AND redacted_at IS NULL FOR SHARE`,
        [tenantId, result.messageId, result.conversationId],
      );
      if (original.rowCount !== 1) denied();
    }
  });
  return { accepted: true, messageId };
}
