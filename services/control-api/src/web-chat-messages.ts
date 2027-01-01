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
  const store = createWebChatSessionStore(db, {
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
    // Cache only within this request. Admission locks and rechecks the row.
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
  await admitVisitorMessage(
    db,
    {
      ...visitor,
      tokenHash: session.tokenHash,
      revisionId,
      route: binding.route,
    },
    events[0].message,
    lockWebChatBinding,
  );
  return { accepted: true, messageId };
}
