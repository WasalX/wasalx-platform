import { createHmac } from "node:crypto";
import { createInstagramAdapter } from "../services/connector-worker/dist/packages/connectors/src/instagram/index.js";
import { createMessengerAdapter } from "../services/connector-worker/dist/packages/connectors/src/messenger/index.js";

export const when = 1750000000000;
export const peer = "456";
export function signedReceipts(scope, rows, signingKey = "synthetic") {
  const { tenantId, connectionId, provider, accountId } = scope;
  const ig = provider === "instagram";
  const create = ig ? createInstagramAdapter : createMessengerAdapter;
  const adapter = create({
    tenantId,
    connectionId,
    accountId,
    graphVersion: "v27.0",
    authMode: ig ? "INSTAGRAM_LOGIN" : "PAGE_OAUTH",
    secretRef: `secret://${tenantId}/connections/${connectionId}/meta`,
    resolveSecret: async () => ({ appSecret: "synthetic" }),
    authorizeAndSend: () => {
      throw new Error("Unexpected send");
    },
  });
  return adapter.normalizeWebhookEvents(
    ...signedWebhook(scope, rows, signingKey),
  );
}

export function signedWebhook(
  { provider, accountId },
  rows,
  signingKey = "synthetic",
) {
  const ig = provider === "instagram";
  const messaging = rows.map((row) => ({
    sender: { id: peer },
    recipient: { id: accountId },
    timestamp: when,
    ...row,
  }));
  const body = Buffer.from(
    JSON.stringify({
      object: ig ? "instagram" : "page",
      entry: [{ id: accountId, messaging }],
    }),
  );
  const signature = createHmac("sha256", signingKey).update(body).digest("hex");
  return [body, new Headers({ "x-hub-signature-256": "sha256=" + signature })];
}
