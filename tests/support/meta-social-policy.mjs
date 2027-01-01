import { createHmac, randomUUID } from "node:crypto";
import { createInstagramAdapter } from "../../services/connector-worker/dist/packages/connectors/src/instagram/index.js";
import { createMessengerAdapter } from "../../services/connector-worker/dist/packages/connectors/src/messenger/index.js";
import { createMetaSocialAuthorizeAndSend } from "../../services/connector-worker/dist/services/connector-worker/src/meta-social-policy.js";

export const day = 86_400_000;
const accountId = "123";
const peer = "456";
const commentId = "789";
const appSecret = "synthetic";

export async function socialFixture({
  tenantId = randomUUID(),
  provider = "instagram",
  comment = true,
  age = day * 2,
  respond,
} = {}) {
  const connectionId = randomUUID();
  let now = 1780000000000;
  const calls = [];
  const adapter =
    provider === "instagram" ? createInstagramAdapter : createMessengerAdapter;
  const config = {
    tenantId,
    connectionId,
    accountId,
    authMode: provider === "instagram" ? "INSTAGRAM_LOGIN" : "PAGE_OAUTH",
    graphVersion: "v27.0",
    secretRef: `secret://${tenantId}/connections/${connectionId}/meta`,
    now: () => now,
    resolveSecret: async () => ({ appSecret, accessToken: "fixture" }),
    async fetchImpl(path, init) {
      calls.push({ path, body: JSON.parse(init.body), method: init.method });
      if (respond) return respond();
      return Response.json(
        path.endsWith("/replies")
          ? { id: "101" }
          : { recipient_id: peer, message_id: "graph-sent" },
      );
    },
  };
  const entry = { id: accountId, time: now - age };
  if (comment)
    entry.changes = [
      {
        field: "comments",
        value: {
          id: commentId,
          from: { id: peer },
          media: { id: "301" },
          text: "Help",
        },
      },
    ];
  else
    entry.messaging = [
      {
        sender: { id: peer },
        recipient: { id: accountId },
        timestamp: now - age,
        message: { mid: "msg-1", text: "Help" },
      },
    ];
  const raw = JSON.stringify({
    object: provider === "instagram" ? provider : "page",
    entry: [entry],
  });
  const signature = createHmac("sha256", appSecret).update(raw).digest("hex");
  const [{ message: m }] = await adapter({
    ...config,
    authorizeAndSend: async () => {
      throw new Error();
    },
  }).normalizeWebhookEvents(
    raw,
    new Headers({ "x-hub-signature-256": "sha256=" + signature }),
  );
  const context = {
    tenantId,
    connectionId,
    provider,
    providerConnectionId: accountId,
    connectionVersion: "2",
    revisionId: randomUUID(),
    messageId: randomUUID(),
    attempt: 1,
    lease: randomUUID(),
    sourceId: m.externalId,
    sourceTime: m.sentAt,
    messageType: m.type,
    direction: m.direction,
    sender: m.sender,
    recipients: m.recipients,
    commentId: m.commentId ?? null,
    conversationId: m.conversationId,
  };
  function send(
    transaction,
    route = {},
    fields = {},
    overrides = {},
    signal = new AbortController().signal,
  ) {
    const locked = { ...context, ...route };
    const grant = {
      tenantId: locked.tenantId,
      connectionId: locked.connectionId,
      accountId: locked.providerConnectionId,
      provider: locked.provider,
      state: "ACTIVE",
      revisionId: locked.revisionId,
      connectionVersion: locked.connectionVersion,
      expiresAt: null,
      ...overrides,
    };
    const authorize = createMetaSocialAuthorizeAndSend(
      transaction,
      locked,
      config.now,
    );
    return adapter({
      ...config,
      authorizeAndSend: (scope, dispatch) =>
        authorize(grant, scope, dispatch, signal),
    }).sendCanonicalMessage({
      id: locked.messageId,
      externalId: "pending",
      provider,
      direction: "OUTBOUND",
      conversationId: m.conversationId,
      sender: m.recipients[0],
      recipients: [m.sender],
      sentAt: new Date(now).toISOString(),
      type: "TEXT",
      text: "Answer",
      commentId: m.commentId,
      ...fields,
    });
  }
  return {
    context,
    send,
    calls,
    advance(ms) {
      now += ms;
    },
  };
}
